import type { leads, TraceEvent } from '@/db/schema';

type LeadRow = typeof leads.$inferSelect;

export type ReviewInfo = { action: 'approved' | 'rejected'; at: string } | null;

/**
 * The human decision, if any. Derived from the review.approved /
 * review.rejected trace event written by the approve and reject routes, so
 * the trace stays the single record of what happened (no extra column to
 * keep in sync). routing_reason is deliberately left untouched: it is the
 * router's verdict and accurate history.
 */
export function reviewFromTrace(trace: TraceEvent[]): ReviewInfo {
  for (let i = trace.length - 1; i >= 0; i--) {
    const e = trace[i];
    if (e.step === 'review.approved') return { action: 'approved', at: e.at };
    if (e.step === 'review.rejected') return { action: 'rejected', at: e.at };
  }
  return null;
}

/**
 * The public lead shape: what POST /api/ingest returns and what the
 * outbound webhook delivers. One function, so the two can never drift.
 */
export function toPublicLead(lead: LeadRow) {
  return {
    lead_id: lead.id,
    status: lead.status,
    extracted: lead.extracted,
    enrichment: lead.enrichment,
    routing_reason: lead.routingReason,
    review: reviewFromTrace(lead.trace),
  };
}

export type PublicLead = ReturnType<typeof toPublicLead>;
