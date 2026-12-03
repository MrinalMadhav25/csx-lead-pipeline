import type { ReactNode } from 'react';
import type { LeadStatus, WebhookStatus } from '@/lib/leads/types';

export const STATUS_LABEL: Record<LeadStatus, string> = {
  AUTO_QUALIFIED: 'Auto-Qualified',
  NEEDS_REVIEW: 'Needs Review',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};

const STATUS_STYLE: Record<LeadStatus, string> = {
  AUTO_QUALIFIED: 'bg-green-100 text-green-800 ring-green-600/20',
  APPROVED: 'bg-blue-100 text-blue-800 ring-blue-600/20',
  NEEDS_REVIEW: 'bg-amber-100 text-amber-800 ring-amber-600/20',
  REJECTED: 'bg-slate-200 text-slate-700 ring-slate-500/20',
};

export function StatusBadge({ status }: { status: LeadStatus }) {
  return (
    <span className={`inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STATUS_STYLE[status]}`}>
      {STATUS_LABEL[status]}
    </span>
  );
}

const WEBHOOK_STYLE: Record<WebhookStatus, string> = {
  NOT_SENT: 'bg-slate-100 text-slate-600',
  PENDING: 'bg-amber-100 text-amber-800',
  SENT: 'bg-green-100 text-green-800',
  FAILED: 'bg-red-100 text-red-700',
};

export function WebhookPill({ status }: { status: WebhookStatus }) {
  return <Pill className={WEBHOOK_STYLE[status]}>{status.replace('_', ' ').toLowerCase()}</Pill>;
}

export function Pill({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${className}`}>{children}</span>;
}

export function DegradedPill() {
  return (
    <Pill className="bg-red-100 text-red-700" >
      <span title="All LLM providers failed; fields came from the regex fallback">DEGRADED</span>
    </Pill>
  );
}

export function relativeTime(iso: string, now = Date.now()): string {
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86_400) return `${Math.round(s / 3600)}h ago`;
  if (s < 30 * 86_400) return `${Math.round(s / 86_400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

/** fetch + JSON with the API's `{ error }` shape surfaced as a message. Never throws. */
export async function api<T>(url: string, init?: RequestInit): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      ...init,
      headers: { 'content-type': 'application/json', ...init?.headers },
    });
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const msg =
        typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string'
          ? body.error
          : `request failed (HTTP ${res.status})`;
      return { ok: false, error: msg, status: res.status };
    }
    return { ok: true, data: body as T };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { ok: false, error: 'request cancelled', status: 0 };
    }
    if (err instanceof DOMException && err.name === 'TimeoutError') {
      return { ok: false, error: 'request timed out', status: 0 };
    }
    return { ok: false, error: 'network error; is the server running?', status: 0 };
  }
}

export const btn = {
  primary:
    'inline-flex items-center justify-center rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50',
  secondary:
    'inline-flex items-center justify-center rounded-md bg-white px-3 py-1.5 text-sm font-medium text-slate-700 ring-1 ring-inset ring-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50',
  approve:
    'inline-flex items-center justify-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-500 disabled:cursor-not-allowed disabled:opacity-50',
  reject:
    'inline-flex items-center justify-center rounded-md bg-white px-3 py-1.5 text-sm font-medium text-red-700 ring-1 ring-inset ring-red-300 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50',
};
