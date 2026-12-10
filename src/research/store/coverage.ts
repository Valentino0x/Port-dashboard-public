/**
 * Coverage checks over the research store (the pure part first, the store
 * readers after).
 *
 *  - dailyGaps: a symbol's daily dates against SPY's session calendar, inside
 *    the symbol's own first..last (before a listing or after a delisting is not
 *    a gap). Futures and indexes can have sessions SPY doesn't ("extra"). The
 *    summary is saved on the symbol each time its daily series is written
 *    (saveDailyGaps), so the all-symbols report reads summaries, never blobs.
 *  - reconcileMonth: per month, the 15-minute bars against the daily bars of
 *    the same sessions: the session's last 15-minute close equals the daily
 *    close within a tick; 15-minute highs / lows stay inside the daily range
 *    (within a tick); the volume sum is within `volTol` of the daily volume;
 *    and the session has the bars it should: 26 in a stock's regular session
 *    (14 on an NYSE 1 PM early close), 92 in a Globex day (sessions next to a
 *    holiday or an early close aren't counted, their hours vary). Sessions with
 *    15-minute bars but no daily bar, and daily sessions inside the 15-minute
 *    span with no 15-minute bars, are listed too. A missing bar is also what a
 *    lost page boundary looks like, so this is the check that would show one.
 *
 * Reports, not gates: nothing here changes stored bars. symbolCoverage reads a
 * symbol's month blobs one at a time and yields between them, so it can run in
 * a request or the fetch job without holding the event loop.
 */
import { isBusinessDay, isEarlyClose, prevBusinessDay, addDays, dow } from '../../calendar/mechanics';
import { getResearchDb } from './db';
import { DailyLike, RBar } from './pack';
import { SessionKind, sessionKindOf, sessionOfBar } from './resample';
import { dailyStamp, getSymbol, m15Months, patchSymbol, readDaily, readM15Month, SymbolKind } from './store';

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

// ── Ticks ──

/** Price increments of the futures roots, in TradeStation's units (/6J's @JY is quoted ×100). */
const FUTURES_TICK: Record<string, number> = {
  '/ES': 0.25, '/NQ': 0.25, '/RTY': 0.1, '/GC': 0.1, '/SI': 0.005, '/HG': 0.0005,
  '/ZN': 1 / 64, '/ZB': 1 / 32, '/ZC': 0.25, '/ZW': 0.25, '/ZS': 0.25, '/6J': 0.00005, '/6E': 0.00005,
};

/** The tick a price comparison allows: a futures root's increment, else a cent (a hundredth of a cent under $1). */
export function tickFor(symbol: string, kind: SymbolKind | SessionKind, price: number): number {
  if (sessionKindOf(kind) === 'future') return FUTURES_TICK[symbol] ?? Math.max(1e-4 * Math.abs(price), 1e-6);
  return Math.abs(price) < 1 ? 0.0001 : 0.01;
}

// ── Bars per session ──

export const STOCK_SESSION_BARS = 26;
export const EARLY_CLOSE_BARS = 14;
export const FUTURES_SESSION_BARS = 92;

/** The weekday before a date (Friday for a Monday). */
function prevWeekday(ymd: string): string {
  let d = addDays(ymd, -1);
  while (dow(d) === 0 || dow(d) === 6) d = addDays(d, -1);
  return d;
}

/**
 * How many 15-minute bars a full session has, or null when it can't be said:
 * a stock's regular session 26 (14 on an NYSE early close); a Globex day 92,
 * except a session on an early close or right after a holiday (abbreviated or
 * holiday hours, sometimes two opens dated the same session).
 */
export function expectedBars(session: string, kind: SessionKind): number | null {
  if (!isBusinessDay(session)) return null;
  if (kind === 'stock') return isEarlyClose(session) ? EARLY_CLOSE_BARS : STOCK_SESSION_BARS;
  if (isEarlyClose(session) || prevBusinessDay(session) !== prevWeekday(session) || isEarlyClose(prevBusinessDay(session))) return null;
  return FUTURES_SESSION_BARS;
}

