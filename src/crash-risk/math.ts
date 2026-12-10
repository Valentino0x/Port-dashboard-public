/**
 * Crash Risk Index (pure). Four components, 0–25 each, summed to 0–100.
 *
 * The headline (owner's choice, 2026-11-20) is the fixed-threshold scoring,
 * scoreFixed: each component 25 × its position on a straight line between two
 * fixed levels, clamped (FIXED_ANCHORS: VIX 12 → 38, VVIX 80 → 170, COR1M
 * 10 → 64, momentum = SPY's distance under its 100-day SMA 0 → 10%). The
 * lines were matched to one reading on the owner's reference dashboard, not
 * fitted to outcomes.
 *
 * The percentile scoring, scoreOf, is kept as the second reading:
 *
 *  - VIX          its close's percentile in its own history (TradeStation: from 1990)
 *  - VVIX         its close's percentile in its own history (from 2012-03-14)
 *  - Correlation  COR1M's (Cboe 1-month implied correlation) percentile in its own history (from 2022-03-18)
 *  - Momentum     the mean of two percentiles: SPY's distance under its 100-day
 *                 SMA, −(close / SMA100 − 1), in SPY's history, and VIX's
 *                 5-session % change in VIX's
 *
 * Every percentile is point-in-time: an expanding window over the series' own
 * bars, mid-rank (the share below plus half the ties, the value itself
 * counted), scored only once MIN_HISTORY valid values exist. A 2008 close is
 * ranked against data up to 2008, never later. The series are then lined up
 * on SPY's calendar; a SPY session missing any index value has no score
 * (either scoring).
 *
 * VIX's 5-session % change and COR1M's 5-session point change are taken on
 * each series' own bars, 5 bars back, for the settled history and the live
 * reading alike (liveDay).
 *
 * Bands are fixed, not fitted: Low < 40, Elevated 40–60, High 60–80, Critical ≥ 80.
 *
 * Crash triggers (the reference dashboard's three): SPY under its 100-day SMA,
 * 20-session realized vol over 25% (sample std of log returns, ddof 1, × √252),
 * COR1M over 60. Active only when all three hold. COR1M's highest close in
 * TradeStation's history is 57.03 (2022-10-28, checked 2026-11-20), so the
 * three have never held together there: the trigger record is empty, and says so.
 *
 * The record (bandRecord, either scoring): for every scored settled session,
 * SPY's close 20 sessions later vs its close, and the lowest low in those 20
 * sessions vs its close, by band and on any day. A scoring's record starts on
 * the first session it can score. Fixed levels need no warm-up, so the fixed
 * records start at their latest series' first bar: the full index at COR1M's
 * (2022-03-18); the long record without COR1M (scoreFixedExCorr: VIX, VVIX,
 * momentum, each × 100/3) at VVIX's (2012-03-14); the longest, VIX and
 * momentum only (scoreFixedVixMom, each × 50), at SPY's first 100-day SMA
 * (1993-06), which takes in 2000–02, 2008 and 2020. The percentile records
 * (scoreOf / scoreExCorr) start MIN_HISTORY sessions into their latest series
 * (2023-03, 2013-03). Overlapping 20-session windows: the day counts are not
 * independent observations, so each band also counts its episodes (clusters
 * of its sessions, a new one after EPISODE_GAP or more sessions without) and
 * the episodes holding a fall of 10% or more. Context, never an order:
 * nothing here was tested as a trading rule.
 */
import { DailyBar } from '../ideas/types';
import { episodeStarts, median, smaSeries } from '../stretch/math';

export const MIN_HISTORY = 252;
export const HORIZON = 20;
export const MA_PERIOD = 100;
export const ROC_PERIOD = 5;
export const RV_PERIOD = 20;
export const RV_TRIGGER = 0.25;
export const CORR_TRIGGER = 60;
/** A low this far under the session's close, inside the horizon, counts as "fell 10%+". */
export const CRASH_DRAWDOWN = -0.1;
/** A trigger episode starts on the first all-three day after this many sessions or more without one. */
export const EPISODE_GAP = 10;

export type Band = 'low' | 'elevated' | 'high' | 'critical';
export const BANDS: { band: Band; from: number }[] = [
  { band: 'low', from: 0 },
  { band: 'elevated', from: 40 },
  { band: 'high', from: 60 },
  { band: 'critical', from: 80 },
];

export function bandOf(score: number): Band {
  let b: Band = 'low';
  for (const x of BANDS) if (score >= x.from) b = x.band;
  return b;
}

