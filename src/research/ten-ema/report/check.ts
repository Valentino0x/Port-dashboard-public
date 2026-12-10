/**
 * The report's number check, in the style of Daily Five's checkContent
 * (src/daily-five/write.ts: the same number pattern and supported() rules):
 * every number
 * in the report's text must come from the results — the run's statistics and
 * records, the spec's own parameters (the thresholds the text quotes), the
 * dates and the counts the text cites (StudyResults.facts). A rounded fact is
 * fine ("23.5%" for 23.4567), an invented one isn't. The rules are
 * write.ts's supported(), run over a sorted array (a full run's results hold
 * tens of thousands of numbers; write.ts scans its few facts linearly).
 *
 * What it can and can't catch: a count, a year, a date, a threshold or a
 * price the results don't hold is flagged. With that many statistics nearly
 * every two-decimal R between -3 and +3 is some fact, so it can't tell which
 * cell a small decimal belongs to: the tables are printed straight from the
 * results' fields for that reason.
 */
import { SPEC } from '../../../strategies/ten-ema';
import type { StudyResults } from '../results';

/** Ordinary report vocabulary ("10 EMA", "6+ bars", "1R", "2nd touch"). */
const VOCAB = [0, 0.5, 1, 2, 3, 4, 5, 6, 10, 20, 50, 52, 100, 200];

/**
 * A number in the text, signed: an optional sign (−, - or +) that follows the
 * start, a space or an opening bracket or punctuation (so the hyphens in
 * "2026-11-25" or "2-5" are no signs), then digits (thousands commas) and an
 * optional decimal part that don't follow a letter, a digit, '_' or '.', so
 * the digits inside a hash or an identifier ('f6d71d69…', 'k1.5') aren't read.
 */
export const NUMBER_RE = /(?:(?<=^|[\s(\[:;=,/|≈])([−+-]))?(?<![A-Za-z0-9_.])(\d+(?:,\d{3})*(?:\.\d+)?)/g;

const valueOf = (m: RegExpMatchArray): number => {
  const v = parseFloat(m[2].replace(/,/g, ''));
  return m[1] === '−' || m[1] === '-' ? -v : v;
};

function collect(v: unknown, out: Set<number>, depth = 0): void {
  if (depth > 40) return;
  if (typeof v === 'number' && Number.isFinite(v)) { out.add(v); return; }
  if (typeof v === 'string') {
    for (const m of v.matchAll(NUMBER_RE)) out.add(valueOf(m));
    return;
  }
  if (Array.isArray(v)) { for (const x of v) collect(x, out, depth + 1); return; }
  if (v && typeof v === 'object') {
    if (v instanceof Map) { for (const [k, x] of v) { collect(k, out, depth + 1); collect(x, out, depth + 1); } return; }
    for (const [k, x] of Object.entries(v)) { collect(k, out, depth + 1); collect(x, out, depth + 1); }
  }
}

/** Every number the report may print, signed. */
export function reportFacts(r: StudyResults): Set<number> {
  const out = new Set<number>(VOCAB);
  collect(r, out);
  collect(SPEC, out);
  return out;
}

export interface NumberCheck { unsupported: string[]; checked: number; context: string[] }

/**
 * write.ts supported(), signed: exact, within 0.0051, an integer rounding a
 * fact of magnitude >= 10, or a fact rounded to one decimal. A printed −0.19
 * needs a fact near −0.19; +0.19 never supports it.
 */
export function isSupported(n: number, sorted: Float64Array): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < n - 0.5) lo = m + 1; else hi = m; }
  for (let i = lo; i < sorted.length && sorted[i] <= n + 0.5; i++) {
    const f = sorted[i];
    if (f === n || Math.abs(f - n) < 0.0051) return true;
    if (Number.isInteger(n) && Math.round(f) === n && Math.abs(f - n) < 0.5 && Math.abs(f) >= 10) return true;
    if (Math.round(f * 10) / 10 === n) return true;
  }
  return false;
}

/** The numbers in `text` the results don't support (write.ts unsupportedNumbers' rules, signs compared). */
export function checkReport(text: string, facts: Set<number>): NumberCheck {
  const sorted = Float64Array.from(facts).sort();
  const bad: string[] = [];
  const context: string[] = [];
  let checked = 0;
  // Hashes and commit ids (12+ hex characters with a letter among them) are identifiers, not numbers.
  const plain = text.replace(/\b(?=[0-9a-f]*[a-f])[0-9a-f]{12,}\b/g, ' ');
  for (const m of plain.matchAll(NUMBER_RE)) {
    checked++;
    const n = valueOf(m);
    const shown = `${m[1] ?? ''}${m[2]}`;
    if (!isSupported(n, sorted) && !bad.includes(shown)) {
      bad.push(shown);
      const i = m.index ?? 0;
      context.push(plain.slice(Math.max(0, i - 40), i + m[0].length + 20).replace(/\s+/g, ' '));
    }
  }
  return { unsupported: bad, checked, context };
}
