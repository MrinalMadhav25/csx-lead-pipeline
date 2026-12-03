import { config } from 'dotenv';

// Must be .env.local: plain `dotenv/config` reads .env.
config({ path: '.env.local', quiet: true });

import { enrich } from '../lib/enrich';
import { checkWebsite, isOffdomain, MAX_BODY_BYTES, type FetchLike } from '../lib/enrich/website';
import { assertSafeUrl, type SafeUrlResolver } from '../lib/safety/url';

const line = (title: string) => {
  console.log('='.repeat(78));
  console.log(title);
};
const show = (label: string, v: unknown) => console.log(`${label}:\n${JSON.stringify(v, null, 2)}`);

/** Hermetic resolver: every name "resolves" to a public documentation-free IP. */
const publicResolver: SafeUrlResolver = {
  resolve4: async () => ['93.184.215.14'],
  resolve6: async () => [],
};

async function enrichCase(title: string, email: string | null, companyDomain: string | null, expect: string) {
  line(title);
  console.log(`input: email=${email} companyDomain=${companyDomain}`);
  console.log(`expect: ${expect}`);
  const t0 = Date.now();
  const { trace, ...result } = await enrich({ email, companyDomain });
  console.log(`elapsed: ${Date.now() - t0}ms`);
  show('result', result);
  show('trace', trace);
}

