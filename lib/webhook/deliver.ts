import { eq, sql } from 'drizzle-orm';
import { db } from '@/db';
import { leads, type TraceEvent } from '@/db/schema';

type Lead = typeof leads.$inferSelect;

/**
 * Outbound webhook delivery. STUB until Block 8: records a webhook.skipped
 * trace event and sends nothing. The call site in run.ts already exists so
 * delivery is not retrofitted later.
 *
 * Block 8: the settings URL is user-supplied and MUST pass assertSafeUrl.
 */
export async function deliverWebhook(lead: Lead): Promise<Lead> {
  const event: TraceEvent = {
    step: 'webhook.skipped',
    at: new Date().toISOString(),
    ok: true,
    detail: { reason: 'outbound webhook delivery not implemented yet (stub)', status: lead.status },
  };

  // Append atomically in SQL so a concurrent writer's events are not lost.
  const [updated] = await db
    .update(leads)
    .set({
      trace: sql`${leads.trace} || ${JSON.stringify([event])}::jsonb`,
      updatedAt: new Date(),
    })
    .where(eq(leads.id, lead.id))
    .returning();

  return updated ?? lead;
}
