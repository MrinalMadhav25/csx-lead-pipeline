import { z } from 'zod';
import { db } from '@/db';
import { settings } from '@/db/schema';
import { json, serverError } from '@/lib/leads/server';
import { assertSafeUrl, type SafeUrlFailureReason } from '@/lib/safety/url';
import { getWebhookUrl } from '@/lib/webhook/deliver';
import { maskWebhookUrl } from '@/lib/webhook/mask';

// assertSafeUrl resolves DNS.
export const runtime = 'nodejs';

const Body = z.object(
  {
    // A nullable string rather than a union: a failed union collapses to one
    // generic message, while this reports the specific check that failed.
    outbound_webhook_url: z
      .string({ error: 'outbound_webhook_url must be an http(s) URL string, or null to clear it' })
      .trim()
      // "" is rejected, not treated as "clear": a blank form field or a
      // buggy client must never silently wipe the live destination.
      // Clearing is explicit: send null.
      .min(1, { error: 'outbound_webhook_url must not be empty; send null to clear it' })
      .max(2048, { error: 'outbound_webhook_url must be at most 2048 characters' })
      .pipe(z.url({ protocol: /^https?$/, error: 'outbound_webhook_url must be an http:// or https:// URL' }))
      .nullable(),
  },
  { error: 'request body must be a JSON object with outbound_webhook_url' },
);

const BLOCK_MESSAGE: Record<SafeUrlFailureReason, string> = {
  invalid_url: 'blocked: not a valid URL',
  unsupported_scheme: 'blocked: only http and https are allowed',
  credentials_in_url: 'blocked: URLs with a username or password are not allowed',
  blocked_port: 'blocked: only ports 80 and 443 are allowed',
  blocked_hostname: 'blocked: internal hostname (localhost, *.local, *.internal, metadata)',
  invalid_hostname: 'blocked: hostname must be a public domain name',
  private_ip: 'blocked: resolves to a private IP range',
  dns_nxdomain: 'blocked: the hostname does not exist (NXDOMAIN)',
  dns_no_records: 'blocked: the hostname has no A/AAAA records',
  dns_failed: 'blocked: DNS lookup for the hostname failed; try again',
};

// Responses are masked: see lib/webhook/mask.ts for why the full URL is never returned.
export async function GET(): Promise<Response> {
  try {
    return json(maskWebhookUrl(await getWebhookUrl()));
  } catch (err) {
    return serverError('GET /api/settings', err);
  }
}

export async function PUT(req: Request): Promise<Response> {
  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return json({ error: 'request body is not valid JSON' }, 400);
  }
  const parsed = Body.safeParse(payload);
  if (!parsed.success) {
    return json({ error: parsed.error.issues[0]?.message ?? 'invalid settings', details: z.prettifyError(parsed.error) }, 400);
  }

  let url = parsed.data.outbound_webhook_url;
  if (url !== null) {
    // Checked at save time for a fast, clear error, and again before every send.
    const safe = await assertSafeUrl(url);
    if (!safe.ok) {
      return json({ error: BLOCK_MESSAGE[safe.reason], reason: safe.reason, ...(safe.detail ? { detail: safe.detail } : {}) }, 400);
    }
    url = safe.url.href;
  }

  try {
    const now = new Date();
    await db
      .insert(settings)
      .values({ id: 'singleton', outboundWebhookUrl: url, updatedAt: now })
      .onConflictDoUpdate({ target: settings.id, set: { outboundWebhookUrl: url, updatedAt: now } });
    return json(maskWebhookUrl(url));
  } catch (err) {
    return serverError('PUT /api/settings', err);
  }
}
