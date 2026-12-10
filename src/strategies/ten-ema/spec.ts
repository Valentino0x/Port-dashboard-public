/**
 * The 10 EMA strat, defined once (pure: no DB, no network, no clock). The
 * owner's rules (2026-11-25): 6+ bars without touching a trending 10 EMA, then
 * trade the first touch, both directions, on 15m / 60m / 240m / D / W / M / Q.
 * Buy the touch with a limit at the EMA; exit on a close through the EMA on
 * the same timeframe, plus a hard max $ loss (15m $1k, 60m/240m $2k, D $3k,
 * W/M/Q $5k); no target. Quality: the higher timeframe agrees, first touch
 * only, a leader in a theme, a quiet orderly pullback.
 *
 * Every parameter the detector, the simulator and the filters read is in
 * SPEC below. specHash() is the sha256 of its canonical JSON (keys sorted at
 * every level, no whitespace), so the study's pre-registration can pin it and
 * its confirm mode can refuse to run on a mismatch. Bump SPEC_VERSION with any
 * change of meaning, even one that keeps the numbers.
 *
 * v4 (2026-11-25, after the owner's outcome-blind calibration, docs/research/
 * ten-ema/CALIBRATION.md) freezes the primary rule for the pre-registered study
 * (docs/research/ten-ema/PREREG.md): a 6+ bar streak, the first touch after it
 * (ordinal 1), and the higher timeframe agreeing on its 3-bar slope as the one
 * quality gate. Quiet pullback, theme leader and RS leader are reported
 * variants, never gates; the liquidity gate is $50M a day on 15m / 60m / 240m
 * and $20M on D / W / M / Q. SPEC.primaryRule and SPEC.study hold the rule and
 * the study's pre-registered design (samples, family, controls, verdict), so
 * specHash() pins them too.
 *
 * Primary values and the enumerated variants (plan, Phase 1):
 *  - band       0 (primary) vs 0.5%: the TradeStation indicator's ±0.5% band.
 *  - fill       trade-through by one tick (primary) vs touch.
 *  - exit       X1: the first close through the EMA from the entry bar on
 *               (primary) vs X2: the same, the entry bar's own close ignored.
 *  - intraday   carry overnight (primary) vs flat at 15:55 ET.
 *  - stopK      the hard stop k × ATR14 from the limit: 1 (primary), 0.5, 1.5, 2.
 *  - minSlope   off (primary) vs the EMA's move over the streak ≥ 1 ATR.
 */
import crypto from 'crypto';
import type { Side } from './types';

/**
 * 2: limits on the tick grid; the higher timeframe's EMA judged over 3 bars.
 * 3: fills in tick units (trade-through = at least one tick through), the
 * opening cross, the stop on the grid, touchesSinceFlip, completed periods
 * only, the universe's dollar-volume gate and $1 floor (2026-11-25).
 * 4: the owner's calibration (2026-11-25): the primary rule (streak 6+, ordinal
 * 1, HTF 3-bar slope as the gate); quiet / theme / RS leader as reported
 * variants; liquidity $50M a day intraday, $20M D+ ($20M intraday as a
 * sensitivity); leveraged / inverse ETFs out; bad prices cut by window (only
 * the history after a symbol's last bad bar is used); a quantization guard
 * (adjusted close >= $5: half a cent <= 0.1%) instead of the $1 floor; the
 * research price mode (1 bp tick, commission in bps); the
 * study's pre-registered samples, family, controls and verdict (SPEC.study).
 */
export const SPEC_VERSION = 4;

export type Timeframe = '15m' | '60m' | '240m' | 'D' | 'W' | 'M' | 'Q';
/** A higher timeframe: the setup timeframes plus the year (Q's higher timeframe). */
export type HtfTimeframe = Timeframe | 'Y';

