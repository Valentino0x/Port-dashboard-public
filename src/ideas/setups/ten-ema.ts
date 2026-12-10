/**
 * 10 EMA No-Touch Streak + Tag — Node port of the owner's TradeStation
 * (EasyLanguage) / thinkorswim indicator. Keep parameters in parity with
 * those versions (see the July 2026 consolidated doc):
 *
 *   Touch:  bar range overlaps a ±TOLERANCE_PCT band around the 10 EMA
 *           (Low <= UpperBand && High >= LowerBand)
 *   Streak: consecutive bars since last touch (recursive counter)
 *   Tag:    the reunion bar — Touched && Streak[1] >= MIN_STREAK
 *   Direction: the side of the EMA the streak ran on, which is the 10 EMA's
 *           slope into the tag. The strategy is momentum: the trade
 *           continues in the slope. Never the tag bar's close vs the EMA
 *           (until 2026-10-19 it was, which flipped ~1/3 of tags). A streak
 *           that crossed the band on a gap, leaving fewer than the minimum
 *           streak on its final side, is ambiguous: the tag prints, with no
 *           trade plan.
 *
 * The nightly scan runs post-close, so the last daily bar is completed —
 * equivalent to CompletedBarsOnly semantics with no intraday flicker.
 * EMA uses XAverage seeding (first close) to match TradeStation exactly.
 * Bars come from TS daily barcharts on the symbol's regular session, same
 * as the RadarScreen daily columns.
 *
 * Four scanners are exported:
 *   ten-ema-tag          — tonight's daily Tags (the tradeable trigger)
 *   ten-ema-tag-weekly   — tag on weekly bars; counts all week once printed
 *   ten-ema-tag-monthly  — tag on monthly bars; counts all month once printed
 *   ten-ema-watch        — the mid-streak float: extended (streak >= MIN_STREAK)
 *                          but not yet tagged. Context list, scored below tags.
 *
 * Monthly variant mirrors the RadarScreen monthly columns: same logic on
 * calendar-month bars (developing month included), MIN_STREAK_MONTHLY = 6
 * (owner's choice 2026-07-21, overriding the doc's earlier 3 — keep the
 * RadarScreen monthly insertion synced). A daily Tag that is also extended
 * on the monthly timeframe is the highest-conviction configuration —
 * scoring reflects that.
 */
import {
  adrPct,
  avgDollarVolume,
  avgVolume,
  rollingHigh,
  rollingLow,
  round,
  toMonthlyBars,
  toWeeklyBars,
  trailingReturnPct,
  xAverage,
} from '../indicators';
import { DailyBar, SetupHit, SetupScanner, TradeLevels } from '../types';

// ── Parameters: keep synced with the EasyLanguage / TOS versions ──
const EMA_LENGTH = 10;
const TOLERANCE_PCT = 0.5; // band half-width in %
// Stop buffers past the invalidation level, in daily ADR. Daily tags stop
// under the tag bar itself; HTF band trades get a full average day's range
// of noise room — the ±0.5% band alone sits well inside one session's swing
// on the movers this scan surfaces (owner direction 2026-07-26).
const STOP_ADR_BUFFER_DAILY = 0.25;
const STOP_ADR_BUFFER_HTF = 1.0;
const MIN_STREAK_DAILY = 6;
const MIN_STREAK_WEEKLY = 6;
const MIN_STREAK_MONTHLY = 6;

interface StreakState {
  ema: number;
  upper: number;
  lower: number;
  touched: boolean; // last bar touched the band
  streak: number; // streak as of the last bar (0 if it touched)
  prevStreak: number; // Streak[1] — streak entering the last bar
  tag: boolean; // reunion bar: touched && prevStreak >= minStreak
  /**
   * Side of the band the streak ran on: the last bar's own side while it is
   * away from the band, the side it came from when it touches. That is the
   * 10 EMA's slope (it rises on every bar of a streak above the band and
   * falls on every bar of one below) and the trade direction: the strategy is
   * momentum, the trade continues in the slope. Never the touch bar's close:
   * a touch sits on the EMA by definition, so its close lands on either side
   * (a falling stock that rallies and closes a cent above its EMA is still a
   * short), and the touch bar itself can tick the EMA against the trend.
   */
  side: 'above' | 'below';
  /**
   * Bars of the streak on `side`, counted back from its end (entering a touch
   * bar, like prevStreak). A bar that gaps clean past the band isn't a touch,
   * so a streak can cross sides without one; then the run on `side` is
   * shorter than the streak, and below the minimum streak the slope into the
   * tag is ambiguous (see ambiguity()).
   */
  sideRun: number;
  /** Touches since the last bar that closed on the opposite side of its EMA. */
  touchesSinceFlip: number;
}

