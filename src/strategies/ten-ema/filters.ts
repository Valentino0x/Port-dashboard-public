/**
 * The 10 EMA strat's quality filters (pure). Each returns its verdict AND the
 * values it measured, so the study can store them as flags on every trade and
 * slice any combination, and the calibration key can set the owner's ratings
 * beside them. Inputs come from the caller (no DB): the higher timeframe's
 * bars and the index of its last completed bar (multi-tf.ts alignHtf), the RS
 * percentile and the basket readings, the setup's bars and ATR.
 *
 *  - htfAgrees: on the last higher-timeframe bar h complete at the setup's
 *    t−1, a long needs C(h) > E(h) and E(h) > E(h−k), k = 3 (primary; short
 *    mirrored). The 1-bar reading (k = 1) is the variant: for an XAverage
 *    C(h) > E(h) ⇔ E(h) > E(h−1) (ema.ts), so it is the close test alone.
 *    Every k of SPEC.higherTimeframe.slopeBars is read and reported
 *    (byLookback). 'untestable' before the higher timeframe's warm-up (index
 *    ≥ 20), for the year with fewer than 12 bars, or with fewer than k bars
 *    before h.
 *  - firstTouch: primary ordinal 1 (the first touch after an armed run since
 *    the last close on the far side); variant touchesSinceFlip 1 (the first
 *    return to the EMA at all since that close). Both are reported.
 *  - leaderFilters: leader = 63-session RS vs SPY in the top 20% of the
 *    eligible cross-section at t−1 (the caller's percentile); themeLeader =
 *    leader AND a member of a working basket (its equal-weight 63-session
 *    return beats SPY's and its index closes above its 50-day average);
 *    rsLeader = leader alone, since the baskets were picked in 2026 with
 *    hindsight.
 *  - quietPullback: over the pullback bars, the completed bars after the
 *    streak's extreme (the last bar with its highest high for a long, its
 *    lowest low for a short) through t−1, against the advance, the streak
 *    bars before the extreme. The extreme bar itself is the pivot and in
 *    neither set: it is usually the widest, busiest bar of the run, and
 *    counting it as pullback would fail Q1 / Q2 on the strength of the
 *    advance. All of
 *      Q1 mean true range ≤ 1.0 × ATR14 at the extreme,
 *      Q2 mean volume ≤ 0.8 × the advance's (intraday: each bar's volume over
 *         its time-of-day norm, timeOfDayVolume; skipped, and saying so, when
 *         there is no norm or no advance bar),
 *      Q3 at least 2 pullback bars, none falling more than 1.5 × ATR14 at the
 *         extreme close to close (rising, for a short; the first measured
 *         from the extreme bar's close),
 *      Q4 open(t) on the trend side of the limit (no gap into the EMA).
 */
import { trueRangeAt } from './ema';
import { HtfTimeframe, SPEC } from './spec';
import type { Side, TenEmaBar } from './types';

export type Verdict = 'pass' | 'fail' | 'untestable';

// ── Higher timeframe ──

/** One look-back's reading: E(h) against E(h−k). */
export interface HtfSlope {
  verdict: Verdict;
  /** E(h−k); null when h < k. */
  emaBack: number | null;
  /** E(h) moved in the trade's direction over the k bars. */
  rising: boolean | null;
}

export interface HtfReading {
  /** The verdict for slopeBars (the primary 3 unless asked otherwise). */
  verdict: Verdict;
  htf: HtfTimeframe;
  /** The higher-timeframe bar used (−1: none complete). */
  index: number;
  time: string | number | null;
  close: number | null;
  ema: number | null;
  closeSide: 'above' | 'below' | 'on' | null;
  /** The look-back the verdict uses, its E(h−k) and whether E rose (fell, short) over it. */
  slopeBars: number;
  emaBack: number | null;
  rising: boolean | null;
  /** Every look-back of SPEC.higherTimeframe.slopeBars (and slopeBars), keyed by k. */
  byLookback: Record<string, HtfSlope>;
  reason: string | null;
}

