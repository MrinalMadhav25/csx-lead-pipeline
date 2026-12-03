import type { DomainOutcome, Enrichment } from '@/lib/enrich';
import type { Extracted } from '@/lib/llm/schema';

/**
 * Deterministic triage. PURE: no I/O, type-only imports, no side effects.
 * Rules are evaluated in a fixed order and the first match wins; the order
 * is load-bearing (see the comment above each rule).
 */

export const AUTO_QUALIFY_MIN_CONFIDENCE = 0.75;

export type RoutedStatus = 'AUTO_QUALIFIED' | 'NEEDS_REVIEW' | 'REJECTED';

export type RouteInput = {
  extracted: Extracted;
  enrichment: Enrichment;
  degraded: boolean;
  /** Optional evidence for the degraded reason, e.g. ["groq rate_limit", "gemini timeout"]. */
  degradedReasons?: string[];
};

export type RouteResult = { status: RoutedStatus; routing_reason: string };

// Exhaustive by construction: adding a DomainOutcome member without a
// description here is a compile error.
const DOMAIN_OUTCOME_TEXT: Record<DomainOutcome, string> = {
  valid: 'verified by DNS',
  nxdomain: 'does not exist (NXDOMAIN)',
  no_records: 'has no MX or A/AAAA records',
  null_mx: 'explicitly accepts no mail (null MX)',
  invalid_domain: 'is not a syntactically valid domain',
  lookup_failed: 'could not be checked because our DNS lookup failed',
  skipped: 'was not checked',
};

/**
 * True only when the outcome says something about OUR infrastructure rather
 * than the lead. invalid_domain / nxdomain are facts about the lead.
 */
