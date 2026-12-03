'use client';

import { useCallback, useEffect, useState, type ReactNode } from 'react';
import {
  canRetryWebhook,
  DEGRADED_TRACE_STEP,
  EDITABLE_FIELDS,
  type EditableField,
  type LeadDetail,
  type TraceEvent,
  type WebhookStatus,
} from '@/lib/leads/types';
import { INTENTS, URGENCIES } from '@/lib/llm/schema';
import { api, btn, DegradedPill, Pill, relativeTime, StatusBadge, WebhookPill } from './ui';

type Draft = Record<EditableField, string>;
type Action = 'save' | 'approve' | 'reject' | 'retry';

const WEBHOOK_NOTE: Record<WebhookStatus, string> = {
  SENT: 'Webhook delivered.',
  FAILED: 'Webhook delivery failed; see the last response below.',
  NOT_SENT: 'Webhook not sent: no destination is configured in Settings.',
  PENDING: 'Webhook delivery is still in progress.',
};

const DOMAIN_METHOD_TEXT = { mx: 'via MX record', a: 'via A record only (no MX)' } as const;

const FIELD_LABEL: Record<EditableField, string> = {
  contact_name: 'Contact name',
  email: 'Email',
  company_name: 'Company',
  company_domain: 'Company domain',
  intent: 'Intent',
  urgency: 'Urgency',
  budget: 'Budget',
};

function toDraft(lead: LeadDetail): Draft {
  const x = lead.extracted;
  return {
    contact_name: x?.contact_name ?? '',
    email: x?.email ?? '',
    company_name: x?.company_name ?? '',
    company_domain: x?.company_domain ?? '',
    intent: x?.intent ?? 'UNKNOWN',
    urgency: x?.urgency ?? 'LOW',
    budget: x?.budget ?? '',
  };
}

function Section({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <section className="space-y-2 border-t border-slate-200 px-5 py-4">
      <div className="flex items-center justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="text-sm text-slate-900 break-words">{children}</dd>
    </>
  );
}

const Missing = () => <span className="text-amber-700 italic">missing</span>;
const val = (v: string | null | undefined) => (v === null || v === undefined || v === '' ? <Missing /> : v);
const yesNo = (b: boolean) => (b ? <span className="text-green-700">yes</span> : <span className="text-slate-600">no</span>);

function TraceTimeline({ trace }: { trace: TraceEvent[] }) {
  if (trace.length === 0) return <p className="text-sm text-slate-500">No trace events recorded.</p>;
  return (
    <ol className="relative space-y-3 border-l border-slate-200 pl-5">
      {trace.map((e, i) => (
        <li key={`${e.step}-${i}`} className="relative">
          <span
            className={`absolute -left-[27px] top-0.5 flex h-4 w-4 items-center justify-center rounded-full text-[10px] font-bold text-white ${
              e.ok ? 'bg-green-600' : 'bg-red-600'
            }`}
            aria-label={e.ok ? 'ok' : 'failed'}
          >
            {e.ok ? '✓' : '✕'}
          </span>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <span className="font-mono text-sm font-medium text-slate-900">{e.step}</span>
            {e.durationMs !== undefined && <span className="text-xs text-slate-500">{e.durationMs} ms</span>}
            <time className="font-mono text-xs text-slate-400" dateTime={e.at}>
              {new Date(e.at).toISOString().slice(11, 23)}Z
            </time>
          </div>
          {e.detail !== undefined && (
            <details className="mt-1">
              <summary className="cursor-pointer text-xs text-slate-500 hover:text-slate-800">detail</summary>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-slate-900 p-2 text-[11px] leading-snug text-slate-100">
                {JSON.stringify(e.detail, null, 2)}
              </pre>
            </details>
          )}
        </li>
      ))}
    </ol>
  );
}