/** Run the recursive Touch/Streak/Tag state machine over a bar series. */
function computeStreak(bars: DailyBar[], minStreak: number): StreakState | null {
  if (bars.length < EMA_LENGTH + 2) return null;
  const ema = xAverage(bars.map((b) => b.close), EMA_LENGTH);
  let streak = 0;
  let prevStreak = 0;
  let touched = false;
  let upper = 0;
  let lower = 0;
  let awaySide: 'above' | 'below' | null = null; // side of the latest bar clear of the band
  let run = 0; // consecutive away bars on awaySide
  let prevRun = 0;
  let closeSide: 'above' | 'below' | null = null;
  let touchesSinceFlip = 0;
  for (let i = 0; i < bars.length; i++) {
    upper = ema[i] * (1 + TOLERANCE_PCT / 100);
    lower = ema[i] * (1 - TOLERANCE_PCT / 100);
    touched = bars[i].low <= upper && bars[i].high >= lower;
    prevRun = run;
    if (touched) {
      run = 0;
      touchesSinceFlip++;
    } else {
      const s = bars[i].low > upper ? 'above' : 'below';
      run = s === awaySide ? run + 1 : 1;
      awaySide = s;
    }
    prevStreak = streak;
    streak = touched ? 0 : streak + 1;
    const barCloseSide: 'above' | 'below' = bars[i].close >= ema[i] ? 'above' : 'below';
    if (closeSide !== null && barCloseSide !== closeSide && i < bars.length - 1) {
      touchesSinceFlip = 0;
    }
    closeSide = barCloseSide;
  }
  const last = bars[bars.length - 1];
  const e = ema[ema.length - 1];
  return {
    ema: e,
    upper,
    lower,
    touched,
    streak,
    prevStreak,
    tag: touched && prevStreak >= minStreak,
    side: awaySide ?? (last.close > e ? 'above' : 'below'),
    sideRun: touched ? prevRun : run,
    touchesSinceFlip,
  };
}

/**
 * Why a tag's direction can't be trusted, or null. A tag whose streak
 * crossed the band on a gap, leaving fewer than `minStreak` bars on its final
 * side, has no clear slope into it: the tag still prints (TradeStation / TOS
 * parity) but gets no trade plan, so nothing arms it.
 */
function ambiguity(st: StreakState, minStreak: number): string | null {
  if (!st.tag || st.sideRun >= minStreak) return null;
  return `the streak crossed the band on a gap: only its last ${st.sideRun} of ${st.prevStreak} bars were ${st.side} it`;
}

/**
 * Trade direction of the tag on the last bar of `bars` for one timeframe —
 * the same rule the scanners use. For scripts that re-check stored hits and
 * shadow rows; null when there is no tag there.
 */
export function tagDirection(bars: DailyBar[], tf: 'daily' | 'weekly' | 'monthly'): 'long' | 'short' | null {
  const series = tf === 'daily' ? bars : tf === 'weekly' ? toWeeklyBars(bars) : toMonthlyBars(bars);
  const min = tf === 'daily' ? MIN_STREAK_DAILY : tf === 'weekly' ? MIN_STREAK_WEEKLY : MIN_STREAK_MONTHLY;
  const st = computeStreak(series, min);
  if (!st || !st.tag) return null;
  return st.side === 'above' ? 'long' : 'short';
}

