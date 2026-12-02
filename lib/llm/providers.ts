import { z } from 'zod';
import type { ChatMessage } from './prompt';

/**
 * Plain-fetch clients for Groq and Gemini. No vendor SDKs, so the fallback
 * logic in extract.ts reads in one place. These functions never throw:
 * callers branch on `ok`.
 */

export type ProviderFailureReason =
  | 'timeout' // our AbortController fired
  | 'rate_limit' // 429
  | 'auth' // 401 / 403
  | 'server' // 5xx
  | 'network' // DNS / connection / TLS error
  | 'bad_request' // other 4xx (bad model name, malformed request)
  | 'empty_response' // 2xx but no usable text (e.g. safety block)
  | 'config'; // API key not set

export type ProviderResult =
  | { ok: true; text: string }
  | { ok: false; reason: ProviderFailureReason; status?: number; detail?: string };

export type CallOptions = { timeoutMs?: number };

export const DEFAULT_TIMEOUT_MS = 15_000;
const DETAIL_MAX = 200;

function reasonForStatus(status: number): ProviderFailureReason {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status >= 500) return 'server';
  return 'bad_request';
}

/** POST JSON with a hard timeout covering both the request and reading the body. */
async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ ok: true; json: unknown } | Extract<ProviderResult, { ok: false }>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        reason: reasonForStatus(res.status),
        status: res.status,
        detail: text.slice(0, DETAIL_MAX),
      };
    }
    try {
      return { ok: true, json: JSON.parse(text) };
    } catch {
      return { ok: false, reason: 'empty_response', status: res.status, detail: 'non-JSON envelope' };
    }
  } catch (err) {
    if (controller.signal.aborted) {
      return { ok: false, reason: 'timeout', detail: `no response within ${timeoutMs}ms` };
    }
    return {
      ok: false,
      reason: 'network',
      detail: (err instanceof Error ? err.message : String(err)).slice(0, DETAIL_MAX),
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- Groq

const GroqEnvelope = z.object({
  choices: z
    .array(z.object({ message: z.object({ content: z.string().nullable() }) }))
    .min(1),
});

export async function callGroq(
  messages: ChatMessage[],
  options: CallOptions = {},
): Promise<ProviderResult> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return { ok: false, reason: 'config', detail: 'GROQ_API_KEY is not set' };

  const res = await postJson(
    'https://api.groq.com/openai/v1/chat/completions',
    { authorization: `Bearer ${apiKey}` },
    {
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
      messages,
      temperature: 0,
      max_tokens: 2048, // reasoning models spend part of this before the answer
      response_format: { type: 'json_object' },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!res.ok) return res;

  const parsed = GroqEnvelope.safeParse(res.json);
  const content = parsed.success ? parsed.data.choices[0].message.content : null;
  if (!content) {
    return { ok: false, reason: 'empty_response', detail: 'no message content in Groq response' };
  }
  return { ok: true, text: content };
}

// -------------------------------------------------------------- Gemini

const GeminiEnvelope = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({ parts: z.array(z.object({ text: z.string().optional() })).optional() })
          .optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
});

export async function callGemini(
  messages: ChatMessage[],
  options: CallOptions = {},
): Promise<ProviderResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { ok: false, reason: 'config', detail: 'GEMINI_API_KEY is not set' };

  const model = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));

  const res = await postJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    // Key in a header, not the query string, so it never lands in URL logs.
    { 'x-goog-api-key': apiKey },
    {
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      contents,
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    },
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  if (!res.ok) return res;

  const parsed = GeminiEnvelope.safeParse(res.json);
  if (!parsed.success) {
    return { ok: false, reason: 'empty_response', detail: 'unexpected Gemini response shape' };
  }
  const candidate = parsed.data.candidates?.[0];
  const text = (candidate?.content?.parts ?? []).map((p) => p.text ?? '').join('');
  if (!text) {
    const why =
      parsed.data.promptFeedback?.blockReason ?? candidate?.finishReason ?? 'no candidates';
    return { ok: false, reason: 'empty_response', detail: `no text from Gemini (${why})` };
  }
  return { ok: true, text };
}
