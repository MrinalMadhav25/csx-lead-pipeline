import { and, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { leads } from '@/db/schema';
import { json, serverError } from '@/lib/leads/server';
import {
  DEGRADED_TRACE_STEP,
  STATUS_FILTERS,
  type LeadListItem,
  type LeadListResponse,
  type StatusCounts,
} from '@/lib/leads/types';

export const runtime = 'nodejs';

const Query = z.object({
  status: z.enum(STATUS_FILTERS, { error: `status must be one of: ${STATUS_FILTERS.join(', ')}` }).default('all'),
  q: z.string().trim().max(200, { error: 'q must be at most 200 characters' }).default(''),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** Escapes LIKE wildcards so a search for "50%" matches literally. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function GET(req: Request): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const parsed = Query.safeParse({
    status: params.get('status') ?? undefined,
    q: params.get('q') ?? undefined,
    limit: params.get('limit') ?? undefined,
    offset: params.get('offset') ?? undefined,
  });
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? 'invalid query', details: z.prettifyError(parsed.error) }, 400);
  }
  const { status, q, limit, offset } = parsed.data;

  try {
    // The search applies to both the rows and the tab counts; the status
    // filter applies only to the rows.
    let search: SQL | undefined;
    if (q) {
      const pattern = `%${escapeLike(q)}%`;
      search = or(
        ilike(leads.rawText, pattern),
        sql`${leads.extracted}->>'email' ILIKE ${pattern}`,
        sql`${leads.extracted}->>'company_name' ILIKE ${pattern}`,
      );
    }
    const where = status === 'all' ? search : and(search, eq(leads.status, status));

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
        .where(where)
        .orderBy(desc(leads.createdAt))
        .limit(limit)
        .offset(offset),
      // One grouped query for every tab count.
      db
        .select({ status: leads.status, n: sql<number>`count(*)::int` })
        .from(leads)
        .where(search)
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