export function isInfrastructureFailure(outcome: DomainOutcome): boolean {
  switch (outcome) {
    case 'lookup_failed':
      return true;
    case 'valid':
    case 'nxdomain':
    case 'no_records':
    case 'null_mx':
    case 'invalid_domain':
    case 'skipped':
      return false;
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

/**
 * True when DNS gives positive proof the email domain cannot receive mail.
 * Such a contact can never be vouched for by a live website (see rule 6).
 * lookup_failed is NOT proof (it is our failure) and skipped means no email.
 */
export function emailDomainCannotReceiveMail(outcome: DomainOutcome): boolean {
  switch (outcome) {
    case 'nxdomain':
    case 'no_records':
    case 'null_mx':
    case 'invalid_domain':
      return true;
    case 'valid':
    case 'lookup_failed':
    case 'skipped':
      return false;
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
}

const conf = (n: number) => n.toFixed(2);
const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1);

export function route({ extracted, enrichment, degraded, degradedReasons = [] }: RouteInput): RouteResult {
  const { intent, email, confidence_score, company_domain } = extracted;
  const { is_free_email, domain_outcome, domain_method, website_live, website_offdomain_redirect, website_status_code } = enrichment;

  // MX required: a business that receives email publishes an MX record. The
  // A-record fallback is RFC 5321-correct for deliverability but a weak
  // signal of a real business mailbox, and parked domains resolve exactly
  // this way (freightpulse.com: A record only, website redirects to a
  // domain-for-sale page). Failing this costs a human glance, not a lost lead.
  // domain_valid keeps its meaning; only this qualification check is stricter.
  const verifiedBusinessEmail =
    email !== null && !is_free_email && domain_outcome === 'valid' && domain_method === 'mx';
  const liveCompanyWebsite = website_live && !website_offdomain_redirect;
  const deadEmailDomain = email !== null && emailDomainCannotReceiveMail(domain_outcome);
  // The website branch may only vouch for a contact whose address could be real.
  const websiteBranch = liveCompanyWebsite && !deadEmailDomain;

  /** Why the email does not count as a verified business email. */
  const emailShortfall = (): string => {
    if (email === null) return 'no contact email was provided';
    if (is_free_email) return `${email} is a free email provider`;
    if (domain_outcome === 'valid' && domain_method !== 'mx') {
      return `email domain ${domainOf(email)} has no MX record (A-record fallback only, a weak signal of a real mailbox)`;
    }
    return `email domain ${domainOf(email)} ${DOMAIN_OUTCOME_TEXT[domain_outcome]}`;
  };

  /** Why the website does not count as a live company website. */
  const websiteShortfall = (): string => {
    if (company_domain === null) return 'no company website was named';
    if (website_offdomain_redirect) {
      return `${company_domain} redirects to a different domain (likely parked or for sale)${
        website_status_code !== null ? `, final HTTP ${website_status_code}` : ''
      }`;
    }
    return website_status_code !== null
      ? `${company_domain} is not live (HTTP ${website_status_code})`
      : `${company_domain} could not be reached`;
  };

  // RULE 1 - degraded. First, because a degraded result has intent UNKNOWN
  // only because extraction never ran. If any UNKNOWN rule came first, a
  // provider outage would silently reject real leads.
  if (degraded) {
    const why = degradedReasons.length > 0 ? degradedReasons.join(', ') : 'all LLM providers failed';
    return {
      status: 'NEEDS_REVIEW',
      routing_reason: `NEEDS_REVIEW: extraction degraded (${why}), no model analysis available${
        email ? `; fallback recovered ${email}` : '; fallback found no email'
      }`,
    };
  }

  // RULE 2 - spam. Before every enrichment-based rule: confident spam stays
  // rejected no matter how good (or broken) the enrichment looks.
  if (intent === 'SPAM') {
    return {
      status: 'REJECTED',
      routing_reason: `REJECTED: classified as SPAM at ${conf(confidence_score)} confidence; enrichment was not considered`,
    };
  }

  // RULE 3 - no identifiable request. Before the infrastructure rule because
  // it judges the content, which DNS cannot change. A real person with a
  // verified company address still gets a human look.
  if (intent === 'UNKNOWN') {
    if (verifiedBusinessEmail) {
      return {
        status: 'NEEDS_REVIEW',
        routing_reason: `NEEDS_REVIEW: no identifiable business request (UNKNOWN at ${conf(confidence_score)} confidence), but ${email} is a verified business email on ${domainOf(email)}`,
      };
    }
    return {
      status: 'REJECTED',
      routing_reason: `REJECTED: no identifiable business request (UNKNOWN at ${conf(confidence_score)} confidence) and no verified business email: ${emailShortfall()}`,
    };
  }

  // RULE 4 - our DNS failed. Before SUPPORT and qualification: the sender
  // must never be penalised for our own lookup failure.
  if (isInfrastructureFailure(domain_outcome)) {
    return {
      status: 'NEEDS_REVIEW',
      routing_reason: `NEEDS_REVIEW: ${intent} intent, but the DNS lookup for ${
        email ? domainOf(email) : 'the email domain'
      } failed on our side, so the email could not be verified`,
    };
  }

  // RULE 5 - support. Before qualification: a support request is never sent
  // to the sales webhook, however good the contact details are.
  if (intent === 'SUPPORT') {
    return {
      status: 'NEEDS_REVIEW',
      routing_reason: `NEEDS_REVIEW: SUPPORT request${email ? ` from ${email}` : ' with no contact email'}; support goes to a human, not the sales webhook`,
    };
  }

  // RULE 6 - auto-qualify. Only reached by SALES/PARTNERSHIP with working
  // infrastructure; every condition must hold.
  //
  // Website branch: the spec's condition is "business email OR live company
  // website", so it stays. Known gap: a live website proves the COMPANY
  // exists, not that the SENDER works there (cto.stripe@gmail.com naming
  // stripe.com qualifies). It is tightened only where the evidence is
  // contradictory: an email domain that provably cannot receive mail is never
  // vouched for by a website. Closing the impersonation gap needs
  // sender-to-domain correspondence.
  const strongIntent = intent === 'SALES' || intent === 'PARTNERSHIP';
  const confident = confidence_score >= AUTO_QUALIFY_MIN_CONFIDENCE;
  if (strongIntent && confident && email !== null && (verifiedBusinessEmail || websiteBranch)) {
    const evidence: string[] = [];
    if (verifiedBusinessEmail) evidence.push(`business email ${email} verified by MX record on ${domainOf(email)}`);
    else {
      const why = is_free_email ? 'free provider' : `domain ${DOMAIN_OUTCOME_TEXT[domain_outcome]}`;
      evidence.push(`contact ${email} (${why}, so not a verified business email)`);
    }
    if (liveCompanyWebsite) evidence.push(`live company website ${company_domain} (HTTP ${website_status_code})`);
    return {
      status: 'AUTO_QUALIFIED',
      routing_reason: `AUTO_QUALIFIED: ${intent} intent at ${conf(confidence_score)} confidence, ${evidence.join(' and ')}`,
    };
  }

  // RULE 7 - everything else. Name every condition that failed.
  const shortfalls: string[] = [];
  if (!strongIntent) shortfalls.push(`intent ${intent} is not SALES or PARTNERSHIP`);
  if (!confident) {
    shortfalls.push(`confidence ${conf(confidence_score)} is below the ${conf(AUTO_QUALIFY_MIN_CONFIDENCE)} auto-qualify threshold`);
  }
  if (email === null) shortfalls.push('no contact email was provided');
  if (!verifiedBusinessEmail && !websiteBranch) {
    if (email === null) shortfalls.push(websiteShortfall());
    else if (liveCompanyWebsite && deadEmailDomain) {
      shortfalls.push(
        `${emailShortfall()}, so the contact cannot receive mail and the live website ${company_domain} cannot vouch for it`,
      );
    } else shortfalls.push(`${emailShortfall()} and ${websiteShortfall()}`);
  }
  return {
    status: 'NEEDS_REVIEW',
    routing_reason: `NEEDS_REVIEW: ${intent} intent at ${conf(confidence_score)} confidence, but ${shortfalls.join('; ')}`,
  };
}