export function htfAgrees(p: { side: Side; htf: HtfTimeframe; bars: TenEmaBar[]; ema: number[]; index: number; warmup?: number; slopeBars?: number }): HtfReading {
  const k = p.slopeBars ?? SPEC.higherTimeframe.slopeBars[0];
  const ks = [...new Set([...SPEC.higherTimeframe.slopeBars, k])];
  const minIndex = Math.max(1, p.htf === 'Y' ? SPEC.higherTimeframe.minYearlyBars - 1 : p.warmup ?? SPEC.warmup);
  const h = p.index;
  const untestable = (why: string): HtfReading => ({
    verdict: 'untestable', htf: p.htf, index: h, time: h >= 0 ? p.bars[h].time : null, close: null, ema: null, closeSide: null,
    slopeBars: k, emaBack: null, rising: null,
    byLookback: Object.fromEntries(ks.map((j) => [String(j), { verdict: 'untestable' as Verdict, emaBack: null, rising: null }])),
    reason: why,
  });
  if (h < 0) return untestable(`no ${p.htf} bar complete before the setup bar`);
  if (h < minIndex) return untestable(`only ${h + 1} completed ${p.htf} bars; needs ${minIndex + 1}`);
  const close = p.bars[h].close;
  const ema = p.ema[h];
  const closeSide = close > ema ? 'above' : close < ema ? 'below' : 'on';
  const sideOk = p.side === 'long' ? close > ema : close < ema;
  const slope = (j: number): HtfSlope => {
    if (h < j) return { verdict: 'untestable', emaBack: null, rising: null };
    const emaBack = p.ema[h - j];
    const rising = p.side === 'long' ? ema > emaBack : ema < emaBack;
    return { verdict: sideOk && rising ? 'pass' : 'fail', emaBack, rising };
  };
  const byLookback = Object.fromEntries(ks.map((j) => [String(j), slope(j)]));
  const main = byLookback[String(k)];
  return {
    verdict: main.verdict, htf: p.htf, index: h, time: p.bars[h].time, close, ema, closeSide,
    slopeBars: k, emaBack: main.emaBack, rising: main.rising, byLookback,
    reason: main.verdict === 'untestable' ? `fewer than ${k} ${p.htf} bars before the one used` : null,
  };
}

// ── First touch ──

export type FirstTouchRule = 'ordinal' | 'touchesSinceFlip';

export interface FirstTouchReading {
  /** The verdict under `rule` (the primary 'ordinal' unless asked otherwise). */
  pass: boolean | null;
  rule: FirstTouchRule;
  ordinal: number;
  touchesSinceFlip: number | null;
  byRule: { ordinal: boolean; touchesSinceFlip: boolean | null };
}

export function firstTouch(ordinal: number, touchesSinceFlip: number | null = null, rule: FirstTouchRule = SPEC.filters.firstTouch.rules[0] as FirstTouchRule): FirstTouchReading {
  const byRule = { ordinal: ordinal === 1, touchesSinceFlip: touchesSinceFlip === null ? null : touchesSinceFlip === 1 };
  return { pass: byRule[rule], rule, ordinal, touchesSinceFlip, byRule };
}

// ── Theme leader ──

export interface BasketReading {
  name: string;
  /** The setup's symbol is in the basket. */
  member: boolean;
  /** Equal-weight compounded return over the last 63 sessions to t−1, as a fraction; null when unknown. */
  ret: number | null;
  /** SPY's over the same sessions. */
  spyRet: number | null;
  /** The basket index (compounded equal-weight returns) at t−1, and its 50-session SMA. */
  close: number | null;
  sma: number | null;
}

export interface BasketVerdict extends BasketReading {
  beatsSpy: boolean | null;
  aboveSma: boolean | null;
  working: boolean | null;
}

export interface LeaderReading {
  /** Percentile (0–100) of the symbol's 63-session RS vs SPY in the eligible cross-section at t−1; null unknown. */
  rsPercentile: number | null;
  leader: boolean | null;
  rsLeader: boolean | null;
  themeLeader: boolean | null;
  memberOf: string[];
  working: string[];
  baskets: BasketVerdict[];
  reason: string | null;
}

