/**
 * US-equity session helpers in ET wall clock, via the repo-wide
 * Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }) idiom
 * (see dropPartialBar in src/ideas/bars.ts). Market holidays are
 * deliberately not modeled — matching lastTradingDay(): on a holiday the
 * session gate opens but no fresh prints arrive, so quote-driven logic
 * stays quiet (stale quotes are filtered by trade date upstream) — with
 * ONE exception: nextTradingDay skips full-closure days, because there a
 * holiday-naive date acts as a hard gate (a daily bracket expiring on a
 * closed Monday would never be live-watched on its true first session).
 */

/** NYSE full-closure days (observed dates). Extend annually. */
const MARKET_HOLIDAYS = new Set<string>([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25',
  '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31',
  '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
]);

const ET_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

function parts(now: Date): { ymd: string; minutes: number } {
  const p = ET_FMT.formatToParts(now);
  const get = (type: string) => p.find((x) => x.type === type)?.value ?? '';
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: (parseInt(get('hour'), 10) || 0) * 60 + (parseInt(get('minute'), 10) || 0),
  };
}

/** Day of week (0=Sun … 6=Sat) for an ET calendar date. */
function dayOfWeek(ymd: string): number {
  return new Date(`${ymd}T12:00:00Z`).getUTCDay();
}

/** Today's ET calendar date (YYYY-MM-DD). */
export function etToday(now = new Date()): string {
  return parts(now).ymd;
}

/** ET calendar date and minutes after ET midnight. */
export function etClock(now = new Date()): { ymd: string; minutes: number } {
  return parts(now);
}

/** ET calendar date of an ISO timestamp — for quote-staleness checks. */
export function etDateOf(iso: string): string | null {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? parts(new Date(t)).ymd : null;
}

/** True during the regular session: 9:30 AM – 4:00 PM ET, Monday–Friday. */
export function isRegularSession(now = new Date()): boolean {
  const { ymd, minutes } = parts(now);
  const dow = dayOfWeek(ymd);
  return dow >= 1 && dow <= 5 && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
}

/** Next session strictly after an ET date — skips weekends AND full-closure holidays. */
export function nextTradingDay(ymd: string): string {
  let d = new Date(`${ymd}T12:00:00Z`);
  let out: string;
  do {
    d = new Date(d.getTime() + 86_400_000);
    out = d.toISOString().slice(0, 10);
  } while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || MARKET_HOLIDAYS.has(out));
  return out;
}

/** Last session strictly before an ET date — skips weekends AND full-closure holidays. */
export function prevTradingDay(ymd: string): string {
  let d = new Date(`${ymd}T12:00:00Z`);
  let out: string;
  do {
    d = new Date(d.getTime() - 86_400_000);
    out = d.toISOString().slice(0, 10);
  } while (d.getUTCDay() === 0 || d.getUTCDay() === 6 || MARKET_HOLIDAYS.has(out));
  return out;
}

/** Weekday that is not a full-closure holiday. */
export function isTradingDay(ymd: string): boolean {
  const dow = dayOfWeek(ymd);
  return dow >= 1 && dow <= 5 && !MARKET_HOLIDAYS.has(ymd);
}

/**
 * The CME Globex session a futures timestamp belongs to, dated by the day it
 * ends (the convention futures daily bars use; src/jack/futures.ts): 6 PM ET
 * to 5 PM ET the next day is one session. From 6 PM on a time belongs to the
 * next session, and so does any time on a weekend or a full-closure holiday,
 * so the Sunday 6 PM open is Monday's session (and Monday's week). The 5–6 PM
 * break counts with the session that just ended. A bare date (no time of day)
 * is its own session, or the next one when it isn't a trading day.
 */
export function futuresSessionOf(iso: string): string | null {
  if (!iso) return null;
  if (!iso.includes('T')) {
    const d = iso.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return null;
    return isTradingDay(d) ? d : nextTradingDay(d);
  }
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  const { ymd, minutes } = parts(new Date(t));
  return minutes < 18 * 60 && isTradingDay(ymd) ? ymd : nextTradingDay(ymd);
}

/** True once an instant is at/after the 4:00 PM ET close of session `ymd`. */
export function isAfterClose(iso: string, ymd: string): boolean {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return false;
  const p = parts(new Date(t));
  return p.ymd > ymd || (p.ymd === ymd && p.minutes >= 16 * 60);
}

/** True when an ISO timestamp falls before the 9:30 AM ET open of an ET date. */
export function isBeforeOpen(iso: string, ymd: string): boolean {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return false;
  const p = parts(new Date(t));
  return p.ymd < ymd || (p.ymd === ymd && p.minutes < 9 * 60 + 30);
}

/** ISO-8601 week id for an ET date, e.g. '2026-W30'. */
export function isoWeekId(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  // Shift to the Thursday of this ISO week; its year is the ISO year.
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const isoYear = d.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const week = Math.ceil(((d.getTime() - jan1) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, '0')}`;
}

/** The Friday of an ET date's ISO week — the last session a weekly-tag bracket is valid. */
export function isoWeekFriday(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  const day = d.getUTCDay() || 7; // Mon=1 … Sun=7
  d.setUTCDate(d.getUTCDate() + 5 - day);
  return d.toISOString().slice(0, 10);
}

/** Calendar month id, e.g. '2026-07'. */
export function monthId(ymd: string): string {
  return ymd.slice(0, 7);
}

/** Last calendar day of an ET date's month — monthly-tag bracket expiry. */
export function monthEnd(ymd: string): string {
  const [y, m] = ymd.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)); // day 0 of next month
  return last.toISOString().slice(0, 10);
}
