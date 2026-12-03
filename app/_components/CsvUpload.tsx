'use client';

/**
 * Bulk CSV upload, orchestrated in the BROWSER on purpose.
 *
 * A server-side batch endpoint would hit the serverless wall-clock limit on a
 * 50-row file (each row can take seconds of LLM + DNS + HTTP work), and a
 * failed row would vanish inside a dead function. Driving the batch from the
 * client gives per-row status for free and isolates failures: every row is
 * its own POST /api/ingest, through the same lib/pipeline/run.ts as the web
 * form and the public webhook. The trade-off: closing the tab stops the
 * batch. A durable job queue is the production answer.
 */

import pLimit, { type LimitFunction } from 'p-limit';
import Papa from 'papaparse';
import { useEffect, useRef, useState } from 'react';
import type { IngestResponse, LeadStatus } from '@/lib/leads/types';
import { btn, Pill, StatusBadge } from './ui';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ROWS = 500;
const CONCURRENCY = 4;
const CLIENT_TIMEOUT_MS = 65_000;
const REQUIRED = ['source', 'raw_text'] as const;
const OPTIONAL = ['external_id'] as const;
const SOURCES = ['email', 'form', 'dm', 'transcript'] as const;

type RowStatus = 'pending' | 'processing' | 'done' | 'duplicate' | 'skipped' | 'failed';

type BatchRow = {
  n: number; // 1-based data row number (header excluded)
  source: string;
  rawText: string;
  externalId?: string;
  status: RowStatus;
  reason?: string;
  httpStatus?: number;
  lead?: { id: string; status: LeadStatus; label: string };
};

type Phase = 'idle' | 'ready' | 'running' | 'finished';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const STATUS_STYLE: Record<RowStatus, string> = {
  pending: 'bg-slate-100 text-slate-500',
  processing: 'bg-blue-100 text-blue-700',
  done: 'bg-green-100 text-green-800',
  duplicate: 'bg-violet-100 text-violet-800',
  skipped: 'bg-amber-100 text-amber-800',
  failed: 'bg-red-100 text-red-700',
};

/** The assignment's own sample rows, plus one malformed row to show isolation. */
function downloadSample() {
  const csv = Papa.unparse({
    fields: ['source', 'raw_text'],
    data: [
      [
        'email',
        "Hi, I'm Aarav from Northstar Robotics (northstar.ai). Need a custom workflow integration by next month, budget $12k. Reach me at aarav@northstar.ai",
      ],
      ['form', 'BUY CHEAP FOLLOWERS NOW CLICK HERE!!!'],
      ['dm', 'looking for help with a billing bug on our account, no email attached'],
      ['fax', 'Deliberately malformed: "fax" is not a valid source, so this row is skipped without a request'],
    ],
  });
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'sample-leads.csv';
  a.click();
  URL.revokeObjectURL(url);
}

function validateRow(
  n: number,
  raw: Record<string, string | undefined>,
  malformed: string | undefined,
): BatchRow {
  const source = (raw.source ?? '').trim().toLowerCase();
  const rawText = raw.raw_text ?? '';
  const externalId = raw.external_id?.trim() || undefined;
  const base = { n, source, rawText, externalId };

  const skip = (reason: string): BatchRow => ({ ...base, status: 'skipped', reason });
  if (malformed) return skip(malformed);
  if (raw.raw_text === undefined) return skip('raw_text missing (row has too few columns)');
  if (rawText.trim() === '') return skip('raw_text is empty or whitespace-only');
  if (source === '') return skip('source is missing');
  if (!(SOURCES as readonly string[]).includes(source)) {
    return skip(`source "${raw.source?.trim()}" is not one of ${SOURCES.join(', ')}`);
  }
  return { ...base, status: 'pending' };
}

