import { z } from 'zod';
import { isFreeEmailDomain } from '../free-email-domains';
import { NULLABLE_FIELDS, type Extracted, type LlmExtraction } from './schema';

/** Pure post-processing applied in code after validation. No I/O. */

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const emailSchema = z.email();

/**
 * "HTTPS://www.Acme.io/about/" -> "acme.io". Strips a leading @, protocol,
 * www., userinfo, port, path, query, fragment and trailing dot. Returns null
 * if what is left is not a plausible hostname.
 */
export function normalizeDomain(input: string | null): string | null {
  if (!input) return null;
  let d = input.trim().toLowerCase();
  d = d.replace(/^@+/, '');
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  d = d.split(/[/?#]/, 1)[0];
  d = d.replace(/^[^@]*@/, ''); // userinfo
  d = d.replace(/:\d+$/, ''); // port
  d = d.replace(/^www\./, '');
  d = d.replace(/\.+$/, '');
  return DOMAIN_RE.test(d) ? d : null;
}

export function normalizeEmail(input: string | null): string | null {
  if (!input) return null;
  const e = input.trim().replace(/^mailto:/i, '').toLowerCase();
  return emailSchema.safeParse(e).success ? e : null;
}

export function domainFromEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  return at === -1 ? null : normalizeDomain(email.slice(at + 1));
}

/** Empty or whitespace-only strings become null so "" never counts as a value. */
function blankToNull(v: string | null): string | null {
  if (v === null) return null;
  const t = v.trim();
  return t === '' ? null : t;
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

export type NormalizeNotes = {
  /** Fields the model returned that are not in the source text and were nulled. */
  ungrounded: string[];
  /** Domain derived from the email address because the model gave none. */
  domainDerivedFromEmail: boolean;
};

/**
 * Turns a validated model response into the public `Extracted` shape:
 * normalizes email/domain, drops values not present in the source text,
 * derives a business domain from the email when missing, computes
 * missing_fields and clamps confidence.
 */
export function finalizeExtraction(
  llm: LlmExtraction,
  rawText: string,
): { extracted: Extracted; notes: NormalizeNotes } {
  const haystack = rawText.toLowerCase();
  const ungrounded: string[] = [];

  let email = normalizeEmail(llm.email);
  if (email && !haystack.includes(email)) {
    ungrounded.push('email');
    email = null;
  }

  let companyDomain = normalizeDomain(llm.company_domain);
  if (companyDomain && !haystack.includes(companyDomain)) {
    ungrounded.push('company_domain');
    companyDomain = null;
  }
  // A personal mailbox provider is never the company's domain.
  if (companyDomain && isFreeEmailDomain(companyDomain)) companyDomain = null;

  let domainDerivedFromEmail = false;
  if (!companyDomain) {
    const fromEmail = domainFromEmail(email);
    if (fromEmail && !isFreeEmailDomain(fromEmail)) {
      companyDomain = fromEmail;
      domainDerivedFromEmail = true;
    }
  }

  const base: LlmExtraction = {
    contact_name: blankToNull(llm.contact_name),
    email,
    company_name: blankToNull(llm.company_name),
    company_domain: companyDomain,
    intent: llm.intent,
    urgency: llm.urgency,
    budget: blankToNull(llm.budget),
    summary: llm.summary.trim().slice(0, 300),
    confidence_score: clamp01(llm.confidence_score),
  };

  const missing_fields = NULLABLE_FIELDS.filter((f) => base[f] === null);

  return {
    extracted: { ...base, missing_fields: [...missing_fields] },
    notes: { ungrounded, domainDerivedFromEmail },
  };
}