export const TIMEFRAMES: readonly Timeframe[] = ['15m', '60m', '240m', 'D', 'W', 'M', 'Q'];
export const isIntraday = (tf: Timeframe): boolean => tf === '15m' || tf === '60m' || tf === '240m';

export type FillRule = 'trade-through' | 'touch';
export type ExitRule = 'X1' | 'X2';
export type IntradayMode = 'carry' | 'flat';
export type SlopeRule = 'off' | 'atr';

/** One point in the variant space. */
export interface Variant {
  /** Band half-width as a fraction (0.005 = ±0.5%); 0 = the EMA itself. */
  band: number;
  fill: FillRule;
  exit: ExitRule;
  intraday: IntradayMode;
  /** Hard stop distance from the limit, in ATR14 of the setup timeframe at t−1. Also 1R. */
  stopK: number;
  minSlope: SlopeRule;
}

export const PRIMARY: Readonly<Variant> = Object.freeze({
  band: 0,
  fill: 'trade-through',
  exit: 'X1',
  intraday: 'carry',
  stopK: 1,
  minSlope: 'off',
});

/** The enumerated alternatives of each axis, the primary value first. */
export const VARIANT_AXES = Object.freeze({
  band: [0, 0.005],
  fill: ['trade-through', 'touch'],
  exit: ['X1', 'X2'],
  intraday: ['carry', 'flat'],
  stopK: [1, 0.5, 1.5, 2],
  minSlope: ['off', 'atr'],
}) as { readonly [K in keyof Variant]: readonly Variant[K][] };

/** The primary variant with some axes changed. */
export const variantOf = (over: Partial<Variant> = {}): Variant => ({ ...PRIMARY, ...over });

/** A short stable label: 'b0|tt|X1|carry|k1|s-off' (the primary). */
export function variantKey(v: Variant): string {
  return [`b${v.band}`, v.fill === 'trade-through' ? 'tt' : 'touch', v.exit, v.intraday, `k${v.stopK}`, `s-${v.minSlope}`].join('|');
}

/** Futures contract specs in TradeStation's price units (the research store's bars): tick and dollars per point. */
export interface ContractSpec { tick: number; pointValue: number }

/**
 * The research store's futures roots (src/research/fetch/tiers.ts: the 13
 * full-size roots of src/jack/futures.ts) and their micros. Point values are
 * src/jack/futures.ts's (TradeStation's units: /6J is quoted per 100 yen, so
 * 125,000, where CME's 12.5M yen applies to its own quote); ticks are CME's,
 * in the same units. Tick value = tick × pointValue ($12.50 /ES, $5 /NQ, ...).
 */
export const FUTURES_CONTRACTS: Readonly<Record<string, ContractSpec>> = Object.freeze({
  '/ES': { tick: 0.25, pointValue: 50 },
  '/MES': { tick: 0.25, pointValue: 5 },
  '/NQ': { tick: 0.25, pointValue: 20 },
  '/MNQ': { tick: 0.25, pointValue: 2 },
  '/RTY': { tick: 0.1, pointValue: 50 },
  '/GC': { tick: 0.1, pointValue: 100 },
  '/MGC': { tick: 0.1, pointValue: 10 },
  '/SI': { tick: 0.005, pointValue: 5000 },
  '/SIL': { tick: 0.005, pointValue: 1000 },
  '/HG': { tick: 0.0005, pointValue: 25000 },
  '/ZN': { tick: 0.015625, pointValue: 1000 },
  '/ZB': { tick: 0.03125, pointValue: 1000 },
  '/ZC': { tick: 0.25, pointValue: 50 },
  '/ZW': { tick: 0.25, pointValue: 50 },
  '/ZS': { tick: 0.25, pointValue: 50 },
  '/6J': { tick: 0.00005, pointValue: 125000 },
  '/6E': { tick: 0.00005, pointValue: 125000 },
});