function safeRound(n: number, dp = 2): number | null {
  return Number.isFinite(n) ? round(n, dp) : null;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

/** Streak "as displayed": the run entering a touch bar, else the live count. */
function displayStreak(st: StreakState | null): number | null {
  return st ? (st.touched ? st.prevStreak : st.streak) : null;
}

/** Wilder ATR14 at the prior completed bar (bars.length - 2), zero look-ahead. */
function priorAtr14(bars: DailyBar[]): number | null {
  const end = bars.length - 1; // exclusive of tag bar
  if (end < 15) return null;
  let sum = 0;
  for (let i = 1; i <= 14; i++) {
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close),
    );
    sum += tr;
  }
  let atr = sum / 14;
  for (let i = 15; i < end; i++) {
    const tr = Math.max(
      bars[i].high - bars[i].low,
      Math.abs(bars[i].high - bars[i - 1].close),
      Math.abs(bars[i].low - bars[i - 1].close),
    );
    atr = (atr * 13 + tr) / 14;
  }
  return atr > 0 ? atr : null;
}

export interface EmpiricalQuality {
  tier: 'A+ Core' | 'Core' | 'Turnaround' | 'Filtered';
  label: string;
  scoreDelta: number;
  atrPct: number | null;
  thrustAtr: number | null;
  volSpike: number | null;
  touchesSinceFlip: number;
}

/**
 * Empirical filter from the 2021–2026 6-count study (48,490 daily trades):
 *   - Long-only (shorts lost across every regime/period)
 *   - ATR14% >= 2.5% (low-vol sleepies lost -0.035R)
 *   - Streak thrust >= 3.5 ATR (filters out sideways 6-bar drifts)
 *   - touchesSinceFlip === 1 upgrades Core → A+ Core (+0.132R, PF 1.28)
 *   - Turnaround: Long + >15% off 52w high + ATR14% >= 3.0% (+0.113R, PF 1.27)
 * Uses prior bars only (never the tag bar's close).
 */
function evaluateEmpiricalQuality(bars: DailyBar[], st: StreakState): EmpiricalQuality {
  const prevIdx = bars.length - 2;
  const prevClose = prevIdx >= 0 ? bars[prevIdx].close : 0;
  const atr = priorAtr14(bars);
  const atrPct = atr && prevClose > 0 ? (atr / prevClose) * 100 : null;

  const streakLen = Math.max(1, st.touched ? st.prevStreak : st.streak);
  const sStart = Math.max(0, bars.length - 1 - streakLen);
  const basePx = sStart > 0 ? bars[sStart - 1].close : bars[sStart].close;
  let extreme = st.side === 'above' ? -Infinity : Infinity;
  let maxVol = 0;
  for (let i = sStart; i < bars.length - 1; i++) {
    if (st.side === 'above') extreme = Math.max(extreme, bars[i].high);
    else extreme = Math.min(extreme, bars[i].low);
    maxVol = Math.max(maxVol, bars[i].volume);
  }
  const thrustAtr = atr && Number.isFinite(extreme)
    ? (st.side === 'above' ? (extreme - basePx) / atr : (basePx - extreme) / atr)
    : null;
  const vol20 = avgVolume(bars.slice(0, -1), 20);
  const volSpike = vol20 > 0 && maxVol > 0 ? maxVol / vol20 : null;

  const hi252 = rollingHigh(bars.slice(0, -1), 252);
  const off52wPct = hi252 > 0 && prevClose > 0 ? (prevClose / hi252 - 1) * 100 : null;

  const reasons: string[] = [];
  if (st.side !== 'above') reasons.push('short');
  if (atrPct !== null && atrPct < 2.5) reasons.push(`ATR ${round(atrPct, 1)}% < 2.5%`);
  if (thrustAtr !== null && thrustAtr < 3.5) reasons.push(`thrust ${round(thrustAtr, 1)} < 3.5 ATR`);

  if (st.side === 'above' && atrPct !== null && atrPct >= 2.5 && thrustAtr !== null && thrustAtr >= 3.5) {
    if (st.touchesSinceFlip <= 1) {
      return { tier: 'A+ Core', label: 'A+ Core (1st touch)', scoreDelta: 12, atrPct, thrustAtr, volSpike, touchesSinceFlip: st.touchesSinceFlip };
    }
    return { tier: 'Core', label: 'Core (repeat touch)', scoreDelta: 8, atrPct, thrustAtr, volSpike, touchesSinceFlip: st.touchesSinceFlip };
  }
  if (st.side === 'above' && atrPct !== null && atrPct >= 3.0 && off52wPct !== null && off52wPct <= -15 && thrustAtr !== null && thrustAtr >= 2.0) {
    return { tier: 'Turnaround', label: 'Turnaround (>15% off high)', scoreDelta: 5, atrPct, thrustAtr, volSpike, touchesSinceFlip: st.touchesSinceFlip };
  }

  let penalty = 0;
  if (st.side !== 'above') penalty -= 20;
  if (atrPct !== null && atrPct < 2.5) penalty -= 10;
  if (thrustAtr !== null && thrustAtr < 2.0) penalty -= 8;
  return {
    tier: 'Filtered',
    label: reasons.length > 0 ? `Filtered (${reasons.join(', ')})` : 'Filtered',
    scoreDelta: penalty,
    atrPct,
    thrustAtr,
    volSpike,
    touchesSinceFlip: st.touchesSinceFlip,
  };
}