// ── Daily gaps ──

export interface GapReport {
  from: string | null;
  to: string | null;
  /** Calendar sessions inside from..to. */
  expected: number;
  present: number;
  missing: string[];
  /** Symbol sessions the calendar doesn't have (inside the calendar's span). */
  extra: string[];
}

export function dailyGaps(dates: string[], calendar: string[]): GapReport {
  if (!dates.length) return { from: null, to: null, expected: 0, present: 0, missing: [], extra: [] };
  const have = new Set(dates);
  const cal = new Set(calendar);
  const from = dates[0];
  const to = dates[dates.length - 1];
  const inSpan = calendar.filter((d) => d >= from && d <= to);
  const missing = inSpan.filter((d) => !have.has(d));
  const calFrom = calendar[0] ?? '';
  const calTo = calendar[calendar.length - 1] ?? '';
  const extra = dates.filter((d) => d >= calFrom && d <= calTo && !cal.has(d));
  return { from, to, expected: inSpan.length, present: inSpan.length - missing.length, missing, extra };
}

// ── 15m vs daily ──

export interface ReconOptions {
  /** A tick for a price (default tickFor's rules for a stock). */
  tick?: (price: number) => number;
  /** Relative volume tolerance (default 0.10). */
  volTol?: number;
}

export interface MonthRecon {
  ym: string;
  /** Sessions with 15-minute bars this month. */
  sessions: number;
  /** Of those, sessions with a daily bar to compare. */
  compared: number;
  closeMismatches: { session: string; m15Close: number; dailyClose: number }[];
  rangeViolations: { session: string; m15High: number; m15Low: number; dailyHigh: number; dailyLow: number }[];
  volumeMismatches: { session: string; m15Volume: number; dailyVolume: number; ratio: number }[];
  /** Sessions whose 15-minute bar count isn't the full session's (expectedBars). */
  barCountMismatches: { session: string; bars: number; expected: number }[];
  /** 15-minute sessions with no daily bar. */
  noDaily: string[];
  /** Daily sessions inside the symbol's 15-minute span with no 15-minute bars. */
  no15m: string[];
}

interface SessionAgg { last: number; lastT: number; high: number; low: number; volume: number; bars: number }

/** Group 15-minute bars (t = start) by session for a kind; bars outside the session are left out. */
export function sessionsOf(bars: RBar[], kind: SessionKind): Map<string, SessionAgg> {
  const out = new Map<string, SessionAgg>();
  for (const b of bars) {
    const s = sessionOfBar(b.t, kind);
    if (!s) continue;
    const a = out.get(s);
    if (!a) out.set(s, { last: b.c, lastT: b.t, high: b.h, low: b.l, volume: b.v, bars: 1 });
    else {
      if (b.t >= a.lastT) { a.last = b.c; a.lastT = b.t; }
      a.high = Math.max(a.high, b.h);
      a.low = Math.min(a.low, b.l);
      a.volume += b.v;
      a.bars++;
    }
  }
  return out;
}

/**
 * Reconcile one month's 15-minute bars against the daily bars. `spanFrom` /
 * `spanTo` bound the sessions where a missing 15-minute session counts (the
 * symbol's whole 15-minute span), so a month at the edge isn't padded with
 * sessions the store never asked for; the bar count isn't checked on the
 * span's first and last session (a page or the floor can cut them).
 */
