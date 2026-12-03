import { createHash } from 'node:crypto';

/**
 * Dedupe key for a lead. Pure, no I/O.
 *
 * `source` is deliberately EXCLUDED: the spec treats the same lead arriving
 * via the UI, a CSV row, and the webhook as one lead, so the channel must
 * not change the hash.
 *
 * An external_id, when present, is the caller's own identity for the record
 * and wins over the text (a CRM re-sending record 42 with a typo fix is
 * still record 42). Prefixes keep the two key spaces from colliding.
 */

// Zero-width space/joiners, word joiner, BOM. Invisible, so they must not
// make two visually identical submissions hash differently.
const ZERO_WIDTH = /[​-‍⁠﻿]/g;

export function normalizeForDedupe(rawText: string): string {
  return rawText.replace(ZERO_WIDTH, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export function dedupeHash({ rawText, externalId }: { rawText: string; externalId?: string | null }): string {
  const ext = externalId?.trim();
  return ext ? sha256(`ext:${ext}`) : sha256(`txt:${normalizeForDedupe(rawText)}`);
}
