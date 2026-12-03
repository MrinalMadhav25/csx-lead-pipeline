import { desc, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { leads } from '@/db/schema';
import { filterCondition, FilterQuery, paramsToObject, searchCondition } from '@/lib/leads/filters';
import { json, serverError } from '@/lib/leads/server';
import { DEGRADED_TRACE_STEP, type LeadListItem, type LeadListResponse, type StatusCounts } from '@/lib/leads/types';

export const runtime = 'nodejs';

const Query = FilterQuery.extend({
  limit: z.coerce
    .number({ error: 'limit must be a number' })
    .int({ error: 'limit must be an integer' })
    .min(1, { error: 'limit must be between 1 and 200' })
    .max(200, { error: 'limit must be between 1 and 200' })
    .default(50),
  offset: z.coerce
    .number({ error: 'offset must be a number' })
    .int({ error: 'offset must be an integer' })
    .min(0, { error: 'offset must be 0 or more' })
    .max(100_000, { error: 'offset must be at most 100000' })
    .default(0),
});

export async function GET(req: Request): Promise<Response> {
  const parsed = Query.safeParse(paramsToObject(new URL(req.url).searchParams, ['status', 'q', 'limit', 'offset']));
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? 'invalid query', details: z.prettifyError(parsed.error) }, 400);
  }
  const { status, q, limit, offset } = parsed.data;

  try {
    // The search applies to both the rows and the tab counts; the status
    // filter applies only to the rows.
    const [rows, grouped] = await Promise.all([
      db
        .select({
          id: leads.id,
          createdAt: leads.createdAt,
          source: leads.source,
          status: leads.status,
          companyName: sql<string | null>`${leads.extracted}->>'company_name'`,
          email: sql<string | null>`${leads.extracted}->>'email'`,
          intent: sql<string | null>`${leads.extracted}->>'intent'`,
          confidence: sql<number | null>`(${leads.extracted}->>'confidence_score')::float8`,
          degraded: sql<boolean>`exists (select 1 from jsonb_array_elements(${leads.trace}) as e where e->>'step' = ${DEGRADED_TRACE_STEP})`,
          webhookStatus: leads.webhookStatus,
        })
        .from(leads)
        .where(filterCondition({ status, q }))
        .orderBy(desc(leads.createdAt))
        .limit(limit)
        .offset(offset),
      // One grouped query for every tab count.
      db
        .select({ status: leads.status, n: sql<number>`count(*)::int` })
        .from(leads)
        .where(searchCondition(q))
        .groupBy(leads.status),
    ]);

    const counts: StatusCounts = { all: 0, AUTO_QUALIFIED: 0, NEEDS_REVIEW: 0, APPROVED: 0, REJECTED: 0 };
    for (const g of grouped) {
      const n = Number(g.n);
      counts.all += n;
      if (g.status in counts) counts[g.status] += n;
    }

    const items: LeadListItem[] = rows.map((r) => ({
      ...r,
      createdAt: r.createdAt.toISOString(),
      confidence: r.confidence === null ? null : Number(r.confidence),
      degraded: Boolean(r.degraded),
    }));

    const body: LeadListResponse = { leads: items, total: counts[status], counts };
    return json(body);
  } catch (err) {
    return serverError('GET /api/leads', err);
  }
}
