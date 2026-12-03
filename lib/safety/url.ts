import { isIP } from 'node:net';
import { Resolver } from 'node:dns/promises';

/**
 * SSRF guard. Every outbound fetch of a URL that came from user input or a
 * remote server (including every redirect Location) must pass through
 * `assertSafeUrl` first.
 *
 * Validation and DNS only; this module never fetches. Hostnames are checked
 * as the WHATWG URL parser normalizes them, so encodings like
 * `http://0x7f.0x0.0x0.0x1` or `http://2130706433` are seen as 127.0.0.1.
 *
 * Known gap: this resolves the name, then the caller's fetch resolves it
 * again. A DNS-rebinding server can answer differently the second time.
 * Closing that needs the fetch to connect to the IPs returned here.
 */

export type SafeUrlFailureReason =
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'credentials_in_url'
  | 'blocked_port'
  | 'blocked_hostname'
  | 'invalid_hostname'
  | 'private_ip'
  | 'dns_nxdomain'
  | 'dns_no_records'
  | 'dns_failed';

export type SafeUrlResult =
  | { ok: true; url: URL; ips: string[] }
  | { ok: false; reason: SafeUrlFailureReason; detail?: string };

export type SafeUrlResolver = {
  resolve4(hostname: string): Promise<string[]>;
  resolve6(hostname: string): Promise<string[]>;
};

export type SafeUrlOptions = {
  /** Injectable for tests. Defaults to a fresh Node Resolver per call. */
  resolver?: SafeUrlResolver;
  /** Cap on the DNS step. Default 3000ms. */
  timeoutMs?: number;
};

export const DNS_TIMEOUT_MS = 3_000;

// ------------------------------------------------------------ hostnames

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

const HOSTNAME_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

/** Syntactically valid public-style DNS name: at least one dot, letter TLD. */
export function isValidHostname(hostname: string): boolean {
  return HOSTNAME_RE.test(hostname);
}

function isBlockedHostname(host: string): boolean {
  return BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s));
}

// ----------------------------------------------------------------- IPv4

function parseIpv4(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

const BLOCKED_V4: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved
  ['255.255.255.255', 32], // broadcast
];

const BLOCKED_V4_NUMERIC = BLOCKED_V4.map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return { cidr: `${base}/${bits}`, base: (parseIpv4(base) ?? 0) & mask, mask };
});

function blockedV4Range(n: number): string | null {
  for (const r of BLOCKED_V4_NUMERIC) {
    if (((n & r.mask) >>> 0) === r.base >>> 0) return r.cidr;
  }
  return null;
}