export function reconcileMonth(
  ym: string, m15: RBar[], daily: Map<string, DailyLike>, kind: SessionKind,
  opts: ReconOptions & { spanFrom?: string; spanTo?: string } = {},
): MonthRecon {
  const tick = opts.tick ?? ((p: number) => tickFor('', 'stock', p));
  const volTol = opts.volTol ?? 0.1;
  const eps = 1e-9;
  const sessions = sessionsOf(m15, kind);
  const r: MonthRecon = {
    ym, sessions: sessions.size, compared: 0, closeMismatches: [], rangeViolations: [], volumeMismatches: [], barCountMismatches: [], noDaily: [], no15m: [],
  };
  for (const [session, a] of [...sessions].sort((x, y) => (x[0] < y[0] ? -1 : 1))) {
    const want = session === opts.spanFrom || session === opts.spanTo ? null : expectedBars(session, kind);
    if (want !== null && a.bars !== want) r.barCountMismatches.push({ session, bars: a.bars, expected: want });
    const d = daily.get(session);
    if (!d) { r.noDaily.push(session); continue; }
    r.compared++;
    const t = tick(d.close);
    if (Math.abs(a.last - d.close) > t + eps) r.closeMismatches.push({ session, m15Close: a.last, dailyClose: d.close });
    if (a.high > d.high + t + eps || a.low < d.low - t - eps) {
      r.rangeViolations.push({ session, m15High: a.high, m15Low: a.low, dailyHigh: d.high, dailyLow: d.low });
    }
    const ratio = d.volume > 0 ? a.volume / d.volume : a.volume > 0 ? Infinity : 1;
    if (Math.abs(ratio - 1) > volTol) r.volumeMismatches.push({ session, m15Volume: a.volume, dailyVolume: d.volume, ratio });
  }
  for (const [session] of daily) {
    if (session.slice(0, 7) !== ym || sessions.has(session)) continue;
    if (opts.spanFrom && session < opts.spanFrom) continue;
    if (opts.spanTo && session > opts.spanTo) continue;
    r.no15m.push(session);
  }
  r.no15m.sort();
  return r;
}

// ── The calendar and saved gap summaries ──

export const CALENDAR_SYMBOL = 'SPY';

let calendarMemo: { key: string; dates: string[] } | null = null;

/** SPY's stored daily sessions (memoized on SPY's row count and fetch time, read from the columns before the blob). */
export function sessionCalendar(): string[] {
  const stamp = dailyStamp(CALENDAR_SYMBOL);
  if (!stamp) return [];
  const key = `${stamp.bar_count}|${stamp.fetched_at}`;
  if (calendarMemo?.key !== key) calendarMemo = { key, dates: readDaily(CALENDAR_SYMBOL).map((b) => b.date) };
  return calendarMemo.dates;
}

export interface DailyGapSummary {
  from: string | null;
  to: string | null;
  missing: number;
  extra: number;
  firstMissing: string | null;
  /** The calendar's last session when this was computed. */
  calendarTo: string | null;
  checkedAt: string;
}

/**
 * Compute a symbol's daily gaps against SPY's calendar and save them on the
 * symbol (rb_symbols.daily_gaps): called whenever its daily series is written,
 * one blob read. Null (nothing saved) until SPY's daily bars are stored.
 */
export function saveDailyGaps(symbol: string, daily?: DailyLike[]): DailyGapSummary | null {
  const bars = daily ?? readDaily(symbol);
  const calendar = symbol === CALENDAR_SYMBOL ? bars.map((b) => b.date) : sessionCalendar();
  if (!bars.length || !calendar.length) return null;
  const g = dailyGaps(bars.map((b) => b.date), calendar);
  const s: DailyGapSummary = {
    from: g.from, to: g.to, missing: g.missing.length, extra: g.extra.length, firstMissing: g.missing[0] ?? null,
    calendarTo: calendar[calendar.length - 1] ?? null, checkedAt: new Date().toISOString(),
  };
  patchSymbol(symbol, { daily_gaps: JSON.stringify(s) });
  return s;
}

