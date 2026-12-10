/**
 * The 10 EMA strat's detector (pure): one O(n) pass over a timeframe's
 * completed bars, oldest first, emitting events. The rules are SPEC.detector
 * (spec.ts); in words, per bar i from the warm-up on:
 *
 *  1. If the streak after bar i−1 is armed (≥ minStreak away bars on one side,
 *     and, with the minSlope variant, an EMA move over the streak ≥ 1 ATR; once
 *     armed a streak stays armed until a touch or a flip), a limit rests on
 *     bar i at λ = E(i−1)·limitFactor rounded to the tick grid (down for a
 *     long, up for a short: roundToTick). Rounding moves the fill price only;
 *     the close-through line stays the exact E(i−1) (emaPrev). A long whose
 *     bar i comes down to its own upper band (low ≤ E(i)·(1+b); shorts
 *     mirrored) is a TAG:
 *       - 'fill' when the limit filled (liveFill) and no trade is open;
 *       - 'fill-unsimulated' when it filled but the simulator could not run it
 *         (an ATR of 0): flagged, so a count of fills equals a count of trades;
 *       - 'missed' when it didn't: the chart shows a touch, the order never
 *         filled (the low landed between λ and E(i));
 *       - 'add-candidate' when a trade from an earlier fill is still open: never
 *         a new trade, reported apart (the 2nd-touch adds).
 *     A live fill is always a tag (low below λ implies low ≤ E(i)·(1+b); see
 *     tests), so "filled but still away" can't happen. A bar that gaps clean
 *     through the EMA is a tag too (touchAtClose 'gap-through'): the indicator
 *     doesn't call it a touch, but the resting limit fills on it at the open.
 *  2. Two counts, since the last bar that CLOSED on the opposite side of its
 *     own EMA, the bar itself counted before its own close can reset them:
 *       - ordinal: the tags (touches after an armed streak), the first-touch
 *         filter's primary reading;
 *       - touchesSinceFlip: every return to the EMA, armed or not (a bar that
 *         isn't away on the trend side right after one that was), the variant.
 *  3. The streak: an away bar on the streak's side adds 1, an away bar on the
 *     other side restarts it at 1 (a new instance), anything else (a touch,
 *     missed or filled) resets it to 0. Bars before the warm-up never count.
 *  4. 'armed' once per streak instance, the first time it qualifies; its t is
 *     the first bar the limit rests on (the first bar not yet complete when the
 *     series ends: the live state).
 *
 * Only completed bars are read: a bar flagged `partial` (multi-tf.ts keeps the
 * period in progress only when asked) and everything after it are ignored, so
 * nothing arms, counts or exits on a bar still forming.
 *
 * The detector doesn't know when a trade ends. Pass `openUntil` (index.ts's
 * runSeries passes the simulator's exit bar) so later tags become
 * add-candidates; without it every filled tag is a 'fill'.
 */
import { alphaOf, emaOf, limitFactor, roundToGrid, tickAt, wilderAtr } from './ema';
import { FillRule, PRIMARY, SPEC, Variant } from './spec';
import type { Side, TenEmaBar, TenEmaEvent, TouchShape } from './types';

export interface LiveFill {
  filled: boolean;
  /** The fill price: the open when the bar opened at or through the limit, else the limit. Null when not filled. */
  price: number | null;
  /** Filled at the open. */
  gap: boolean;
}

/** Prices compare in ticks, with this slack, so float noise never decides a fill. */
export const TICK_EPS = 1e-6;

/** How many ticks `price` sits past `level` in the side's adverse direction (a long's limit: below it). */
export const ticksThrough = (price: number, level: number, side: Side, tick: number): number =>
  (side === 'long' ? level - price : price - level) / tick;

/**
 * Would a resting limit at `limit` (on the tick grid) have filled on this bar?
 * Prices are compared in ticks with a 1e-6 slack, never as raw floats.
 *  - An open strictly through the limit (at least a tick, a long's open under
 *    it) fills at the open in the opening cross, whatever the rule.
 *  - trade-through (primary): a long fills when the low traded AT LEAST one
 *    tick through the limit (low ≤ limit − 1 tick); a print at the limit alone
 *    never counts.
 *  - touch: low ≤ limit.
 * The price is the open when the bar opened at or through the limit, else the
 * limit. Shorts mirror.
 */
