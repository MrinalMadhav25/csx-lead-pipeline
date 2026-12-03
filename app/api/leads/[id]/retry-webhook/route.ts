import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import { db } from '@/db';
import { leads } from '@/db/schema';
import { json, parseLeadId, serverError, toLeadDetail } from '@/lib/leads/server';
import { canRetryWebhook } from '@/lib/leads/types';
import { deliverWebhook } from '@/lib/webhook/deliver';

export const runtime = 'nodejs';
// Delivery runs inline: up to 3 attempts, ~21s worst case.
export const maxDuration = 60;

/**
 * A delivery cut off mid-flight (e.g. the function hit its time limit) can
 * leave webhook_status stuck at PENDING. After this long it is treated as
 * abandoned and may be retried, so a lead can never be locked out forever.
 */
const STALE_PENDING_MS = 2 * 60_000;

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await parseLeadId(ctx.params);
  if (!id.ok) return id.response;

  try {
    // Atomic claim: flip to PENDING only if a retry is allowed right now, so
    // two concurrent clicks cannot both send.
    const [claimed] = await db
      .update(leads)
      .set({ webhookStatus: 'PENDING', updatedAt: new Date() })
      .where(
        and(
          eq(leads.id, id.id),
          inArray(leads.status, ['AUTO_QUALIFIED', 'APPROVED']),
          or(
            inArray(leads.webhookStatus, ['FAILED', 'NOT_SENT']),
            and(
              eq(leads.webhookStatus, 'PENDING'),
              lt(leads.updatedAt, sql`now() - ${`${STALE_PENDING_MS} milliseconds`}::interval`),
            ),
          ),
        ),
      )
      .returning({ id: leads.id });

    if (!claimed) {
      const [row] = await db
        .select({ status: leads.status, webhookStatus: leads.webhookStatus })
        .from(leads)
        .where(eq(leads.id, id.id))
        .limit(1);
      if (!row) return json({ error: 'lead not found' }, 404);
      const why =
        row.status !== 'AUTO_QUALIFIED' && row.status !== 'APPROVED'
          ? `lead is ${row.status}; only AUTO_QUALIFIED or APPROVED leads are delivered`
          : row.webhookStatus === 'SENT'
            ? 'webhook was already delivered successfully'
            : canRetryWebhook(row.status, row.webhookStatus)
              ? 'retry could not be claimed; try again'
              : 'a delivery is already in progress';
      return json({ error: `cannot retry webhook: ${why}`, status: row.status, webhook_status: row.webhookStatus }, 409);
    }

    const lead = await deliverWebhook(claimed.id);
    if (!lead) return json({ error: 'lead not found' }, 404);
    return json({ lead: toLeadDetail(lead) });
  } catch (err) {
    return serverError('POST /api/leads/[id]/retry-webhook', err);
  }
}
