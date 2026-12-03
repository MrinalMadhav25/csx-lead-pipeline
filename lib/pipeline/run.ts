import { eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { leads, type TraceEvent } from '@/db/schema';
import { enrich, type Enrichment } from '@/lib/enrich';
import { extract } from '@/lib/llm/extract';
import type { Extracted } from '@/lib/llm/schema';
import { deliverWebhook } from '@/lib/webhook/deliver';
import { dedupeHash } from './dedupe';
import { route, type RoutedStatus } from './route';

/**
 * THE pipeline. All three ingestion paths (web form, CSV, POST /api/ingest)
 * call runPipeline; no pipeline logic lives anywhere else.
 *
 *   hash -> dedupe check -> extract -> enrich -> route -> insert -> webhook
 *
 * Never throws. The one case it cannot handle is the database itself being
 * unreachable: then nothing can be persisted and it returns ok: false so the
 * caller can answer 503 instead of pretending the lead was stored.
 */

export type Lead = typeof leads.$inferSelect;

export type PipelineInput = { source: string; rawText: string; externalId?: string | null };

export type PipelineResult =
  | { ok: true; lead: Lead; duplicate: boolean }
  | { ok: false; error: string };

/** Duplicate events appended to a lead's trace are capped so repeat spam cannot grow a row forever. */
const MAX_TRACE_EVENTS = 200;

const now = () => new Date().toISOString();
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

async function findByHash(hash: string): Promise<Lead | undefined> {
  const [row] = await db.select().from(leads).where(eq(leads.dedupeHash, hash)).limit(1);
  return row;
}

/** Appends a pipeline.duplicate event to the existing lead. Best effort. */
async function recordDuplicate(existing: Lead, source: string, via: 'precheck' | 'insert_race'): Promise<Lead> {
  const event: TraceEvent = {
    step: 'pipeline.duplicate',
    at: now(),
    ok: true,
    detail: {
      source,
      via,
      note: 'matched an existing lead by dedupe hash; no extraction, enrichment or webhook was run',
    },
  };
  try {
    const [updated] = await db
      .update(leads)
      .set({
        trace: sql`CASE WHEN jsonb_array_length(${leads.trace}) < ${MAX_TRACE_EVENTS}
                   THEN ${leads.trace} || ${JSON.stringify([event])}::jsonb
                   ELSE ${leads.trace} END`,
      })
      .where(eq(leads.id, existing.id))
      .returning();
    return updated ?? existing;
  } catch {
    return existing;
  }
}

/** "groq rate_limit", "gemini timeout", ... from the extraction trace. */
function degradedReasonsFrom(trace: TraceEvent[]): string[] {
  return trace
    .filter((e) => e.step.startsWith('llm.') && !e.ok)
    .map((e) => {
      const name = e.step.slice('llm.'.length).replace('_', ' ');
      const d = e.detail;
      const reason =
        typeof d === 'object' && d !== null && 'reason' in d && typeof d.reason === 'string' ? d.reason : 'failed';
      return `${name} ${reason}`;
    });
}

export async function runPipeline({ source, rawText, externalId = null }: PipelineInput): Promise<PipelineResult> {
  const started = Date.now();
  const trace: TraceEvent[] = [];
  const hash = dedupeHash({ rawText, externalId });

  trace.push({
    step: 'pipeline.start',
    at: now(),
    ok: true,
    detail: { source, externalId, rawLength: rawText.length, dedupeHash: hash.slice(0, 16) },
  });

  // 1-2. Dedupe BEFORE extraction: the cheapest rate-limit protection there
  // is, and a repeat submission can never re-fire the outbound webhook.
  try {
    const existing = await findByHash(hash);
    if (existing) {
      return { ok: true, lead: await recordDuplicate(existing, source, 'precheck'), duplicate: true };
    }
  } catch (err) {
    return { ok: false, error: `database unavailable: ${errText(err)}` };
  }

  // 3-4. Extract, enrich, route. Each step is itself non-throwing; the catch
  // is a last line of defence so the lead is still stored for review.
  let extracted: Extracted | null = null;
  let enrichment: Enrichment | null = null;
  let status: RoutedStatus = 'NEEDS_REVIEW';
  let routingReason = '';
  let stage = 'extract';
  try {
    const ex = await extract({ rawText, source });
    trace.push(...ex.trace);
    extracted = ex.extracted;

    stage = 'enrich';
    const { trace: enrichTrace, ...enrichmentData } = await enrich({
      email: ex.extracted.email,
      companyDomain: ex.extracted.company_domain,
    });
    trace.push(...enrichTrace);
    enrichment = enrichmentData;

    stage = 'route';
    const routed = route({
      extracted,
      enrichment,
      degraded: ex.degraded,
      degradedReasons: degradedReasonsFrom(ex.trace),
    });
    status = routed.status;
    routingReason = routed.routing_reason;
  } catch (err) {
    status = 'NEEDS_REVIEW';
    routingReason = `NEEDS_REVIEW: unexpected pipeline error during ${stage} (${errText(err)}); lead kept for manual review`;
    trace.push({ step: 'pipeline.error', at: now(), ok: false, detail: { stage, error: errText(err) } });
  }

  // 5. Routing decision closes the chronological trace.
  trace.push({
    step: 'pipeline.routed',
    at: now(),
    ok: true,
    durationMs: Date.now() - started,
    detail: { status, routing_reason: routingReason },
  });

  // 6-7. Single INSERT. The unique index on dedupe_hash is the real
  // guarantee: if an identical request raced us past the pre-check, the
  // insert is a no-op and we return the row that won.
  let lead: Lead;
  try {
    const [inserted] = await db
      .insert(leads)
      .values({
        externalId,
        source,
        rawText,
        dedupeHash: hash,
        status,
        routingReason,
        extracted,
        enrichment,
        trace,
      })
      .onConflictDoNothing({ target: leads.dedupeHash })
      .returning();

    if (!inserted) {
      const winner = await findByHash(hash);
      if (!winner) return { ok: false, error: 'insert conflicted but the existing lead could not be read' };
      return { ok: true, lead: await recordDuplicate(winner, source, 'insert_race'), duplicate: true };
    }
    lead = inserted;
  } catch (err) {
    return { ok: false, error: `database unavailable: ${errText(err)}` };
  }

  // 8. Outbound webhook. Never fired for duplicates: those returned above.
  // deliverWebhook never throws; the catch is belt and braces so a delivery
  // problem can never fail ingestion of an already-stored lead.
  if (lead.status === 'AUTO_QUALIFIED') {
    try {
      lead = (await deliverWebhook(lead.id)) ?? lead;
    } catch (err) {
      console.error('deliverWebhook failed', errText(err));
    }
  }

  return { ok: true, lead, duplicate: false };
}
