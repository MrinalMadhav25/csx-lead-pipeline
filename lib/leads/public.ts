import type { leads } from '@/db/schema';

type LeadRow = typeof leads.$inferSelect;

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
  };
}

export type PublicLead = ReturnType<typeof toPublicLead>;
