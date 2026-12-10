/**
 * Timeframes for the 10 EMA strat (pure): building each timeframe's bars from
 * the research store's daily and 15-minute bars, lining a setup bar up with
 * the last COMPLETED bar of its higher timeframe, and handing a bar its finer
 * bars for the simulator.
 *
 * The period convention is pinned to src/research/store/resample.ts, the
 * research store's one resampler: weeks are ISO weeks (Monday to Sunday) of
 * the session date with ids '2026-W48', months '2026-11', quarters '2026-Q4',
 * years '2026', and each period bar carries BOTH its first and last session
 * date. (The repo's other two conventions, src/ideas/indicators.ts dating a
 * period by its last session and src/scans/doji-coil/resample.ts by its
 * first, are not used here.) Intraday: 15m bars as stored, 60m and 240m from
 * resampleIntraday, anchored at the session open (stocks 9:30, futures 18:00
 * ET, sessions dated by the day they end).
 *
 * The period in progress: the store ends at its newest settled session, so
 * the last W/M/Q/Y bar is still forming whenever the next NYSE session after
 * its last session (src/util/market-hours.ts nextTradingDay) is in the same
 * period, and the last 60m/240m bar whenever the 15-minute bars end before
 * its nominal end. timeframeBars drops it (research), or with keepPartial keeps
 * it flagged `partial` (Phase 2's live engine); the detector and the simulator
 * never read a partial bar.
 *
 * Completion: a higher-timeframe bar is used for setup bar t only when it is
 * complete before bar t starts, i.e. at the close of t−1:
 *   - both intraday: its nominal end ≤ bar t's start;
 *   - otherwise by session date: its last session < bar t's first session.
 * So the higher-timeframe bar still in progress at t−1 (the week holding a
 * Wednesday setup bar, the month holding a mid-month week) is never used:
 * the bar before it is.
 */
import type { DailyLike, RBar } from '../../research/store/pack';
import { IntradayBar, Period, PeriodBar, periodId, placeBar, resampleDaily, resampleIntraday, SessionKind, sessionKindOf } from '../../research/store/resample';
import { nextTradingDay } from '../../util/market-hours';
import { HtfTimeframe, SPEC, Timeframe } from './spec';
import type { TenEmaBar } from './types';

/** Daily bars: time = the session date. */
export function dailyBars(daily: DailyLike[]): TenEmaBar[] {
  return daily.map((d) => ({ time: d.date, open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume, first: d.date, last: d.date }));
}

/** Period bars (resample.ts): time = the period id, first / last = its sessions. */
export function periodBars(bars: PeriodBar[]): TenEmaBar[] {
  return bars.map((b) => ({ time: b.id, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, first: b.first, last: b.last }));
}

/** Intraday bars (resample.ts): time = start ms, with start, end, session (also first / last) and the time-of-day slot. */
export function intradayBars(bars: IntradayBar[], kind: SessionKind): TenEmaBar[] {
  return bars.map((b) => ({
    time: b.t, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v,
    start: b.t, end: b.end, session: b.session, first: b.session, last: b.session,
    slot: placeBar(b.t, kind)?.sinceOpen,
  }));
}

export const MINUTES: Partial<Record<HtfTimeframe, number>> = { '15m': 15, '60m': 60, '240m': 240 };
const PERIOD: Partial<Record<HtfTimeframe, Period>> = { W: 'W', M: 'M', Q: 'Q', Y: 'Y' };

export interface BarSource {
  /** Daily bars, ascending (rb_daily). */
  daily?: DailyLike[];
  /** 15-minute bars, ascending, t = bar start (rb_m15). */
  m15?: RBar[];
  kind: string;
}

/** Is a period bar complete: does the next NYSE session after its last session fall in another period? */
export const periodComplete = (bar: PeriodBar, period: Period): boolean => periodId(nextTradingDay(bar.last), period) !== bar.id;

const M15_MS = 15 * 60_000;

/**
 * A timeframe's bars from the store's daily / 15-minute bars: completed bars
 * only, unless keepPartial keeps the one still in progress at the end,
 * flagged `partial` (module header).
 */
