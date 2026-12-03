'use client';

import { useEffect, useRef, useState } from 'react';
import type { IngestResponse } from '@/lib/leads/types';
import { api, btn, StatusBadge } from './ui';

const SOURCES = ['email', 'form', 'dm', 'transcript'] as const;
type Source = (typeof SOURCES)[number];

// The assignment's own samples, so an evaluator recognises them.
const PRESETS: { label: string; source: Source; text: string }[] = [
  {
    label: 'Messy legitimate',
    source: 'email',
    text: 'fwd: hi!! got your contact from a friend. we run a 40-person logistics startup called FreightPulse (freightpulse.com) and our ops team is drowning in manual whatsapp orders. can we hop on a call this week? need to fix this before Q1. - Neha, neha@freightpulse.com',
  },
  {
    label: 'Incomplete',
    source: 'form',
    text: 'hey do u guys build custom ai agents? we might need one for our clinic soon, let me know pricing. reach me at doc.rahul99@gmail.com',
  },
  { label: 'Spam', source: 'form', text: 'BUY CHEAP FOLLOWERS NOW CLICK HERE!!!' },
];

/** Slightly above the server's 60s maxDuration so the server answers first. */
const CLIENT_TIMEOUT_MS = 65_000;

export function Intake({ onSubmitted, onOpen }: { onSubmitted: () => void; onOpen: (id: string) => void }) {
  const [open, setOpen] = useState(true);
  const [text, setText] = useState('');
  const [source, setSource] = useState<Source>('email');
  const [busy, setBusy] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [result, setResult] = useState<IngestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearInterval(timer.current);
  }, []);

  async function submit() {
    if (busy || text.trim() === '') return;
    setBusy(true);
    setResult(null);
    setError(null);
    setElapsed(0);
    const started = Date.now();
    timer.current = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 250);

    const res = await api<IngestResponse>('/api/ingest', {
      method: 'POST',
      body: JSON.stringify({ raw_text: text, source }),
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
    });

    if (timer.current) clearInterval(timer.current);
    setBusy(false);
    if (res.ok) {
      setResult(res.data);
      onSubmitted();
    } else {
      setError(res.error);
    }
  }

  return (
    <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-3 text-left"
        aria-expanded={open}
      >
        <span className="text-sm font-semibold text-slate-900">New lead</span>
        <span className="text-xs text-slate-500">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-slate-500">Presets:</span>
            {PRESETS.map((p) => (
              <button
                key={p.label}
                type="button"
                className={btn.secondary}
                disabled={busy}
                onClick={() => {
                  setText(p.text);
                  setSource(p.source);
                }}
              >
                {p.label}
              </button>
            ))}
          </div>

          <textarea
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            placeholder="Paste an email, form submission, DM or call transcript…"
            className="w-full resize-y rounded-md border border-slate-300 px-3 py-2 text-sm focus:border-slate-500 focus:outline-none"
            disabled={busy}
          />

          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-700">
              Source
              <select
                value={source}
                onChange={(e) => setSource(e.target.value as Source)}
                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-sm"
                disabled={busy}
              >
                {SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className={btn.primary} onClick={submit} disabled={busy || text.trim() === ''}>
              {busy ? `Processing… ${elapsed}s` : 'Submit lead'}
            </button>
            {busy && (
              <span className="text-xs text-slate-500">
                Extracting with the LLM and running live DNS/website checks; this can take up to ~40s.
              </span>
            )}
          </div>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</div>
          )}

          {result && (
            <div className="space-y-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={result.status} />
                {result.duplicate && (
                  <span className="text-xs font-medium text-slate-700">
                    Duplicate: this lead was already submitted. Showing the original; no LLM call or webhook was made.
                  </span>
                )}
              </div>
              <p className="text-sm text-slate-800">{result.routing_reason}</p>
              <button type="button" className="text-sm font-medium text-blue-700 hover:underline" onClick={() => onOpen(result.lead_id)}>
                Open details and execution trace →
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
