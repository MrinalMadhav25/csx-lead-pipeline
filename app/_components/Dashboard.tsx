'use client';

import { useCallback, useEffect, useState } from 'react';
import { STATUS_FILTERS, type LeadListResponse, type StatusFilter } from '@/lib/leads/types';
import { DetailPanel } from './DetailPanel';
import { CsvUpload } from './CsvUpload';
import { Intake } from './Intake';
import { Settings } from './Settings';
import { api, btn, DegradedPill, relativeTime, StatusBadge, STATUS_LABEL, WebhookPill } from './ui';

const TAB_LABEL: Record<StatusFilter, string> = { all: 'All', ...STATUS_LABEL };

type Props = { initialStatus: StatusFilter; initialQ: string; initialLead: string | null };

export function Dashboard({ initialStatus, initialQ, initialLead }: Props) {
  const [status, setStatus] = useState<StatusFilter>(initialStatus);
  const [qInput, setQInput] = useState(initialQ);
  const [q, setQ] = useState(initialQ);
  const [selected, setSelected] = useState<string | null>(initialLead);
  const [data, setData] = useState<LeadListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  // `loading` is derived: true until the data on screen belongs to the current query.
  const queryKey = `${status}|${q}|${reloadToken}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== queryKey;

  // Keep the URL in sync so a view or a lead can be shared.
  useEffect(() => {
    const p = new URLSearchParams();
    if (status !== 'all') p.set('status', status);
    if (q) p.set('q', q);
    if (selected) p.set('lead', selected);
    const qs = p.toString();
    window.history.replaceState(null, '', qs ? `?${qs}` : window.location.pathname);
  }, [status, q, selected]);

  // Debounce the search box by 300ms.
  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(t);
  }, [qInput]);

  // Refresh relative timestamps every 30s.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const key = `${status}|${q}|${reloadToken}`;
    const params = new URLSearchParams({ status, limit: '100' });
    if (q) params.set('q', q);
    void api<LeadListResponse>(`/api/leads?${params}`, { signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      setLoadedKey(key);
      if (res.ok) {
        setData(res.data);
        setError(null);
        setNow(Date.now());
      } else {
        setError(res.error);
      }
    });
    return () => controller.abort();
  }, [status, q, reloadToken]);

  const refresh = useCallback(() => setReloadToken((n) => n + 1), []);
  const close = useCallback(() => setSelected(null), []);

  const counts = data?.counts;
  const rows = data?.leads ?? [];

  return (
    <div className="mx-auto w-full max-w-7xl space-y-4 px-4 py-6">
      <header className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold text-slate-900">Lead Intake &amp; Triage</h1>
          <p className="text-xs text-slate-500">
            LLM extraction, live DNS and website enrichment, deterministic routing, human review.
          </p>
        </div>
        {/* Same status + search as the table, so the file is exactly the view on screen. */}
        <a
          href={`/api/leads/export?${new URLSearchParams({ status, ...(q ? { q } : {}) })}`}
          className={btn.secondary}
          download
        >
          Export CSV{status !== 'all' || q ? ' (filtered view)' : ''}
        </a>
      </header>

      <Settings />

      <Intake onSubmitted={refresh} onOpen={setSelected} />

      <CsvUpload onOpen={setSelected} onCompleted={refresh} />

      <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-2">
          <nav className="flex flex-wrap gap-1" aria-label="Filter by status">
            {STATUS_FILTERS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStatus(s)}
                className={`rounded-md px-2.5 py-1 text-sm ${
                  status === s ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
                }`}
                aria-pressed={status === s}
              >
                {TAB_LABEL[s]}
                <span className={`ml-1.5 text-xs ${status === s ? 'text-slate-300' : 'text-slate-400'}`}>
                  {counts ? counts[s] : '–'}
                </span>
              </button>
            ))}
          </nav>
          <div className="flex items-center gap-2">
            {loading && data && <span className="text-xs text-slate-400">Refreshing…</span>}
            <input
              type="search"
              value={qInput}
              onChange={(e) => setQInput(e.target.value)}
              placeholder="Search text, email, company…"
              className="w-64 rounded-md border border-slate-300 px-2.5 py-1 text-sm focus:border-slate-500 focus:outline-none"
              aria-label="Search leads"
            />
          </div>
        </div>

        {error && <p className="mx-4 my-3 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">Could not load leads: {error}</p>}

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
              <tr>
                <th className="px-4 py-2 font-medium">Created</th>
                <th className="px-3 py-2 font-medium">Source</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Company</th>
                <th className="px-3 py-2 font-medium">Contact email</th>
                <th className="px-3 py-2 font-medium">Intent</th>
                <th className="px-3 py-2 text-right font-medium">Conf.</th>
                <th className="px-3 py-2 font-medium">Flags</th>
                <th className="px-4 py-2 font-medium">Webhook</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading && !data ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-sm text-slate-500">
                    Loading leads…
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-10 text-center text-sm text-slate-500">
                    {q
                      ? `No leads match "${q}"${status !== 'all' ? ` in ${TAB_LABEL[status]}` : ''}.`
                      : status === 'all'
                        ? 'No leads yet. Submit one above, upload a CSV, or POST to /api/ingest.'
                        : `No ${TAB_LABEL[status]} leads.`}
                  </td>
                </tr>
              ) : (
                rows.map((l) => (
                  <tr
                    key={l.id}
                    onClick={() => setSelected(l.id)}
                    onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && setSelected(l.id)}
                    tabIndex={0}
                    className={`cursor-pointer hover:bg-slate-50 focus:bg-slate-50 focus:outline-none ${
                      selected === l.id ? 'bg-blue-50/60' : ''
                    }`}
                  >
                    <td className="whitespace-nowrap px-4 py-2 text-slate-600" title={new Date(l.createdAt).toLocaleString()}>
                      {relativeTime(l.createdAt, now)}
                    </td>
                    <td className="px-3 py-2 text-slate-600">{l.source}</td>
                    <td className="px-3 py-2">
                      <StatusBadge status={l.status} />
                    </td>
                    <td className="max-w-[12rem] truncate px-3 py-2 text-slate-900">{l.companyName ?? <span className="text-slate-400">–</span>}</td>
                    <td className="max-w-[14rem] truncate px-3 py-2 text-slate-700">{l.email ?? <span className="text-slate-400">–</span>}</td>
                    <td className="px-3 py-2 text-slate-700">{l.intent ?? '–'}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                      {l.confidence === null ? '–' : l.confidence.toFixed(2)}
                    </td>
                    <td className="px-3 py-2">{l.degraded && <DegradedPill />}</td>
                    <td className="px-4 py-2">
                      <WebhookPill status={l.webhookStatus} />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {data && data.total > rows.length && (
          <p className="border-t border-slate-100 px-4 py-2 text-xs text-slate-500">
            Showing the newest {rows.length} of {data.total}.
          </p>
        )}
      </section>

      {/* key remounts the panel per lead, so no state leaks between leads. */}
      {selected && <DetailPanel key={selected} id={selected} onClose={close} onChanged={refresh} />}
    </div>
  );
}