export function timeframeBars(tf: HtfTimeframe, src: BarSource, opts: { keepPartial?: boolean } = {}): TenEmaBar[] {
  const finish = (bars: TenEmaBar[], lastComplete: boolean): TenEmaBar[] => {
    if (lastComplete || !bars.length) return bars;
    if (!opts.keepPartial) return bars.slice(0, -1);
    bars[bars.length - 1] = { ...bars[bars.length - 1], partial: true };
    return bars;
  };
  const minutes = MINUTES[tf];
  if (minutes) {
    const sk = sessionKindOf(src.kind);
    const m15 = src.m15 ?? [];
    const out = intradayBars(resampleIntraday(m15, minutes, sk), sk);
    const last = out[out.length - 1];
    return finish(out, !last || !m15.length || m15[m15.length - 1].t + M15_MS >= (last.end as number));
  }
  const daily = src.daily ?? [];
  if (tf === 'D') return dailyBars(daily);
  const period = PERIOD[tf] as Period;
  const pb = resampleDaily(daily, period);
  return finish(periodBars(pb), !pb.length || periodComplete(pb[pb.length - 1], period));
}

/** The higher timeframe of a setup timeframe (SPEC.higherTimeframe.map). */
export const htfOf = (tf: Timeframe): HtfTimeframe => SPEC.higherTimeframe.map[tf];

/** The finer timeframe the simulator walks a bar's inside on: 15m for D, 60m and 240m; D for W/M/Q; none for 15m. */
export const finerTimeframeOf = (tf: Timeframe): Timeframe | null =>
  tf === 'D' || tf === '60m' || tf === '240m' ? '15m' : tf === 'W' || tf === 'M' || tf === 'Q' ? 'D' : null;

const isTimed = (b: TenEmaBar) => b.start !== undefined && b.end !== undefined;
const firstOf = (b: TenEmaBar): string => {
  const d = b.first ?? b.session ?? (typeof b.time === 'string' ? b.time : undefined);
  if (!d) throw new Error('multi-tf: a bar without a first session date');
  return d;
};
const lastOf = (b: TenEmaBar): string => {
  const d = b.last ?? b.session ?? (typeof b.time === 'string' ? b.time : undefined);
  if (!d) throw new Error('multi-tf: a bar without a last session date');
  return d;
};

/** Is higher-timeframe bar `h` complete before setup bar `s` starts? */
export function completeBefore(h: TenEmaBar, s: TenEmaBar): boolean {
  if (isTimed(h) && isTimed(s)) return (h.end as number) <= (s.start as number);
  return lastOf(h) < firstOf(s);
}

/**
 * For each setup bar t, the index of the last higher-timeframe bar complete
 * before t starts (−1: none yet). One two-pointer pass: O(setup + htf).
 */
export function alignHtf(setup: TenEmaBar[], htf: TenEmaBar[]): Int32Array {
  const out = new Int32Array(setup.length).fill(-1);
  let h = -1;
  for (let t = 0; t < setup.length; t++) {
    while (h + 1 < htf.length && completeBefore(htf[h + 1], setup[t])) h++;
    out[t] = h;
  }
  return out;
}

/** The last higher-timeframe bar complete before setup bar `t` (binary search; −1 none). */
export function lastCompletedHtf(setup: TenEmaBar[], t: number, htf: TenEmaBar[]): number {
  let lo = 0;
  let hi = htf.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (completeBefore(htf[mid], setup[t])) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * For each parent bar, the [from, to) range of the child bars inside it:
 * timed parents (60m / 240m) hold the children starting in [start, end);
 * others hold the children whose session date is within [first, last]
 * (15m bars of a daily bar, daily bars of a week, a month or a quarter).
 */
export function childRanges(parent: TenEmaBar[], child: TenEmaBar[]): Int32Array {
  const out = new Int32Array(parent.length * 2);
  let c = 0;
  for (let i = 0; i < parent.length; i++) {
    const p = parent[i];
    if (isTimed(p)) {
      while (c < child.length && (child[c].start as number) < (p.start as number)) c++;
      const from = c;
      while (c < child.length && (child[c].start as number) < (p.end as number)) c++;
      out[2 * i] = from;
      out[2 * i + 1] = c;
    } else {
      const f = firstOf(p);
      const l = lastOf(p);
      while (c < child.length && firstOf(child[c]) < f) c++;
      const from = c;
      while (c < child.length && firstOf(child[c]) <= l) c++;
      out[2 * i] = from;
      out[2 * i + 1] = c;
    }
  }
  return out;
}

/** The simulator's finer(j) over a parent / child pair. */
export function finerOf(parent: TenEmaBar[], child: TenEmaBar[]): (j: number) => TenEmaBar[] {
  const r = childRanges(parent, child);
  return (j: number) => (j >= 0 && j < parent.length ? child.slice(r[2 * j], r[2 * j + 1]) : []);
}
