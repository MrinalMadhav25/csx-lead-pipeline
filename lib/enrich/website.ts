import { assertSafeUrl, DNS_TIMEOUT_MS, type SafeUrlResolver } from '../safety/url';

/**
 * Live website check for the company domain.
 * - Every URL, including every redirect Location, passes assertSafeUrl first.
 * - https first; http only after a connection-level failure (not an HTTP status).
 * - One shared 6s deadline across both schemes and all hops.
 * - Redirects followed manually, at most 2 hops.
 * - Body read by streaming, capped at 64KB, never `res.text()`.
 */

export const WEBSITE_BUDGET_MS = 6_000;
export const MAX_REDIRECTS = 2;
export const MAX_BODY_BYTES = 64 * 1024;
const TITLE_MAX = 200;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type WebsiteDeps = {
  fetch?: FetchLike;
  /** Passed to assertSafeUrl, so tests can avoid real DNS. */
  resolver?: SafeUrlResolver;
};

export type WebsiteOutcome =
  | 'live'
  | 'http_error'
  | 'timeout'
  | 'dns_failed' // name did not resolve (NXDOMAIN, no records, lookup failure)
  | 'connection_failed' // resolved, but refused / reset / TLS failure
  | 'blocked'
  | 'invalid_response';

export type WebsiteCheck = {
  /** Literal spec meaning: final response was 2xx or 3xx. */
  website_live: boolean;
  /**
   * The final URL's registrable domain differs from the company domain,
   * e.g. a parked domain redirecting to a domain-for-sale marketplace.
   * Kept separate so website_live keeps its literal meaning.
   */
  website_offdomain_redirect: boolean;
  website_status_code: number | null;
  website_title: string | null;
  outcome: WebsiteOutcome;
  /** Human-readable, without the "website:" prefix (enrich() adds it). */
  error?: string;
  finalUrl?: string;
  hops: number;
  bytesRead: number;
};

class DeadlineExceeded extends Error {}

/**
 * Approximate registrable domain: last two labels after stripping "www.".
 * Limitation: without a public-suffix list, multi-label suffixes collapse,
 * so "acme.co.uk" and "other.co.uk" both become "co.uk" and a redirect
 * between them is NOT flagged. Errs toward not flagging; never false-flags
 * a same-site redirect like acme.com -> www.acme.com or shop.acme.com.
 */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.+$/, '').replace(/^www\./, '').split('.');
  return labels.slice(-2).join('.');
}

export function isOffdomain(companyDomain: string, finalUrl: string): boolean {
  try {
    return registrableDomain(new URL(finalUrl).hostname) !== registrableDomain(companyDomain);
  } catch {
    return false;
  }
}

/** Races a promise against the shared deadline, for fetch impls that ignore `signal`. */
function untilDeadline<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new DeadlineExceeded());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DeadlineExceeded());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function causeCode(err: unknown): string {
  // undici: TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
  const cause = typeof err === 'object' && err !== null && 'cause' in err ? err.cause : undefined;
  for (const c of [cause, err]) {
    if (typeof c === 'object' && c !== null && 'code' in c && typeof c.code === 'string') return c.code;
  }
  return err instanceof Error ? err.message.slice(0, 80) : 'unknown';
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'",
  nbsp: ' ',
};

/** Single pass, so "&amp;lt;" decodes to "&lt;" and not "<". */
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9#]+);/gi, (m, name: string) => {
    const key = name.toLowerCase();
    if (key in ENTITIES) return ENTITIES[key];
    if (key.startsWith('#x')) return safeCodePoint(parseInt(key.slice(2), 16)) ?? m;
    if (key.startsWith('#')) return safeCodePoint(parseInt(key.slice(1), 10)) ?? m;
    return m;
  });
}

function safeCodePoint(n: number): string | null {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : null;
}

export function extractTitle(html: string): string | null {
  const m = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html);
  if (!m) return null;
  const title = decodeEntities(m[1]).replace(/\s+/g, ' ').trim().slice(0, TITLE_MAX);
  return title || null;
}

