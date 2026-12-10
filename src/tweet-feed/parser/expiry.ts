/**
 * Expiry resolution for flow lines, relative to the tweet's date (never the
 * ingestion time, so a backfill or re-parse lands on the same dates):
 * - 'Month YYYY'   → the monthly: the third Friday of that month, or the
 *                    session before it when that Friday is a market holiday
 *                    (June 2027's third Friday is the observed Juneteenth, so
 *                    the June 2027 monthlies expire Thursday the 17th).
 * - 'Month'        → the monthly of the next occurrence of that month: this
 *                    year if it is still ahead, else next year.
 * - 'Month N[th]'  → that date in the next occurrence; a day already past rolls
 *                    to next year. Weeklies expire on Fridays, so a resolved
 *                    Saturday/Sunday is kept but flagged.
 * All arithmetic is in UTC on calendar dates; no local time zone leaks in.
 */

import { isTradingDay, prevTradingDay } from '../../util/market-hours';

export const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5,
  june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9,
  october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

/** Regex alternation of every month spelling, longest first so 'Sept' beats 'Sep'. */
export const MONTH_PATTERN = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

export function monthNumber(name: string): number | null {
  return MONTHS[name.toLowerCase()] ?? null;
}

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 0 = Sunday … 6 = Saturday, for a YYYY-MM-DD. */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

export function isWeekend(date: string): boolean {
  const w = weekday(date);
  return w === 0 || w === 6;
}

/** The third Friday of a month (the standard monthly date before holiday adjustment). */
export function thirdFriday(y: number, m: number): string {
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const firstFriday = 1 + ((5 - firstDow + 7) % 7);
  return ymd(y, m, firstFriday + 14);
}

/** The monthly expiry: the third Friday, or the session before it when the exchange is closed that day. */
export function monthlyExpiry(y: number, m: number): string {
  const friday = thirdFriday(y, m);
  return isTradingDay(friday) ? friday : prevTradingDay(friday);
}

const ET_PARTS = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });

/** An instant's US-Eastern calendar date, assembled from parts so no locale pattern is relied on. */
function etDate(t: Date): string {
  const parts = ET_PARTS.formatToParts(t);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** A timestamp with no UTC offset — SQLite's datetime('now') form, or a bare ISO time. */
const NAIVE_TIME = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)$/;

/**
 * A tweet's "today": a YYYY-MM-DD as given (checked to be a real date), or an
 * instant's US-Eastern calendar date. A timestamp without an offset is UTC —
 * every time this module stores is — never the machine's zone, so a re-parse
 * on another computer lands on the same date.
 */
export function tweetCalendarDate(input: string | Date): string {
  const bad = () => new Error(`tweetDate is not a date: ${String(input)}`);
  let t: Date;
  if (input instanceof Date) {
    t = input;
  } else {
    const s = input.trim();
    const ymdOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (ymdOnly) {
      const [y, m, d] = [Number(ymdOnly[1]), Number(ymdOnly[2]), Number(ymdOnly[3])];
      if (m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) throw bad();
      return s;
    }
    const naive = NAIVE_TIME.exec(s);
    t = new Date(naive ? `${naive[1]}T${naive[2]}Z` : s);
  }
  if (Number.isNaN(t.getTime())) throw bad();
  return etDate(t);
}

export interface ExpirySpec {
  month: number;
  /** Day of month for 'Month N' forms. */
  day?: number;
  /** Four-digit year for 'Month YYYY' (or 'Month N YYYY') forms. */
  year?: number;
}

export interface ResolvedExpiry {
  date: string | null;
  /** Parser flags for the note column: 'weekend-expiry', 'invalid-expiry'. */
  flags: string[];
}

export function resolveExpiry(spec: ExpirySpec, tweetDate: string): ResolvedExpiry {
  const thisYear = Number(tweetDate.slice(0, 4));
  const { month, day, year } = spec;

  if (day === undefined) {
    if (year !== undefined) return { date: monthlyExpiry(year, month), flags: [] };
    const thisYears = monthlyExpiry(thisYear, month);
    return { date: thisYears < tweetDate ? monthlyExpiry(thisYear + 1, month) : thisYears, flags: [] };
  }

  const inYear = (y: number): string | null => (day >= 1 && day <= daysInMonth(y, month) ? ymd(y, month, day) : null);
  let date: string | null;
  if (year !== undefined) {
    date = inYear(year);
  } else {
    date = inYear(thisYear);
    // Already past (or impossible this year) → next year, which may not have
    // the day either: Feb 29 from a 2027 post is 2028-02-29, from a 2026 post
    // nothing, and from March 2028 nothing — never the date already behind us.
    if (date === null || date < tweetDate) date = inYear(thisYear + 1);
  }
  if (date === null) return { date: null, flags: ['invalid-expiry'] };
  return { date, flags: isWeekend(date) ? ['weekend-expiry'] : [] };
}

/** OCC-style symbol per the spec: TICKER + YYMMDD + C|P + strike×1000 zero-padded to 8 digits. */
export function osiSymbol(ticker: string, expiryDate: string, right: 'C' | 'P', strike: number): string {
  const yymmdd = expiryDate.slice(2).replace(/-/g, '');
  return `${ticker}${yymmdd}${right}${String(Math.round(strike * 1000)).padStart(8, '0')}`;
}
