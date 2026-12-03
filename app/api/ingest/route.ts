import { z } from 'zod';
import { toPublicLead } from '@/lib/leads/public';
import { runPipeline, type Lead } from '@/lib/pipeline/run';

// dns/promises (enrichment) and node:crypto (dedupe) need Node.
export const runtime = 'nodejs';
// Worst case: 35s extraction budget + 6s website check + DB round trips.
export const maxDuration = 60;

const MAX_BODY_BYTES = 100 * 1024;

/**
 * Seconds a batch client should pause after a provider 429. The providers do
 * not surface Retry-After to us, so this is a fixed, conservative value
 * sized to free-tier per-minute token buckets.
 */
const LLM_BACKOFF_SECONDS = 10;

/** True when any LLM provider returned 429 while extracting this lead. */
function hitRateLimit(lead: Lead): boolean {
  return lead.trace.some(
    (e) =>
      e.step.startsWith('llm.') &&
      typeof e.detail === 'object' &&
      e.detail !== null &&
      'reason' in e.detail &&
      e.detail.reason === 'rate_limit',
  );
}
const SOURCES = ['email', 'form', 'dm', 'transcript', 'webhook'] as const;

const describe = (v: unknown) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

const IngestBody = z.object(
  {
    raw_text: z
      .string({
        error: (iss) =>
          iss.input === undefined
            ? 'raw_text is required'
            : `raw_text must be a string, received ${describe(iss.input)}`,
      })
      .trim()
      .min(1, { error: 'raw_text must not be empty or whitespace-only' })
      // trim() does not remove zero-width characters (U+200B etc.), so a
      // string of only invisible format characters would pass min(1) and
      // become a blank lead. Require at least one visible character
      // (letter, number, punctuation or symbol; emoji count as symbols).
      .refine((s) => /[\p{L}\p{N}\p{P}\p{S}]/u.test(s), {
        error: 'raw_text has no visible characters (only whitespace or zero-width characters)',
      }),
    source: z
      .enum(SOURCES, { error: `source must be one of: ${SOURCES.join(', ')}` })
      .default('webhook'),
    external_id: z
      .string({ error: (iss) => `external_id must be a string, received ${describe(iss.input)}` })
      .trim()
      .min(1, { error: 'external_id must not be empty when provided' })
      .max(256, { error: 'external_id must be at most 256 characters' })
      .optional(),
  },
  { error: (iss) => `request body must be a JSON object, received ${describe(iss.input)}` },
);

const json = (body: unknown, status: number, headers?: HeadersInit) => Response.json(body, { status, headers });

/** Reads at most `max` bytes; never buffers an oversized body in full. */
async function readBodyCapped(req: Request, max: number): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) return { ok: false };
  if (!req.body) return { ok: true, text: '' };

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return { ok: false };
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    buf.set(c, offset);
    offset += c.byteLength;
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(buf) };
}

/** Exactly the spec response shape (shared with the outbound webhook payload). */
const toResponse = (lead: Lead) => toPublicLead(lead);

export async function POST(req: Request): Promise<Response> {
  try {
    const body = await readBodyCapped(req, MAX_BODY_BYTES);
    if (!body.ok) {
      return json({ error: `request body exceeds ${MAX_BODY_BYTES / 1024}KB limit` }, 413);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(body.text);
    } catch {
      return json(
        { error: body.text.trim() === '' ? 'request body is empty; expected JSON' : 'request body is not valid JSON' },
        400,
      );
    }

    const parsed = IngestBody.safeParse(payload);
    if (!parsed.success) {
      return json({ error: parsed.error.issues[0]?.message ?? 'invalid request body', details: z.prettifyError(parsed.error) }, 400);
    }

    const { raw_text, source, external_id } = parsed.data;
    const result = await runPipeline({ source, rawText: raw_text, externalId: external_id ?? null });

    if (!result.ok) {
      // Details are logged server-side only.
      console.error('ingest: pipeline unavailable', result.error);
      return json({ error: 'service temporarily unavailable; the lead was not stored, please retry' }, 503);
    }

    if (result.duplicate) return json({ ...toResponse(result.lead), duplicate: true }, 200);

    // Batch backpressure: tell the client to slow down globally instead of
    // every concurrent row rediscovering the provider's limit on its own.
    const headers: HeadersInit = hitRateLimit(result.lead) ? { 'x-llm-backoff': String(LLM_BACKOFF_SECONDS) } : {};
    return json(toResponse(result.lead), 201, headers);
  } catch (err) {
    console.error('ingest: unexpected error', err instanceof Error ? err.message : err);
    return json({ error: 'internal error' }, 500);
  }
}

const methodNotAllowed = () => json({ error: 'method not allowed; use POST with a JSON body' }, 405, { allow: 'POST' });

export const GET = methodNotAllowed;
export const PUT = methodNotAllowed;
export const DELETE = methodNotAllowed;
export const PATCH = methodNotAllowed;