export const SPEC = deepFreeze({
  version: SPEC_VERSION,
  name: '10 EMA strat',
  ema: { length: 10, kind: 'XAverage seeded with the first close (src/ideas/indicators.ts xAverage)' },
  atr: { length: 14, kind: 'Wilder, seeded with the SMA of the first 14 true ranges; TR(0) = high - low' },
  /** A bar is usable (counted in a streak, can be a touch) only from this index on. */
  warmup: 20,
  minStreak: 6,
  timeframes: TIMEFRAMES,
  primary: PRIMARY,
  variantAxes: VARIANT_AXES,
  /** minSlope 'atr': the EMA's move over the streak, in ATR14 at t−1, at least this. */
  minSlopeAtr: 1,
  /**
   * Away bar: low > E(t)·(1+band) (long side) or high < E(t)·(1−band) (short
   * side), each bar against its own EMA. A touch (neither) resets the streak to
   * 0; an away bar on the other side restarts it at 1. Armed after bar t−1
   * completes with streak ≥ minStreak, direction = the streak's side. The limit
   * for bar t is E(t−1) (band 0), else the live touch of the near band,
   * E(t−1)·(1+b)(1−a)/(1−(1+b)a) for a long, a = 2/(length+1).
   */
  detector: {
    touch: 'long: low <= E(t)(1+b); short: high >= E(t)(1-b)',
    limit: 'long: E(t-1)(1+b)(1-a)/(1-(1+b)a) rounded DOWN to the tick grid; short: E(t-1)(1-b)(1-a)/(1-(1-b)a) rounded UP (a resting order sits on the grid and never pays more than the EMA); the close-through line stays the exact E(t-1)',
    fill: {
      compare: 'in ticks with a 1e-6 slack, never raw floats',
      openingCross: 'an open strictly through the limit (at least a tick; long: open < limit) fills at the open, whatever the rule',
      'trade-through': 'long: low <= limit - 1 tick (traded at least one tick through)',
      touch: 'long: low <= limit',
      price: 'the open when it is at or through the limit, else the limit',
    },
    ordinal: 'tags (touches after an armed streak) in the direction since the last bar that closed on the opposite side of its own EMA, the tag counted before its own close resets the count',
    touchesSinceFlip: 'every return to the EMA in the direction (a bar not away on the trend side right after one that was), armed or not, since the last close on the opposite side',
    armedLatch: 'once a streak instance arms it stays armed until a touch or a flip (the minSlope test is passed once, not re-taken each bar)',
    completedOnly: 'a bar flagged partial (a period still in progress) and everything after it are never read: nothing arms, counts or exits on it',
    missed: 'a chart touch whose limit did not fill: no trade, the streak ends',
    addCandidate: 'a tag while a trade is open: never a new trade; reported apart (2nd touch adds)',
  },
  exit: {
    closeThrough: 'long: C(j) < E(j-1); short: C(j) > E(j-1). X1: j >= entry bar; X2: j > entry bar. The EMA itself, whatever the band.',
    execution: { '15m': 'next-open', '60m': 'next-open', '240m': 'next-open', D: 'close', W: 'close', M: 'close', Q: 'close' } as Record<Timeframe, 'close' | 'next-open'>,
    /** Intraday flat variant: out at the close of the bar holding 15:55 ET (the session's last bar when it closes earlier). */
    flatAt: '15:55',
    hardStop: 'a resting stop at limit - k*ATR14(t-1) (long), rounded to the tick grid away from the entry (long down, short up); 1R = the limit-to-stop distance; a gap through it fills at the open',
    sameBar: 'the fill precedes the stop on its bar (the limit sits between the open and the stop); finer bars, when given and only when they reconcile with the bar (open, close, high and low within a tick, covering its period; in the research price mode within max($0.01, 1 bp of the price), since the stored bars are cent-rounded: priceModes.research.reconcile), place gaps and excursions inside the bar',
  },
  /** The owner's max loss per trade, by timeframe: 1R in dollars. */
  maxLossUsd: { '15m': 1000, '60m': 2000, '240m': 2000, D: 3000, W: 5000, M: 5000, Q: 5000 } as Record<Timeframe, number>,
  costs: {
    stock: {
      /** Exits at a close, basis points of the exit price: a D/W/M/Q close-through, the intraday 15:55 flat (market-on-close style), a D+ end-of-data mark. */
      closeBps: 2,
      /** Other market exits on intraday timeframes (the next open, an intraday end-of-data mark), bps. */
      marketBps: 5,
      /** Stop exits, bps beyond the stop or the gapped open. */
      stopBps: 5,
      /** Commission, dollars a share, each side (the live price mode). */
      perShareUsd: 0.005,
      /** Commission, basis points of notional, each side (the research price mode: about $0.005 a share at $100). */
      commissionBpsPerSide: 0.5,
    },
    future: {
      /** Ticks of slippage on market or stop exits. Limit entries none. */
      exitTicks: 1,
      /** Commission and fees, dollars a contract, each side. */
      perSideUsd: 2.5,
    },
  },
  ticks: { stock: 0.01, futures: FUTURES_CONTRACTS },
  /**
   * Two named price modes for stocks and ETFs (futures always use their real
   * ticks: TradeStation's continuous series are back-adjusted additively, so
   * a tick is still a tick).
   *  - research: split-adjusted history (cent-rounded by TradeStation) can't
   *    carry today's $0.01 tick or a per-share commission: AMZN's 1998 bars
   *    near $0.25 would pay a third of an R in costs. The tick is 1 bp of the
   *    level (the trade-through threshold; the limit is the exact level), and
   *    the commission 0.5 bp of notional a side. Slippage stays in bps.
   *  - live: Phase 2 on current prices, the real $0.01 tick and $0.005 a share.
   */
  priceModes: {
    research: {
      stockTickBps: 1, grid: 'the limit and the stop are the exact levels (a grid of 1 bp of the price holds every price); the 1 bp tick sets the trade-through threshold and the tick comparisons', commission: 'bps of notional (costs.stock.commissionBpsPerSide)',
      /** Finer bars reconcile with their parent (open, close, high, low) within max(minUsd, bps of the price): the stored bars are cent-rounded, so 1 bp alone would reject a cent of rounding below $100. */
      reconcile: { minUsd: 0.01, bps: 1 },
    },
    live: { stockTick: 0.01, commission: 'per share (costs.stock.perShareUsd)' },
  },
  higherTimeframe: {
    map: { '15m': '60m', '60m': 'D', '240m': 'D', D: 'W', W: 'M', M: 'Q', Q: 'Y' } as Record<Timeframe, HtfTimeframe>,
    rule: 'the last higher-timeframe bar h complete before the setup bar t starts (complete at t-1); long: C(h) > E(h) and E(h) > E(h - slopeBars) (short mirrored). With slopeBars 1 the second test is the first again (C(h) > E(h) <=> E(h) > E(h-1) for an XAverage)',
    /** How many higher-timeframe bars back E(h) is compared with: the primary first, then the variants. */
    slopeBars: [3, 1],
    /** The higher timeframe's bar must be usable: index >= warmup; the year needs only this many bars. */
    minYearlyBars: 12,
  },
  filters: {
    /** Primary: ordinal === 1 (the first touch after an armed run); variant: touchesSinceFlip === 1 (the first return to the EMA at all since the flip). */
    firstTouch: { ordinal: 1, rules: ['ordinal', 'touchesSinceFlip'] },
    leader: {
      rsSessions: 63,
      /** Top 20% of the eligible cross-section: percentile >= 100 - topPct. */
      topPct: 20,
      basketSessions: 63,
      basketSma: 50,
      rule: 'themeLeader = leader AND a member of a basket whose equal-weight 63-session return beats SPY and whose index closes above its 50-day average; rsLeader = leader only',
    },
    quiet: {
      pullback: 'the completed bars after the streak extreme (the last bar with the highest high for a long, lowest low for a short) through t-1; advance = the streak bars before the extreme; the extreme bar is the pivot, in neither',
      maxMeanTrAtr: 1.0,
      maxVolumeRatio: 0.8,
      minPullbackBars: 2,
      maxDropAtr: 1.5,
      atrAt: 'the extreme',
      intradayVolume: 'normalized by the mean volume of the same time-of-day slot over the previous 20 sessions; Q2 is skipped (and says so) without it',
      gap: 'open(t) on the trend side of the limit (long: open > limit)',
    },
  },
  /**
   * Who is in, point in time at the decision session (the last daily session
   * complete before the touch bar starts). Stocks and plain ETFs; futures
   * always. The liquidity gate is dollar volume only: close x volume is
   * unchanged by split adjustment, while a split-adjusted close is not the
   * price traded then (NVDA reads under $5 until 2017). v4: $50M a day for the
   * intraday timeframes (the owner on a 60m chart at about $20M a day: "stock
   * trades too thin"), $20M for D / W / M / Q; $20M intraday is reported as a
   * sensitivity. The $1 floor on the adjusted close is a data-quality filter
   * (cent-quantized ancient history stays out); $5 on the adjusted close is
   * reported as a sensitivity only. Superseded 2026-11-25 by the
   * quantization guard below (adjusted prices are cent-rounded).
   */
  universe: {
    minDollarVolumeUsd: { '15m': 50_000_000, '60m': 50_000_000, '240m': 50_000_000, D: 20_000_000, W: 20_000_000, M: 20_000_000, Q: 20_000_000 } as Record<Timeframe, number>,
    /** Reported, never applied: the intraday gate at $20M. */
    sensitivityMinDollarVolumeUsd: { '15m': 20_000_000, '60m': 20_000_000, '240m': 20_000_000, D: 20_000_000, W: 20_000_000, M: 20_000_000, Q: 20_000_000 } as Record<Timeframe, number>,
    dollarVolumeSessions: 20,
    /**
     * The quantization guard (replaces the $1 floor, 2026-11-25): TradeStation's
     * split-adjusted bars are rounded to whole cents (checked on 527,368 prices
     * of 12 large caps: every one on a cent; NVDA 1999 reads $0.04), so a low
     * adjusted price carries a large rounding error. A session counts only when
     * half a cent is at most 0.1% of its adjusted close, i.e. a close of $5 or
     * more. It removes the early years of later winners (NVDA before about
     * 2016); the report shows a slice without it.
     */
    quantization: { halfCent: 0.005, maxRelError: 0.001 },
    exclude: {
      leveragedInverse: 'leveraged and inverse ETFs / ETNs: src/research/fetch/tiers.ts isLeveragedOrInverse (its symbol list, and its name rule where the main database names the fund)',
      badPrices: 'a window, not the symbol: a symbol whose own TradeStation history holds a bad bar (isBadBar: an open, high, low or close not finite or <= 0), daily or 15-minute, is used only after its LAST such bar (the later of the two, by session date), on every timeframe; every series starts there, so no EMA or ATR is computed across a bad bar and the warm-up restarts; a session within the 20-session dollar-volume window after it is not eligible; a symbol left with fewer than warmup + minStreak + 2 daily bars is out (src/research/ten-ema/bad-bars.ts)',
    },
    note: 'stocks and plain ETFs, point in time at the decision session; futures always',
  },
  /**
   * The owner's primary rule (v4, from the calibration): what the study tests
   * and Phase 2 would trade. An 'untestable' reading fails a gate.
   */
  primaryRule: {
    minStreak: 6,
    firstTouch: 'ordinal === 1: the first touch after the 6+ bar run since the last close on the far side (25 of 25 takes in the calibration)',
    htf: 'htfAgrees with slopeBars 3 is the gate (23 of 25 takes pass; both skips it could test fail)',
    entry: 'a limit at E(t-1) on the tick grid, trade-through by a tick',
    exit: "X1 close-through on the same timeframe, plus the hard stop k = 1 ATR14 (R = the owner's max loss)",
    reportedVariants: ['quiet pullback (passes 6 of 25 takes: a variant, not a gate)', 'theme leader', 'RS leader'],
  },
  /**
   * The study's pre-registered design (docs/research/ten-ema/PREREG.md says the
   * same in words). The harness (src/research/ten-ema/) reads these numbers.
   */
  study: {
    split: 'development split: parseInt(sha256(SYMBOL upper-cased, UTF-8).slice(0, 8), 16) % 5 === 0 (src/research/ten-ema/calibrate.ts isDevSymbol); never evidence. The evaluation split is every other symbol.',
    samples: {
      discovery: { from: '0000-01-01', to: '2020-12-31' },
      confirm: { from: '2021-01-01', to: '2025-06-30' },
      holdout: { from: '2025-07-01', to: '9999-12-31' },
    } as Record<'discovery' | 'confirm' | 'holdout', { from: string; to: string }>,
    sampleOf: "the touch bar's first session date (D: the session; W/M/Q: the period's first session; intraday: the bar's session)",
    truncation: "confirm mode reads no bar after the confirm sample's last day; a trade still open then is marked at that day's close (end-of-data). Holdout mode reads everything.",
    pools: ['stock', 'etf', 'future'],
    familyPool: 'stock',
    family: {
      timeframes: TIMEFRAMES,
      sides: ['long', 'short'],
      sets: ['primary', 'primary+quiet', 'primary+themeLeader', 'primary+rsLeader', 'primary-noHtf'],
      definitions: {
        primary: 'eligible at the decision session, streak >= 6, ordinal === 1, htf3 pass',
        'primary+quiet': 'primary and quietPullback pass (Q2 skipped counts as holding)',
        'primary+themeLeader': 'primary and themeLeader true',
        'primary+rsLeader': 'primary and rsLeader true',
        'primary-noHtf': 'eligible, streak >= 6, ordinal === 1, the higher timeframe ignored',
      },
    },
    controls: {
      C1: 'the same detector with minStreak 1, its fills whose streak is 1-5 (no 6-bar run), same side, eligible, htf3 pass, ordinal === 1 under that detector (the first tag since the last close on the far side); the same simulate',
      C2: "matched random entries for every family trade (ordinal 1, eligible): bars t of other symbols in the same pool, the same session (D the date; W/M/Q the period; intraday the session and the hour bucket of the bar start), matched in tiers by the decile of daily ATR14% at the decision session (1 the same decile, 2 an adjacent one, 3 any; futures always 1), eligible by the same gate, the close at t-1 on the trade side of E(t-1) with E(t-1) moving the trade's way from E(t-2); a limit at the primary's distance below C(t-1) in ATR14(t-1) units (above, for a short), rounded like the primary; the same simulate. Each candidate gets a priority, a seeded 53-bit hash of (seed, the primary's symbol|timeframe|side|entry time, the candidate's symbol and bar time: controls.ts c2Priority); per primary and tier the c2Draws lowest-priority candidates whose limit fills are kept (a uniform draw among filled candidates, independent of processing order); the matched control is the first draw of the best tier, and the tier is recorded.",
      c2Draws: 3,
      c2Seed: 'ten-ema-c2-v4',
      timeBucketMinutes: 60,
      atrDeciles: 10,
    },
    verdict: {
      /** The primary test: the month-clustered t of the mean net R excess over the matched C2, one-sided (positive). */
      minT: 2.5,
      /** Also required: the 95% bootstrap interval of that mean excess, months resampled as blocks, excludes 0 (its lower end > 0). */
      bootstrap: { level: 0.95, reps: 2000, block: 'month', seed: 'ten-ema-boot-v4' },
      yearsAgree: 2 / 3,
      minYearTrades: 5,
      minYears: 3,
      minN: 100,
      minNMonthlyQuarterly: 30,
      bhQ: 0.1,
      p: "one-sided p of the month-clustered t (excess R vs the matched C2) from Student's t with (months - 1) degrees of freedom; a cell that can't be judged (under the minimum n, or without a t or an interval) enters BH with p = 1; under 30 months it is labelled few months",
      cluster: 'every clustered t (the test, tier 1, C1, the exploratory rows, the walk-forward) uses the month-clustered variance with the small-sample factor G/(G-1), G = the months',
      matched: 'the verdict applies to the trades with a matched control in tiers 1-3; tier 1 alone, the match rate and the unmatched trades are reported beside it',
      beatRate: 'the share of trades beating their matched control (ties 1/2) is reported for description only and is NOT a criterion: a trend-following exit makes many small losses and a few large wins, so that share sits far from 50% even when the mean excess is 0',
      rule: 'holds up = on a sample: the month-clustered t of the mean excess vs C2 >= 2.5 (one-sided, positive); the 95% month-block bootstrap interval of the mean excess excludes 0; >= 2/3 of years (with >= 5 matched trades, at least 3 such years) show a positive mean excess; net mean R > 0; n >= 100 trades with a matched C2 (>= 30 for M/Q, else too few to judge); Benjamini-Hochberg q <= 0.10 across the 70 family cells of that sample. A cell holds up only when it holds up on discovery AND on confirm, each judged on its own; on one sample only it is reported as that, never as a verdict.',
      holdout: {
        /** Trades with a matched C2 in the holdout: at least this many on D and intraday, minNWeeklyUp on W / M / Q; fewer is too few to judge in the holdout. */
        minN: 30,
        minNWeeklyUp: 10,
        rule: 'after VERDICTS.md is written, only the cells it records as holding up are judged on the holdout: one keeps its verdict when the holdout has at least 30 trades with a matched C2 (10 on W / M / Q) and shows net mean R > 0 and a positive mean excess vs C2; under that n it is too few to judge in the holdout; nothing is recomputed into a verdict there',
      },
    },
    exploratory: ['band 0.5%', 'touch fill', 'exit X2', 'intraday flat at 15:55', 'stop k 0.5 / 1.5 / 2', 'minSlope 1 ATR', 'touchesSinceFlip === 1', 'HTF 1-bar', 'without the quantization guard', 'intraday $20M a day', 'listed before 2021 vs after', 'tier-1 matches only', 'later touches (ordinal 2+)', '2nd-touch adds', 'ETFs', 'futures (points and ATR, back-adjusted)'],
    decisions: 'a cell that holds up goes live in Phase 2 and is Shadow-traded; a no-edge cell is shown with its record, paper-traded, never ranked',
  },
});

function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o as Record<string, unknown>)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** JSON with object keys sorted at every level and no whitespace. Arrays keep their order. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error(`canonicalJson: ${value} has no JSON form`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).filter((k) => (value as Record<string, unknown>)[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** The canonical JSON of every parameter. */
export const specJson = (): string => canonicalJson(SPEC);

/** sha256 (hex) of specJson(): the spec's fingerprint for pre-registration. */
export const specHash = (): string => crypto.createHash('sha256').update(specJson()).digest('hex');

/** The tick and point value for a symbol: stocks / ETFs $0.01 and 1; a futures root from FUTURES_CONTRACTS. */
export function contractOf(symbol: string, kind: 'stock' | 'etf' | 'future' | 'index'): ContractSpec | null {
  if (kind !== 'future') return { tick: SPEC.ticks.stock, pointValue: 1 };
  return FUTURES_CONTRACTS[symbol.trim().toUpperCase()] ?? null;
}

export const sideSign = (side: Side): 1 | -1 => (side === 'long' ? 1 : -1);
