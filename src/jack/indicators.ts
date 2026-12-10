/**
 * Series indicators for JACK (screener formulas, events, chart studies).
 * Same convention as src/ideas/indicators.ts: every function returns an array
 * aligned to its input, NaN until enough data exists. Wilder-smoothed
 * indicators (RSI, ATR) match Pine's ta.rsi / ta.atr (RMA seeded by an SMA).
 */
import { DailyBar } from '../ideas/types';
import { ema, sma } from '../ideas/indicators';

export { ema, sma };

/** Wilder's moving average (Pine ta.rma), SMA-seeded at index period−1. */
export function rma(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let start = 0;
  // Skip a leading NaN run (e.g. a change() series) before seeding.
  while (start < values.length && !Number.isFinite(values[start])) start++;
  if (values.length - start < period) return out;
  let seed = 0;
  for (let i = start; i < start + period; i++) seed += values[i];
  let prev = seed / period;
  out[start + period - 1] = prev;
  for (let i = start + period; i < values.length; i++) {
    const v = Number.isFinite(values[i]) ? values[i] : 0;
    prev = (prev * (period - 1) + v) / period;
    out[i] = prev;
  }
  return out;
}

export function rsi(values: number[], period = 14): number[] {
  const up = new Array<number>(values.length).fill(NaN);
  const dn = new Array<number>(values.length).fill(NaN);
  for (let i = 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    up[i] = d > 0 ? d : 0;
    dn[i] = d < 0 ? -d : 0;
  }
  const au = rma(up, period);
  const ad = rma(dn, period);
  return au.map((u, i) => {
    const d = ad[i];
    if (!Number.isFinite(u) || !Number.isFinite(d)) return NaN;
    if (d === 0) return u === 0 ? 50 : 100;
    return 100 - 100 / (1 + u / d);
  });
}

export function trueRange(bars: DailyBar[]): number[] {
  return bars.map((b, i) =>
    i === 0
      ? b.high - b.low
      : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)),
  );
}

export function atr(bars: DailyBar[], period = 14): number[] {
  return rma(trueRange(bars), period);
}

/** Rolling population standard deviation (Pine ta.stdev). */
export function stdev(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    let s = 0;
    for (let j = i - period + 1; j <= i; j++) s += values[j];
    const m = s / period;
    let v = 0;
    for (let j = i - period + 1; j <= i; j++) v += (values[j] - m) ** 2;
    out[i] = Math.sqrt(v / period);
  }
  return out;
}

export function highest(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    let m = -Infinity;
    for (let j = i - period + 1; j <= i; j++) if (values[j] > m) m = values[j];
    out[i] = Number.isFinite(m) ? m : NaN;
  }
  return out;
}

export function lowest(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  for (let i = period - 1; i < values.length; i++) {
    let m = Infinity;
    for (let j = i - period + 1; j <= i; j++) if (values[j] < m) m = values[j];
    out[i] = Number.isFinite(m) ? m : NaN;
  }
  return out;
}

export function rollingSum(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= period) s -= values[i - period];
    if (i >= period - 1) out[i] = s;
  }
  return out;
}

/** Money Flow Index on a source series (Pine ta.mfi(src, length)). */
export function mfi(src: number[], volume: number[], period = 14): number[] {
  const pos = src.map((v, i) => (i > 0 && v - src[i - 1] > 0 ? v * volume[i] : 0));
  const neg = src.map((v, i) => (i > 0 && v - src[i - 1] < 0 ? v * volume[i] : 0));
  const ps = rollingSum(pos, period);
  const ns = rollingSum(neg, period);
  return ps.map((p, i) => {
    const n = ns[i];
    if (!Number.isFinite(p) || !Number.isFinite(n) || i < period) return NaN;
    if (n === 0) return 100;
    return 100 - 100 / (1 + p / n);
  });
}

export interface AlphaTrend {
  line: number[];
  /** +1 rising (AlphaTrend > its value 2 bars ago), −1 falling, carried on ties. */
  regime: number[];
}

/**
 * AlphaTrend (Kivanc Ozbilgic): an ATR trailing line that only ratchets in
 * the direction MFI (RSI when there's no volume) says momentum points.
 * coeff 1, period 14 — the published defaults.
 */
export function alphaTrend(bars: DailyBar[], period = 14, coeff = 1): AlphaTrend {
  const n = bars.length;
  const line = new Array<number>(n).fill(NaN);
  const regime = new Array<number>(n).fill(0);
  if (n === 0) return { line, regime };
  const atrSma = sma(trueRange(bars), period);
  const hasVolume = bars.some((b) => b.volume > 0);
  const hlc3 = bars.map((b) => (b.high + b.low + b.close) / 3);
  const momentum = hasVolume
    ? mfi(hlc3, bars.map((b) => b.volume), period)
    : rsi(bars.map((b) => b.close), period);
  let prev = 0;
  for (let i = 0; i < n; i++) {
    const a = atrSma[i];
    if (!Number.isFinite(a) || !Number.isFinite(momentum[i])) continue;
    const upT = bars[i].low - a * coeff;
    const downT = bars[i].high + a * coeff;
    const v = momentum[i] >= 50 ? (upT < prev ? prev : upT) : (downT > prev ? prev : downT);
    // Pine seeds with nz(AlphaTrend[1]) = 0, so a series that opens with
    // weak momentum sits at 0 until the first upswing — hide that stretch.
    line[i] = v > 0 ? v : NaN;
    prev = v;
  }
  for (let i = 0; i < n; i++) {
    const cur = line[i];
    const back = i >= 2 ? line[i - 2] : NaN;
    if (!Number.isFinite(cur) || !Number.isFinite(back)) { regime[i] = i > 0 ? regime[i - 1] : 0; continue; }
    regime[i] = cur > back ? 1 : cur < back ? -1 : (i > 0 ? regime[i - 1] : 0);
  }
  return { line, regime };
}

/** Last finite value of a series, or null. */
export function lastValue(values: number[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) if (Number.isFinite(values[i])) return values[i];
  return null;
}
