import { Resolver } from 'node:dns/promises';
import { isFreeEmailDomain } from '../free-email-domains';
import { isValidHostname, withTimeout } from '../safety/url';

/**
 * Email-domain verification. Three outcomes must never be conflated:
 *   nxdomain       the domain does not exist            (ENOTFOUND)
 *   no_records     it exists but has no MX or A/AAAA    (ENODATA)
 *   lookup_failed  we could not find out (timeout, SERVFAIL, refused)
 * A lookup failure says nothing about the domain and is not reported as invalid.
 */

export const DNS_BUDGET_MS = 3_000;

export type DnsMethod = 'mx' | 'a' | 'none';
export type DnsOutcome =
  | 'valid'
  | 'nxdomain'
  | 'no_records'
  | 'null_mx'
  | 'invalid_domain'
  | 'lookup_failed';

export type EmailDomainCheck = {
  domain_valid: boolean;
  is_free_email: boolean;
  method: DnsMethod;
  outcome: DnsOutcome;
  /** Human-readable, without the "dns:" prefix (enrich() adds it). */
  error?: string;
};

function errCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return 'UNKNOWN';
}

const lookupFailed = (domain: string, code: string, base: Omit<EmailDomainCheck, 'outcome' | 'error' | 'domain_valid' | 'method'>): EmailDomainCheck => ({
  ...base,
  domain_valid: false,
  method: 'none',
  outcome: 'lookup_failed',
  error:
    code === 'ETIMEOUT'
      ? `lookup failed for ${domain} (timeout after ${DNS_BUDGET_MS}ms), domain validity unknown`
      : `lookup failed for ${domain} (${code}), domain validity unknown`,
});

export async function verifyEmailDomain(emailDomain: string): Promise<EmailDomainCheck> {
  const domain = emailDomain.trim().toLowerCase().replace(/\.+$/, '');
  const base = { is_free_email: isFreeEmailDomain(domain) };

  if (!isValidHostname(domain)) {
    return {
      ...base,
      domain_valid: false,
      method: 'none',
      outcome: 'invalid_domain',
      error: `invalid domain syntax: ${domain.slice(0, 100)}`,
    };
  }

  // Node's resolver has a per-query timeout; Promise.race enforces the overall
  // budget. A fresh Resolver per call so cancel() cannot hit other lookups.
  const resolver = new Resolver({ timeout: DNS_BUDGET_MS, tries: 1 });
  const deadline = Date.now() + DNS_BUDGET_MS;
  const remaining = () => Math.max(1, deadline - Date.now());
  const capped = <T>(p: Promise<T>) => withTimeout(p, remaining(), () => resolver.cancel());

  // 1. MX
  try {
    const mx = await capped(resolver.resolveMx(domain));
    const usable = mx.filter((r) => r.exchange && r.exchange !== '.');
    if (usable.length > 0) {
      return { ...base, domain_valid: true, method: 'mx', outcome: 'valid' };
    }
    if (mx.length > 0) {
      // RFC 7505 null MX: the domain explicitly accepts no mail.
      return {
        ...base,
        domain_valid: false,
        method: 'mx',
        outcome: 'null_mx',
        error: `null MX for ${domain}: domain explicitly accepts no mail`,
      };
    }
    // Empty answer: fall through to A/AAAA.
  } catch (err) {
    const code = errCode(err);
    if (code === 'ENOTFOUND') {
      return { ...base, domain_valid: false, method: 'none', outcome: 'nxdomain', error: `NXDOMAIN for ${domain}` };
    }
    if (code !== 'ENODATA') return lookupFailed(domain, code, base);
  }

  // 2. RFC 5321 s5.1: no MX, an A/AAAA record is an implicit MX.
  const [a, aaaa] = await Promise.allSettled([
    capped(resolver.resolve4(domain)),
    capped(resolver.resolve6(domain)),
  ]);
  const found =
    (a.status === 'fulfilled' && a.value.length > 0) ||
    (aaaa.status === 'fulfilled' && aaaa.value.length > 0);
  if (found) return { ...base, domain_valid: true, method: 'a', outcome: 'valid' };

  const codes = [a, aaaa].flatMap((r) => (r.status === 'rejected' ? [errCode(r.reason)] : []));
  if (codes.includes('ENOTFOUND')) {
    return { ...base, domain_valid: false, method: 'none', outcome: 'nxdomain', error: `NXDOMAIN for ${domain}` };
  }
  const hard = codes.find((c) => c !== 'ENODATA');
  if (hard) return lookupFailed(domain, hard, base);

  return {
    ...base,
    domain_valid: false,
    method: 'none',
    outcome: 'no_records',
    error: `no MX or A/AAAA records for ${domain} (ENODATA)`,
  };
}
