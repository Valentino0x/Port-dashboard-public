/**
 * Pattern detection and the Watch / Trigger / Pullback state machine.
 * Pure functions over ascending bar arrays; the last bar is the current
 * (developing or just-closed) bar on that timeframe.
 *
 * Only bullish resolutions are reported — the table is a long-candidate
 * list, so a close below the pattern low invalidates rather than signals.
 */
import { DailyBar } from '../../ideas/types';
import { DojiCoilConfig } from './config';
import { atr, ema } from './indicators';

export type SignalState = 'Trigger' | 'Pullback' | 'Watch';

export interface Resolution {
  state: SignalState | null;
  /** Index of the pattern bar, when one was found. */
  patternIdx?: number;
  /** Pattern bar high/low — the trigger and invalidation levels. */
  hi?: number;
  lo?: number;
  /** Index of the bar that closed above `hi`, once it has. */
  triggerIdx?: number | null;
}

// ---------- pattern detectors ----------------------------------------------

export function isDoji(bars: DailyBar[], i: number, cfg: DojiCoilConfig, atrArr: number[] | null): boolean {
  const b = bars[i];
  const range = b.high - b.low;
  if (range <= 0) return false;
  if (Math.abs(b.close - b.open) / range > cfg.dojiBodyPct) return false;
  const a = atrArr ? atrArr[i] : NaN;
  if (Number.isFinite(a) && range < cfg.dojiMinRangeATR * a) return false;
  return true;
}

export function isInside(bars: DailyBar[], i: number): boolean {
  if (i < 1) return false;
  return bars[i].high <= bars[i - 1].high && bars[i].low >= bars[i - 1].low;
}

export function isCoil(bars: DailyBar[], i: number, cfg: DojiCoilConfig): boolean {
  if (!isInside(bars, i)) return false;
  // Two consecutive inside bars qualify outright.
  if (isInside(bars, i - 1)) return true;
  // Otherwise the inside bar must be the narrowest of the last N.
  if (i < cfg.coilNR - 1) return false;
  const r = bars[i].high - bars[i].low;
  for (let j = i - cfg.coilNR + 1; j < i; j++) {
    if (bars[j].high - bars[j].low <= r) return false;
  }
  return true;
}

// ---------- state machine --------------------------------------------------

export type Detector = (bars: DailyBar[], i: number) => boolean;

/**
 * Find the most recent pattern bar within the lookback and resolve its state
 * against the bars that followed it.
 */
export function resolve(bars: DailyBar[], detect: Detector, cfg: DojiCoilConfig): Resolution {
  const cur = bars.length - 1;
  if (cur < 1) return { state: null };

  let p = -1;
  for (let i = cur; i >= Math.max(1, cur - cfg.lookbackBars); i--) {
    if (detect(bars, i)) { p = i; break; }
  }
  if (p < 0) return { state: null };

  const hi = bars[p].high;
  const lo = bars[p].low;
  const base: Resolution = { state: null, patternIdx: p, hi, lo, triggerIdx: null };

  if (p === cur) return { ...base, state: 'Watch' };

  // Walk forward from the pattern bar looking for the first close outside.
  let t: number | null = null;
  for (let i = p + 1; i <= cur; i++) {
    if (bars[i].close < lo) return base;                       // invalidated
    if (bars[i].close > hi) { t = i; break; }
  }

  if (t === null) {
    return cur - p <= cfg.watchMaxBars ? { ...base, state: 'Watch' } : base;
  }

  base.triggerIdx = t;
  if (t === cur || (t === cur - 1 && bars[cur].low > hi)) {
    // Fresh trigger: fired now, or last bar and still holding above.
    return { ...base, state: 'Trigger' };
  }

  // After the trigger: has price come back into the pattern range?
  if (cur - t > cfg.pullbackMaxBars) return base;
  let retested = false;
  for (let i = t + 1; i <= cur; i++) {
    if (bars[i].close < lo) return base;                       // failed
    if (bars[i].low <= hi) retested = true;
  }
  if (retested) return { ...base, state: 'Pullback' };
  return cur - t <= 1 ? { ...base, state: 'Trigger' } : base;
}

// ---------- per-timeframe wrappers -----------------------------------------

export function dojiSignal(bars: DailyBar[], cfg: DojiCoilConfig): Resolution {
  const a = bars.length >= cfg.atrLength ? atr(bars, cfg.atrLength) : null;
  return resolve(bars, (b, i) => isDoji(b, i, cfg, a), cfg);
}

export function coilSignal(bars: DailyBar[], cfg: DojiCoilConfig): Resolution {
  return resolve(bars, (b, i) => isCoil(b, i, cfg), cfg);
}

/** Close crossing its n-EMA on the current bar: 'reclaim' | 'lost' | null. */
export function emaCross(bars: DailyBar[], n: number): 'reclaim' | 'lost' | null {
  if (bars.length < n + 2) return null;
  const closes = bars.map((b) => b.close);
  const e = ema(closes, n);
  const i = bars.length - 1;
  if (!Number.isFinite(e[i]) || !Number.isFinite(e[i - 1])) return null;
  const above = closes[i] > e[i];
  const wasAbove = closes[i - 1] > e[i - 1];
  if (above && !wasAbove) return 'reclaim';
  if (!above && wasAbove) return 'lost';
  return null;
}

/** RS sign on a timeframe: '+' if the RS line is at/above its n-EMA, '-' below, null if thin. */
export function rsSign(rsBars: DailyBar[], n: number): '+' | '-' | null {
  if (rsBars.length < n) return null;
  const vals = rsBars.map((b) => b.close);
  const e = ema(vals, n);
  const i = vals.length - 1;
  if (!Number.isFinite(e[i])) return null;
  return vals[i] >= e[i] ? '+' : '-';
}
