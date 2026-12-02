import { finalizeExtraction } from './normalize';
import type { Extracted } from './schema';

/** Pragmatic email matcher: good enough to rescue a lead, not RFC 5322. */
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+/i;

/**
 * Last-resort extraction when every LLM attempt failed. Pure, no I/O.
 * Pulls the first email, lets finalizeExtraction derive company_domain from
 * it (skipping free providers), and leaves everything else null.
 * confidence_score is 0 so routing can never auto-qualify a degraded lead.
 */
export function regexExtract(rawText: string): Extracted {
  const email = rawText.match(EMAIL_RE)?.[0] ?? null;
  const summary = rawText.replace(/\s+/g, ' ').trim().slice(0, 300);

  return finalizeExtraction(
    {
      contact_name: null,
      email,
      company_name: null,
      company_domain: null,
      intent: 'UNKNOWN',
      urgency: 'LOW',
      budget: null,
      summary,
      confidence_score: 0,
    },
    rawText,
  ).extracted;
}
