import { and, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import { leads } from '@/db/schema';
import { STATUS_FILTERS } from './types';

/**
 * The ONE definition of the dashboard filter, shared by GET /api/leads and
 * GET /api/leads/export so "Export CSV" always exports exactly the view on
 * screen.
 */

export const FilterQuery = z.object({
  status: z.enum(STATUS_FILTERS, { error: `status must be one of: ${STATUS_FILTERS.join(', ')}` }).default('all'),
  q: z.string().trim().max(200, { error: 'q must be at most 200 characters' }).default(''),
});

export type LeadFilter = z.infer<typeof FilterQuery>;

/** URLSearchParams -> plain object, so missing params hit the Zod defaults. */
export function paramsToObject(params: URLSearchParams, keys: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((k) => [k, params.get(k) ?? undefined]));
}

/** Escapes LIKE wildcards so a search for "50%" matches literally. */
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Search across raw_text, extracted email and extracted company_name. */
export function searchCondition(q: string): SQL | undefined {
  if (!q) return undefined;
  const pattern = `%${escapeLike(q)}%`;
  return or(
    ilike(leads.rawText, pattern),
    sql`${leads.extracted}->>'email' ILIKE ${pattern}`,
    sql`${leads.extracted}->>'company_name' ILIKE ${pattern}`,
  );
}

/** Search plus status: the rows of the current view. */
export function filterCondition({ status, q }: LeadFilter): SQL | undefined {
  const search = searchCondition(q);
  return status === 'all' ? search : and(search, eq(leads.status, status));
}
