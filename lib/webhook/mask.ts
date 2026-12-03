/**
 * The full webhook URL never leaves the server. The dashboard is
 * intentionally open per the spec (no login), and a Slack or Discord
 * incoming-webhook URL is a bearer credential: anyone holding it can post to
 * that channel. The client gets only enough to recognise which endpoint is
 * configured: host plus the last 6 characters of the path.
 */
export type MaskedWebhook = { configured: boolean; display: string | null };

export function maskWebhookUrl(url: string | null): MaskedWebhook {
  if (!url) return { configured: false, display: null };
  try {
    const u = new URL(url);
    const tail = `${u.pathname}${u.search}`.replace(/\/+$/, '');
    if (tail === '') return { configured: true, display: u.host };
    return { configured: true, display: `${u.host}/…/${tail.slice(-6)}` };
  } catch {
    return { configured: true, display: '(unparseable URL)' };
  }
}
