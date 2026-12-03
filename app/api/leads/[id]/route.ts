import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { leads } from '@/db/schema';
import {
  appendTrace,
  conflictResponse,
  json,
  parseLeadId,
  serverError,
  toLeadDetail,
  traceEvent,
} from '@/lib/leads/server';
import type { EditableField } from '@/lib/leads/types';
import { normalizeDomain } from '@/lib/llm/normalize';
import { ExtractedSchema, INTENTS, NULLABLE_FIELDS, URGENCIES, type Extracted } from '@/lib/llm/schema';

export const runtime = 'nodejs';

type Ctx = { params: Promise<{ id: string }> };

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const id = await parseLeadId(ctx.params);
  if (!id.ok) return id.response;
  try {
    const [row] = await db.select().from(leads).where(eq(leads.id, id.id)).limit(1);
    return row ? json({ lead: toLeadDetail(row) }) : json({ error: 'lead not found' }, 404);
  } catch (err) {
    return serverError('GET /api/leads/[id]', err);
  }
}

// ------------------------------------------------------------------ PATCH

/** "" from a cleared input means null; anything else is trimmed text. */
const text = (field: string, max: number) =>
  z
    .string({ error: `${field} must be a string or null` })
    .trim()
    .max(max, { error: `${field} must be at most ${max} characters` })
    .transform((s) => (s === '' ? null : s))
    .nullable()
    .optional();

const Patch = z
  .strictObject(
    {
      contact_name: text('contact_name', 200),
      email: z
        .string({ error: 'email must be a string or null' })
        .trim()
        .toLowerCase()
        .transform((s) => (s === '' ? null : s))
        .pipe(z.email({ error: 'email must be a valid email address' }).nullable())
        .nullable()
        .optional(),
      company_name: text('company_name', 200),
      company_domain: z
        .string({ error: 'company_domain must be a string or null' })
        .transform((s, ctx) => {
          if (s.trim() === '') return null;
          const d = normalizeDomain(s);
          if (!d) {
            ctx.issues.push({ code: 'custom', message: 'company_domain must be a domain like acme.com', input: s });
            return z.NEVER;
          }
          return d;
        })
        .nullable()
        .optional(),
      intent: z.enum(INTENTS, { error: `intent must be one of: ${INTENTS.join(', ')}` }).optional(),
      urgency: z.enum(URGENCIES, { error: `urgency must be one of: ${URGENCIES.join(', ')}` }).optional(),
      budget: text('budget', 100),
    },
    { error: (iss) => (iss.code === 'unrecognized_keys' ? `only these fields can be edited: contact_name, email, company_name, company_domain, intent, urgency, budget` : 'request body must be a JSON object') },
  )
  .refine((o) => Object.keys(o).length > 0, { error: 'provide at least one field to edit' });

/** Baseline for a lead whose extraction never produced anything. */
const EMPTY_EXTRACTED: Extracted = {
  contact_name: null,
  email: null,
  company_name: null,
  company_domain: null,
  intent: 'UNKNOWN',
  urgency: 'LOW',
  budget: null,
  summary: '',
  confidence_score: 0,
  missing_fields: [...NULLABLE_FIELDS],
};

export async function PATCH(req: Request, ctx: Ctx): Promise<Response> {
  const id = await parseLeadId(ctx.params);
  if (!id.ok) return id.response;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: 'request body is not valid JSON' }, 400);
  }
  const parsed = Patch.safeParse(body);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? 'invalid patch', details: z.prettifyError(parsed.error) }, 400);
  }

  try {
    const [lead] = await db.select().from(leads).where(eq(leads.id, id.id)).limit(1);
    if (!lead) return json({ error: 'lead not found' }, 404);
    if (lead.status !== 'NEEDS_REVIEW') return conflictResponse('edit', lead.status);

    const before = (lead.extracted ?? EMPTY_EXTRACTED) as Extracted;
    const next: Extracted = { ...before };
    const changes: { field: EditableField; before: string | null; after: string | null }[] = [];

    for (const [key, value] of Object.entries(parsed.data) as [EditableField, string | null | undefined][]) {
      if (value === undefined || before[key] === value) continue;
      changes.push({ field: key, before: before[key], after: value });
      Object.assign(next, { [key]: value });
    }

    if (changes.length === 0) return json({ lead: toLeadDetail(lead), changed: [] });

    next.missing_fields = NULLABLE_FIELDS.filter((f) => next[f] === null);
    const valid = ExtractedSchema.safeParse(next);
    if (!valid.success) return json({ error: 'edit would produce an invalid lead', details: z.prettifyError(valid.error) }, 400);

    // Optimistic concurrency: only apply if nobody changed the lead since we
    // read it. Postgres keeps microseconds but a JS Date keeps milliseconds,
    // so compare at millisecond precision or rows written by now() never match.
    const [updated] = await db
      .update(leads)
      .set({
        extracted: valid.data,
        trace: appendTrace([
          traceEvent('review.edited', {
            changes,
            missing_fields_after: valid.data.missing_fields,
            note: 'routing was not re-run; enrichment still reflects the original extraction',
          }),
        ]),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(leads.id, lead.id),
          eq(leads.status, 'NEEDS_REVIEW'),
          sql`date_trunc('milliseconds', ${leads.updatedAt}) = ${lead.updatedAt.toISOString()}::timestamptz`,
        ),
      )
      .returning();

    if (!updated) return json({ error: 'lead was changed by someone else; reload and try again' }, 409);
    return json({ lead: toLeadDetail(updated), changed: changes.map((c) => c.field) });
  } catch (err) {
    return serverError('PATCH /api/leads/[id]', err);
  }
}
