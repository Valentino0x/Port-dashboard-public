/**
 * The 10 EMA study's universe rule, point in time (pure; SPEC.universe in
 * src/strategies/ten-ema/spec.ts). The calibration page and the study harness
 * both use it.
 *
 * Read at a session d (the decision session: the last daily session complete
 * before the touch bar starts), from the symbol's own daily bars through d:
 *  - liquidity, the gate: the mean close × volume of the 20 sessions ending at
 *    d is at least the timeframe's threshold (v4: $50M on 15m / 60m / 240m,
 *    $20M on D / W / M / Q). Split adjustment scales the close and the volume
 *    inversely, so the product is the dollar volume actually traded then.
 *  - the quantization guard: TradeStation's split-adjusted bars are rounded
 *    to whole cents, so the adjusted close at d must be large enough that half
 *    a cent is at most 0.1% of it (SPEC.universe.quantization: $5). A
 *    split-adjusted close is not the price that traded then (NVDA reads under
 *    $5 until about 2016), so it is no liquidity test; the guard removes the
 *    early years of later winners, and eligibleNoGuard reports the slice
 *    without it.
 *  - sensitivities, reported (liquidSensitivity, eligibleNoGuard), never
 *    applied: $20M a day on the intraday timeframes, and no guard.
 * Futures roots are always in. Indexes are not tradeable and never in.
 * Leveraged / inverse ETFs are out whatever the date (excludedSymbol). A
 * symbol with bad prices (bad-bars.ts) counts only after its last bad bar: a
 * session on it, or within the 20-session window after it, is not eligible.
 */
import { isLeveragedOrInverse } from '../fetch/tiers';
import { SPEC, type Timeframe } from '../../strategies/ten-ema/spec';
import type { DailyLike } from '../store/pack';
import { isBadDaily, type BadCut } from './bad-bars';

export type SymbolKind = 'stock' | 'etf' | 'future' | 'index';

export interface DailyIndex {
  dates: string[];
  /** Prefix sums of close × volume: dv[i + 1] − dv[i + 1 − n] is the last n sessions' total to i. */
  dv: Float64Array;
  /** Index of the last bad bar (isBadBar: a price not finite or <= 0), −1 none. */
  lastBad: number;
}

export function indexDaily(daily: DailyLike[]): DailyIndex {
  const dv = new Float64Array(daily.length + 1);
  let lastBad = -1;
  for (let i = 0; i < daily.length; i++) {
    dv[i + 1] = dv[i] + daily[i].close * daily[i].volume;
    if (isBadDaily(daily[i])) lastBad = i;
  }
  return { dates: daily.map((d) => d.date), dv, lastBad };
}

/** Index of the last date <= d (−1 none); dates ascending. */
export function atOrBefore(dates: string[], d: string): number {
  let lo = 0;
  let hi = dates.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= d) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

export interface Eligibility {
  eligible: boolean;
  /** The adjusted close at d. */
  close: number | null;
  /** The mean close × volume over the 20 sessions ending at d. */
  dollarVolume20: number | null;
  /** The gate: dollarVolume20 >= the timeframe's threshold. */
  liquid: boolean | null;
  /** The quantization guard: half a cent is at most 0.1% of the adjusted close. */
  quantOk: boolean | null;
  /** Liquid by the timeframe's gate, the guard ignored (a reported slice). */
  eligibleNoGuard: boolean | null;
  /** The dollar-volume sensitivity ($20M a day, intraday included; reported, not applied). */
  liquidSensitivity: boolean | null;
  reason: string | null;
}

/** The lowest adjusted close the quantization guard accepts: half a cent / 0.1% = $5. */
export const minGuardedClose = (): number => SPEC.universe.quantization.halfCent / SPEC.universe.quantization.maxRelError;

/** Is half a cent at most 0.1% of this adjusted price? */
export const quantizationOk = (price: number): boolean => price > 0 && SPEC.universe.quantization.halfCent <= SPEC.universe.quantization.maxRelError * price + 1e-12;

/** The liquidity gate of a timeframe (SPEC.universe.minDollarVolumeUsd). */
export const minDollarVolumeOf = (tf: Timeframe): number => SPEC.universe.minDollarVolumeUsd[tf];

/**
 * Eligibility at session d for a setup on timeframe `tf` (default D: $20M,
 * the threshold every D / W / M / Q setup uses).
 */
export function eligibilityAt(kind: SymbolKind, daily: DailyLike[], idx: DailyIndex, d: string, tf: Timeframe = 'D'): Eligibility {
  const u = SPEC.universe;
  const none = { close: null, dollarVolume20: null, liquid: null, quantOk: null, eligibleNoGuard: null, liquidSensitivity: null };
  if (kind === 'future') return { eligible: true, ...none, reason: null };
  if (kind === 'index') return { eligible: false, ...none, reason: 'an index is not tradeable' };
  const i = atOrBefore(idx.dates, d);
  if (i < 0 || idx.dates[i] !== d) return { eligible: false, ...none, reason: `no daily bar on ${d}` };
  const close = daily[i].close;
  const quantOk = quantizationOk(close);
  // The bad-price window (bad-bars.ts): nothing on or within the dollar-volume window of a bad bar counts.
  // The study's sources already cut those bars away; this keeps eligibilityAt safe on raw bars too.
  if (idx.lastBad >= 0 && i - u.dollarVolumeSessions < idx.lastBad) {
    return { eligible: false, close, dollarVolume20: null, liquid: null, quantOk, eligibleNoGuard: false, liquidSensitivity: null, reason: 'on or within 20 sessions after a bad bar' };
  }
  if (i + 1 < u.dollarVolumeSessions) {
    return { eligible: false, close, dollarVolume20: null, liquid: null, quantOk, eligibleNoGuard: false, liquidSensitivity: null, reason: `fewer than ${u.dollarVolumeSessions} sessions` };
  }
  const dollarVolume20 = (idx.dv[i + 1] - idx.dv[i + 1 - u.dollarVolumeSessions]) / u.dollarVolumeSessions;
  const min = u.minDollarVolumeUsd[tf];
  const liquid = dollarVolume20 >= min;
  const liquidSensitivity = dollarVolume20 >= u.sensitivityMinDollarVolumeUsd[tf];
  const eligible = liquid && quantOk;
  const reason = eligible ? null : !liquid ? `under ${min / 1e6}M a day` : `adjusted close under ${minGuardedClose()} (cent rounding over 0.1%)`;
  return { eligible, close, dollarVolume20, liquid, quantOk, eligibleNoGuard: liquid && close > 0, liquidSensitivity, reason };
}

/**
 * Why a symbol is out of the study whatever the date, or null: a leveraged or
 * inverse fund (by symbol; by name too when the main database names it), an
 * index, or a symbol left with nothing usable after its last bad bar (its
 * BadCut, bad-bars.ts; the study's sources drop those already).
 */
export function excludedSymbol(symbol: string, kind: SymbolKind, name?: string | null, cut?: BadCut | null): string | null {
  if (kind === 'index') return 'an index is not tradeable';
  if (cut?.excluded) return 'nothing usable after its last bad bar';
  if (kind === 'future') return null;
  if (isLeveragedOrInverse(symbol, name ?? null, kind === 'stock' ? 'stock' : 'etf')) return 'a leveraged or inverse fund';
  return null;
}
