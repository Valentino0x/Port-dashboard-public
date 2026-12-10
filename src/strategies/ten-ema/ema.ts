/**
 * The series math of the 10 EMA strat (pure).
 *
 * EMA: TradeStation's XAverage, seeded with the first close, reused from
 * src/ideas/indicators.ts unchanged. It computes E(t) = E(t−1) + a·(C(t) −
 * E(t−1)), EasyLanguage's own form, so values agree with the TradeStation and
 * thinkorswim indicators to the last bit (a·C + (1−a)·E is the same number in
 * exact arithmetic, not always in floating point).
 *
 * The design fact the detector and the simulator rest on: E(t) lies between
 * E(t−1) and C(t), so C(t) < E(t) ⇔ C(t) < E(t−1) (and > likewise). The
 * close-through line of bar t and the limit for bar t are therefore the same
 * number, E(t−1), known before bar t opens. tests/ten-ema-v2-detector.test.ts
 * checks it on 10,000 random series.
 *
 * ATR: Wilder's, seeded with the SMA of the first 14 true ranges, TR(0) =
 * high − low (the definition of src/stretch/math.ts wilderAtr, which the tests
 * check parity with; it is reimplemented here so the strategy doesn't depend
 * on the stretch strip).
 */
import { xAverage } from '../../ideas/indicators';
import { SPEC } from './spec';
import type { Side } from './types';

export const EMA_LENGTH = SPEC.ema.length;
export const ATR_LENGTH = SPEC.atr.length;
export const WARMUP = SPEC.warmup;

/** The XAverage smoothing factor, 2 / (length + 1): 2/11 for the 10 EMA. */
export const alphaOf = (length: number = EMA_LENGTH): number => 2 / (length + 1);

/** The 10 EMA (XAverage) of a close series. */
export const emaOf = (closes: number[], length: number = EMA_LENGTH): number[] => xAverage(closes, length);

/** A bar can count in a streak or be a touch only from index WARMUP on. */
export const usable = (i: number, warmup: number = WARMUP): boolean => i >= warmup;

interface Hlc { high: number; low: number; close: number }

/** Bar i's true range; bar 0 is its own high − low. */
export function trueRangeAt(bars: Hlc[], i: number): number {
  const b = bars[i];
  if (i === 0) return b.high - b.low;
  const pc = bars[i - 1].close;
  return Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
}

/** True range per bar; bar 0 is its own high − low. */
export function trueRanges(bars: Hlc[]): number[] {
  return bars.map((_, i) => trueRangeAt(bars, i));
}

/** Wilder ATR, NaN until index length − 1 (seeded there with the SMA of the first `length` true ranges). */
export function wilderAtr(bars: Hlc[], length: number = ATR_LENGTH): number[] {
  const tr = trueRanges(bars);
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length < length) return out;
  let a = 0;
  for (let i = 0; i < length; i++) a += tr[i];
  a /= length;
  out[length - 1] = a;
  for (let i = length; i < tr.length; i++) {
    a = (a * (length - 1) + tr[i]) / length;
    out[i] = a;
  }
  return out;
}

/**
 * The limit as a multiple of E(t−1). With a band of half-width b the trade
 * waits for price to touch the near band of the LIVE EMA, which moves with the
 * price: during bar t, E = E(t−1) + a·(P − E(t−1)), so a long's price P meets
 * the upper band (1+b)·E where
 *
 *   P = (1+b)·((1−a)·E(t−1) + a·P)  ⇒  P = E(t−1)·(1+b)(1−a) / (1 − (1+b)·a)
 *
 * and a short's the lower band with (1−b) in place of (1+b). b = 0 gives 1:
 * the limit is E(t−1) itself. At b = 0.5%, a = 2/11: 1.006118 (long) and
 * 0.993896 (short), i.e. ±0.612%, not ±0.5%.
 */
export function limitFactor(side: Side, band: number, a: number = alphaOf()): number {
  const m = side === 'long' ? 1 + band : 1 - band;
  const den = 1 - m * a;
  if (!(den > 0)) throw new Error(`limitFactor: band ${band} is too wide for a = ${a}`);
  return (m * (1 - a)) / den;
}

/**
 * The tick at a price: the instrument's own (the live mode, futures), or
 * `tickBps` basis points of the price (the research mode for stocks and
 * ETFs on split-adjusted history, SPEC.priceModes).
 */
export const tickAt = (tick: number, tickBps: number | undefined, price: number): number =>
  tickBps && tickBps > 0 ? (Math.abs(price) * tickBps) / 1e4 || tick : tick;

/**
 * A price on the order grid: the live mode's tick grid (roundToTick), or in
 * the research mode (tickBps) the price itself, since a grid of 1 bp of the
 * price holds every price (and rounding a non-terminating decimal to 12 places
 * would push a long's limit a whole tick down).
 */
export const roundToGrid = (price: number, tick: number, tickBps: number | undefined, side: Side): number =>
  tickBps && tickBps > 0 ? price : roundToTick(price, tick, side);

/** Decimal places of a tick (0.01 → 2, 0.25 → 2, 0.015625 → 6), so grid prices print exactly. */
export function tickDecimals(tick: number): number {
  for (let d = 0; d <= 12; d++) {
    const x = tick * 10 ** d;
    if (Math.abs(x - Math.round(x)) < 1e-9 * Math.max(1, x)) return d;
  }
  return 12;
}

/**
 * A price on the tick grid: a long's buy limit rounds DOWN, a short's sell
 * limit UP, so a resting order sits on the grid and never pays more than the
 * level it stands for. Exact against the double: the result is the grid
 * price (as the nearest double to its decimal) that is <= price for a long and
 * >= price for a short, the closest such (a price already on the grid stays).
 */
export function roundToTick(price: number, tick: number, side: Side): number {
  if (!(tick > 0) || !Number.isFinite(price)) return price;
  const d = tickDecimals(tick);
  const at = (k: number) => Number((k * tick).toFixed(d));
  if (side === 'long') {
    let k = Math.floor(price / tick) + 1;
    while (at(k) > price) k--;
    return at(k);
  }
  let k = Math.ceil(price / tick) - 1;
  while (at(k) < price) k++;
  return at(k);
}
