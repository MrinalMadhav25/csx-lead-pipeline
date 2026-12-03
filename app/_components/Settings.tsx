'use client';

import { useEffect, useState } from 'react';
import { api, btn } from './ui';

type SettingsBody = { outbound_webhook_url: string | null };

export function Settings() {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void api<SettingsBody>('/api/settings', { signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      setLoaded(true);
      if (res.ok) {
        setSaved(res.data.outbound_webhook_url);
        setInput(res.data.outbound_webhook_url ?? '');
      } else {
        setError(res.error);
      }
    });
    return () => controller.abort();
  }, []);

  async function save(value: string | null) {
    setBusy(true);
    setError(null);
    setNotice(null);
    const res = await api<SettingsBody>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({ outbound_webhook_url: value }),
    });
    setBusy(false);
    if (res.ok) {
      setSaved(res.data.outbound_webhook_url);
      setInput(res.data.outbound_webhook_url ?? '');
      setNotice(res.data.outbound_webhook_url ? 'Saved. New qualified and approved leads will be delivered here.' : 'Cleared. Webhooks will be skipped.');
    } else {
      setError(res.error);
    }
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left"
        aria-expanded={open}
      >
        <span className="flex min-w-0 items-center gap-2 text-sm">
          <span className="font-semibold text-slate-900">Settings</span>
          <span className="truncate text-xs text-slate-500">
            Outbound webhook:{' '}
            {!loaded ? '…' : saved ? <span className="font-mono text-slate-700">{saved}</span> : <span className="italic">not configured</span>}
          </span>
        </span>
        <span className="shrink-0 text-xs text-slate-500">{open ? 'Hide' : 'Edit'}</span>
      </button>

      {open && (
        <div className="space-y-2 border-t border-slate-100 px-4 py-3">
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save(input.trim() === '' ? null : input.trim());
            }}
          >
            <label className="sr-only" htmlFor="webhook-url">
              Outbound webhook URL
            </label>
            <input
              id="webhook-url"
              type="url"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="https://webhook.site/your-unique-id"
              className={`min-w-0 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-sm focus:outline-none ${
                error ? 'border-red-400 bg-red-50' : 'border-slate-300 focus:border-slate-500'
              }`}
              disabled={busy}
            />
            <button type="submit" className={btn.primary} disabled={busy || input.trim() === (saved ?? '')}>
              {busy ? 'Checking…' : 'Save'}
            </button>
            {saved && (
              <button type="button" className={btn.secondary} disabled={busy} onClick={() => void save(null)}>
                Clear
              </button>
            )}
          </form>
          {error && <p className="text-sm text-red-700">{error}</p>}
          {notice && <p className="text-sm text-green-700">{notice}</p>}
          <p className="text-xs text-slate-500">
            Need a test endpoint? <span className="font-mono">webhook.site</span> gives you a free URL that shows every request it receives. Slack and Discord incoming-webhook URLs also work.
          </p>
        </div>
      )}
    </section>
  );
}
