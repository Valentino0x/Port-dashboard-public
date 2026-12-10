/**
 * The research store's one resampler (pure). Two jobs:
 *
 * 1. Daily -> week / month / quarter / year. Each period bar carries an
 *    explicit id ('2026-W48', '2026-11', '2026-Q4', '2026') and BOTH its first
 *    and its last session date, never a single "date": the repo has two
 *    conventions and both are used — src/ideas/indicators.ts toWeeklyBars /
 *    toMonthlyBars date a period by its LAST session, src/scans/doji-coil/
 *    resample.ts by its FIRST. Those stay as they are; a caller here picks one
 *    explicitly with asDaily(bars, 'first' | 'last'). Weeks are ISO weeks
 *    (Monday to Sunday) of the session date; futures sessions are already
 *    dated by the day they end, so a Sunday-evening open is Monday's week.
 *
 * 2. 15-minute -> 60- and 240-minute bars, anchored the way TradeStation
 *    anchors intraday bars, at the start of the session:
 *     - stocks, ETFs and indexes, regular session 9:30-16:00 ET: 60m =
 *       9:30-10:30 … 14:30-15:30, then 15:30-16:00 (a 30-minute last bar);
 *       240m = 9:30-13:30 and 13:30-16:00 (src/jack/chart.ts reads TradeStation's
 *       native 4H the same way). Bars outside the regular session are left out.
 *     - futures, anchored at the 18:00 ET Globex open: 60m on the hour; 240m =
 *       18-22, 22-02, 02-06, 06-10, 10-14, 14-17 (the session ends at 17:00).
 *       Sessions are dated by the day they end, as futuresSessionOf
 *       (src/util/market-hours.ts) dates them. Buckets follow the ET wall clock;
 *       the daylight-saving switch (2 AM on a Sunday) falls while Globex is
 *       shut, so no session spans it. Only the roots whose day is 18:00-17:00
 *       ET are resampled (CBOT grains trade 20:00-08:45 and 09:30-14:20 ET and
 *       are kept daily only, src/research/fetch/tiers.ts).
 *    Each output bar has its start (`t`, epoch ms), its nominal end (`end`:
 *    the bucket's end, clipped at the session close; TradeStation stamps a
 *    bar with its end, so `end` is what a native bar's TimeStamp matches) and
 *    its session. A stock's NYSE early close (13:00, nyseEarlyCloses in
 *    src/calendar/mechanics.ts) clips the day's last bucket at 13:00 (60m:
 *    12:30-13:00; 240m: one 9:30-13:00 bar). Futures holiday hours are not
 *    modelled: a bucket keeps its nominal end.
 */
import { isEarlyClose } from '../../calendar/mechanics';
import { etWallOf } from '../../util/et-wall';
import { isoWeekId, nextTradingDay } from '../../util/market-hours';
import type { DailyLike, RBar } from './pack';

// ── Daily -> periods ──

export type Period = 'W' | 'M' | 'Q' | 'Y';

export interface PeriodBar {
  /** '2026-W48' (ISO week), '2026-11', '2026-Q4', '2026'. */
  id: string;
  /** First and last session folded in. */
  first: string;
  last: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  sessions: number;
}

/** The id of the period a session date belongs to. */
export function periodId(date: string, period: Period): string {
  switch (period) {
    case 'W': return isoWeekId(date);
    case 'M': return date.slice(0, 7);
    case 'Q': return `${date.slice(0, 4)}-Q${Math.floor((Number(date.slice(5, 7)) - 1) / 3) + 1}`;
    case 'Y': return date.slice(0, 4);
  }
}

/** Fold ascending daily bars into periods: open first, high max, low min, close last, volume summed. */
export function resampleDaily(bars: DailyLike[], period: Period): PeriodBar[] {
  const out: PeriodBar[] = [];
  let cur: PeriodBar | null = null;
  for (const b of bars) {
    const id = periodId(b.date, period);
    if (!cur || cur.id !== id) {
      cur = { id, first: b.date, last: b.date, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, sessions: 1 };
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.last = b.date;
      cur.sessions += 1;
    }
  }
  return out;
}

