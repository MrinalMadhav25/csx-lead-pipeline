/**
 * Pure routing table test: no network, no DB, no LLM. Imports route.ts only.
 */
import type { Enrichment } from '../lib/enrich';
import type { Extracted } from '../lib/llm/schema';
import { AUTO_QUALIFY_MIN_CONFIDENCE, route, type RoutedStatus } from '../lib/pipeline/route';

const baseExtracted: Extracted = {
  contact_name: 'Rohan',
  email: 'rohan@acmelogistics.io',
  company_name: 'Acme Logistics',
  company_domain: 'acmelogistics.io',
  intent: 'SALES',
  urgency: 'HIGH',
  budget: '$8k',
  summary: 'Wants invoice automation.',
  confidence_score: 0.95,
  missing_fields: [],
};

const baseEnrichment: Enrichment = {
  domain_valid: true,
  domain_outcome: 'valid',
  domain_method: 'mx',
  is_free_email: false,
  website_live: true,
  website_offdomain_redirect: false,
  website_status_code: 200,
  website_title: 'Acme Logistics',
  enrichment_errors: [],
};

/** Free email, no company site: the "only the website could save it" baseline. */
const freeEmail: Partial<Enrichment> = { is_free_email: true, domain_outcome: 'valid', domain_valid: true };
const noWebsite: Partial<Enrichment> = {
  website_live: false,
  website_status_code: null,
  website_title: null,
};

type Case = {
  name: string;
  expect: RoutedStatus;
  extracted?: Partial<Extracted>;
  enrichment?: Partial<Enrichment>;
  degraded?: boolean;
  degradedReasons?: string[];
};