/** Every symbol's saved daily-gap summary, worst first: rb_symbols only, no blob is read. */
export function allDailyGaps(): ({ symbol: string } & DailyGapSummary)[] {
  const rows = getResearchDb().prepare('SELECT symbol, daily_gaps FROM rb_symbols WHERE daily_gaps IS NOT NULL ORDER BY symbol').all() as { symbol: string; daily_gaps: string }[];
  const out: ({ symbol: string } & DailyGapSummary)[] = [];
  for (const r of rows) {
    try { out.push({ symbol: r.symbol, ...(JSON.parse(r.daily_gaps) as DailyGapSummary) }); } catch { /* a bad row: skip */ }
  }
  return out.sort((a, b) => b.missing - a.missing || (a.symbol < b.symbol ? -1 : 1));
}

// ── One symbol's full coverage ──

export interface CoverageSummary {
  checkedAt: string;
  daily: { from: string | null; to: string | null; missing: number; extra: number; firstMissing: string | null } | null;
  m15: {
    months: number; sessions: number; compared: number;
    closeMismatches: number; rangeViolations: number; volumeMismatches: number; barCountMismatches: number; noDaily: number; no15m: number;
  } | null;
}

export interface CoverageReport { symbol: string; summary: CoverageSummary; gaps: GapReport | null; months: MonthRecon[] }

/**
 * A symbol's coverage: daily gaps against SPY's calendar (null without SPY),
 * and every stored 15-minute month reconciled with the daily bars, one month
 * blob at a time with a yield between them. The summary is saved on the
 * symbol (rb_symbols.coverage, and the daily gaps) unless `save` is false.
 */
export async function symbolCoverage(symbol: string, opts: ReconOptions & { save?: boolean } = {}): Promise<CoverageReport> {
  const row = getSymbol(symbol);
  const kind: SymbolKind = row?.kind ?? 'stock';
  const sk = sessionKindOf(kind);
  const daily = readDaily(symbol);
  const calendar = symbol === CALENDAR_SYMBOL ? daily.map((b) => b.date) : sessionCalendar();
  const gaps = daily.length && calendar.length ? dailyGaps(daily.map((b) => b.date), calendar) : null;
  const byDate = new Map(daily.map((b) => [b.date, b]));
  const months: MonthRecon[] = [];
  let spanFrom: string | undefined;
  let spanTo: string | undefined;
  if (row?.m15_first != null && row.m15_last != null) {
    spanFrom = sessionOfBar(row.m15_first, sk) ?? undefined;
    spanTo = sessionOfBar(row.m15_last, sk) ?? undefined;
  }
  const tick = opts.tick ?? ((p: number) => tickFor(symbol, kind, p));
  for (const ym of m15Months(symbol)) {
    months.push(reconcileMonth(ym, readM15Month(symbol, ym), byDate, sk, { ...opts, tick, spanFrom, spanTo }));
    await yieldNow();
  }
  const sum = (f: (m: MonthRecon) => number) => months.reduce((n, m) => n + f(m), 0);
  const summary: CoverageSummary = {
    checkedAt: new Date().toISOString(),
    daily: gaps ? { from: gaps.from, to: gaps.to, missing: gaps.missing.length, extra: gaps.extra.length, firstMissing: gaps.missing[0] ?? null } : null,
    m15: months.length ? {
      months: months.length,
      sessions: sum((m) => m.sessions),
      compared: sum((m) => m.compared),
      closeMismatches: sum((m) => m.closeMismatches.length),
      rangeViolations: sum((m) => m.rangeViolations.length),
      volumeMismatches: sum((m) => m.volumeMismatches.length),
      barCountMismatches: sum((m) => m.barCountMismatches.length),
      noDaily: sum((m) => m.noDaily.length),
      no15m: sum((m) => m.no15m.length),
    } : null,
  };
  if (opts.save !== false && row) {
    patchSymbol(symbol, { coverage: JSON.stringify(summary) });
    if (gaps) saveDailyGaps(symbol, daily);
  }
  return { symbol, summary, gaps, months };
}
