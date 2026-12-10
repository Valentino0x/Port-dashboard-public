/**
 * Indicator helpers specific to the Doji & Coil scan. ema/sma come from the
 * Idea Engine toolkit (NaN-padded, SMA-seeded); these add ATR and rolling
 * highs with the same NaN convention.
 */
import { DailyBar } from '../../ideas/types';

export { ema, sma } from '../../ideas/indicators';

export function trueRange(bars: DailyBar[]): number[] {
  return bars.map((b, i) => {
    if (i === 0) return b.high - b.low;
    const pc = bars[i - 1].close;
    return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  });
}

/** Wilder ATR seeded with a simple average; NaN until `n` bars exist. */
export function atr(bars: DailyBar[], n: number): number[] {
  const tr = trueRange(bars);
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length < n) return out;
  let seed = 0;
  for (let i = 0; i < n; i++) seed += tr[i];
  out[n - 1] = seed / n;
  for (let i = n; i < bars.length; i++) {
    out[i] = (out[i - 1] * (n - 1) + tr[i]) / n;
  }
  return out;
}

/** Highest value over the trailing `n` values (inclusive); NaN until `n` exist. */
export function highest(values: number[], n: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  for (let i = n - 1; i < values.length; i++) {
    let m = -Infinity;
    for (let j = i - n + 1; j <= i; j++) if (values[j] > m) m = values[j];
    out[i] = m;
  }
  return out;
}

export const last = <T>(arr: T[]): T | null => (arr.length ? arr[arr.length - 1] : null);

/** Last element of a NaN-padded series as number|null. */
export function lastFinite(arr: number[]): number | null {
  const v = last(arr);
  return v != null && Number.isFinite(v) ? v : null;
}