/** Return / volatility / liquidity context shared by every setup. */
function marketContext(bars: DailyBar[]) {
  const last = bars[bars.length - 1];
  const adr = adrPct(bars, 20);
  const dollarVol = avgDollarVolume(bars, 20);
  const vol20 = avgVolume(bars, 20);
  return {
    adr,
    dollarVol,
    stats: {
      '20d return %': safeRound(trailingReturnPct(bars, 20), 1),
      '60d return %': safeRound(trailingReturnPct(bars, 60), 1),
      'ADR %': round(adr, 2),
      'volume vs 20d avg': vol20 > 0 ? round(last.volume / vol20, 2) : null,
      'avg $ volume (M)': round(dollarVol / 1e6, 1),
      'off 52w high %': safeRound((last.close / rollingHigh(bars, 252) - 1) * 100, 1),
    } as SetupHit['stats'],
  };
}

/** Full stat block for the daily-timeframe scanners. */
function contextStats(
  bars: DailyBar[],
  st: StreakState,
  weekly: StreakState | null,
  monthly: StreakState | null,
) {
  const last = bars[bars.length - 1];
  const ctx = marketContext(bars);
  return {
    adr: ctx.adr,
    dollarVol: ctx.dollarVol,
    stats: {
      'close': round(last.close, 2),
      'side': st.side,
      // Trade direction follows the 10 EMA's slope, i.e. the side the streak
      // ran on (see StreakState.side): tags from above are pullback longs,
      // tags from below are rallies into a falling EMA (shorts).
      'direction': st.side === 'above' ? 'long' : 'short',
      '10 EMA': round(st.ema, 2),
      [`band ±${TOLERANCE_PCT}%`]: `${round(st.lower, 2)} – ${round(st.upper, 2)}`,
      'streak (days since last touch)': displayStreak(st),
      'weekly streak': displayStreak(weekly),
      'monthly streak': displayStreak(monthly),
      'monthly tag this month': monthly ? monthly.tag : null,
      ...ctx.stats,
    } as SetupHit['stats'],
  };
}

/** Long plan from entry/stop: target = 20-day swing high when it pays ≥1.5R, else 2.5R. */
function longPlan(bars: DailyBar[], entry: number, stop: number): TradeLevels {
  const risk = entry - stop;
  if (risk <= 0) return { entry, stop, target: null, riskReward: null };
  const swingHigh = rollingHigh(bars.slice(0, -1), 20);
  const target = swingHigh > entry + 1.5 * risk ? round(swingHigh, 2) : round(entry + 2.5 * risk, 2);
  return { entry, stop, target, riskReward: round((target - entry) / risk, 2) };
}

/** Short mirror of longPlan: target = 20-day swing low when it pays ≥1.5R, else 2.5R. */
function shortPlan(bars: DailyBar[], entry: number, stop: number): TradeLevels {
  const risk = stop - entry;
  if (risk <= 0) return { entry, stop, target: null, riskReward: null };
  const swingLow = rollingLow(bars.slice(0, -1), 20);
  const target = swingLow < entry - 1.5 * risk ? round(swingLow, 2) : round(entry - 2.5 * risk, 2);
  return { entry, stop, target, riskReward: round((entry - target) / risk, 2) };
}

