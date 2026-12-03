import type { TraceEvent } from '@/db/schema';
import { DEFAULT_TTL_MS, TtlCache } from './cache';
import { verifyEmailDomain, type DnsOutcome, type EmailDomainCheck } from './dns';
import { checkWebsite, type WebsiteCheck } from './website';

/**
 * Enrichment works on two different domains and never swaps them:
 *   email domain   -> domain_valid, is_free_email
 *   company_domain -> website_live, website_status_code, website_title
 * Never throws.
 */

/**
 * Why domain_valid alone is not enough: nxdomain is a fact about the LEAD
 * (evidence against it); lookup_failed is a fact about OUR infrastructure
 * and must not penalise the sender. Same reasoning as extract()'s
 * `degraded` flag: both route to NEEDS_REVIEW, never to REJECTED.
 */
export type DomainOutcome = DnsOutcome | 'skipped';

export type Enrichment = {
  domain_valid: boolean;
  domain_outcome: DomainOutcome;
  /** How domain_valid was established: a real MX record, or the RFC 5321 A/AAAA fallback. */
  domain_method: 'mx' | 'a' | null;
  is_free_email: boolean;
  website_live: boolean;
  /** Final URL left the company's registrable domain (e.g. parked domain). */
  website_offdomain_redirect: boolean;
  website_status_code: number | null;
  website_title: string | null;
  enrichment_errors: string[];
};

export type EnrichResult = Enrichment & { trace: TraceEvent[] };

export type EnrichInput = { email: string | null; companyDomain: string | null };

const TRANSIENT_TTL_MS = 30_000;

const dnsCache = new TtlCache<EmailDomainCheck>();
const websiteCache = new TtlCache<WebsiteCheck>();

/** For tests. */
export function clearEnrichmentCache(): void {
  dnsCache.clear();
  websiteCache.clear();
}

function emailDomainOf(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return null;
  return email.slice(at + 1).trim().toLowerCase();
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 160);

export async function enrich({ email, companyDomain }: EnrichInput): Promise<EnrichResult> {
  const out: EnrichResult = {
    domain_valid: false,
    domain_outcome: 'skipped',
    domain_method: null,
    is_free_email: false,
    website_live: false,
    website_offdomain_redirect: false,
    website_status_code: null,
    website_title: null,
    enrichment_errors: [],
    trace: [],
  };
  const record = (step: string, ok: boolean, durationMs: number, detail: unknown) =>
    out.trace.push({ step, at: new Date().toISOString(), ok, durationMs, detail });

  try {
    const emailDomain = emailDomainOf(email);
    const site = companyDomain?.trim().toLowerCase() || null;

    const timed = async <T>(fn: () => Promise<T>) => {
      const t0 = Date.now();
      const value = await fn();
      return { value, ms: Date.now() - t0 };
    };

    const [dnsRes, webRes] = await Promise.allSettled([
      emailDomain
        ? timed(() =>
            dnsCache.getOrCompute(`dns:${emailDomain}`, () => verifyEmailDomain(emailDomain), (r) =>
              r.outcome === 'lookup_failed' ? TRANSIENT_TTL_MS : DEFAULT_TTL_MS,
            ),
          )
        : Promise.resolve(null),
      site
        ? timed(() =>
            websiteCache.getOrCompute(`web:${site}`, () => checkWebsite(site), (r) =>
              r.outcome === 'timeout' || r.outcome === 'connection_failed' || r.outcome === 'dns_failed'
                ? TRANSIENT_TTL_MS
                : DEFAULT_TTL_MS,
            ),
          )
        : Promise.resolve(null),
    ]);

    // ---- DNS (email domain)
    if (dnsRes.status === 'rejected') {
      out.domain_outcome = 'lookup_failed'; // our failure, not the lead's
      out.enrichment_errors.push(`dns: internal error, ${errText(dnsRes.reason)}`);
      record('enrich.dns', false, 0, { error: errText(dnsRes.reason) });
    } else if (dnsRes.value === null) {
      out.enrichment_errors.push(
        email ? `dns: skipped, could not parse a domain from email` : 'dns: skipped, no email extracted',
      );
      record('enrich.dns', true, 0, { skipped: true });
    } else {
      const { value: { value: r, cached }, ms } = dnsRes.value;
      out.domain_valid = r.domain_valid;
      out.domain_outcome = r.outcome;
      out.domain_method = r.method === 'none' ? null : r.method;
      out.is_free_email = r.is_free_email;
      if (r.error) out.enrichment_errors.push(`dns: ${r.error}`);
      record('enrich.dns', r.outcome === 'valid', ms, {
        domain: emailDomain,
        outcome: r.outcome,
        method: r.method,
        is_free_email: r.is_free_email,
        cached,
      });
    }

    // ---- Website (company domain)
    if (webRes.status === 'rejected') {
      out.enrichment_errors.push(`website: internal error, ${errText(webRes.reason)}`);
      record('enrich.website', false, 0, { error: errText(webRes.reason) });
    } else if (webRes.value === null) {
      out.enrichment_errors.push('website: skipped, no company domain');
      record('enrich.website', true, 0, { skipped: true });
    } else {
      const { value: { value: r, cached }, ms } = webRes.value;
      out.website_live = r.website_live;
      out.website_offdomain_redirect = r.website_offdomain_redirect;
      out.website_status_code = r.website_status_code;
      out.website_title = r.website_title;
      if (r.error) out.enrichment_errors.push(`website: ${r.error}`);
      record('enrich.website', r.website_live, ms, {
        domain: site,
        outcome: r.outcome,
        status: r.website_status_code,
        offdomain_redirect: r.website_offdomain_redirect,
        finalUrl: r.finalUrl,
        hops: r.hops,
        bytesRead: r.bytesRead,
        cached,
      });
    }
  } catch (err) {
    out.enrichment_errors.push(`enrich: unexpected error, ${errText(err)}`);
    record('enrich.unexpected_error', false, 0, { error: errText(err) });
  }

  return out;
}