export function CsvUpload({ onOpen, onCompleted }: { onOpen: (id: string) => void; onCompleted: () => void }) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [fileName, setFileName] = useState<string | null>(null);
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [notes, setNotes] = useState<string[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [headerError, setHeaderError] = useState<{ expected: string; found: string; missing: string[] } | null>(null);
  const [backoffUntil, setBackoffUntil] = useState<number | null>(null);
  const [aborting, setAborting] = useState(false);

  const limitRef = useRef<LimitFunction | null>(null);
  const abortRef = useRef(false);
  const pausedUntilRef = useRef(0);
  const recoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(
    () => () => {
      abortRef.current = true;
      if (recoverTimer.current) clearTimeout(recoverTimer.current);
    },
    [],
  );

  const update = (n: number, patch: Partial<BatchRow>) =>
    setRows((prev) => prev.map((r) => (r.n === n ? { ...r, ...patch } : r)));

  function reset() {
    setPhase('idle');
    setFileName(null);
    setRows([]);
    setNotes([]);
    setFileError(null);
    setHeaderError(null);
    setBackoffUntil(null);
    setAborting(false);
    if (inputRef.current) inputRef.current.value = '';
  }

  function onFile(file: File) {
    reset();
    setFileName(file.name);
    if (!file.name.toLowerCase().endsWith('.csv')) {
      setFileError(`"${file.name}" is not a .csv file.`);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setFileError(`File is ${(file.size / 1024 / 1024).toFixed(1)}MB; the limit is 2MB.`);
      return;
    }

    const originalHeaders: string[] = [];
    // Rows are collected with `step`, not from `complete`, because Papa's
    // whole-file error list reports quote errors with an off-by-one row
    // number (MissingQuotes points one past the broken row). In step mode
    // each row arrives with its own errors attached, so a malformed row is
    // identified exactly and isolated without touching its neighbours.
    const parsedRows: { data: Record<string, string | undefined>; quoteError: string | null }[] = [];
    let readError: string | null = null;
    Papa.parse<Record<string, string | undefined>>(file, {
      header: true,
      skipEmptyLines: 'greedy',
      transformHeader: (h) => {
        originalHeaders.push(h);
        return h.trim().toLowerCase();
      },
      step: (r) => {
        const q = r.errors.find((e) => e.type === 'Quotes');
        parsedRows.push({
          data: r.data,
          quoteError: q
            ? q.code === 'MissingQuotes'
              ? 'malformed CSV row: unterminated quote (the rest of the file is read as one field)'
              : 'malformed CSV row: stray or unbalanced quote'
            : null,
        });
      },
      error: (err) => {
        readError = err.message;
      },
      complete: () => {
        if (readError) {
          setFileError(`Could not read the file: ${readError}`);
          return;
        }
        // From the header itself, so a header-only file is not misreported as a mismatch.
        const fields = originalHeaders.map((h) => h.trim().toLowerCase()).filter((f) => f !== '');
        const missing = REQUIRED.filter((r) => !fields.includes(r));
        if (missing.length > 0) {
          setHeaderError({
            expected: `${REQUIRED.join(', ')} (optional: ${OPTIONAL.join(', ')})`,
            found: originalHeaders.length > 0 ? originalHeaders.map((h) => (h === '' ? '(blank)' : h)).join(', ') : '(no header row)',
            missing: [...missing],
          });
          return;
        }

        const nextNotes: string[] = [];
        const known: readonly string[] = [...REQUIRED, ...OPTIONAL];
        const unknown = fields.filter((f) => !known.includes(f));
        if (unknown.length > 0) nextNotes.push(`Ignoring unknown column${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}.`);

        let data = parsedRows;
        if (data.length > MAX_ROWS) {
          nextNotes.push(`File has ${data.length} rows; processing the first ${MAX_ROWS}.`);
          data = data.slice(0, MAX_ROWS);
        }
        if (data.length === 0) {
          setFileError('The file has a valid header but no data rows.');
          return;
        }

        setNotes(nextNotes);
        // An unreadable row is skipped, never sent: it would ship garbage
        // (possibly the rest of the file) to the LLM as one lead.
        setRows(data.map((r, i) => validateRow(i + 1, r.data, r.quoteError ?? undefined)));
        setPhase('ready');
      },
    });
  }

  function applyBackoff(seconds: number) {
    const limit = limitRef.current;
    if (!limit || !Number.isFinite(seconds) || seconds <= 0) return;
    limit.concurrency = 1;
    const until = Math.max(pausedUntilRef.current, Date.now() + seconds * 1000);
    pausedUntilRef.current = until;
    setBackoffUntil(until);
    if (recoverTimer.current) clearTimeout(recoverTimer.current);
    recoverTimer.current = setTimeout(() => {
      limit.concurrency = CONCURRENCY;
      setBackoffUntil(null);
    }, until - Date.now());
  }

  async function processRow(row: BatchRow) {
    // Global gate: while backing off, no new row starts.
    while (Date.now() < pausedUntilRef.current && !abortRef.current) await sleep(250);
    if (abortRef.current) {
      update(row.n, { status: 'skipped', reason: 'not started: batch aborted' });
      return;
    }
    update(row.n, { status: 'processing' });

    try {
      const res = await fetch('/api/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          raw_text: row.rawText,
          source: row.source,
          ...(row.externalId ? { external_id: row.externalId } : {}),
        }),
        signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
      });
      const backoff = res.headers.get('x-llm-backoff');
      if (backoff) applyBackoff(Number(backoff));

      const body: unknown = await res.json().catch(() => null);
      if (res.status === 201 || res.status === 200) {
        const lead = body as IngestResponse;
        update(row.n, {
          status: lead.duplicate ? 'duplicate' : 'done',
          httpStatus: res.status,
          lead: {
            id: lead.lead_id,
            status: lead.status,
            label: lead.extracted?.company_name ?? lead.extracted?.email ?? '–',
          },
        });
      } else {
        const msg =
          typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
            ? body.error
            : 'request failed';
        update(row.n, { status: 'failed', httpStatus: res.status, reason: msg });
      }
    } catch (err) {
      const timedOut = err instanceof DOMException && err.name === 'TimeoutError';
      update(row.n, { status: 'failed', httpStatus: 0, reason: timedOut ? 'timed out' : 'network error' });
    }
  }

  async function start() {
    abortRef.current = false;
    pausedUntilRef.current = 0;
    setAborting(false);
    setPhase('running');
    const limit = pLimit(CONCURRENCY);
    limitRef.current = limit;
    // Rows were validated at parse time; only valid ones are sent.
    await Promise.all(rows.filter((r) => r.status === 'pending').map((r) => limit(() => processRow(r))));
    if (recoverTimer.current) clearTimeout(recoverTimer.current);
    setBackoffUntil(null);
    setPhase('finished');
    onCompleted();
  }

  const count = (s: RowStatus) => rows.filter((r) => r.status === s).length;
  const finishedCount = rows.filter((r) => !['pending', 'processing'].includes(r.status)).length;
  const routed = (s: LeadStatus) => rows.filter((r) => r.status === 'done' && r.lead?.status === s).length;
  const toSend = rows.filter((r) => r.status === 'pending').length;

  return (
    <section className="rounded-lg border border-slate-200 bg-white shadow-sm">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-4 py-3 text-left"
        aria-expanded={open}
      >
        <span className="text-sm font-semibold text-slate-900">Bulk CSV upload</span>
        <span className="text-xs text-slate-500">{open ? 'Hide' : 'Show'}</span>
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <input
              ref={inputRef}
              type="file"
              accept=".csv,text/csv"
              disabled={phase === 'running'}
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onFile(f);
              }}
              className="text-sm file:mr-3 file:rounded-md file:border-0 file:bg-slate-100 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-slate-700 hover:file:bg-slate-200"
              aria-label="Choose a CSV file"
            />
            <button type="button" onClick={downloadSample} className="text-sm font-medium text-blue-700 hover:underline">
              Download sample CSV
            </button>
            <span className="text-xs text-slate-500">
              Columns: <span className="font-mono">source, raw_text</span>, optional <span className="font-mono">external_id</span>. Max 2MB, 500 rows.
            </span>
          </div>

          {fileError && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">{fileError}</p>}

          {headerError && (
            <div className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-800" role="alert">
              <p className="font-medium">Header mismatch in {fileName}. Nothing was uploaded.</p>
              <p>
                Expected columns: <span className="font-mono">{headerError.expected}</span>
              </p>
              <p>
                Found columns: <span className="font-mono">{headerError.found}</span>
              </p>
              <p>
                Missing: <span className="font-mono">{headerError.missing.join(', ')}</span>
              </p>
            </div>
          )}

          {notes.map((n) => (
            <p key={n} className="rounded-md bg-slate-50 px-3 py-1.5 text-xs text-slate-600 ring-1 ring-slate-200">
              {n}
            </p>
          ))}

          {rows.length > 0 && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                {phase === 'ready' && (
                  <button type="button" className={btn.primary} onClick={() => void start()} disabled={toSend === 0}>
                    Upload {toSend} valid row{toSend === 1 ? '' : 's'}
                    {count('skipped') > 0 ? ` (${count('skipped')} skipped)` : ''}
                  </button>
                )}
                {phase === 'running' && (
                  <button
                    type="button"
                    className={btn.reject}
                    disabled={aborting}
                    onClick={() => {
                      abortRef.current = true;
                      setAborting(true);
                    }}
                  >
                    {aborting ? 'Aborting… (finishing in-flight rows)' : 'Abort'}
                  </button>
                )}
                {(phase === 'ready' || phase === 'finished') && (
                  <button type="button" className={btn.secondary} onClick={reset}>
                    Choose another file
                  </button>
                )}
                <span className="text-xs text-slate-500">{fileName}</span>
              </div>

              {backoffUntil && (
                <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 ring-1 ring-amber-200" role="status">
                  Rate limited by the LLM provider, slowing down: concurrency dropped to 1 and new rows paused for a few seconds.
                </p>
              )}

              {(phase === 'running' || phase === 'finished') && (
                <div className="space-y-1">
                  <div className="flex justify-between text-xs text-slate-600">
                    <span>
                      {finishedCount} of {rows.length} rows
                    </span>
                    <span className="space-x-2">
                      <span>done {count('done')}</span>
                      <span>duplicate {count('duplicate')}</span>
                      <span>skipped {count('skipped')}</span>
                      <span>failed {count('failed')}</span>
                      <span>processing {count('processing')}</span>
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-slate-100">
                    <div
                      className="h-full bg-slate-800 transition-all"
                      style={{ width: `${(finishedCount / rows.length) * 100}%` }}
                    />
                  </div>
                </div>
              )}

              {phase === 'finished' && (
                <div className="flex flex-wrap gap-x-4 gap-y-1 rounded-md bg-slate-50 px-3 py-2 text-sm ring-1 ring-slate-200" role="status">
                  <span className="font-medium text-slate-900">Batch complete:</span>
                  <span>auto-qualified {routed('AUTO_QUALIFIED')}</span>
                  <span>needs review {routed('NEEDS_REVIEW')}</span>
                  <span>rejected {routed('REJECTED')}</span>
                  <span>duplicates {count('duplicate')}</span>
                  <span>skipped {count('skipped')}</span>
                  <span>failed {count('failed')}</span>
                </div>
              )}

              <div className="max-h-96 overflow-auto rounded-md ring-1 ring-slate-200">
                <table className="w-full text-left text-sm">
                  <thead className="sticky top-0 bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
                    <tr>
                      <th className="px-3 py-1.5 font-medium">Row</th>
                      <th className="px-3 py-1.5 font-medium">Source</th>
                      <th className="px-3 py-1.5 font-medium">Text</th>
                      <th className="px-3 py-1.5 font-medium">State</th>
                      <th className="px-3 py-1.5 font-medium">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {rows.map((r) => (
                      <tr key={r.n} className="align-top">
                        <td className="px-3 py-1.5 tabular-nums text-slate-500">{r.n}</td>
                        <td className="px-3 py-1.5 text-slate-600">{r.source || '–'}</td>
                        <td className="max-w-[18rem] truncate px-3 py-1.5 text-slate-700" title={r.rawText}>
                          {r.rawText.trim() === '' ? <span className="text-slate-400">(empty)</span> : r.rawText.slice(0, 120)}
                        </td>
                        <td className="px-3 py-1.5">
                          <Pill className={STATUS_STYLE[r.status]}>{r.status}</Pill>
                        </td>
                        <td className="px-3 py-1.5">
                          {r.lead && (r.status === 'done' || r.status === 'duplicate') ? (
                            <button
                              type="button"
                              className="flex items-center gap-2 text-left hover:underline"
                              onClick={() => r.lead && onOpen(r.lead.id)}
                            >
                              <StatusBadge status={r.lead.status} />
                              <span className="text-slate-700">{r.lead.label}</span>
                            </button>
                          ) : r.status === 'failed' ? (
                            <span className="text-red-700">
                              {r.httpStatus ? `HTTP ${r.httpStatus}: ` : ''}
                              {r.reason}
                            </span>
                          ) : r.reason ? (
                            <span className="text-amber-800">{r.reason}</span>
                          ) : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