const and3 = (xs: (boolean | null)[]): boolean | null => (xs.some((x) => x === false) ? false : xs.some((x) => x === null) ? null : true);

export function leaderFilters(p: { rsPercentile: number | null; baskets: BasketReading[]; topPct?: number }): LeaderReading {
  const topPct = p.topPct ?? SPEC.filters.leader.topPct;
  const leader = p.rsPercentile === null || !Number.isFinite(p.rsPercentile) ? null : p.rsPercentile >= 100 - topPct;
  const baskets: BasketVerdict[] = p.baskets.map((bk) => {
    const beatsSpy = bk.ret === null || bk.spyRet === null ? null : bk.ret > bk.spyRet;
    const aboveSma = bk.close === null || bk.sma === null ? null : bk.close > bk.sma;
    return { ...bk, beatsSpy, aboveSma, working: and3([beatsSpy, aboveSma]) };
  });
  const mine = baskets.filter((b) => b.member);
  const working = mine.filter((b) => b.working === true).map((b) => b.name);
  let inWorking: boolean | null;
  if (working.length) inWorking = true;
  else if (mine.some((b) => b.working === null)) inWorking = null;
  else inWorking = false;
  const themeLeader = leader === false || inWorking === false ? false : leader === null || inWorking === null ? null : true;
  let reason: string | null = null;
  if (leader === null) reason = 'no RS percentile';
  else if (!mine.length) reason = 'not a member of any theme basket';
  else if (inWorking === null) reason = 'a member basket could not be measured';
  return { rsPercentile: p.rsPercentile, leader, rsLeader: leader, themeLeader, memberOf: mine.map((b) => b.name), working, baskets, reason };
}

// ── Quiet pullback ──

export interface QuietReading {
  /** All of Q1–Q4 hold (Q2 counts as holding when skipped); null when Q4 can't be read (bar t not printed). */
  pass: boolean | null;
  /** Index of the streak's extreme, its price, and the ATR14 there (the yardstick). */
  extreme: number;
  extremePx: number;
  atr: number;
  pullbackBars: number;
  advanceBars: number;
  q1: { pass: boolean; meanTr: number | null; ratio: number | null; max: number };
  q2: { pass: boolean | null; skipped: string | null; pullbackVolume: number | null; advanceVolume: number | null; ratio: number | null; max: number };
  q3: { pass: boolean; bars: number; minBars: number; worstDrop: number | null; worstDropAtr: number | null; maxDropAtr: number };
  q4: { pass: boolean | null; open: number | null; limit: number };
}