// ── Percentiles ──

/** Index of the first element ≥ x (lower) or > x (upper) in a sorted array. */
function bound(sorted: number[], x: number, upper: boolean): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (upper ? sorted[mid] <= x : sorted[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Mid-rank percentile of x within a sorted sample: share below + half the ties. */
export function rankIn(sorted: number[], x: number): number {
  if (sorted.length === 0) return NaN;
  const lo = bound(sorted, x, false);
  const hi = bound(sorted, x, true);
  return (lo + (hi - lo) / 2) / sorted.length;
}

/**
 * x's mid-rank percentile as if it were appended to a settled sample: exactly
 * what expandingPercentile gives the next settled value equal to x. NaN until
 * the sample plus x reaches minHistory.
 */
export function rankAppended(sorted: number[], x: number, minHistory = MIN_HISTORY): number {
  if (!Number.isFinite(x) || sorted.length + 1 < minHistory) return NaN;
  const lo = bound(sorted, x, false);
  const hi = bound(sorted, x, true);
  return (lo + (hi - lo + 1) / 2) / (sorted.length + 1);
}

export interface Ranked {
  /** Point-in-time percentile per input (NaN before minHistory valid values, or where the input is NaN). */
  pct: number[];
  /** Every valid value, sorted: ranks a live reading against all settled history. */
  sorted: number[];
}

/**
 * Expanding mid-rank percentile: value i is ranked among the valid values
 * 0..i (itself included, so a new high reads just under 1, and a value
 * repeated forever reads 0.5). NaN inputs are skipped and stay NaN.
 */
export function expandingPercentile(values: number[], minHistory = MIN_HISTORY): Ranked {
  const sorted: number[] = [];
  const pct = new Array<number>(values.length).fill(NaN);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    sorted.splice(bound(sorted, v, true), 0, v);
    if (sorted.length >= minHistory) pct[i] = rankIn(sorted, v);
  }
  return { pct, sorted };
}

// ── Series helpers ──

/** x[i] / x[i − n] − 1. */
export function rocSeries(closes: number[], n = ROC_PERIOD): number[] {
  return closes.map((c, i) => (i >= n && closes[i - n] > 0 ? c / closes[i - n] - 1 : NaN));
}

/** x[i] − x[i − n]. */
export function changeSeries(values: number[], n = ROC_PERIOD): number[] {
  return values.map((v, i) => (i >= n ? v - values[i - n] : NaN));
}

/** Annualized sample std (ddof 1) of the last n log returns, as pandas' rolling(n).std() × √252. */
export function realizedVol(closes: number[], n = RV_PERIOD): number[] {
  const r = closes.map((c, i) => (i && closes[i - 1] > 0 && c > 0 ? Math.log(c / closes[i - 1]) : NaN));
  const out = new Array<number>(closes.length).fill(NaN);
  for (let i = n; i < closes.length; i++) {
    const w = r.slice(i - n + 1, i + 1);
    if (w.some((x) => !Number.isFinite(x))) continue;
    const m = w.reduce((a, b) => a + b, 0) / n;
    const v = w.reduce((a, b) => a + (b - m) ** 2, 0) / (n - 1);
    out[i] = Math.sqrt(v * 252);
  }
  return out;
}

// ── Inputs aligned on SPY's calendar ──

export interface Inputs {
  spy: DailyBar[];
  vix: DailyBar[];
  vvix: DailyBar[];
  cor1m: DailyBar[];
}

export interface Day {
  date: string;
  spy: number;
  spyLow: number;
  sma100: number;
  /** −(close / SMA100 − 1): positive under the average. */
  belowMa: number;
  rv20: number;
  vix: number;
  /** VIX close vs 5 VIX bars back. */
  vixRoc5: number;
  vvix: number;
  cor1m: number;
  /** COR1M close minus 5 COR1M bars back, in points. */
  cor1mChg5: number;
  pVix: number;
  pVvix: number;
  pCorr: number;
  pBelowMa: number;
  pVixRoc: number;
}

export interface Model {
  days: Day[];
  /** Settled history, sorted, for ranking a live reading. */
  sorted: { vix: number[]; vvix: number[]; cor1m: number[]; belowMa: number[]; vixRoc: number[] };
  /** The indexes' own settled bars: the live reading's "5 sessions back". */
  own: { vix: DailyBar[]; cor1m: DailyBar[] };
  since: { spy: string | null; vix: string | null; vvix: string | null; cor1m: string | null };
}

function byDate<T>(bars: DailyBar[], values: T[]): Map<string, T> {
  return new Map(bars.map((b, i) => [b.date, values[i]]));
}

export function buildModel(inp: Inputs): Model {
  const closes = (b: DailyBar[]) => b.map((x) => x.close);
  const spyC = closes(inp.spy);
  const sma = smaSeries(spyC, MA_PERIOD);
  const rv = realizedVol(spyC);
  const belowMa = spyC.map((c, i) => (Number.isFinite(sma[i]) && sma[i] > 0 ? -(c / sma[i] - 1) : NaN));
  const pBelow = expandingPercentile(belowMa);

  // Each index ranked in its own history, on its own bars.
  const vixC = closes(inp.vix);
  const vixRoc = rocSeries(vixC);
  const pVix = expandingPercentile(vixC);
  const pVixRoc = expandingPercentile(vixRoc);
  const vvixC = closes(inp.vvix);
  const pVvix = expandingPercentile(vvixC);
  const corC = closes(inp.cor1m);
  const corChg = changeSeries(corC);
  const pCorr = expandingPercentile(corC);

  const vixAt = byDate(inp.vix, vixC.map((v, i) => ({ v, roc: vixRoc[i], p: pVix.pct[i], pr: pVixRoc.pct[i] })));
  const vvixAt = byDate(inp.vvix, vvixC.map((v, i) => ({ v, p: pVvix.pct[i] })));
  const corAt = byDate(inp.cor1m, corC.map((v, i) => ({ v, chg: corChg[i], p: pCorr.pct[i] })));

  const days: Day[] = inp.spy.map((b, i) => {
    const x = vixAt.get(b.date);
    const y = vvixAt.get(b.date);
    const z = corAt.get(b.date);
    return {
      date: b.date, spy: b.close, spyLow: b.low, sma100: sma[i], belowMa: belowMa[i], rv20: rv[i],
      vix: x?.v ?? NaN, vixRoc5: x?.roc ?? NaN, vvix: y?.v ?? NaN, cor1m: z?.v ?? NaN, cor1mChg5: z?.chg ?? NaN,
      pVix: x?.p ?? NaN, pVvix: y?.p ?? NaN, pCorr: z?.p ?? NaN, pBelowMa: pBelow.pct[i], pVixRoc: x?.pr ?? NaN,
    };
  });
  return {
    days,
    sorted: { vix: pVix.sorted, vvix: pVvix.sorted, cor1m: pCorr.sorted, belowMa: pBelow.sorted, vixRoc: pVixRoc.sorted },
    own: { vix: inp.vix, cor1m: inp.cor1m },
    since: {
      spy: inp.spy[0]?.date ?? null, vix: inp.vix[0]?.date ?? null,
      vvix: inp.vvix[0]?.date ?? null, cor1m: inp.cor1m[0]?.date ?? null,
    },
  };
}

// ── Scores ──

export interface Component {
  key: 'vix' | 'vvix' | 'corr' | 'momentum';
  /** Points: 0–25 (without COR1M: 0–33.3; VIX + momentum only: 0–50). */
  score: number;
  /** The 0–1 reading behind it: for the fixed scoring (the headline) the position on its ramp; for the percentile scoring the percentile (momentum: the mean of its two). */
  pct: number;
}

export interface Score {
  total: number;
  band: Band;
  components: Component[];
}

type Pcts = Pick<Day, 'pVix' | 'pVvix' | 'pCorr' | 'pBelowMa' | 'pVixRoc'>;

function scoreFrom(parts: [Component['key'], number][], points: number): Score | null {
  if (parts.some(([, x]) => !Number.isFinite(x))) return null;
  const components = parts.map(([key, pct]) => ({ key, pct, score: points * pct }));
  const total = components.reduce((a, c) => a + c.score, 0);
  return { total, band: bandOf(total), components };
}

export const momentumPct = (p: Pick<Day, 'pBelowMa' | 'pVixRoc'>) => (p.pBelowMa + p.pVixRoc) / 2;

/** The percentile scoring (the second reading): four percentiles × 25. Null when any is missing. */
export function scoreOf(p: Pcts): Score | null {
  return scoreFrom([['vix', p.pVix], ['vvix', p.pVvix], ['corr', p.pCorr], ['momentum', momentumPct(p)]], 25);
}

/**
 * The percentile scoring without COR1M (VIX, VVIX, momentum, each × 100/3),
 * for its long record: TradeStation's COR1M starts 2022-03, VVIX's 2012-03.
 */
export function scoreExCorr(p: Pcts): Score | null {
  return scoreFrom([['vix', p.pVix], ['vvix', p.pVvix], ['momentum', momentumPct(p)]], 100 / 3);
}

export interface Ramp {
  from: number;
  to: number;
}

/**
 * The headline's anchors: 0 points at `from`, 25 at `to`, linear between,
 * clamped. MATCHED TO ONE REFERENCE READING, NOT FITTED TO OUTCOMES: the
 * owner's reference dashboard showed VIX 34.70 → 21.8/25, VVIX 136.13 → 15.7,
 * COR1M 38.44 → 13.1 and momentum 21.3 with SPY 8.53% under its 100-day (VIX
 * +78.1% over 5 sessions), 72 in all. These ramps reproduce that reading
 * (21.8 / 15.6 / 13.2 / 21.3 = 71.9); momentum is SPY's distance under its
 * 100-day alone, since no mean with VIX's 5-session change gives 21.3 there.
 * One reading pins a line only where it crosses it: the ends are round-number
 * guesses, and nothing here was checked against what SPY did next. The owner
 * chose this as the headline on 2026-11-20, with the percentile scoring kept
 * as the second reading.
 */
export const FIXED_ANCHORS = {
  vix: { from: 12, to: 38 },
  vvix: { from: 80, to: 170 },
  cor1m: { from: 10, to: 64 },
  belowMa: { from: 0, to: 0.1 },
} as const satisfies Record<string, Ramp>;

/** Position of x on a ramp, clamped to 0–1; NaN for a missing x. */
export function ramp(x: number, r: Ramp): number {
  if (!Number.isFinite(x)) return NaN;
  return Math.min(1, Math.max(0, (x - r.from) / (r.to - r.from)));
}

/** The headline: each component 25 × its ramp position; momentum = SPY under its 100-day only. */
export function scoreFixed(d: Pick<Day, 'vix' | 'vvix' | 'cor1m' | 'belowMa'>): Score | null {
  const a = FIXED_ANCHORS;
  return scoreFrom([
    ['vix', ramp(d.vix, a.vix)],
    ['vvix', ramp(d.vvix, a.vvix)],
    ['corr', ramp(d.cor1m, a.cor1m)],
    ['momentum', ramp(d.belowMa, a.belowMa)],
  ], 25);
}

/**
 * The headline without COR1M (VIX, VVIX, momentum on the same ramps, each ×
 * 100/3), for the long record: TradeStation's COR1M starts 2022-03, VVIX's
 * 2012-03.
 */
export function scoreFixedExCorr(d: Pick<Day, 'vix' | 'vvix' | 'belowMa'>): Score | null {
  const a = FIXED_ANCHORS;
  return scoreFrom([
    ['vix', ramp(d.vix, a.vix)],
    ['vvix', ramp(d.vvix, a.vvix)],
    ['momentum', ramp(d.belowMa, a.belowMa)],
  ], 100 / 3);
}

/**
 * The headline with VIX and momentum only (the same ramps, each × 50), for the
 * longest record: VIX's TradeStation history starts 1990 and SPY's 1993, so
 * this scores from SPY's first 100-day SMA (1993-06), across 2000–02, 2008 and
 * 2020, which VVIX (2012-03) and COR1M (2022-03) never saw.
 */
export function scoreFixedVixMom(d: Pick<Day, 'vix' | 'belowMa'>): Score | null {
  const a = FIXED_ANCHORS;
  return scoreFrom([
    ['vix', ramp(d.vix, a.vix)],
    ['momentum', ramp(d.belowMa, a.belowMa)],
  ], 50);
}

export function scoreDays(days: Day[], scorer: (d: Day) => Score | null): (Score | null)[] {
  return days.map((d) => scorer(d));
}

// ── Triggers ──

export interface Triggers {
  spyBelowMa: boolean;
  rvAbove: boolean;
  corrAbove: boolean;
  all: boolean;
}

/** Strict inequalities; a missing input never holds. */
export function triggersOf(d: Pick<Day, 'spy' | 'sma100' | 'rv20' | 'cor1m'>): Triggers {
  const spyBelowMa = Number.isFinite(d.sma100) && d.spy < d.sma100;
  const rvAbove = Number.isFinite(d.rv20) && d.rv20 > RV_TRIGGER;
  const corrAbove = Number.isFinite(d.cor1m) && d.cor1m > CORR_TRIGGER;
  return { spyBelowMa, rvAbove, corrAbove, all: spyBelowMa && rvAbove && corrAbove };
}

// ── Record ──

export interface Outcome {
  /** SPY close HORIZON sessions later vs this close. */
  fwd: number;
  /** Lowest SPY low in those sessions vs this close. */
  worst: number;
}

/** Sessions i+1 … i+horizon on SPY's calendar; null until all of them exist. */
export function outcomeAt(days: Day[], i: number, horizon = HORIZON): Outcome | null {
  if (i + horizon >= days.length) return null;
  let low = Infinity;
  for (let j = i + 1; j <= i + horizon; j++) low = Math.min(low, days[j].spyLow);
  return { fwd: days[i + horizon].spy / days[i].spy - 1, worst: low / days[i].spy - 1 };
}

export interface BandStat {
  band: Band | 'all';
  /** Measured sessions (scored, with HORIZON sessions after them) in the band. */
  n: number;
  /** n as a share of all measured sessions. */
  share: number;
  medianFwd: number;
  medianWorst: number;
  /** Share whose lowest low reached CRASH_DRAWDOWN within the horizon. */
  crashRate: number;
  /**
   * The n sessions in clusters (a new one after EPISODE_GAP or more sessions
   * without), as the stretch strip counts its episodes: overlapping windows
   * make neighbouring days one observation, not several.
   */
  episodes: number;
  /** Clusters with at least one session that fell CRASH_DRAWDOWN or more. */
  crashEpisodes: number;
}

export interface BandRecord {
  /** First and last scored session. */
  from: string | null;
  to: string | null;
  scored: number;
  /** Scored sessions with a complete outcome; the last of them. */
  measured: number;
  measuredTo: string | null;
  bands: BandStat[];
  all: BandStat;
}

const isCrash = (o: Outcome) => o.worst <= CRASH_DRAWDOWN;
const crashShare = (outs: Outcome[]) => (outs.length ? outs.filter(isCrash).length / outs.length : NaN);

/** Measured sessions as (index on SPY's calendar, outcome), in date order. */
type Measured = { i: number; o: Outcome };

/** Clusters of the given sessions (episodeStarts' gap), and how many hold a fall of CRASH_DRAWDOWN or more. */
function clusters(rows: Measured[], length: number): { episodes: number; crashEpisodes: number } {
  const flags = new Array<boolean>(length).fill(false);
  for (const r of rows) flags[r.i] = true;
  const starts = episodeStarts(flags, EPISODE_GAP);
  let crashEpisodes = 0;
  let k = 0;
  for (let e = 0; e < starts.length; e++) {
    const end = e + 1 < starts.length ? starts[e + 1] : Infinity;
    let hit = false;
    for (; k < rows.length && rows[k].i < end; k++) if (isCrash(rows[k].o)) hit = true;
    if (hit) crashEpisodes++;
  }
  return { episodes: starts.length, crashEpisodes };
}

function stat(band: BandStat['band'], rows: Measured[], measured: number, length: number): BandStat {
  const outs = rows.map((r) => r.o);
  return {
    band, n: outs.length, share: measured ? outs.length / measured : NaN,
    medianFwd: median(outs.map((o) => o.fwd)),
    medianWorst: median(outs.map((o) => o.worst)),
    crashRate: crashShare(outs),
    ...clusters(rows, length),
  };
}

/** What SPY did over the next HORIZON sessions from each band's settled sessions, and from any scored session. */
export function bandRecord(days: Day[], scores: (Score | null)[]): BandRecord {
  const rows = new Map<Band, Measured[]>(BANDS.map((b) => [b.band, []]));
  const all: Measured[] = [];
  let from: string | null = null;
  let to: string | null = null;
  let scored = 0;
  let measuredTo: string | null = null;
  for (let i = 0; i < days.length; i++) {
    const s = scores[i];
    if (!s) continue;
    scored++;
    from ??= days[i].date;
    to = days[i].date;
    const o = outcomeAt(days, i);
    if (!o) continue;
    rows.get(s.band)!.push({ i, o });
    all.push({ i, o });
    measuredTo = days[i].date;
  }
  return {
    from, to, scored, measured: all.length, measuredTo,
    bands: BANDS.map((b) => stat(b.band, rows.get(b.band)!, all.length, days.length)),
    all: stat('all', all, all.length, days.length),
  };
}

export interface TriggerEpisode {
  date: string;
  /** The headline (fixed) score that day, if it had one. */
  score: number | null;
  outcome: Outcome | null;
}

export interface TriggerRecord {
  /** Sessions where all three conditions can be read (COR1M's history). */
  from: string | null;
  to: string | null;
  sessions: number;
  /** Sessions each condition held, and all three together. */
  held: { spyBelowMa: number; rvAbove: number; corrAbove: number; all: number };
  episodes: TriggerEpisode[];
  /** Episodes with a complete outcome, and their outcomes. */
  n: number;
  medianFwd: number;
  medianWorst: number;
  crashRate: number;
  /** COR1M's highest close in the window (the trigger needs over CORR_TRIGGER). */
  maxCor1m: { value: number; date: string } | null;
}

/** Trigger episodes: the first day all three hold after EPISODE_GAP or more sessions without. */
export function triggerRecord(days: Day[], scores: (Score | null)[]): TriggerRecord {
  const held = { spyBelowMa: 0, rvAbove: 0, corrAbove: 0, all: 0 };
  let from: string | null = null;
  let to: string | null = null;
  let sessions = 0;
  let maxCor1m: TriggerRecord['maxCor1m'] = null;
  const flags = days.map((d) => {
    if (!Number.isFinite(d.sma100) || !Number.isFinite(d.rv20) || !Number.isFinite(d.cor1m)) return false;
    sessions++;
    from ??= d.date;
    to = d.date;
    if (!maxCor1m || d.cor1m > maxCor1m.value) maxCor1m = { value: d.cor1m, date: d.date };
    const t = triggersOf(d);
    if (t.spyBelowMa) held.spyBelowMa++;
    if (t.rvAbove) held.rvAbove++;
    if (t.corrAbove) held.corrAbove++;
    if (t.all) held.all++;
    return t.all;
  });
  // episodeStarts counts a gap as more than EPISODE_GAP index steps, i.e. EPISODE_GAP or more sessions without.
  const episodes = episodeStarts(flags, EPISODE_GAP).map((i) => ({
    date: days[i].date, score: scores[i]?.total ?? null, outcome: outcomeAt(days, i),
  }));
  const done = episodes.filter((e) => e.outcome).map((e) => e.outcome as Outcome);
  return {
    from, to, sessions, held, episodes, n: done.length,
    medianFwd: median(done.map((o) => o.fwd)),
    medianWorst: median(done.map((o) => o.worst)),
    crashRate: crashShare(done),
    maxCor1m,
  };
}

// ── Live reading ──

export interface LivePrices {
  spy: number;
  spyLow: number;
  vix: number;
  vvix: number;
  cor1m: number;
}

/** Where a bar dated `date` would go in a series' settled bars (bars on or after it ignored). */
function positionOf(bars: DailyBar[], date: string): number {
  let n = bars.length;
  while (n > 0 && bars[n - 1].date >= date) n--;
  return n;
}

/**
 * Today's developing session (`date`, after the last settled SPY session)
 * ranked against settled history, as if its values were appended: a live
 * value equal to what the next settled close turns out to be gets the same
 * percentile. "5 sessions back" for VIX and COR1M is on each series' own bars:
 * with today a new session, its 5th-last settled bar.
 */
export function liveDay(model: Model, date: string, px: LivePrices): Day {
  const settled = model.days.filter((d) => d.date < date);
  const spyC = [...settled.map((x) => x.spy), px.spy];
  const sma100 = smaSeries(spyC, MA_PERIOD).at(-1) as number;
  const rv20 = realizedVol(spyC).at(-1) as number;
  const belowMa = Number.isFinite(sma100) && sma100 > 0 ? -(px.spy / sma100 - 1) : NaN;
  const back = (bars: DailyBar[]): DailyBar | null => {
    const i = positionOf(bars, date) - ROC_PERIOD;
    return i >= 0 ? bars[i] : null;
  };
  const vixBack = back(model.own.vix);
  const corBack = back(model.own.cor1m);
  const vixRoc5 = vixBack && vixBack.close > 0 ? px.vix / vixBack.close - 1 : NaN;
  const cor1mChg5 = corBack ? px.cor1m - corBack.close : NaN;
  const s = model.sorted;
  return {
    date, spy: px.spy, spyLow: px.spyLow, sma100, belowMa, rv20,
    vix: px.vix, vixRoc5, vvix: px.vvix, cor1m: px.cor1m, cor1mChg5,
    pVix: rankAppended(s.vix, px.vix), pVvix: rankAppended(s.vvix, px.vvix), pCorr: rankAppended(s.cor1m, px.cor1m),
    pBelowMa: rankAppended(s.belowMa, belowMa), pVixRoc: rankAppended(s.vixRoc, vixRoc5),
  };
}