/** Trade plan around a completed daily Tag, direction-aware. */
function tagLevels(bars: DailyBar[], st: StreakState, adr: number): TradeLevels {
  const last = bars[bars.length - 1];
  const adrDollar = (last.close * adr) / 100;
  if (st.side === 'above') {
    // Pullback-in-uptrend tag: entry on reclaim of the tag bar high.
    const entry = round(last.high * 1.001, 2);
    const stop = round(Math.min(last.low, st.lower) - STOP_ADR_BUFFER_DAILY * adrDollar, 2);
    return longPlan(bars, entry, stop);
  }
  // Rally-into-the-band tag in a downtrend: short-side plan.
  const entry = round(last.low * 0.999, 2);
  const stop = round(Math.max(last.high, st.upper) + STOP_ADR_BUFFER_DAILY * adrDollar, 2);
  return shortPlan(bars, entry, stop);
}

const NO_LEVELS: TradeLevels = { entry: null, stop: null, target: null, riskReward: null };

/**
 * Daily-executed plan for a higher-timeframe tag. The goal is to enter as
 * close to the tag as possible (owner direction 2026-07-22): a resting limit
 * at the NEAR edge of the weekly/monthly band — filled on the retest, or
 * immediately if price is still in the zone — with the stop past the FAR
 * edge plus a full-ADR buffer (the band alone is tighter than one day's
 * noise). Risk is the band width in daily terms; the invalidation line is
 * the higher timeframe's. No fill, no trade.
 *
 * Direction follows the streak, not the close, so the tag can close past the
 * near edge — even through the whole band. Short of the stop, the limit is
 * already marketable and executes at the next open (see applyQuoteToArmed).
 * At or past the stop the idea is invalidated before it can be entered: no
 * levels, and the confirm variant carries the tag alone.
 */
function htfTagLevels(bars: DailyBar[], htf: StreakState, adr: number): TradeLevels {
  const last = bars[bars.length - 1];
  const adrDollar = (last.close * adr) / 100;
  if (htf.side === 'above') {
    // Buy the dip into the top of the band.
    const stop = round(htf.lower - STOP_ADR_BUFFER_HTF * adrDollar, 2);
    if (last.close <= stop) return NO_LEVELS;
    return longPlan(bars, round(htf.upper, 2), stop);
  }
  // Short the rally into the bottom of the band.
  const stop = round(htf.upper + STOP_ADR_BUFFER_HTF * adrDollar, 2);
  if (last.close >= stop) return NO_LEVELS;
  return shortPlan(bars, round(htf.lower, 2), stop);
}

/**
 * Confirmation-entry alternative for a higher-timeframe tag: instead of a
 * resting limit at the band edge (which only fills while price is moving
 * AGAINST the trade), require the daily bar to reclaim in the trade
 * direction first — the daily-tag mechanic applied to the HTF retest.
 * Armed only when the latest daily bar has actually reached the band zone
 * (that bar IS the retest): stop-entry just past its extreme, stop past
 * min(retest low, far band edge) with the full-ADR buffer. Null when the
 * bar doesn't overlap the band: price hasn't retested yet, or it has already
 * fallen (or, for shorts, risen) clean through it, which is no retest either.
 * Direction follows the streak, so a long can sit wholly under its band.
 * The nightly re-scan re-arms off each newer retest bar until the period
 * rolls over.
 */
function htfConfirmLevels(bars: DailyBar[], htf: StreakState, adr: number): TradeLevels | null {
  const last = bars[bars.length - 1];
  const adrDollar = (last.close * adr) / 100;
  if (last.low > htf.upper || last.high < htf.lower) return null; // not in the zone
  if (htf.side === 'above') {
    const entry = round(last.high * 1.001, 2);
    const stop = round(Math.min(last.low, htf.lower) - STOP_ADR_BUFFER_HTF * adrDollar, 2);
    return longPlan(bars, entry, stop);
  }
  const entry = round(last.low * 0.999, 2);
  const stop = round(Math.max(last.high, htf.upper) + STOP_ADR_BUFFER_HTF * adrDollar, 2);
  return shortPlan(bars, entry, stop);
}

function weeklyState(bars: DailyBar[]): StreakState | null {
  return computeStreak(toWeeklyBars(bars), MIN_STREAK_WEEKLY);
}

