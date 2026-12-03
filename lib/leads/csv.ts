/**
 * RFC 4180 CSV writing with a formula-injection guard. Pure, no I/O.
 *
 * CSV INJECTION: raw_text and every extracted string are attacker-controlled
 * (anyone can POST a lead) and this file is meant to be opened in Excel or
 * Google Sheets. A cell that starts with = + - @ (or tab / CR, which some
 * spreadsheets strip before evaluating) is executed as a FORMULA, e.g.
 * =HYPERLINK("http://evil.com","click") renders a phishing link, and
 * DDE-style payloads have historically launched commands. Prefixing a single
 * quote forces the cell to be treated as text. This is a real vulnerability
 * class (OWASP "CSV Injection"), not cosmetic.
 */

const FORMULA_TRIGGERS = new Set(['=', '+', '-', '@', '\t', '\r']);

export function neutralizeFormula(value: string): string {
  return value.length > 0 && FORMULA_TRIGGERS.has(value[0]) ? `'${value}` : value;
}

export type CsvValue = string | number | boolean | null | undefined;

/** Guard first, then quote if the cell contains a quote, comma or newline. */
export function csvCell(value: CsvValue): string {
  if (value === null || value === undefined) return '';
  const s = typeof value === 'string' ? neutralizeFormula(value) : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function csvRow(values: CsvValue[]): string {
  return values.map(csvCell).join(',');
}
