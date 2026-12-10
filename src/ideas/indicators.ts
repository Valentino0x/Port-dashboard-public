/**
 * Small indicator toolkit for setup scanners. All series functions return an
 * array aligned to the input with NaN until enough data exists — callers index
 * from the end (latest bar) and must handle NaN for short histories.
 */
import { DailyBar } from './types';

/** Exponential moving average, SMA-seeded at index period−1. */
export function ema(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  let seed = 0;
  for (let i = 0; i < period; i++) seed += values[i];
  out[period - 1] = seed / period;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    out[i] = values[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

/**
 * EasyLanguage-style XAverage: seeded with the first value (not an SMA),
 * defined from bar 0. Matches TradeStation/thinkorswim EMA behavior so streak
 * counts agree with the RadarScreen columns. Seed influence decays by
 * (1−k)^n — negligible over the history depths we fetch.
 */
export function xAverage(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length === 0) return out;
  const k = 2 / (period + 1);
  out[0] = values[0];
  for (let i = 1; i < values.length; i++) {
    out[i] = out[i - 1] + k * (values[i] - out[i - 1]);
  }
  return out;
}

/**
 * Aggregate daily bars into calendar-month bars (developing month included —
 * matches the RadarScreen monthly column's "tagged this month" semantics).
 */
export function toMonthlyBars(bars: DailyBar[]): DailyBar[] {
  const out: DailyBar[] = [];
  let cur: DailyBar | null = null;
  let curMonth = '';
  for (const b of bars) {
    const month = b.date.slice(0, 7);
    if (month !== curMonth) {
      if (cur) out.push(cur);
      curMonth = month;
      cur = { ...b };
    } else if (cur) {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.date = b.date;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Monday (YYYY-MM-DD) of the ISO week containing `date` — UTC date math only. */
function weekMonday(date: string): string {
  const d = new Date(date + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7; // Mon=0 … Sun=6
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

/**
 * Aggregate daily bars into Mon–Sun week bars (developing week included —
 * same semantics as toMonthlyBars for the weekly streak columns).
 */
export function toWeeklyBars(bars: DailyBar[]): DailyBar[] {
  const out: DailyBar[] = [];
  let cur: DailyBar | null = null;
  let curWeek = '';
  for (const b of bars) {
    const week = weekMonday(b.date);
    if (week !== curWeek) {
      if (cur) out.push(cur);
      curWeek = week;
      cur = { ...b };
    } else if (cur) {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.date = b.date;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Simple moving average. */
export function sma(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Average daily range over the last `period` bars, as % (high/low − 1). */
export function adrPct(bars: DailyBar[], period = 20): number {
  const slice = bars.slice(-period);
  if (slice.length === 0) return 0;
  let sum = 0;
  for (const b of slice) sum += b.low > 0 ? b.high / b.low - 1 : 0;
  return (sum / slice.length) * 100;
}

/** Average dollar volume (close × volume) over the last `period` bars. */
export function avgDollarVolume(bars: DailyBar[], period = 20): number {
  const slice = bars.slice(-period);
  if (slice.length === 0) return 0;
  let sum = 0;
  for (const b of slice) sum += b.close * b.volume;
  return sum / slice.length;
}

/** Average share volume over the last `period` bars. */
export function avgVolume(bars: DailyBar[], period = 20): number {
  const slice = bars.slice(-period);
  if (slice.length === 0) return 0;
  let sum = 0;
  for (const b of slice) sum += b.volume;
  return sum / slice.length;
}

/** Percent change from `from` to `to`. */
export function pctChange(from: number, to: number): number {
  return from ? ((to - from) / from) * 100 : 0;
}

/** Return over the last `days` bars (close-to-close), %; NaN if not enough bars. */
export function trailingReturnPct(bars: DailyBar[], days: number): number {
  if (bars.length < days + 1) return NaN;
  const from = bars[bars.length - 1 - days].close;
  return pctChange(from, bars[bars.length - 1].close);
}

/** Highest high over the last `lookback` bars. */
export function rollingHigh(bars: DailyBar[], lookback: number): number {
  const slice = bars.slice(-lookback);
  let hi = -Infinity;
  for (const b of slice) if (b.high > hi) hi = b.high;
  return hi;
}

/** Lowest low over the last `lookback` bars. */
export function rollingLow(bars: DailyBar[], lookback: number): number {
  const slice = bars.slice(-lookback);
  let lo = Infinity;
  for (const b of slice) if (b.low < lo) lo = b.low;
  return lo;
}

/** Round to `dp` decimals — for display-ready stats. */
export function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}
