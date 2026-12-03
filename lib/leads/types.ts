import type { LeadStatus, TraceEvent, WebhookStatus } from '@/db/schema';
import type { Enrichment } from '@/lib/enrich';
import type { Extracted } from '@/lib/llm/schema';

/**
 * Wire types shared by the /api/leads routes and the dashboard. Type-only
 * imports, so client components can use this file without pulling in the
 * database driver.
 */

export type { LeadStatus, TraceEvent, WebhookStatus };

export const STATUS_FILTERS = ['all', 'AUTO_QUALIFIED', 'NEEDS_REVIEW', 'APPROVED', 'REJECTED'] as const;
export type StatusFilter = (typeof STATUS_FILTERS)[number];

export type StatusCounts = Record<StatusFilter, number>;

/** The trace step extract() records when every LLM attempt failed. */
export const DEGRADED_TRACE_STEP = 'fallback.regex';

export type LeadListItem = {
  id: string;
  createdAt: string;
  source: string;
  status: LeadStatus;
  companyName: string | null;
  email: string | null;
  intent: string | null;
  confidence: number | null;
  degraded: boolean;
  webhookStatus: WebhookStatus;
};

export type LeadListResponse = {
  leads: LeadListItem[];
  total: number;
  counts: StatusCounts;
};

export type LeadDetail = {
  id: string;
  externalId: string | null;
  source: string;
  rawText: string;
  status: LeadStatus;
  routingReason: string;
  extracted: Extracted | null;
  enrichment: Enrichment | null;
  trace: TraceEvent[];
  webhookStatus: WebhookStatus;
  webhookAttempts: number;
  webhookLastResponse: string | null;
  createdAt: string;
  updatedAt: string;
};

export type IngestResponse = {
  lead_id: string;
  status: LeadStatus;
  extracted: Extracted | null;
  enrichment: Enrichment | null;
  routing_reason: string;
  review: { action: 'approved' | 'rejected'; at: string } | null;
  duplicate?: true;
};

export type ApiError = { error: string; details?: string };

/**
 * Single source of truth for "may this webhook be retried manually", used by
 * the retry API (409 otherwise) and by the panel to decide whether to render
 * the button. Only deliverable statuses, and only when not already SENT or
 * in flight.
 */
export function canRetryWebhook(status: LeadStatus, webhookStatus: WebhookStatus): boolean {
  return (status === 'AUTO_QUALIFIED' || status === 'APPROVED') && (webhookStatus === 'FAILED' || webhookStatus === 'NOT_SENT');
}

/** Fields a reviewer may edit. Order drives the edit form. */
export const EDITABLE_FIELDS = [
  'contact_name',
  'email',
  'company_name',
  'company_domain',
  'intent',
  'urgency',
  'budget',
] as const;
export type EditableField = (typeof EDITABLE_FIELDS)[number];