export function liveFill(bar: { open: number; high: number; low: number }, limit: number, side: Side, rule: FillRule, tick: number): LiveFill {
  if (!(tick > 0)) throw new Error(`liveFill: tick must be positive (${tick})`);
  const openThrough = ticksThrough(bar.open, limit, side, tick);
  if (openThrough > TICK_EPS) return { filled: true, price: bar.open, gap: true };
  const depth = ticksThrough(side === 'long' ? bar.low : bar.high, limit, side, tick);
  const hit = rule === 'touch' ? depth >= -TICK_EPS : depth >= 1 - TICK_EPS;
  if (!hit) return { filled: false, price: null, gap: false };
  const gap = openThrough >= -TICK_EPS;
  return { filled: true, price: gap ? bar.open : limit, gap };
}

export interface DetectContext {
  ema: number[];
  atr: number[];
}

export interface DetectOptions {
  /** Band, fill rule and minSlope are read; the rest is the simulator's. Defaults to the primary. */
  variant?: Partial<Variant>;
  /** The instrument's tick (stocks $0.01; futures spec.ts FUTURES_CONTRACTS). */
  tick: number;
  /** The research price mode: a tick of this many bp of the level instead (SPEC.priceModes). */
  tickBps?: number;
  minStreak?: number;
  warmup?: number;
  /**
   * The last bar index the trade a fill opens is still open (the simulator's
   * exit bar); null when the fill can't be simulated (the event becomes
   * 'fill-unsimulated'). Tags on bars up to it are add-candidates.
   */
  openUntil?: (fill: TenEmaEvent, ctx: DetectContext) => number | null;
}

export interface DetectorState {
  /** The streak after the last completed bar, its side and first bar (−1 with no streak). */
  streak: number;
  side: Side | null;
  streakStart: number;
  instance: number;
  /** A limit rests on the next bar (index `completed`). */
  armed: boolean;
  nextLimit: number | null;
  /** The ordinal and the touch count the next tag in the streak's direction would get. */
  nextOrdinal: number | null;
  nextTouchesSinceFlip: number | null;
  /** The last bar an open trade is open through (−1 none); ≥ completed − 1 = still open at the end. */
  openUntil: number;
  /** Completed bars read (the index of the first partial bar, else bars.length). */
  completed: number;
}

export interface DetectResult {
  events: TenEmaEvent[];
  /** Per completed bar. */
  ema: number[];
  atr: number[];
  /** The streak and its side after each completed bar (0 / null before the warm-up). */
  streakAfter: number[];
  sideAfter: (Side | null)[];
  final: DetectorState;
}

/** The completed bars: everything before the first bar flagged partial. */
export const completedCount = (bars: TenEmaBar[]): number => {
  const k = bars.findIndex((b) => b.partial);
  return k < 0 ? bars.length : k;
};

