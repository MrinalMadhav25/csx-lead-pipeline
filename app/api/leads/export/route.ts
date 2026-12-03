import { desc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import { leads } from '@/db/schema';
import type { Enrichment } from '@/lib/enrich';
import { csvRow, type CsvValue } from '@/lib/leads/csv';
import { filterCondition, FilterQuery, paramsToObject } from '@/lib/leads/filters';
import { json, serverError } from '@/lib/leads/server';
import type { Extracted } from '@/lib/llm/schema';

export const runtime = 'nodejs';

/** Generous for a demo dashboard; keeps one export inside a single function's memory and time. */
const MAX_EXPORT_ROWS = 5_000;

const COLUMNS = [
  'created_at',
  'source',
  'status',
  'contact_name',
  'email',
  'company_name',
  'company_domain',
  'intent',
  'urgency',
  'budget',
  'confidence_score',
  'missing_fields',
  'domain_valid',
  'domain_method',
  'is_free_email',
  'website_live',
  'website_status_code',
  'website_offdomain_redirect',
  'enrichment_errors',
  'routing_reason',
  'webhook_status',
  'webhook_attempts',
  'raw_text',
] as const;

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);

export async function GET(req: Request): Promise<Response> {
  const parsed = FilterQuery.safeParse(paramsToObject(new URL(req.url).searchParams, ['status', 'q']));
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? 'invalid query', details: z.prettifyError(parsed.error) }, 400);
  }
  const filter = parsed.data;

  try {
    const rows = await db
      .select()
      .from(leads)
      .where(filterCondition(filter))
      .orderBy(desc(leads.createdAt))
      .limit(MAX_EXPORT_ROWS);

    const lines = [COLUMNS.join(',')];
    for (const r of rows) {
      // Written only by runPipeline / PATCH, both of which validate the shape.
      const x = (r.extracted ?? null) as Extracted | null;
      const en = (r.enrichment ?? null) as Partial<Enrichment> | null;
      const record: Record<(typeof COLUMNS)[number], CsvValue> = {
        created_at: r.createdAt.toISOString(),
        source: r.source,
        status: r.status,
        contact_name: x?.contact_name,
        email: x?.email,
        company_name: x?.company_name,
        company_domain: x?.company_domain,
        intent: x?.intent,
        urgency: x?.urgency,
        budget: x?.budget,
        confidence_score: x?.confidence_score,
        missing_fields: x?.missing_fields.join('; '),
        domain_valid: en?.domain_valid,
        domain_method: en?.domain_method,
        is_free_email: en?.is_free_email,
        website_live: en?.website_live,
        website_status_code: en?.website_status_code,
        website_offdomain_redirect: en?.website_offdomain_redirect,
        enrichment_errors: en?.enrichment_errors?.join(' | '),
        routing_reason: r.routingReason,
        webhook_status: r.webhookStatus,
        webhook_attempts: r.webhookAttempts,
        raw_text: r.rawText,
      };
      lines.push(csvRow(COLUMNS.map((c) => record[c])));
    }

    const date = new Date().toISOString().slice(0, 10);
    const parts = ['leads', filter.status === 'all' ? 'all' : filter.status.toLowerCase().replace('_', '-')];
    if (filter.q) parts.push(`search-${slug(filter.q)}`);
    const filename = `${[...parts, date].join('_')}.csv`;

    // BOM so Excel opens the file as UTF-8; CRLF line endings per RFC 4180.
    return new Response(`﻿${lines.join('\r\n')}\r\n`, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
        ...(rows.length === MAX_EXPORT_ROWS ? { 'x-export-truncated': String(MAX_EXPORT_ROWS) } : {}),
      },
    });
  } catch (err) {
    return serverError('GET /api/leads/export', err);
  }
}
