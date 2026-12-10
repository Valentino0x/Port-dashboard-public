/**
 * Shared shapes of the 10 EMA strat (src/strategies/ten-ema/). Pure types.
 */

export type Side = 'long' | 'short';

/**
 * One completed bar of a setup timeframe, oldest first. The same shape serves
 * every timeframe: multi-tf.ts builds it from the research store's daily bars,
 * resample.ts's period bars and its 15-minute / 60-minute / 240-minute bars.
 */
export interface TenEmaBar {
  /**
   * What an event reports as its time: the session date (D), the period id
   * of resample.ts ('2026-W48', '2026-11', '2026-Q4', '2026') for W/M/Q/Y, or
   * the bar's start in epoch ms (intraday).
   */
  time: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** First and last session date the bar covers (D: the session itself; W/M/Q/Y: resample.ts's first / last). */
  first?: string;
  last?: string;
  /** Intraday: the ET session date (futures: the Globex session, dated by the day it ends). */
  session?: string;
  /** Intraday: bar start and nominal end, epoch ms (resample.ts IntradayBar.t / .end). */
  start?: number;
  end?: number;
  /** Intraday: minutes since the session's open at the bar's start (the time-of-day slot). */
  slot?: number;
  /**
   * The period (or intraday bucket) is still in progress: kept only when asked
   * (multi-tf.ts timeframeBars keepPartial, for Phase 2's live engine). The
   * detector and the simulator read nothing from a partial bar on.
   */
  partial?: boolean;
}

/** 'fill-unsimulated': the limit filled but the simulator could not run the trade (an ATR of 0). */
export type EventKind = 'armed' | 'fill' | 'fill-unsimulated' | 'missed' | 'add-candidate';

/**
 * How the touch bar met the trend: 'band' = its range overlaps the band (a
 * TradeStation chart touch); 'gap-through' = it sits wholly on the other side
 * (a gap clean through the EMA, which the indicator doesn't call a touch but
 * the resting limit does fill on).
 */
export type TouchShape = 'band' | 'gap-through';

export interface TenEmaEvent {
  kind: EventKind;
  /**
   * The bar the event is on. armed: the first bar the limit rests on (it may
   * be bars.length, the bar that hasn't printed yet); the others: the touch bar.
   */
  t: number;
  /** bars[t].time, or null when bar t hasn't printed (an armed event at the end of the data). */
  time: string | number | null;
  side: Side;
  /** Away bars in the streak entering bar t (the streak as of bar t−1). */
  streak: number;
  /**
   * Tags in this direction since the last bar that closed on the opposite side
   * of its EMA, this one included (1 = first touch). armed: the ordinal the
   * next tag would get.
   */
  ordinal: number;
  /**
   * Every return to the EMA in this direction (armed or not: a bar that isn't
   * away on the trend side right after one that was) since the last bar that
   * closed on the opposite side, this one included. armed: the count the next
   * touch would get. The first-touch filter's variant reading.
   */
  touchesSinceFlip: number;
  /**
   * The resting limit for bar t on the tick grid: limitExact rounded down for a
   * long, up for a short. The fills are judged against it.
   */
  limit: number;
  /** E(t−1), or the live touch of the near band with the band variant, before rounding. */
  limitExact: number;
  /** E(t−1), exact: the close-through line of bar t. */
  emaPrev: number;
  /**
   * E(t): known only after bar t closes (it holds C(t)); never a decision
   * input. Null when bar t hasn't completed.
   */
  emaAtClose: number | null;
  /** Wilder ATR14 of the setup timeframe at t−1. */
  atr14: number;
  /** Streak instance id: one per run of away bars on one side (Phase 2 keys its rows on it). */
  instance: number;
  /** Index of the streak's first away bar. */
  streakStart: number;
  /** The EMA's move over the streak, E(t−1) − E(start−1) (signed in the trade's favour), in ATR at t−1; null before bar 1. */
  slopeAtr: number | null;
  /** fill / add-candidate: the live fill price (the open on a gap through the limit, else the limit); null otherwise. */
  fillPx: number | null;
  /** True when the fill (or would-be fill) is at the open: bar t opened through the limit. */
  gap: boolean;
  /** Tag events: whether the resting limit would have filled (always true for 'fill', false for 'missed'). */
  filled: boolean;
  /**
   * Tag events: the touch bar's shape against its own band: known only after
   * bar t closes (the band is E(t)'s); never a decision input. Null for armed.
   */
  touchAtClose: TouchShape | null;
}