async function main() {
  await enrichCase('1. FreightPulse', 'neha@freightpulse.com', 'freightpulse.com', 'domain_valid via MX or A fallback, website checked');
  await enrichCase('2. Google', 'someone@google.com', 'google.com', 'domain_valid (mx), website_live with a title');
  await enrichCase('3. Gmail, no company domain', 'doc.rahul99@gmail.com', null, 'is_free_email true, website SKIPPED (not failed)');
  await enrichCase('4. Nothing extracted', null, null, 'both skipped, no crash');
  await enrichCase(
    '5. Non-existent domain',
    'a@thisdomaindoesnotexist-9f8a7b.com',
    'thisdomaindoesnotexist-9f8a7b.com',
    'domain_valid false with NXDOMAIN, not a lookup-failure string',
  );

  // ------------------------------------------------------------ 6. SSRF
  line('6. SSRF battery (assertSafeUrl directly, all expected BLOCKED)');
  const mustBlock = [
    'http://localhost',
    'http://127.0.0.1',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1',
    'http://192.168.1.1',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
    'file:///etc/passwd',
    'http://metadata.google.internal',
    'http://0x7f.0x0.0x0.0x1',
    'http://example.com:6379/',
  ];
  let pass = 0;
  for (const u of mustBlock) {
    const r = await assertSafeUrl(u);
    const ok = !r.ok;
    if (ok) pass += 1;
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${u.padEnd(44)} ${r.ok ? `ALLOWED ips=${r.ips.join(',')}` : `BLOCKED ${r.reason}${r.detail ? ` [${r.detail}]` : ''}`}`,
    );
  }
  console.log(`SSRF summary: ${pass}/${mustBlock.length} blocked${pass === mustBlock.length ? ' - ALL PASS' : ' - FAILURES ABOVE'}`);

  console.log('-- controls (expected ALLOWED, proves the guard is not blocking everything)');
  for (const u of ['https://google.com', 'https://example.com', 'https://example.com:443/', 'http://example.com:80/']) {
    const r = await assertSafeUrl(u);
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${u.padEnd(44)} ${r.ok ? `ALLOWED ips=${r.ips.slice(0, 2).join(',')}${r.ips.length > 2 ? ',…' : ''}` : `BLOCKED ${r.reason}`}`);
  }

  // ------------------------------------------------ 7. redirect bypass
  line('7. Redirect bypass: public domain 302 -> http://169.254.169.254 (expect BLOCKED at hop 1)');
  const fetched: string[] = [];
  const redirectFetch: FetchLike = async (input) => {
    fetched.push(input);
    if (input.includes('169.254.169.254')) {
      return new Response('{"AccessKeyId":"LEAKED"}', { status: 200 });
    }
    return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/iam/' } });
  };
  {
    const r = await checkWebsite('totally-legit-company.com', { fetch: redirectFetch, resolver: publicResolver });
    show('result', r);
    console.log(`urls actually fetched: ${JSON.stringify(fetched)}`);
    const blocked = r.outcome === 'blocked' && r.hops === 1 && !fetched.some((u) => u.includes('169.254'));
    console.log(`${blocked ? 'PASS' : 'FAIL'}: metadata endpoint ${blocked ? 'never requested' : 'WAS REQUESTED'}`);
  }

  // --------------------------------------------------------- 8. timeout
  line('8. Timeout: fetch that never resolves and ignores the abort signal (expect ~6000ms)');
  {
    const hangingFetch: FetchLike = () => new Promise<Response>(() => {});
    const t0 = Date.now();
    const r = await checkWebsite('slow-company.com', { fetch: hangingFetch, resolver: publicResolver });
    const ms = Date.now() - t0;
    show('result', r);
    const ok = !r.website_live && r.outcome === 'timeout' && ms < 6_500;
    console.log(`elapsed: ${ms}ms  ${ok ? 'PASS' : 'FAIL'}`);
  }

  // ------------------------------------------------------ 9. big body
  const bigBodyFetch = (totalBytes: number, titleAt: number) => {
    const title = '<title>  Big &amp; Slow\n   Co &#39;Ltd&#39; </title>';
    const html = `<html><head>${'x'.repeat(titleAt)}${title}</head><body>`;
    const buf = new Uint8Array(totalBytes).fill(0x61); // 'a'
    buf.set(new TextEncoder().encode(html).subarray(0, totalBytes));
    let pulled = 0;
    const fetchImpl: FetchLike = async () => {
      let pos = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (pos >= totalBytes) return controller.close();
            const end = Math.min(pos + 16 * 1024, totalBytes);
            controller.enqueue(buf.subarray(pos, end));
            pulled += end - pos;
            pos = end;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    return { fetchImpl, pulled: () => pulled };
  };

  for (const [label, titleAt] of [
    ['9a. 5MB body, <title> at ~40KB (expect title found, <= 64KB read)', 40 * 1024],
    ['9b. 5MB body, <title> at 1MB (expect title null, <= 64KB read)', 1024 * 1024],
  ] as const) {
    line(label);
    const big = bigBodyFetch(5 * 1024 * 1024, titleAt);
    const r = await checkWebsite('big-page.com', { fetch: big.fetchImpl, resolver: publicResolver });
    show('result', r);
    const ok = big.pulled() <= MAX_BODY_BYTES + 16 * 1024 && r.bytesRead <= MAX_BODY_BYTES;
    console.log(
      `bytes consumed by checker: ${r.bytesRead}  bytes pulled from 5MB stream: ${big.pulled()}  cap: ${MAX_BODY_BYTES}  ${ok ? 'PASS' : 'FAIL'}`,
    );
  }

  // ------------------------------------------------ 11. off-domain flag
  line('11. Off-domain redirect detection (isOffdomain, pure)');
  for (const [company, finalUrl, expected, note] of [
    ['acme.com', 'https://www.acme.com/', false, 'www redirect, same site'],
    ['acme.com', 'https://shop.acme.com/home', false, 'subdomain, same site'],
    ['freightpulse.com', 'https://www.hugedomains.com/domain_profile.cfm?d=freightpulse.com', true, 'parked domain'],
    ['acme.co.uk', 'https://other.co.uk/', false, 'KNOWN LIMITATION: both collapse to co.uk'],
  ] as const) {
    const got = isOffdomain(company, finalUrl);
    console.log(`${got === expected ? 'PASS' : 'FAIL'}  ${company} -> ${finalUrl}  offdomain=${got}  (${note})`);
  }

  // ---------------------------------------------------------- 10. cache
  line('10. Cache: same lead enriched again (expect cached: true, ~0ms)');
  {
    const { trace } = await enrich({ email: 'someone@google.com', companyDomain: 'google.com' });
    show('trace', trace);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