const v4FromHextets = (hi: number, lo: number) => ((hi << 16) | lo) >>> 0;
const v4ToString = (n: number) =>
  [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

// ----------------------------------------------------------------- IPv6

/** Expands an IPv6 literal (incl. "::" and a dotted IPv4 tail) to 8 hextets. */
function parseIpv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIpv4(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const toGroups = (part: string) => (part === '' ? [] : part.split(':'));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;

  const groups = [...head, ...Array<string>(fill).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

function blockedV6Range(h: number[]): string | null {
  const zeroUpTo = (n: number) => h.slice(0, n).every((x) => x === 0);

  if (h.every((x) => x === 0)) return '::/128';
  if (zeroUpTo(7) && h[7] === 1) return '::1/128';
  if ((h[0] & 0xfe00) === 0xfc00) return 'fc00::/7';
  if ((h[0] & 0xffc0) === 0xfe80) return 'fe80::/10';
  if ((h[0] & 0xffc0) === 0xfec0) return 'fec0::/10 (site-local)';
  if (h[0] === 0x2001 && h[1] === 0x0db8) return '2001:db8::/32';
  if ((h[0] & 0xff00) === 0xff00) return 'ff00::/8 (multicast)';

  // Formats that embed an IPv4 address: unwrap and recheck against IPv4 list.
  let embedded: number | null = null;
  let via = '';
  if (zeroUpTo(5) && h[5] === 0xffff) {
    embedded = v4FromHextets(h[6], h[7]);
    via = '::ffff:0:0/96 (IPv4-mapped)';
  } else if (zeroUpTo(6)) {
    embedded = v4FromHextets(h[6], h[7]);
    via = '::/96 (IPv4-compatible)';
  } else if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    embedded = v4FromHextets(h[6], h[7]);
    via = '64:ff9b::/96 (NAT64)';
  } else if (h[0] === 0x2002) {
    embedded = v4FromHextets(h[1], h[2]);
    via = '2002::/16 (6to4)';
  }
  if (embedded !== null) {
    const r = blockedV4Range(embedded);
    if (r) return `${via} -> ${v4ToString(embedded)} in ${r}`;
  }
  return null;
}

/**
 * Pure. Returns the blocked range an IP falls in, or null if it is public.
 * Unparseable input is treated as blocked (fail closed).
 */
export function blockedIpRange(ip: string): string | null {
  const family = isIP(ip);
  if (family === 4) {
    const n = parseIpv4(ip);
    return n === null ? 'unparseable IPv4' : blockedV4Range(n);
  }
  if (family === 6) {
    const h = parseIpv6(ip);
    return h === null ? 'unparseable IPv6' : blockedV6Range(h);
  }
  return 'not an IP address';
}

// ------------------------------------------------------------------ DNS

function dnsCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return err instanceof Error ? err.message : 'unknown';
}

class DnsTimeout extends Error {
  readonly code = 'ETIMEOUT';
}

/** Rejects with DnsTimeout after ms; always clears its timer. */
export async function withTimeout<T>(p: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.();
          reject(new DnsTimeout(`timeout after ${ms}ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// ----------------------------------------------------------- main entry

export async function assertSafeUrl(
  input: string | URL,
  options: SafeUrlOptions = {},
): Promise<SafeUrlResult> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, reason: 'invalid_url', detail: String(input).slice(0, 200) };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_scheme', detail: url.protocol };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'credentials_in_url' };
  }
  // URL normalizes a scheme's default port to "", so this allows the
  // defaults plus explicit 80/443 and blocks e.g. :6379, :2375, :8500.
  if (url.port !== '' && url.port !== '80' && url.port !== '443') {
    return { ok: false, reason: 'blocked_port', detail: url.port };
  }

  // URL keeps IPv6 brackets and a trailing root dot; strip both.
  let host = url.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  host = host.replace(/\.+$/, '');

  if (isIP(host)) {
    const range = blockedIpRange(host);
    return range
      ? { ok: false, reason: 'private_ip', detail: `${host} in ${range}` }
      : { ok: true, url, ips: [host] };
  }

  if (isBlockedHostname(host)) return { ok: false, reason: 'blocked_hostname', detail: host };
  // Rejects single-label names like "intranet" that resolve via search domains.
  if (!isValidHostname(host)) return { ok: false, reason: 'invalid_hostname', detail: host };

  const timeoutMs = options.timeoutMs ?? DNS_TIMEOUT_MS;
  const own = options.resolver ? null : new Resolver({ timeout: timeoutMs, tries: 1 });
  const resolver: SafeUrlResolver = options.resolver ?? (own as Resolver);

  const [v4, v6] = await Promise.allSettled([
    withTimeout(resolver.resolve4(host), timeoutMs, () => own?.cancel()),
    withTimeout(resolver.resolve6(host), timeoutMs, () => own?.cancel()),
  ]);

  const ips = [
    ...(v4.status === 'fulfilled' ? v4.value : []),
    ...(v6.status === 'fulfilled' ? v6.value : []),
  ];

  if (ips.length === 0) {
    const codes = [v4, v6].flatMap((r) => (r.status === 'rejected' ? [dnsCode(r.reason)] : []));
    if (codes.includes('ENOTFOUND')) return { ok: false, reason: 'dns_nxdomain', detail: host };
    const hard = codes.filter((c) => c !== 'ENODATA');
    if (hard.length > 0) return { ok: false, reason: 'dns_failed', detail: `${host}: ${hard.join(', ')}` };
    return { ok: false, reason: 'dns_no_records', detail: host };
  }

  // Fail closed: one private answer blocks the whole name.
  for (const ip of ips) {
    const range = blockedIpRange(ip);
    if (range) return { ok: false, reason: 'private_ip', detail: `${host} -> ${ip} in ${range}` };
  }
  return { ok: true, url, ips };
}