const cases: Case[] = [
  // Rule 1
  {
    name: 'degraded + UNKNOWN intent -> review, not reject',
    expect: 'NEEDS_REVIEW',
    degraded: true,
    degradedReasons: ['groq rate_limit', 'gemini timeout'],
    extracted: { intent: 'UNKNOWN', urgency: 'LOW', confidence_score: 0, contact_name: null, company_name: null, budget: null },
  },
  {
    name: 'degraded beats SPAM-looking fields (degraded checked first)',
    expect: 'NEEDS_REVIEW',
    degraded: true,
    extracted: { intent: 'UNKNOWN', confidence_score: 0, email: null },
    enrichment: { ...noWebsite, domain_outcome: 'skipped', domain_valid: false },
  },
  // Rule 2
  { name: 'SPAM with perfect enrichment -> rejected', expect: 'REJECTED', extracted: { intent: 'SPAM' } },
  {
    name: 'SPAM with lookup_failed -> still rejected',
    expect: 'REJECTED',
    extracted: { intent: 'SPAM' },
    enrichment: { domain_outcome: 'lookup_failed', domain_valid: false },
  },
  // Rule 3
  {
    name: 'gibberish UNKNOWN, no email -> rejected',
    expect: 'REJECTED',
    extracted: { intent: 'UNKNOWN', confidence_score: 0.1, email: null, company_domain: null },
    enrichment: { ...noWebsite, domain_outcome: 'skipped', domain_valid: false },
  },
  {
    name: 'UNKNOWN with verified business email -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { intent: 'UNKNOWN', confidence_score: 0.3 },
  },
  {
    name: 'UNKNOWN with free email -> rejected',
    expect: 'REJECTED',
    extracted: { intent: 'UNKNOWN', confidence_score: 0.3, email: 'x@gmail.com', company_domain: null },
    enrichment: { ...freeEmail, ...noWebsite },
  },
  // Rule 4
  {
    name: 'SALES with domain lookup_failed -> review (our failure)',
    expect: 'NEEDS_REVIEW',
    enrichment: { domain_outcome: 'lookup_failed', domain_valid: false },
  },
  // Rule 5
  { name: 'SUPPORT with perfect business email -> review', expect: 'NEEDS_REVIEW', extracted: { intent: 'SUPPORT' } },
  // Rule 6
  // MX requirement on the business-email branch (website ruled out so only the email can qualify).
  {
    name: "SALES, business email, domain_method 'mx' -> AUTO_QUALIFIED",
    expect: 'AUTO_QUALIFIED',
    enrichment: { ...noWebsite, domain_method: 'mx' },
  },
  {
    name: "SALES, business email, domain_method 'a' -> NEEDS_REVIEW",
    expect: 'NEEDS_REVIEW',
    enrichment: { ...noWebsite, domain_method: 'a' },
  },
  {
    name: 'FreightPulse shape: A-record email + off-domain parked website -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { email: 'neha@freightpulse.com', company_domain: 'freightpulse.com' },
    enrichment: { domain_method: 'a', website_live: false, website_status_code: 403, website_offdomain_redirect: true },
  },
  { name: 'SALES 0.95, business email verified -> auto', expect: 'AUTO_QUALIFIED', enrichment: noWebsite },
  {
    name: 'SALES, free email, live website, domain_outcome valid -> AUTO_QUALIFIED',
    expect: 'AUTO_QUALIFIED',
    extracted: { email: 'rohan.acme@gmail.com' },
    enrichment: freeEmail,
  },
  {
    name: 'SALES 0.95, free email, website live but OFF-DOMAIN -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { email: 'neha@gmail.com', company_domain: 'freightpulse.com' },
    enrichment: { ...freeEmail, website_offdomain_redirect: true, website_status_code: 200 },
  },
  {
    name: 'SALES 0.74, everything else perfect -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { confidence_score: 0.74 },
  },
  {
    name: `SALES exactly ${AUTO_QUALIFY_MIN_CONFIDENCE} -> auto (boundary)`,
    expect: 'AUTO_QUALIFIED',
    extracted: { confidence_score: AUTO_QUALIFY_MIN_CONFIDENCE },
  },
  {
    name: 'SALES 0.95, email null (website live) -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { email: null },
    enrichment: { domain_outcome: 'skipped', domain_valid: false },
  },
  {
    name: 'PARTNERSHIP 0.9, business email -> auto',
    expect: 'AUTO_QUALIFIED',
    extracted: { intent: 'PARTNERSHIP', confidence_score: 0.9 },
    enrichment: noWebsite,
  },
  // Rule 7
  {
    name: 'SALES, domain nxdomain, no website -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { company_domain: null },
    enrichment: { ...noWebsite, domain_outcome: 'nxdomain', domain_valid: false },
  },
  {
    name: 'SALES, invalid_domain is NOT infra failure -> falls to rule 7',
    expect: 'NEEDS_REVIEW',
    extracted: { company_domain: null },
    enrichment: { ...noWebsite, domain_outcome: 'invalid_domain', domain_valid: false },
  },
  // Website branch tightening: a provably dead mailbox is never vouched for.
  ...(['nxdomain', 'no_records', 'null_mx', 'invalid_domain'] as const).map(
    (outcome): Case => ({
      name: `SALES, ${outcome} email + live on-domain website -> review (dead mailbox)`,
      expect: 'NEEDS_REVIEW',
      enrichment: { domain_outcome: outcome, domain_valid: false },
    }),
  ),
  {
    name: 'KNOWN GAP (spec OR): cto.stripe@gmail.com naming live stripe.com -> auto',
    expect: 'AUTO_QUALIFIED',
    extracted: { email: 'cto.stripe@gmail.com', company_domain: 'stripe.com', company_name: 'Stripe' },
    enrichment: freeEmail,
  },
  {
    name: 'SALES, free email, website HTTP 503 -> review',
    expect: 'NEEDS_REVIEW',
    extracted: { email: 'a@yahoo.com' },
    enrichment: { ...freeEmail, website_live: false, website_status_code: 503 },
  },
];

let pass = 0;
for (const c of cases) {
  const result = route({
    extracted: { ...baseExtracted, ...c.extracted },
    enrichment: { ...baseEnrichment, ...c.enrichment },
    degraded: c.degraded ?? false,
    degradedReasons: c.degradedReasons,
  });
  const ok = result.status === c.expect;
  if (ok) pass += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${c.name}`);
  console.log(`      expected ${c.expect}, got ${result.status}`);
  console.log(`      ${result.routing_reason}`);
}
console.log(`\nRouting summary: ${pass}/${cases.length} passed${pass === cases.length ? ' - ALL PASS' : ' - FAILURES ABOVE'}`);
if (pass !== cases.length) process.exit(1);
