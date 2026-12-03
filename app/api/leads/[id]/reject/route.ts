import { conflictResponse, json, parseLeadId, serverError, toLeadDetail, transitionFromReview } from '@/lib/leads/server';

export const runtime = 'nodejs';

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const id = await parseLeadId(ctx.params);
  if (!id.ok) return id.response;
  try {
    const result = await transitionFromReview(id.id, 'REJECTED', 'review.rejected');
    if (result.kind === 'not_found') return json({ error: 'lead not found' }, 404);
    if (result.kind === 'conflict') return conflictResponse('reject', result.current);
    return json({ lead: toLeadDetail(result.lead) });
  } catch (err) {
    return serverError('POST /api/leads/[id]/reject', err);
  }
}
