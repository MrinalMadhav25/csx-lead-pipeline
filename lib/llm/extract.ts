import { z } from 'zod';
import type { TraceEvent } from '@/db/schema';
import { regexExtract } from './fallback';
import { finalizeExtraction } from './normalize';
import {
  buildExtractionPrompt,
  buildRepairMessages,
  MAX_INPUT_CHARS,
  type ChatMessage,
} from './prompt';
import {
  callGemini,
  callGroq,
  DEFAULT_TIMEOUT_MS,
  type CallOptions,
  type ProviderResult,
} from './providers';
import { ExtractedSchema, LlmExtractionSchema, type Extracted, type LlmExtraction } from './schema';

/**
 * Extraction ladder. Never throws; always returns a usable result.
 *
 *   1. Groq  -> parse + validate
 *   2. Groq repair (only if step 1 returned text that failed parse/validation)
 *   3. Gemini (after step 2 fails, or after any provider failure in step 1)
 *   4. regexExtract, marked degraded
 *
 * The whole ladder shares one wall-clock budget so a lead cannot hang a request.
 */

export const EXTRACTION_BUDGET_MS = 35_000;
/** Not worth starting a call with less time than this left. */
const MIN_CALL_MS = 2_000;
const SNIPPET_MAX = 300;

export type ExtractInput = { rawText: string; source: string };

export type ExtractResult = {
  extracted: Extracted;
  /** true when every LLM attempt failed and the regex fallback was used. */
  degraded: boolean;
  /** Number of LLM calls made (0-3). */
  attempts: number;
  trace: TraceEvent[];
};

export type Provider = (messages: ChatMessage[], options?: CallOptions) => Promise<ProviderResult>;

/** Injectable for tests; production callers omit it. */
export type ExtractDeps = { groq: Provider; gemini: Provider };
const defaultDeps: ExtractDeps = { groq: callGroq, gemini: callGemini };

type ValidationOutcome =
  | { ok: true; data: LlmExtraction }
  | { ok: false; kind: 'invalid_json' | 'schema_validation'; error: string };

/** Accepts bare JSON or JSON wrapped in a ```json fence. */
function parseAndValidate(text: string): ValidationOutcome {
  const unfenced = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let json: unknown;
  try {
    json = JSON.parse(unfenced);
  } catch (err) {
    return {
      ok: false,
      kind: 'invalid_json',
      error: `Output is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const result = LlmExtractionSchema.safeParse(json);
  if (!result.success) {
    return { ok: false, kind: 'schema_validation', error: z.prettifyError(result.error) };
  }
  return { ok: true, data: result.data };
}

const snippet = (s: string) => (s.length > SNIPPET_MAX ? `${s.slice(0, SNIPPET_MAX)}…` : s);

type Attempt =
  | { kind: 'valid'; data: LlmExtraction }
  | { kind: 'invalid'; output: string; error: string }
  | { kind: 'provider_failed' }
  | { kind: 'skipped' };

export async function extract(
  { rawText, source }: ExtractInput,
  deps: ExtractDeps = defaultDeps,
): Promise<ExtractResult> {
  const trace: TraceEvent[] = [];
  let attempts = 0;
  const deadline = Date.now() + EXTRACTION_BUDGET_MS;

  const record = (step: string, ok: boolean, durationMs?: number, detail?: unknown) => {
    trace.push({
      step,
      at: new Date().toISOString(),
      ok,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(detail !== undefined ? { detail } : {}),
    });
  };

  /** One provider call + parse/validate, recorded as a single trace event. */
  const attempt = async (
    step: string,
    provider: Provider,
    messages: ChatMessage[],
  ): Promise<Attempt> => {
    const remaining = deadline - Date.now();
    if (remaining < MIN_CALL_MS) {
      record(step, false, 0, { reason: 'budget_exhausted', remainingMs: Math.max(0, remaining) });
      return { kind: 'skipped' };
    }
    attempts += 1;
    const started = Date.now();
    const res = await provider(messages, { timeoutMs: Math.min(DEFAULT_TIMEOUT_MS, remaining) });
    const durationMs = Date.now() - started;

    if (!res.ok) {
      record(step, false, durationMs, {
        reason: res.reason,
        ...(res.status !== undefined ? { status: res.status } : {}),
        ...(res.detail ? { snippet: snippet(res.detail) } : {}),
      });
      return { kind: 'provider_failed' };
    }

    const v = parseAndValidate(res.text);
    if (!v.ok) {
      record(step, false, durationMs, {
        reason: v.kind,
        error: snippet(v.error),
        snippet: snippet(res.text),
      });
      return { kind: 'invalid', output: res.text, error: v.error };
    }
    record(step, true, durationMs);
    return { kind: 'valid', data: v.data };
  };

  try {
    const prompt = buildExtractionPrompt(rawText, source);
    if (prompt.truncated) {
      record('input_truncated', true, undefined, {
        originalLength: prompt.originalLength,
        sentLength: MAX_INPUT_CHARS,
      });
    }

    let data: LlmExtraction | null = null;

    // 1. Groq
    const first = await attempt('llm.groq', deps.groq, prompt.messages);
    if (first.kind === 'valid') data = first.data;

    // 2. One repair call, only when Groq answered but the answer was bad.
    if (!data && first.kind === 'invalid') {
      const repair = await attempt(
        'llm.groq_repair',
        deps.groq,
        buildRepairMessages(prompt.messages, first.output, first.error),
      );
      if (repair.kind === 'valid') data = repair.data;
    }

    // 3. Gemini
    if (!data) {
      const fallback = await attempt('llm.gemini', deps.gemini, prompt.messages);
      if (fallback.kind === 'valid') data = fallback.data;
    }

    if (data) {
      const { extracted, notes } = finalizeExtraction(data, rawText);
      const final = ExtractedSchema.safeParse(extracted);
      if (final.success) {
        if (notes.ungrounded.length > 0 || notes.domainDerivedFromEmail) {
          record('normalize', true, undefined, notes);
        }
        return { extracted: final.data, degraded: false, attempts, trace };
      }
      record('normalize', false, undefined, { error: snippet(z.prettifyError(final.error)) });
    }
  } catch (err) {
    // Defensive: nothing above should throw, but a lead must never be lost.
    record('extract.unexpected_error', false, undefined, {
      error: snippet(err instanceof Error ? err.message : String(err)),
    });
  }

  // 4. Regex fallback. Degraded result, confidence 0, routes to review.
  const extracted = regexExtract(rawText);
  record('fallback.regex', true, 0, { email_found: extracted.email !== null });
  return { extracted, degraded: true, attempts, trace };
}