export interface QuietInput {
  bars: TenEmaBar[];
  atr: number[];
  /** The touch bar. */
  t: number;
  side: Side;
  /** The streak's first away bar (the detector event's streakStart). */
  streakStart: number;
  limit: number;
  intraday: boolean;
  /** Intraday: each bar's expected volume for its time of day (timeOfDayVolume); NaN / null where unknown. */
  volumeNorm?: ArrayLike<number> | null;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function quietPullback(p: QuietInput): QuietReading {
  const q = SPEC.filters.quiet;
  const { bars, atr, t, side, streakStart: s } = p;
  const e = t - 1;
  if (!(s >= 1 && s <= e && e < bars.length)) throw new Error(`quietPullback: streak ${s}..${e} is outside the bars`);
  // The extreme: the LAST bar holding the streak's highest high (long) / lowest low (short).
  let x = s;
  for (let i = s; i <= e; i++) {
    if (side === 'long' ? bars[i].high >= bars[x].high : bars[i].low <= bars[x].low) x = i;
  }
  const yard = atr[x];
  const pull: number[] = [];
  for (let i = x + 1; i <= e; i++) pull.push(i);
  const advance: number[] = [];
  for (let i = s; i < x; i++) advance.push(i);

  // Q1 (no pullback bar: nothing quiet to measure, a fail)
  const meanTr = pull.length ? mean(pull.map((i) => trueRangeAt(bars, i))) : null;
  const q1Ratio = meanTr === null ? null : meanTr / yard;
  const q1 = { pass: q1Ratio !== null && q1Ratio <= q.maxMeanTrAtr, meanTr, ratio: q1Ratio, max: q.maxMeanTrAtr };

  // Q2
  const volOf = (i: number): number | null => {
    if (!p.intraday) return bars[i].volume;
    const norm = p.volumeNorm ? Number(p.volumeNorm[i]) : NaN;
    return norm > 0 ? bars[i].volume / norm : null;
  };
  let q2: QuietReading['q2'];
  const skip = (why: string): QuietReading['q2'] => ({ pass: null, skipped: why, pullbackVolume: null, advanceVolume: null, ratio: null, max: q.maxVolumeRatio });
  if (p.intraday && !p.volumeNorm) q2 = skip('no time-of-day volume norm for intraday bars');
  else if (!advance.length) q2 = skip("no advance bars: the streak's extreme is its first bar");
  else if (!pull.length) q2 = skip('no pullback bars: the extreme is on t-1');
  else {
    const pv = pull.map(volOf).filter((v): v is number => v !== null && Number.isFinite(v));
    const av = advance.map(volOf).filter((v): v is number => v !== null && Number.isFinite(v));
    if (!pv.length || !av.length) q2 = skip('no volume norm for the pullback or the advance bars');
    else {
      const pm = mean(pv);
      const am = mean(av);
      if (!(am > 0)) q2 = skip('the advance traded no volume');
      else q2 = { pass: pm / am <= q.maxVolumeRatio, skipped: null, pullbackVolume: pm, advanceVolume: am, ratio: pm / am, max: q.maxVolumeRatio };
    }
  }

  // Q3
  let worstDrop: number | null = null;
  for (const i of pull) {
    const d = side === 'long' ? bars[i - 1].close - bars[i].close : bars[i].close - bars[i - 1].close;
    if (worstDrop === null || d > worstDrop) worstDrop = d;
  }
  const q3 = {
    pass: pull.length >= q.minPullbackBars && worstDrop !== null && worstDrop <= q.maxDropAtr * yard,
    bars: pull.length,
    minBars: q.minPullbackBars,
    worstDrop,
    worstDropAtr: worstDrop === null ? null : worstDrop / yard,
    maxDropAtr: q.maxDropAtr,
  };

  // Q4
  const open = t < bars.length ? bars[t].open : null;
  const q4 = { pass: open === null ? null : side === 'long' ? open > p.limit : open < p.limit, open, limit: p.limit };

  const pass = q4.pass === null ? null : q1.pass && q2.pass !== false && q3.pass && q4.pass;
  return {
    pass,
    extreme: x,
    extremePx: side === 'long' ? bars[x].high : bars[x].low,
    atr: yard,
    pullbackBars: pull.length,
    advanceBars: advance.length,
    q1, q2, q3, q4,
  };
}

/**
 * Each intraday bar's expected volume for its time of day: the mean volume of
 * the bars in the same slot (minutes since the session's open) over the
 * previous `sessions` sessions, strictly before the bar's own session (so it
 * never sees the bar or anything after it). NaN with fewer than `minObs`
 * earlier sessions in that slot, or without slot / session on the bar.
 */
export function timeOfDayVolume(bars: TenEmaBar[], sessions = 20, minObs = 5): Float64Array {
  const out = new Float64Array(bars.length).fill(NaN);
  const hist = new Map<number, number[]>();
  let pending: { slot: number; v: number }[] = [];
  let cur: string | undefined;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (b.session !== cur) {
      for (const { slot, v } of pending) {
        let h = hist.get(slot);
        if (!h) hist.set(slot, (h = []));
        h.push(v);
        if (h.length > sessions) h.shift();
      }
      pending = [];
      cur = b.session;
    }
    if (b.slot === undefined || b.session === undefined) continue;
    const h = hist.get(b.slot);
    if (h && h.length >= minObs) out[i] = mean(h);
    pending.push({ slot: b.slot, v: b.volume });
  }
  return out;
}