function monthlyState(bars: DailyBar[]): StreakState | null {
  return computeStreak(toMonthlyBars(bars), MIN_STREAK_MONTHLY);
}

/**
 * Score shared shape: streak strength across all three timeframes — monthly
 * weighted heaviest, then weekly, then daily (owner's weighting 2026-07-22) —
 * plus an extended-streak bonus, side, and liquidity. Streak block max 35
 * (16m + 11w + 8d), bonus max 9, side 10, liquidity 5.
 */
function scoreParts(opts: {
  daily: number;
  weekly: number;
  monthly: number;
  side: 'above' | 'below';
  dollarVol: number;
}) {
  const { daily: d, weekly: w, monthly: m } = opts;
  const monthlyPts = clamp01(m / MIN_STREAK_MONTHLY) * 16; // full credit at 6 months
  const weeklyPts = clamp01(w / MIN_STREAK_WEEKLY) * 11; // full credit at 6 weeks
  const dailyPts = clamp01(d / 20) * 8; // full credit at 20 days
  // Any streak running past 10 on its own timeframe is exceptional — flat
  // +3 per timeframe over 10 (max +9).
  const bonusPts = [d, w, m].filter((s) => s > 10).length * 3;
  const sidePts = opts.side === 'above' ? 10 : 0; // uptrend bias per the strategy-wrapper note
  const liqPts = opts.dollarVol >= 20e6 ? 5 : 0;
  return monthlyPts + weeklyPts + dailyPts + bonusPts + sidePts + liqPts;
}

/** scoreParts inputs from the three streak states (side from the trigger timeframe). */
function scoreInputs(
  trigger: StreakState,
  daily: StreakState | null,
  weekly: StreakState | null,
  monthly: StreakState | null,
  dollarVol: number,
) {
  return {
    daily: displayStreak(daily) ?? 0,
    weekly: displayStreak(weekly) ?? 0,
    monthly: displayStreak(monthly) ?? 0,
    side: trigger.side,
    dollarVol,
  };
}

export const tenEmaTag: SetupScanner = {
  key: 'ten-ema-tag',
  name: '10 EMA Tag',
  description:
    `First touch of the ±${TOLERANCE_PCT}% band around the 10 EMA after ≥${MIN_STREAK_DAILY} days away ` +
    '(a no-touch streak). The reunion bar is the trigger: momentum names that ride extended above the ' +
    '10 EMA historically find buyers on the first tag; the mirror below the EMA marks rallies into resistance.',
  minBars: 40,
  scan(ticker, bars) {
    const st = computeStreak(bars, MIN_STREAK_DAILY);
    if (!st || !st.tag) return null;
    const weekly = weeklyState(bars);
    const monthly = monthlyState(bars);
    const { adr, dollarVol, stats } = contextStats(bars, st, weekly, monthly);
    const emp = evaluateEmpiricalQuality(bars, st);
    const score = round(Math.max(1, Math.min(100, 50 + scoreParts(scoreInputs(st, st, weekly, monthly, dollarVol)) + emp.scoreDelta)), 1);
    const unclear = ambiguity(st, MIN_STREAK_DAILY);
    return {
      ticker,
      setupKey: this.key,
      setupName: this.name,
      score,
      stats: {
        ...stats,
        'streak just ended': st.prevStreak,
        'empirical filter': emp.label,
        'ATR14 %': emp.atrPct !== null ? round(emp.atrPct, 2) : null,
        'streak thrust (ATR)': emp.thrustAtr !== null ? round(emp.thrustAtr, 2) : null,
        'streak max vol (x)': emp.volSpike !== null ? round(emp.volSpike, 2) : null,
        'touches since flip': emp.touchesSinceFlip,
        ...(unclear ? { 'direction ambiguous': unclear } : {}),
      },
      levels: unclear ? NO_LEVELS : tagLevels(bars, st, adr),
    };
  },
};