export function detect(bars: TenEmaBar[], opts: DetectOptions): DetectResult {
  const v: Variant = { ...PRIMARY, ...opts.variant };
  const minStreak = opts.minStreak ?? SPEC.minStreak;
  const warmup = opts.warmup ?? SPEC.warmup;
  const n = completedCount(bars);
  const ema = emaOf(bars.slice(0, n).map((b) => b.close));
  const atr = wilderAtr(bars.slice(0, n));
  const ctx: DetectContext = { ema, atr };
  const a = alphaOf();
  const factor = { long: limitFactor('long', v.band, a), short: limitFactor('short', v.band, a) };
  /** The exact level for the bar after `last`, the tick there, and the order's limit on the grid. */
  const levelAfter = (last: number, s: Side) => {
    const exact = ema[last] * factor[s];
    const tick = tickAt(opts.tick, opts.tickBps, exact);
    return { exact, tick, limit: roundToGrid(exact, tick, opts.tickBps, s) };
  };
  const events: TenEmaEvent[] = [];
  const streakAfter = new Array<number>(n).fill(0);
  const sideAfter = new Array<Side | null>(n).fill(null);

  let streak = 0;
  let side: Side | null = null;
  let start = -1;
  let instance = 0;
  let armedInstance = -1;
  const tags = { long: 0, short: 0 };
  const touches = { long: 0, short: 0 };
  let openUntil = -1;

  /** The EMA's move over the current streak to bar `last`, in the streak's direction, in ATR at `last`. */
  const slopeAt = (last: number): number | null => {
    if (side === null || start < 1) return null;
    const at = atr[last];
    if (!(at > 0)) return null;
    const move = side === 'long' ? ema[last] - ema[start - 1] : ema[start - 1] - ema[last];
    return move / at;
  };
  /**
   * Is the current streak (as of bar `last`) armed for the bar after it? Once
   * an instance has armed it stays armed until a touch or a flip ends it: the
   * minSlope test is passed once, never re-taken bar by bar.
   */
  const armedAfter = (last: number): boolean => {
    if (side === null || streak < minStreak) return false;
    if (armedInstance === instance) return true;
    return v.minSlope === 'off' || (slopeAt(last) ?? -Infinity) >= SPEC.minSlopeAtr;
  };

  for (let i = 0; i < n; i++) {
    const b = bars[i];
    const upper = ema[i] * (1 + v.band);
    const lower = ema[i] * (1 - v.band);
    const awayLong = b.low > upper;
    const awayShort = b.high < lower;

    if (i >= warmup && side !== null) {
      const s: Side = side;
      // A return to the EMA: this bar isn't away on the side the bar before it was.
      const touched = s === 'long' ? !awayLong : !awayShort;
      if (touched) touches[s]++;
      // 1. A tag on bar i, from the streak as it stood after bar i−1.
      if (touched && armedAfter(i - 1)) {
        const { exact, limit, tick } = levelAfter(i - 1, s);
        const f = liveFill(b, limit, s, v.fill, tick);
        const ordinal = ++tags[s];
        const shape: TouchShape = !awayLong && !awayShort ? 'band' : 'gap-through';
        const kind = i <= openUntil ? 'add-candidate' : f.filled ? 'fill' : 'missed';
        const ev: TenEmaEvent = {
          kind, t: i, time: b.time, side: s, streak, ordinal, touchesSinceFlip: touches[s], limit, limitExact: exact,
          emaPrev: ema[i - 1], emaAtClose: ema[i], atr14: atr[i - 1],
          instance, streakStart: start, slopeAtr: slopeAt(i - 1),
          fillPx: f.price, gap: f.gap, filled: f.filled, touchAtClose: shape,
        };
        events.push(ev);
        if (kind === 'fill' && opts.openUntil) {
          const until = opts.openUntil(ev, ctx);
          if (until === null) ev.kind = 'fill-unsimulated';
          else openUntil = Math.max(i, until);
        }
      }
    }

    // 2. A close on the far side of its own EMA resets that direction's counts.
    if (b.close < ema[i]) { tags.long = 0; touches.long = 0; }
    if (b.close > ema[i]) { tags.short = 0; touches.short = 0; }

    // 3. The streak, from bar i's own EMA.
    if (i >= warmup) {
      if (awayLong || awayShort) {
        const s: Side = awayLong ? 'long' : 'short';
        if (s === side) streak++;
        else { side = s; streak = 1; start = i; instance++; }
      } else {
        streak = 0;
        side = null;
        start = -1;
      }
      // 4. Armed for bar i+1, once per instance.
      if (side !== null && armedInstance !== instance && armedAfter(i)) {
        armedInstance = instance;
        const t = i + 1;
        const lv = levelAfter(i, side);
        events.push({
          kind: 'armed', t, time: t < bars.length ? bars[t].time : null, side, streak,
          ordinal: tags[side] + 1, touchesSinceFlip: touches[side] + 1,
          limit: lv.limit, limitExact: lv.exact, emaPrev: ema[i], emaAtClose: t < n ? ema[t] : null, atr14: atr[i],
          instance, streakStart: start, slopeAtr: slopeAt(i),
          fillPx: null, gap: false, filled: false, touchAtClose: null,
        });
      }
    }
    streakAfter[i] = streak;
    sideAfter[i] = side;
  }

  const armed = n > 0 && side !== null && armedAfter(n - 1);
  return {
    events, ema, atr, streakAfter, sideAfter,
    final: {
      streak, side, streakStart: start, instance, armed,
      nextLimit: armed && side ? levelAfter(n - 1, side).limit : null,
      nextOrdinal: side ? tags[side] + 1 : null,
      nextTouchesSinceFlip: side ? touches[side] + 1 : null,
      openUntil,
      completed: n,
    },
  };
}