/** Period bars in the daily shape, dated by their first or last session (the caller's explicit choice). */
export function asDaily(bars: PeriodBar[], dateBy: 'first' | 'last'): DailyLike[] {
  return bars.map((b) => ({ date: dateBy === 'first' ? b.first : b.last, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
}

// ── ET wall clock, fast ──

const HOUR = 3_600_000;
const DAY = 86_400_000;
const offsetByHour = new Map<number, number>();
/** Per UTC day: the ET offset when it holds the whole day, else null (a daylight-saving switch day). */
const offsetByDay = new Map<number, number | null>();
const dateByDay = new Map<number, string>();
const msByDate = new Map<string, number>();

function hourOffset(hour: number): number {
  let off = offsetByHour.get(hour);
  if (off === undefined) {
    const h0 = hour * HOUR;
    off = Date.parse(`${etWallOf(h0)}:00Z`) - h0;
    if (offsetByHour.size > 50_000) offsetByHour.clear();
    offsetByHour.set(hour, off);
  }
  return off;
}

/**
 * The ET offset (wall − UTC, ms) at an instant. It changes only on an hour
 * boundary and at most once a day, so a UTC day whose first and last hours
 * agree holds it throughout (one Intl call pair per day); a switch day falls
 * back to the hour.
 */
function offsetAt(ms: number): number {
  const day = Math.floor(ms / DAY);
  let o = offsetByDay.get(day);
  if (o === undefined) {
    const first = hourOffset(day * 24);
    o = hourOffset(day * 24 + 23) === first ? first : null;
    if (offsetByDay.size > 200_000) offsetByDay.clear();
    offsetByDay.set(day, o);
  }
  return o ?? hourOffset(Math.floor(ms / HOUR));
}

const dateOfDay = (day: number): string => {
  let d = dateByDay.get(day);
  if (d === undefined) {
    d = new Date(day * DAY).toISOString().slice(0, 10);
    if (dateByDay.size > 200_000) dateByDay.clear();
    dateByDay.set(day, d);
  }
  return d;
};

/**
 * ET date and minute of day of an instant (the same answer as reading
 * etWallOf, src/util/et-wall.ts): the offset from offsetAt, then plain
 * arithmetic, so millions of 15-minute bars stay cheap.
 */
export function etParts(ms: number): { date: string; minute: number } {
  const wall = ms + offsetAt(ms);
  const day = Math.floor(wall / DAY);
  return { date: dateOfDay(day), minute: Math.floor((wall - day * DAY) / 60_000) };
}

const addDays = (ymd: string, n: number): string => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const dateMs = (ymd: string): number => {
  let m = msByDate.get(ymd);
  if (m === undefined) {
    m = Date.parse(`${ymd}T00:00:00Z`);
    if (msByDate.size > 200_000) msByDate.clear();
    msByDate.set(ymd, m);
  }
  return m;
};

/**
 * ET wall clock (date + minutes after that date's midnight, may pass 1440) ->
 * epoch ms: src/util/et-wall.ts etWallToUtcMs's rule (EDT tried first, then
 * EST; a wall time the spring change skips reads as EST), on etParts.
 */
function wallMs(date: string, minutes: number): number {
  const day = Math.floor(minutes / 1440);
  const d = day ? addDays(date, day) : date;
  const m = minutes - day * 1440;
  const asUtc = dateMs(d) + m * 60_000;
  for (const h of [4, 5]) {
    const ms = asUtc + h * HOUR;
    const p = etParts(ms);
    if (p.date === d && p.minute === m) return ms;
  }
  return asUtc + 5 * HOUR;
}

// ── Sessions ──

/** The session rules a kind follows: stocks, ETFs and indexes trade the regular session; futures the Globex session. */
export type SessionKind = 'stock' | 'future';
export const sessionKindOf = (kind: string): SessionKind => (kind === 'future' ? 'future' : 'stock');

export const STOCK_OPEN = 9 * 60 + 30;
export const STOCK_CLOSE = 16 * 60;
/** NYSE early close, 13:00 ET. */
export const EARLY_CLOSE = 13 * 60;
export const FUTURES_OPEN = 18 * 60;
/** Globex session length on the wall clock: 18:00 to 17:00 the next day. */
export const FUTURES_LENGTH = 23 * 60;

const nextSessionMemo = new Map<string, string>();
function sessionAfter(openDate: string): string {
  let s = nextSessionMemo.get(openDate);
  if (!s) {
    s = nextTradingDay(openDate);
    if (nextSessionMemo.size > 50_000) nextSessionMemo.clear();
    nextSessionMemo.set(openDate, s);
  }
  return s;
}

export interface SessionPlace {
  /** Session date (stocks: the ET date; futures: the day the Globex session ends). */
  session: string;
  /** The wall-clock date of the session's open (stocks: the session; futures: the 18:00 open, the day before or the Sunday). */
  openDate: string;
  /** Minutes since the session's open on the wall clock. */
  sinceOpen: number;
}

/**
 * Where a bar starting at `startMs` sits: its session and minutes since that
 * session opened. Null outside the session (a stock's pre/post market, the
 * futures 17:00-18:00 break). A futures session is the one opened by the
 * latest 18:00 ET at or before the bar, dated by the next trading day after
 * that open: the same date futuresSessionOf gives (a Sunday-evening bar is
 * Monday's, one opened the evening before a holiday is the next session's).
 */
export function placeBar(startMs: number, kind: SessionKind): SessionPlace | null {
  const { date, minute } = etParts(startMs);
  if (kind === 'stock') {
    if (minute < STOCK_OPEN || minute >= STOCK_CLOSE) return null;
    return { session: date, openDate: date, sinceOpen: minute - STOCK_OPEN };
  }
  const openDate = minute >= FUTURES_OPEN ? date : addDays(date, -1);
  const sinceOpen = minute >= FUTURES_OPEN ? minute - FUTURES_OPEN : minute + 1440 - FUTURES_OPEN;
  if (sinceOpen >= FUTURES_LENGTH) return null;
  return { session: sessionAfter(openDate), openDate, sinceOpen };
}

/** The session date of a bar start, or null outside the session. */
export const sessionOfBar = (startMs: number, kind: SessionKind): string | null => placeBar(startMs, kind)?.session ?? null;

// ── 15m -> 60m / 240m ──

export interface IntradayBar {
  /** Start, epoch ms. */
  t: number;
  /** Nominal end, epoch ms (the bucket end, clipped at the session close): what TradeStation stamps. */
  end: number;
  session: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  /** 15-minute bars folded in. */
  n: number;
}

/**
 * Fold ascending 15-minute bars (t = bar start) into `minutes`-minute bars
 * anchored at the session open (module header). Works for any bar size that
 * divides the target (5m -> 60m too).
 */
export function resampleIntraday(bars: RBar[], minutes: number, kind: SessionKind): IntradayBar[] {
  if (!(minutes > 0)) throw new Error('resampleIntraday: minutes must be positive');
  const openAt = kind === 'stock' ? STOCK_OPEN : FUTURES_OPEN;
  const out: IntradayBar[] = [];
  let key = '';
  let cur: IntradayBar | null = null;
  for (const b of bars) {
    const p = placeBar(b.t, kind);
    if (!p) continue;
    const bucket = Math.floor(p.sinceOpen / minutes);
    const k = `${p.openDate}|${bucket}`;
    if (k !== key || !cur) {
      key = k;
      const from = bucket * minutes;
      // Minutes after the open the session closes: 16:00, 13:00 on an NYSE early close, 17:00 for futures.
      let close = kind === 'stock' ? (isEarlyClose(p.session) ? EARLY_CLOSE : STOCK_CLOSE) - STOCK_OPEN : FUTURES_LENGTH;
      if (from >= close) close = STOCK_CLOSE - STOCK_OPEN; // a bar after an early close (not expected): nominal end
      const to = Math.min(from + minutes, close);
      cur = {
        t: wallMs(p.openDate, openAt + from),
        end: wallMs(p.openDate, openAt + to),
        session: p.session,
        o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, n: 1,
      };
      out.push(cur);
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.n += 1;
    }
  }
  return out;
}

// ── Native bars, for the probe's parity check ──

export interface NativeBar { end: number; o: number; h: number; l: number; c: number; v: number }

export interface ParityReport {
  native: number;
  local: number;
  matched: number;
  /** Native bars with no local bar ending at the same instant. */
  unmatched: { end: string }[];
  /** Matched bars whose prices or volume differ. */
  mismatched: { end: string; field: string; native: number; local: number }[];
}

/**
 * Compare local bars with TradeStation's native bars of the same size, by end
 * instant, over the span both cover (from the first native bar the local
 * series reaches). Prices must agree within `priceTol` (relative), volume exactly.
 */
export function compareWithNative(local: IntradayBar[], native: NativeBar[], priceTol = 1e-9): ParityReport {
  const byEnd = new Map(local.map((b) => [b.end, b]));
  const from = local.length ? local[0].t : Infinity;
  const to = local.length ? local[local.length - 1].end : -Infinity;
  const inSpan = native.filter((b) => b.end > from && b.end <= to);
  const unmatched: ParityReport['unmatched'] = [];
  const mismatched: ParityReport['mismatched'] = [];
  let matched = 0;
  const diff = (a: number, b: number) => Math.abs(a - b) > priceTol * Math.max(1, Math.abs(a));
  for (const n of inSpan) {
    const l = byEnd.get(n.end);
    if (!l) { unmatched.push({ end: new Date(n.end).toISOString() }); continue; }
    matched++;
    const end = new Date(n.end).toISOString();
    for (const [field, a, b] of [['open', n.o, l.o], ['high', n.h, l.h], ['low', n.l, l.l], ['close', n.c, l.c]] as const) {
      if (diff(a, b)) mismatched.push({ end, field, native: a, local: b });
    }
    if (n.v !== l.v) mismatched.push({ end, field: 'volume', native: n.v, local: l.v });
  }
  const localInSpan = local.filter((b) => inSpan.length && b.end >= inSpan[0].end && b.end <= inSpan[inSpan.length - 1].end).length;
  return { native: inSpan.length, local: localInSpan, matched, unmatched, mismatched };
}