/** Streams at most MAX_BODY_BYTES; stops early once </title> is seen. */
async function readCappedText(res: Response, signal: AbortSignal): Promise<{ text: string; bytes: number }> {
  if (!res.body) return { text: '', bytes: 0 };
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let bytes = 0;
  try {
    while (bytes < MAX_BODY_BYTES) {
      const { done, value } = await untilDeadline(reader.read(), signal);
      if (done) break;
      const chunk = value.byteLength > MAX_BODY_BYTES - bytes ? value.subarray(0, MAX_BODY_BYTES - bytes) : value;
      bytes += chunk.byteLength;
      text += decoder.decode(chunk, { stream: true });
      if (/<\/title\s*>/i.test(text)) break;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return { text, bytes };
}

type SchemeAttempt =
  | { kind: 'done'; result: WebsiteCheck }
  | { kind: 'connection_failed'; code: string; url: string };

export async function checkWebsite(companyDomain: string, deps: WebsiteDeps = {}): Promise<WebsiteCheck> {
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  const domain = companyDomain.trim().toLowerCase();
  const started = Date.now();
  const deadline = started + WEBSITE_BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBSITE_BUDGET_MS);
  let bytesRead = 0;
  let hops = 0;

  const fail = (
    outcome: WebsiteOutcome,
    error: string,
    extra: Partial<WebsiteCheck> = {},
  ): WebsiteCheck => ({
    website_live: false,
    website_offdomain_redirect: false,
    website_status_code: null,
    website_title: null,
    outcome,
    error,
    hops,
    bytesRead,
    ...extra,
  });

  const tryScheme = async (scheme: 'https' | 'http'): Promise<SchemeAttempt> => {
    let current = `${scheme}://${domain}/`;
    hops = 0;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DeadlineExceeded();

      const safe = await untilDeadline(
        assertSafeUrl(current, { resolver: deps.resolver, timeoutMs: Math.min(DNS_TIMEOUT_MS, remaining) }),
        controller.signal,
      );
      if (!safe.ok) {
        const where = hops === 0 ? '' : ` at redirect hop ${hops}`;
        // A name that does not resolve is not "unsafe"; report it as what it is.
        // No http retry: it would hit the same DNS answer.
        if (safe.reason === 'dns_nxdomain' || safe.reason === 'dns_no_records' || safe.reason === 'dns_failed') {
          const what = {
            dns_nxdomain: 'NXDOMAIN',
            dns_no_records: 'no A/AAAA records',
            dns_failed: `lookup failed: ${safe.detail ?? 'unknown'}`,
          }[safe.reason];
          return {
            kind: 'done',
            result: fail('dns_failed', `could not resolve ${new URL(current).hostname}${where} (${what})`),
          };
        }
        return {
          kind: 'done',
          result: fail('blocked', `blocked unsafe url (${safe.reason})${where}: ${current}${safe.detail ? ` [${safe.detail}]` : ''}`),
        };
      }

      let res: Response;
      try {
        res = await untilDeadline(
          fetchImpl(safe.url.href, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
            headers: {
              'user-agent': 'Mozilla/5.0 (compatible; lead-enrichment-bot/0.1)',
              accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
            },
          }),
          controller.signal,
        );
      } catch (err) {
        if (err instanceof DeadlineExceeded || controller.signal.aborted) throw new DeadlineExceeded();
        return { kind: 'connection_failed', code: causeCode(err), url: current };
      }

      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location && hops < MAX_REDIRECTS) {
        res.body?.cancel().catch(() => {});
        let next: URL;
        try {
          next = new URL(location, safe.url);
        } catch {
          return { kind: 'done', result: fail('invalid_response', `invalid redirect Location at hop ${hops + 1}`) };
        }
        hops += 1;
        current = next.href;
        continue; // loop re-runs assertSafeUrl on the new target
      }

      const { text, bytes } = await readCappedText(res, controller.signal);
      bytesRead = bytes;
      const status = res.status;
      const live = status >= 200 && status < 400;
      const result: WebsiteCheck = {
        website_live: live,
        website_offdomain_redirect: isOffdomain(domain, current),
        website_status_code: status,
        website_title: extractTitle(text),
        outcome: live ? 'live' : 'http_error',
        finalUrl: current,
        hops,
        bytesRead,
      };
      // A 3xx left after MAX_REDIRECTS hops still counts as live, per spec.
      if (!live) result.error = `HTTP ${status} from ${current}`;
      return { kind: 'done', result };
    }
  };

  try {
    const https = await tryScheme('https');
    if (https.kind === 'done') return https.result;

    const http = await tryScheme('http');
    if (http.kind === 'done') return http.result;

    return fail(
      'connection_failed',
      `connection failed for ${domain} (https: ${https.code}; http: ${http.code})`,
    );
  } catch (err) {
    if (err instanceof DeadlineExceeded || controller.signal.aborted) {
      return fail('timeout', `timeout after ${WEBSITE_BUDGET_MS}ms`);
    }
    return fail('connection_failed', `unexpected error: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`);
  } finally {
    clearTimeout(timer);
  }
}
