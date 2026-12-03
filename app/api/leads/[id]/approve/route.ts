import { conflictResponse, json, parseLeadId, serverError, toLeadDetail, transitionFromReview } from '@/lib/leads/server';
import { deliverWebhook } from '@/lib/webhook/deliver';

export const runtime = 'nodejs';
// Webhook delivery runs inline: up to 3 attempts, ~21s worst case.
export const maxDuration = 60;

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await parseLeadId(ctx.params);
  if (!id.ok) return id.response;
  try {
    const result = await transitionFromReview(id.id, 'APPROVED', 'review.approved');
    if (result.kind === 'not_found') return json({ error: 'lead not found' }, 404);
    if (result.kind === 'conflict') return conflictResponse('approve', result.current);

    // The status change is already committed; a delivery problem must not undo it.
    let lead = result.lead;
    try {
      lead = (await deliverWebhook(lead.id)) ?? lead;
    } catch (err) {
      console.error('approve: deliverWebhook failed', err instanceof Error ? err.message : err);
    }
    return json({ lead: toLeadDetail(lead) });
  } catch (err) {
    return serverError('POST /api/leads/[id]/approve', err);
  }
}
