import { eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { leads, settings, type TraceEvent, type WebhookStatus } from '@/db/schema';
import { toPublicLead } from '@/lib/leads/public';
import { assertSafeUrl } from '@/lib/safety/url';

/**
 * Outbound webhook delivery for AUTO_QUALIFIED and APPROVED leads.
 *
 * TIMING: runs synchronously inside the ingest / approve request. That is
 * safe: the ~41s worst-case pipeline only happens during an LLM provider
 * outage, which yields a degraded lead that routes to NEEDS_REVIEW and so
 * never reaches delivery. A lead that gets here had a fast extraction, so
 * the realistic worst case is ~4s pipeline + ~21s delivery = ~25s, inside
 * the route's 60s maxDuration.
 *
 * Never throws. A webhook failure must never fail ingestion or approval.
 */

type Lead = typeof leads.$inferSelect;

export const MAX_ATTEMPTS = 3;
export const ATTEMPT_TIMEOUT_MS = 6_000;
const BACKOFF_MS = [1_000, 2_000]; // before attempts 2 and 3
const JITTER_MS = 250;
const SNIPPET_MAX = 500;
const USER_AGENT = 'csx-lead-pipeline-webhook/1.0';

type AttemptResult =
  | { kind: 'response'; status: number; snippet: string }
  | { kind: 'timeout' }
  | { kind: 'network'; error: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 2xx (incl. Discord's 204) is success; retry only network, timeout, 429, 5xx. */
const isSuccess = (r: AttemptResult) => r.kind === 'response' && r.status >= 200 && r.status < 300;
const isRetryable = (r: AttemptResult) =>
  r.kind !== 'response' || r.status === 429 || r.status >= 500;

function describe(r: AttemptResult): string {
  if (r.kind === 'timeout') return `timeout after ${ATTEMPT_TIMEOUT_MS}ms`;
  if (r.kind === 'network') return `network error: ${r.error}`;
  return `HTTP ${r.status}${r.snippet ? `: ${r.snippet}` : ''}`;
}

/** Reads at most SNIPPET_MAX chars of the response body; never the whole thing. */
async function readSnippet(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < SNIPPET_MAX) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, SNIPPET_MAX);
}

async function postOnce(url: string, body: string, idempotencyKey: string): Promise<AttemptResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ATTEMPT_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
        'x-idempotency-key': idempotencyKey,
      },
      body,
      // Never follow: a redirect would send the lead to a target the SSRF
      // guard never checked. A 3xx is reported as a permanent failure.
      redirect: 'manual',
      signal: controller.signal,
    });
    const snippet = await readSnippet(res);
    return { kind: 'response', status: res.status, snippet };
  } catch (err) {
    if (controller.signal.aborted) return { kind: 'timeout' };
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined;
    return { kind: 'network', error: (cause ?? (err instanceof Error ? err.message : String(err))).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

const event = (step: string, ok: boolean, detail: unknown, durationMs?: number): TraceEvent => ({
  step,
  at: new Date().toISOString(),
  ok,
  ...(durationMs !== undefined ? { durationMs } : {}),
  detail,
});

/** One atomic UPDATE: status, optional attempt increment, last response, trace append. */
async function persist(
  id: string,
  patch: { status: WebhookStatus; lastResponse?: string | null; incrementAttempts?: boolean; events: TraceEvent[] },
): Promise<Lead | undefined> {
  const [row] = await db
    .update(leads)
    .set({
      webhookStatus: patch.status,
      ...(patch.lastResponse !== undefined ? { webhookLastResponse: patch.lastResponse } : {}),
      ...(patch.incrementAttempts ? { webhookAttempts: sql`${leads.webhookAttempts} + 1` } : {}),
      trace: sql`${leads.trace} || ${JSON.stringify(patch.events)}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(leads.id, id))
    .returning();
  return row;
}

export async function getWebhookUrl(): Promise<string | null> {
  const [row] = await db.select().from(settings).where(eq(settings.id, 'singleton')).limit(1);
  return row?.outboundWebhookUrl ?? null;
}

export async function deliverWebhook(leadId: string): Promise<Lead | null> {
  try {
    const [lead] = await db.select().from(leads).where(eq(leads.id, leadId)).limit(1);
    if (!lead) return null;

    const url = await getWebhookUrl();
    if (!url) {
      return (
        (await persist(lead.id, {
          status: 'NOT_SENT',
          events: [event('webhook.skipped', true, { reason: 'no destination configured', lead_status: lead.status })],
        })) ?? lead
      );
    }

    // Re-check on EVERY send: stored config is user-derived and DNS can change after save.
    const safe = await assertSafeUrl(url);
    if (!safe.ok) {
      const why = `blocked by SSRF guard: ${safe.reason}${safe.detail ? ` (${safe.detail})` : ''}`;
      return (
        (await persist(lead.id, {
          status: 'FAILED',
          lastResponse: why,
          events: [event('webhook.blocked', false, { reason: safe.reason, detail: safe.detail })],
        })) ?? lead
      );
    }

    // Only the host goes in the trace: for Slack/Discord the URL is the credential.
    const host = safe.url.host;
    const payload = { ...toPublicLead(lead), source: lead.source, delivered_at: new Date().toISOString() };
    const body = formatForDestination(safe.url, payload);

    let current = await persist(lead.id, {
      status: 'PENDING',
      events: [event('webhook.start', true, { destination_host: host, max_attempts: MAX_ATTEMPTS })],
    });

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const started = Date.now();
      const result = await postOnce(safe.url.href, body, lead.id);
      const durationMs = Date.now() - started;
      const ok = isSuccess(result);
      const willRetry = !ok && isRetryable(result) && attempt < MAX_ATTEMPTS;
      const backoff = willRetry ? BACKOFF_MS[attempt - 1] + Math.floor(Math.random() * JITTER_MS) : 0;

      const outcome = ok
        ? 'sent'
        : willRetry
          ? 'retrying'
          : isRetryable(result)
            ? 'failed: attempts exhausted'
            : 'failed: permanent rejection, not retried';

      current = await persist(lead.id, {
        status: ok ? 'SENT' : willRetry ? 'PENDING' : 'FAILED',
        lastResponse: describe(result).slice(0, SNIPPET_MAX + 40),
        incrementAttempts: true,
        events: [
          event(
            'webhook.attempt',
            ok,
            {
              attempt,
              of: MAX_ATTEMPTS,
              destination_host: host,
              status_code: result.kind === 'response' ? result.status : null,
              outcome,
              ...(result.kind !== 'response' ? { error: describe(result) } : {}),
              ...(willRetry ? { next_retry_in_ms: backoff } : {}),
            },
            durationMs,
          ),
        ],
      });

      if (!willRetry) break;
      await sleep(backoff);
    }
    return current ?? lead;
  } catch (err) {
    console.error('deliverWebhook: unexpected error', err instanceof Error ? err.message : err);
    try {
      return (
        (await persist(leadId, {
          status: 'FAILED',
          lastResponse: 'internal error during delivery',
          events: [event('webhook.error', false, { error: err instanceof Error ? err.message.slice(0, 160) : 'unknown' })],
        })) ?? null
      );
    } catch {
      return null;
    }
  }
}

type WebhookPayload = ReturnType<typeof toPublicLead> & { source: string; delivered_at: string };

const DISCORD_MAX_CONTENT = 2000; // Discord rejects longer `content` with a 400

const isHost = (url: URL, domains: string[]) =>
  domains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`));

/**
 * Slack and Discord incoming webhooks need a message envelope to render;
 * every other destination receives the raw lead JSON unchanged.
 */
export function formatForDestination(url: URL, payload: WebhookPayload): string {
  const raw = JSON.stringify(payload, null, 2);
  const headline = `New lead ${payload.status} (${payload.source}): ${payload.routing_reason}`;

  if (isHost(url, ['hooks.slack.com'])) {
    return JSON.stringify({ text: `${headline}\n\`\`\`${raw}\`\`\`` });
  }
  if (isHost(url, ['discord.com', 'discordapp.com'])) {
    const fence = (body: string) => `${headline}\n\`\`\`json\n${body}\n\`\`\``;
    let content = fence(raw);
    if (content.length > DISCORD_MAX_CONTENT) {
      const note = `\n… truncated, lead_id ${payload.lead_id}`;
      const budget = DISCORD_MAX_CONTENT - fence('').length - note.length;
      content = fence(`${raw.slice(0, Math.max(0, budget))}${note}`);
    }
    return JSON.stringify({ content });
  }
  return JSON.stringify(payload);
}
