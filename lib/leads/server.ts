import { and, eq, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { leads, type LeadStatus, type TraceEvent } from '@/db/schema';
import type { Enrichment } from '@/lib/enrich';
import type { Extracted } from '@/lib/llm/schema';
import type { LeadDetail } from './types';

/** Server-only helpers for the /api/leads routes. */

export type LeadRow = typeof leads.$inferSelect;

export const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  Response.json(body, { status, headers });

const IdSchema = z.uuid({ error: 'lead id must be a UUID' });

/** Validates the [id] segment so a bad id is a 400, not a Postgres error. */
export async function parseLeadId(params: Promise<{ id: string }>): Promise<{ ok: true; id: string } | { ok: false; response: Response }> {
  const { id } = await params;
  const parsed = IdSchema.safeParse(id);
  return parsed.success
    ? { ok: true, id: parsed.data }
    : { ok: false, response: json({ error: 'lead id must be a UUID' }, 400) };
}

export function toLeadDetail(row: LeadRow): LeadDetail {
  return {
    id: row.id,
    externalId: row.externalId,
    source: row.source,
    rawText: row.rawText,
    status: row.status,
    routingReason: row.routingReason,
    // Written only by runPipeline / PATCH, both of which validate the shape.
    extracted: (row.extracted ?? null) as Extracted | null,
    enrichment: (row.enrichment ?? null) as Enrichment | null,
    trace: row.trace,
    webhookStatus: row.webhookStatus,
    webhookAttempts: row.webhookAttempts,
    webhookLastResponse: row.webhookLastResponse,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Atomic JSONB append, so concurrent writers never lose each other's events. */
export const appendTrace = (events: TraceEvent[]): SQL =>
  sql`${leads.trace} || ${JSON.stringify(events)}::jsonb`;

export const traceEvent = (step: string, detail: unknown, ok = true): TraceEvent => ({
  step,
  at: new Date().toISOString(),
  ok,
  detail,
});

/**
 * NEEDS_REVIEW -> `to`, in one conditional UPDATE. If the row is not in
 * NEEDS_REVIEW (or a concurrent reviewer got there first) nothing changes
 * and the caller gets the current status for a 409.
 */
export async function transitionFromReview(
  id: string,
  to: Extract<LeadStatus, 'APPROVED' | 'REJECTED'>,
  step: string,
): Promise<{ kind: 'ok'; lead: LeadRow } | { kind: 'not_found' } | { kind: 'conflict'; current: LeadStatus }> {
  const [updated] = await db
    .update(leads)
    .set({
      status: to,
      trace: appendTrace([traceEvent(step, { from: 'NEEDS_REVIEW', to, by: 'reviewer (no auth, per spec)' })]),
      updatedAt: new Date(),
    })
    .where(and(eq(leads.id, id), eq(leads.status, 'NEEDS_REVIEW')))
    .returning();
  if (updated) return { kind: 'ok', lead: updated };

  const [row] = await db.select({ status: leads.status }).from(leads).where(eq(leads.id, id)).limit(1);
  return row ? { kind: 'conflict', current: row.status } : { kind: 'not_found' };
}

export const conflictResponse = (action: 'approve' | 'reject' | 'edit', current: LeadStatus) =>
  json(
    {
      error: `cannot ${action} a lead in status ${current}; only NEEDS_REVIEW leads can be ${
        { approve: 'approved', reject: 'rejected', edit: 'edited' }[action]
      }`,
      status: current,
    },
    409,
  );

export const serverError = (where: string, err: unknown) => {
  console.error(`${where}:`, err instanceof Error ? err.message : err);
  return json({ error: 'internal error' }, 500);
};