export function DetailPanel({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [lead, setLead] = useState<LeadDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const load = useCallback(async () => {
    const res = await api<{ lead: LeadDetail }>(`/api/leads/${id}`);
    if (res.ok) {
      setLead(res.data.lead);
      setDraft(toDraft(res.data.lead));
      setLoadError(null);
    } else {
      setLoadError(res.error);
    }
  }, [id]);

  // Initial fetch. The parent remounts this panel per lead (key={id}), so no
  // reset is needed; `load` above is for refreshing from event handlers.
  useEffect(() => {
    const controller = new AbortController();
    void api<{ lead: LeadDetail }>(`/api/leads/${id}`, { signal: controller.signal }).then((res) => {
      if (controller.signal.aborted) return;
      if (res.ok) {
        setLead(res.data.lead);
        setDraft(toDraft(res.data.lead));
      } else {
        setLoadError(res.error);
      }
    });
    return () => controller.abort();
  }, [id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const original = lead ? toDraft(lead) : null;
  const dirtyFields = draft && original ? EDITABLE_FIELDS.filter((f) => draft[f] !== original[f]) : [];
  const dirty = dirtyFields.length > 0;

  async function act(kind: Action) {
    if (!draft) return;
    setBusy(kind);
    setMessage(null);
    const res =
      kind === 'save'
        ? await api<{ lead: LeadDetail; changed: string[] }>(`/api/leads/${id}`, {
            method: 'PATCH',
            body: JSON.stringify(Object.fromEntries(dirtyFields.map((f) => [f, draft[f]]))),
          })
        : await api<{ lead: LeadDetail }>(`/api/leads/${id}/${kind === 'retry' ? 'retry-webhook' : kind}`, {
            method: 'POST',
          });
    setBusy(null);
    if (!res.ok) {
      setMessage({ kind: 'error', text: res.error });
      if (res.status === 409) void load(); // someone else changed it; show the current state
      return;
    }
    const next = res.data.lead;
    setLead(next);
    setDraft(toDraft(next));
    const webhookNote = WEBHOOK_NOTE[next.webhookStatus];
    setMessage(
      kind === 'save'
        ? { kind: 'ok', text: 'Saved. Routing was not re-run.' }
        : kind === 'reject'
          ? { kind: 'ok', text: 'Rejected.' }
          : kind === 'approve'
            ? { kind: next.webhookStatus === 'FAILED' ? 'error' : 'ok', text: `Approved. ${webhookNote}` }
            : { kind: next.webhookStatus === 'SENT' ? 'ok' : 'error', text: `Retry finished. ${webhookNote}` },
    );
    onChanged();
  }

  const degraded = lead?.trace.some((e) => e.step === DEGRADED_TRACE_STEP) ?? false;
  const x = lead?.extracted ?? null;
  const en = lead?.enrichment ?? null;

  return (
    <div className="fixed inset-0 z-40 flex justify-end" role="dialog" aria-modal="true" aria-label="Lead details">
      <button type="button" className="absolute inset-0 bg-slate-900/30" aria-label="Close details" onClick={onClose} />
      <aside className="relative flex h-full w-full max-w-2xl flex-col overflow-y-auto bg-white shadow-xl">
        <header className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-200 bg-white px-5 py-3">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900">Lead details</h2>
            <p className="truncate font-mono text-[11px] text-slate-400">{id}</p>
          </div>
          <button type="button" className={btn.secondary} onClick={onClose}>
            Close
          </button>
        </header>

        {loadError && <p className="m-5 rounded-md bg-red-50 px-3 py-2 text-sm text-red-800">{loadError}</p>}
        {!lead && !loadError && <p className="m-5 text-sm text-slate-500">Loading lead…</p>}

        {lead && (
          <>
            {/* 1. Status + routing reason */}
            <section className="space-y-2 px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={lead.status} />
                {degraded && <DegradedPill />}
                <span className="text-xs text-slate-500">
                  {lead.source} · {relativeTime(lead.createdAt)} · {new Date(lead.createdAt).toLocaleString()}
                </span>
              </div>
              <p className="text-sm leading-relaxed text-slate-900">{lead.routingReason}</p>
              {message && (
                <p
                  className={`rounded-md px-3 py-2 text-sm ${
                    message.kind === 'ok' ? 'bg-green-50 text-green-800' : 'bg-red-50 text-red-800'
                  }`}
                  role="status"
                >
                  {message.text}
                </p>
              )}
            </section>

            {/* 2. Raw input */}
            <Section title="Raw input">
              <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md bg-slate-50 p-3 font-mono text-xs text-slate-800 ring-1 ring-slate-200">
                {lead.rawText}
              </pre>
              {lead.externalId && <p className="text-xs text-slate-500">external_id: {lead.externalId}</p>}
            </Section>

            {/* 3. Extracted */}
            <Section title="Extracted">
              {x ? (
                <>
                  {x.missing_fields.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-amber-50 px-3 py-2 ring-1 ring-amber-200">
                      <span className="text-xs font-medium text-amber-800">Missing fields:</span>
                      {x.missing_fields.map((f) => (
                        <Pill key={f} className="bg-amber-100 text-amber-800">
                          {f}
                        </Pill>
                      ))}
                    </div>
                  )}
                  <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5">
                    <Field label="Contact name">{val(x.contact_name)}</Field>
                    <Field label="Email">{val(x.email)}</Field>
                    <Field label="Company">{val(x.company_name)}</Field>
                    <Field label="Company domain">{val(x.company_domain)}</Field>
                    <Field label="Intent">{x.intent}</Field>
                    <Field label="Urgency">{x.urgency}</Field>
                    <Field label="Budget">{val(x.budget)}</Field>
                    <Field label="Confidence">{x.confidence_score.toFixed(2)}</Field>
                    <Field label="Summary">{x.summary || <Missing />}</Field>
                  </dl>
                </>
              ) : (
                <p className="text-sm text-slate-500">No extraction recorded (pipeline error; see trace).</p>
              )}
            </Section>

            {/* 4. Enrichment */}
            <Section title="Enrichment">
              {en ? (
                <>
                  <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5">
                    <Field label="Domain valid">
                      {yesNo(en.domain_valid)} <Pill className="ml-1 bg-slate-100 text-slate-700">{en.domain_outcome}</Pill>
                      {/* Leads stored before domain_method existed have no value here. */}
                      {en.domain_method && (
                        <span className={`ml-2 text-xs ${en.domain_method === 'mx' ? 'text-slate-600' : 'text-amber-700'}`}>
                          {DOMAIN_METHOD_TEXT[en.domain_method]}
                        </span>
                      )}
                    </Field>
                    <Field label="Free email">{yesNo(en.is_free_email)}</Field>
                    <Field label="Website live">
                      {yesNo(en.website_live)}
                      {en.website_status_code !== null && <span className="ml-2 text-slate-600">HTTP {en.website_status_code}</span>}
                    </Field>
                    <Field label="Website title">{en.website_title ?? <span className="text-slate-400">none</span>}</Field>
                    <Field label="Off-domain redirect">
                      {en.website_offdomain_redirect ? (
                        <span className="text-amber-700">yes: final URL left the company domain (likely parked)</span>
                      ) : (
                        'no'
                      )}
                    </Field>
                  </dl>
                  <div>
                    <p className="mb-1 text-xs text-slate-500">Enrichment errors ({en.enrichment_errors.length})</p>
                    {en.enrichment_errors.length > 0 ? (
                      <ul className="list-disc space-y-0.5 pl-5 text-sm text-red-800">
                        {en.enrichment_errors.map((err) => (
                          <li key={err} className="break-words font-mono text-xs">
                            {err}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-slate-500">none</p>
                    )}
                  </div>
                </>
              ) : (
                <p className="text-sm text-slate-500">No enrichment recorded (pipeline error; see trace).</p>
              )}
            </Section>

            {/* 5. Trace */}
            <Section title={`Execution trace (${lead.trace.length})`}>
              <TraceTimeline trace={lead.trace} />
            </Section>

            {/* 6. Webhook */}
            <Section
              title="Outbound webhook"
              aside={
                canRetryWebhook(lead.status, lead.webhookStatus) ? (
                  <button type="button" className={btn.secondary} onClick={() => act('retry')} disabled={busy !== null}>
                    {busy === 'retry' ? 'Retrying… (up to ~21s)' : 'Retry Webhook'}
                  </button>
                ) : undefined
              }
            >
              <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1.5">
                <Field label="Status">
                  <WebhookPill status={lead.webhookStatus} />
                </Field>
                <Field label="Attempts">{lead.webhookAttempts} total (across all deliveries)</Field>
                <Field label="Last response">
                  {lead.webhookLastResponse ? (
                    <pre className="max-h-32 overflow-auto whitespace-pre-wrap rounded bg-slate-50 p-2 font-mono text-xs">
                      {lead.webhookLastResponse}
                    </pre>
                  ) : (
                    <span className="text-slate-400">none</span>
                  )}
                </Field>
              </dl>
            </Section>

            {/* 7. Review (NEEDS_REVIEW only) */}
            {lead.status === 'NEEDS_REVIEW' && draft && (
              <Section title="Review">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {EDITABLE_FIELDS.map((f) => (
                    <label key={f} className="space-y-1 text-xs text-slate-600">
                      <span>{FIELD_LABEL[f]}</span>
                      {f === 'intent' || f === 'urgency' ? (
                        <select
                          value={draft[f]}
                          onChange={(e) => setDraft({ ...draft, [f]: e.target.value })}
                          className="block w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm text-slate-900"
                          disabled={busy !== null}
                        >
                          {(f === 'intent' ? INTENTS : URGENCIES).map((o) => (
                            <option key={o} value={o}>
                              {o}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <input
                          value={draft[f]}
                          onChange={(e) => setDraft({ ...draft, [f]: e.target.value })}
                          placeholder="empty = null"
                          className={`block w-full rounded-md border px-2 py-1.5 text-sm text-slate-900 ${
                            dirtyFields.includes(f) ? 'border-blue-400 bg-blue-50' : 'border-slate-300'
                          }`}
                          disabled={busy !== null}
                        />
                      )}
                    </label>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button type="button" className={btn.secondary} onClick={() => act('save')} disabled={!dirty || busy !== null}>
                    {busy === 'save' ? 'Saving…' : 'Save edits'}
                  </button>
                  <button type="button" className={btn.approve} onClick={() => act('approve')} disabled={dirty || busy !== null}>
                    {busy === 'approve' ? 'Approving…' : 'Approve'}
                  </button>
                  <button type="button" className={btn.reject} onClick={() => act('reject')} disabled={dirty || busy !== null}>
                    {busy === 'reject' ? 'Rejecting…' : 'Reject'}
                  </button>
                  {dirty && <span className="text-xs text-slate-500">Save or revert your edits before approving or rejecting.</span>}
                </div>
              </Section>
            )}
          </>
        )}
      </aside>
    </div>
  );
}
