import {
  pgTable, uuid, text, jsonb, timestamp, integer, index, uniqueIndex,
} from 'drizzle-orm/pg-core';

export type LeadStatus =
  | 'AUTO_QUALIFIED'
  | 'NEEDS_REVIEW'
  | 'REJECTED'
  | 'APPROVED';

export type WebhookStatus = 'NOT_SENT' | 'PENDING' | 'SENT' | 'FAILED';

export type TraceEvent = {
  step: string;
  at: string;
  ok: boolean;
  detail?: unknown;
  durationMs?: number;
};

export const leads = pgTable(
  'leads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    externalId: text('external_id'),
    source: text('source').notNull(),
    rawText: text('raw_text').notNull(),
    dedupeHash: text('dedupe_hash').notNull(),

    status: text('status').$type<LeadStatus>().notNull(),
    routingReason: text('routing_reason').notNull().default(''),

    extracted: jsonb('extracted'),
    enrichment: jsonb('enrichment'),
    trace: jsonb('trace').$type<TraceEvent[]>().notNull().default([]),

    webhookStatus: text('webhook_status')
      .$type<WebhookStatus>()
      .notNull()
      .default('NOT_SENT'),
    webhookAttempts: integer('webhook_attempts').notNull().default(0),
    webhookLastResponse: text('webhook_last_response'),

    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    uniqueIndex('leads_dedupe_hash_idx').on(t.dedupeHash),
    index('leads_status_idx').on(t.status),
    index('leads_created_at_idx').on(t.createdAt),
  ],
);

export const settings = pgTable('settings', {
  id: text('id').primaryKey().default('singleton'),
  outboundWebhookUrl: text('outbound_webhook_url'),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});