export const tenEmaWatch: SetupScanner = {
  key: 'ten-ema-watch',
  name: '10 EMA Streak Watch',
  description:
    `Extended ≥${MIN_STREAK_DAILY} days without touching the ±${TOLERANCE_PCT}% band around the 10 EMA ` +
    'and still running — the mid-streak float. Not yet a trigger: the idea arms when price finally tags the band.',
  minBars: 40,
  scan(ticker, bars) {
    const st = computeStreak(bars, MIN_STREAK_DAILY);
    if (!st || st.touched || st.streak < MIN_STREAK_DAILY) return null;
    const weekly = weeklyState(bars);
    const monthly = monthlyState(bars);
    const { dollarVol, stats } = contextStats(bars, st, weekly, monthly);
    const score = round(Math.min(60, 15 + 0.9 * scoreParts(scoreInputs(st, st, weekly, monthly, dollarVol))), 1);
    return {
      ticker,
      setupKey: this.key,
      setupName: this.name,
      score,
      stats,
      // No trigger yet — the actionable level is the band itself.
      levels: {
        entry: st.side === 'above' ? round(st.upper, 2) : round(st.lower, 2),
        stop: null,
        target: null,
        riskReward: null,
      },
    };
  },
};

/**
 * Higher-timeframe tag scanners (weekly / monthly). The trigger bar is the
 * developing week or month, whose range accumulates every session — so a tag
 * counts for the WHOLE period it printed in (owner request 2026-07-22), same
 * as the RadarScreen "tagged this week/month" semantics. The hit re-fires
 * each night until the period rolls over; the nightly upsert keeps it to one
 * row per scan date. Trade plan: limit entry at the near band edge (as close
 * to the tag as possible), stop past the far edge — see htfTagLevels.
 */
function htfTagScanner(tf: 'weekly' | 'monthly'): SetupScanner {
  const period = tf === 'weekly' ? 'week' : 'month';
  const minStreak = tf === 'weekly' ? MIN_STREAK_WEEKLY : MIN_STREAK_MONTHLY;
  return {
    key: `ten-ema-tag-${tf}`,
    name: `10 EMA Tag (${tf === 'weekly' ? 'Weekly' : 'Monthly'})`,
    description:
      `First touch of the ±${TOLERANCE_PCT}% band around the ${tf} 10 EMA after ≥${minStreak} ${period}s away. ` +
      `The touch counts for the whole ${period} it printed in — a reunion on a higher timeframe is a rarer, ` +
      'bigger event than the daily version of the same setup.',
    // Enough dailies to seed ~12 bars on the trigger timeframe.
    minBars: tf === 'weekly' ? 70 : 260,
    scan(ticker, bars) {
      const htfBars = tf === 'weekly' ? toWeeklyBars(bars) : toMonthlyBars(bars);
      const htf = computeStreak(htfBars, minStreak);
      if (!htf || !htf.tag) return null;
      const daily = computeStreak(bars, MIN_STREAK_DAILY);
      const weekly = tf === 'weekly' ? htf : weeklyState(bars);
      const monthly = tf === 'monthly' ? htf : monthlyState(bars);
      const ctx = marketContext(bars);
      const last = bars[bars.length - 1];
      const unclear = ambiguity(htf, minStreak);
      const score = round(
        Math.min(100, 50 + scoreParts(scoreInputs(htf, daily, weekly, monthly, ctx.dollarVol))),
        1,
      );
      return {
        ticker,
        setupKey: this.key,
        setupName: this.name,
        score,
        stats: {
          'close': round(last.close, 2),
          'side': htf.side,
          'direction': htf.side === 'above' ? 'long' : 'short',
          [`${tf} 10 EMA`]: round(htf.ema, 2),
          [`${tf} band ±${TOLERANCE_PCT}%`]: `${round(htf.lower, 2)} – ${round(htf.upper, 2)}`,
          [`${tf} streak just ended`]: htf.prevStreak,
          'streak (days since last touch)': displayStreak(daily),
          'weekly streak': displayStreak(weekly),
          'monthly streak': displayStreak(monthly),
          'monthly tag this month': monthly ? monthly.tag : null,
          ...ctx.stats,
          ...(unclear ? { 'direction ambiguous': unclear } : {}),
        },
        levels: unclear ? NO_LEVELS : htfTagLevels(bars, htf, ctx.adr),
        levelsConfirm: unclear ? null : htfConfirmLevels(bars, htf, ctx.adr),
      };
    },
  };
}

export const tenEmaTagWeekly = htfTagScanner('weekly');
export const tenEmaTagMonthly = htfTagScanner('monthly');
