/**
 * The study's statistics (pure over loaded rows; loadGroups reads study.db).
 * Month-clustered t and z build on src/jack/event-study.ts clusterZ (the same
 * clustering the event study uses: trades pile up on the same days, and a
 * naive standard error would call one market-wide month hundreds of samples),
 * with the small-sample factor G/(G−1) on the clustered variance (G = the
 * months: clusterT; the event study itself is left as it is); quantile is its
 * linear-interpolated quantile.
 *
 * Per cell (pool × timeframe × side × filter set × sample):
 *  - n; independent episodes = distinct entry months (the clusters the t and z
 *    treat as independent); mean / median R net; win %; profit factor; % that
 *    reached +1R (MFE); mean MFE / MAE; median hold in bars;
 *  - vs C2 (paired, each trade against its matched random entry): mean excess
 *    R, its month-clustered t (the test, one-sided) and its 95% month-block
 *    bootstrap interval; the beat rate (ties ½) and its z, descriptive only:
 *    a trend-following exit makes many small losses and a few big wins, so
 *    the share beating a control sits far from 50% at zero mean excess;
 *  - vs C1 (unpaired): the difference of means, t from the two clustered
 *    standard errors combined (treating them as independent: conservative);
 *  - by year and by SPY over / under its 200-day; portfolio drawdown in R
 *    (each trade 1R, cumulative by exit date);
 *  - the verdict (SPEC.study.verdict), with Benjamini–Hochberg across the 70
 *    family cells of a sample (stocks), and small-sample labels.
 * Plus each filter's marginal effect (all filters vs all but one) and the
 * exploratory rows, all labelled exploratory.
 */
import type Database from 'better-sqlite3';
import { clusterZ, quantile } from '../../jack/event-study';
import { fnv1a32 } from './controls';
import { SPEC, TIMEFRAMES, type Timeframe } from '../../strategies/ten-ema/spec';
import type { RunRow } from './results-db';

export type Side = 'long' | 'short';
export type SampleName = 'discovery' | 'confirm' | 'holdout';
export const SAMPLES: SampleName[] = ['discovery', 'confirm', 'holdout'];
export const FAMILY_SETS = SPEC.study.family.sets as readonly string[];

/** One stored trade, as the statistics read it. */
export interface TRow {
  id: number;
  set: string;
  variant: string;
  symbol: string;
  sample: SampleName;
  year: number;
  month: string;
  entryDate: string;
  exitDate: string;
  rNet: number;
  rGross: number;
  mfeR: number;
  maeR: number;
  bars: number;
  ordinal: number;
  tsf: number;
  htf3: number | null;
  htf1: number | null;
  quiet: number | null;
  rsLeader: number | null;
  themeLeader: number | null;
  spy200: number | null;
  elig: number;
  elig20: number | null;
  /** Liquid, the quantization guard ignored (the no-guard slice). */
  eligNoGuard: number | null;
  exitReason: string;
  /** The matched control's R net: the first draw of the best match tier, null when none filled. */
  c2: number | null;
  /** Its tier (1 same ATR decile, 2 adjacent, 3 any decile). */
  c2Tier: number | null;
  /** The matched control's gross R, and where its limit sat against its own EMA (ATR, + = extended). */
  c2Gross: number | null;
  c2EmaDist: number | null;
  /** The session the matched control exited on (null when unknown: an older study file). */
  c2ExitDate?: string | null;
  /** The tier-1 control's R net alone (the original, strict matching). */
  c2T1: number | null;
  /** Every kept control's R in the matched tier. */
  c2All: number[];
}

// ── The filter sets ──

const base = (r: TRow) => r.set === 'primary' && r.elig === 1 && r.ordinal === 1;
export const SET_FILTERS: Record<string, (r: TRow) => boolean> = {
  primary: (r) => base(r) && r.htf3 === 1,
  'primary+quiet': (r) => base(r) && r.htf3 === 1 && r.quiet === 1,
  'primary+themeLeader': (r) => base(r) && r.htf3 === 1 && r.themeLeader === 1,
  'primary+rsLeader': (r) => base(r) && r.htf3 === 1 && r.rsLeader === 1,
  'primary-noHtf': (r) => base(r),
};
/** The C1 comparator of a set: C1's trades through the same filters (HTF, quiet, theme or RS leader) as the set. */
export const c1Filter = (set: string) => (r: TRow) => r.set === 'C1' && r.elig === 1 && r.ordinal === 1
  && (set === 'primary-noHtf' || r.htf3 === 1)
  && (set !== 'primary+quiet' || r.quiet === 1)
  && (set !== 'primary+themeLeader' || r.themeLeader === 1)
  && (set !== 'primary+rsLeader' || r.rsLeader === 1);

// ── Small statistics ──

/** Standard normal CDF (Abramowitz & Stegun 7.1.26 via erf; |error| < 1.5e-7). */
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + y) : 0.5 * (1 - y);
}

/** One-sided p of a z (the chance of a z at least this high): 1 − Φ(z); 1 for null. */
export const pOneSided = (z: number | null): number => (z === null || !Number.isFinite(z) ? 1 : Math.min(1, Math.max(0, 1 - normCdf(z))));

/** mulberry32 seeded with FNV-1a of a string: uniform in [0, 1). */
export function seededUniform(seed: string): () => number {
  let a = fnv1a32(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Percentile bootstrap interval of a clustered mean (Σ sums / Σ counts),
 * resampling whole clusters (months) with replacement, so trades that pile up
 * in a month move together as they do in the t. Clusters are taken in key
 * order and the draws are seeded, so the same rows give the same interval.
 * Null below two clusters.
 */
export function blockBootstrapCi(clusters: { key: string; sum: number; count: number }[], opts: { reps: number; level: number; seed: string }): [number, number] | null {
  const m = clusters.length;
  if (m < 2) return null;
  const cs = clusters.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const sums = Float64Array.from(cs.map((c) => c.sum));
  const counts = Float64Array.from(cs.map((c) => c.count));
  const rnd = seededUniform(opts.seed);
  const est = new Float64Array(opts.reps);
  for (let r = 0; r < opts.reps; r++) {
    let S = 0;
    let C = 0;
    for (let k = 0; k < m; k++) { const j = Math.floor(rnd() * m); S += sums[j]; C += counts[j]; }
    est[r] = S / C;
  }
  est.sort();
  const a = (1 - opts.level) / 2;
  return [quantile(est, a), quantile(est, 1 - a)];
}

function lnGamma(x: number): number {
  const g = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const c of g) ser += c / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/** Continued fraction for the incomplete beta (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a + m2 - 1) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d; h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + m2 + 1));
    d = 1 + aa * d; if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c; if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-12) break;
  }
  return h;
}

/** The regularized incomplete beta I_x(a, b). */
export function incBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(lnGamma(a + b) - lnGamma(a) - lnGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** One-sided p of a t with df degrees of freedom: P(T >= t); 1 for null or no df. */
export function pOneSidedT(t: number | null, df: number): number {
  if (t === null || !Number.isFinite(t) || !(df >= 1)) return 1;
  const tail = 0.5 * incBeta(df / (df + t * t), df / 2, 0.5);
  return t >= 0 ? tail : 1 - tail;
}

/** Two-sided p of a z; 1 for null. */
export const pTwoSided = (z: number | null): number => (z === null || !Number.isFinite(z) ? 1 : Math.min(1, 2 * (1 - normCdf(Math.abs(z)))));

/** Benjamini–Hochberg adjusted q-values, in the input order. */
export function bhAdjust(ps: number[]): number[] {
  const m = ps.length;
  const order = ps.map((p, i) => [p, i] as const).sort((a, b) => a[0] - b[0]);
  const q = new Array<number>(m);
  let min = 1;
  for (let k = m - 1; k >= 0; k--) {
    const [p, i] = order[k];
    min = Math.min(min, (p * m) / (k + 1));
    q[i] = Math.min(1, min);
  }
  return q;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
const sortedMedian = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = Float64Array.from(xs).sort();
  return quantile(s, 0.5);
};

/**
 * The month-clustered t of a mean against `centre`: clusterZ with the
 * small-sample factor G/(G−1) on its variance (G = clusters with a trade), so
 * t = clusterZ / √(G/(G−1)). Null as clusterZ is (under 2 clusters, no spread).
 */
export function clusterT(sums: ArrayLike<number>, counts: ArrayLike<number>, centre: number): number | null {
  const z = clusterZ(sums, counts, centre);
  if (z === null) return null;
  let g = 0;
  for (let m = 0; m < counts.length; m++) if (counts[m] > 0) g++;
  return z / Math.sqrt(g / (g - 1));
}

/** Month-clustered sums of x per row, for clusterT (and, with keys, the block bootstrap). */
function clustered(rows: TRow[], x: (r: TRow) => number): { sums: number[]; counts: number[]; keys: string[] } {
  const m = new Map<string, { s: number; c: number }>();
  for (const r of rows) {
    const v = x(r);
    const e = m.get(r.month);
    if (e) { e.s += v; e.c++; } else m.set(r.month, { s: v, c: 1 });
  }
  return { sums: [...m.values()].map((e) => e.s), counts: [...m.values()].map((e) => e.c), keys: [...m.keys()] };
}

/** The clustered standard error of a mean (clusterZ's formula, with clusterT's factor G/(G−1) on the variance). */
function clusteredSe(rows: TRow[], x: (r: TRow) => number): number | null {
  const { sums, counts } = clustered(rows, x);
  if (sums.length < 2) return null;
  const n = counts.reduce((a, b) => a + b, 0);
  const mu = sums.reduce((a, b) => a + b, 0) / n;
  let v = 0;
  for (let i = 0; i < sums.length; i++) { const d = sums[i] - counts[i] * mu; v += d * d; }
  const g = sums.length;
  const se = (Math.sqrt(v) / n) * Math.sqrt(g / (g - 1));
  return se > 0 ? se : null;
}

/** Max drawdown of cumulative R in exit order (≥ 0). */
export function drawdownR(rows: TRow[]): number {
  const s = rows.slice().sort((a, b) => (a.exitDate < b.exitDate ? -1 : a.exitDate > b.exitDate ? 1 : a.id - b.id));
  let cum = 0;
  let peak = 0;
  let dd = 0;
  for (const r of s) { cum += r.rNet; if (cum > peak) peak = cum; if (peak - cum > dd) dd = peak - cum; }
  return dd;
}

// ── A cell ──

export interface YearStat { year: number; n: number; meanR: number; paired: number; excess: number | null; beatPct: number | null }

export interface CellStats {
  n: number;
  months: number;
  symbols: number;
  meanR: number | null;
  medianR: number | null;
  winPct: number | null;
  pf: number | null;
  plus1RPct: number | null;
  mfeMean: number | null;
  maeMean: number | null;
  holdMedian: number | null;
  totalR: number;
  drawdownR: number;
  c2: {
    paired: number;
    meanExcess: number | null;
    /** The test: month-clustered t of the mean excess (one-sided, positive). */
    t: number | null;
    /** The 95% month-block bootstrap interval of the mean excess. */
    ci: [number, number] | null;
    /** Descriptive only (never a criterion): the share of trades beating their matched control, ties ½, and its clustered z. */
    beatPct: number | null;
    z: number | null;
    matchedMeanR: number | null;
    allMeanR: number | null;
    allN: number;
    /** Month clusters behind the t (its degrees of freedom are clusters − 1). */
    clusters: number;
    /** Share of the cell's trades with a matched control, and by tier. */
    matchRatePct: number | null;
    byTier: { 1: number; 2: number; 3: number };
    /** Tier 1 alone (the strict match): reported beside the verdict's tiers 1–3. */
    tier1: { paired: number; meanExcess: number | null; t: number | null; ci: [number, number] | null };
    /** The cell's own mean R on matched and on unmatched trades (unmatched trades skew to extended entries). */
    matchedOwnMeanR: number | null;
    unmatchedOwnMeanR: number | null;
    unmatched: number;
    /** The matched controls split by where their limit sat against their own EMA (descriptive). */
    byEmaSide: { atOrThrough: { n: number; meanR: number | null }; extended: { n: number; meanR: number | null } };
  };
  c1: { n: number; meanR: number | null; excess: number | null; t: number | null };
  byYear: YearStat[];
  years: { counted: number; agree: number };
  regime: { above: { n: number; meanR: number | null; excess: number | null }; below: { n: number; meanR: number | null; excess: number | null } };
  /** One-sided p of the t vs C2 (BH's input). */
  p: number;
  q: number | null;
  verdict: Verdict;
  small: string | null;
  /** Fewer than 30 month clusters behind the t: its p leans on few independent months. */
  fewClusters: boolean;
}

export type Verdict = 'holds up' | 'no edge' | 'too few to judge' | 'worse than random' | 'not tested' | HoldoutJudgement | 'not judged';

/** The pre-registered holdout rule's outcomes (SPEC.study.verdict.holdout), for a cell VERDICTS.md records as holding up. */
export type HoldoutJudgement = 'keeps its verdict' | 'loses it' | 'too few to judge in the holdout';

const r4 = (x: number | null) => (x === null || !Number.isFinite(x) ? null : x);

export function cellStats(rows: TRow[], c1: TRow[], tf: Timeframe, seedKey = ''): CellStats {
  const v = SPEC.study.verdict;
  const n = rows.length;
  const rs = rows.map((r) => r.rNet);
  const pos = rs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const neg = -rs.filter((x) => x < 0).reduce((a, b) => a + b, 0);
  const paired = rows.filter((r) => r.c2 !== null);
  const diff = (r: TRow) => r.rNet - (r.c2 as number);
  const beat = (r: TRow) => (r.rNet > (r.c2 as number) ? 1 : r.rNet === r.c2 ? 0.5 : 0);
  const pd = clustered(paired, diff);
  const pb = clustered(paired, beat);
  const t = paired.length ? clusterT(pd.sums, pd.counts, 0) : null;
  const z = paired.length ? clusterT(pb.sums, pb.counts, 0.5) : null;
  const boot = SPEC.study.verdict.bootstrap;
  const ci = paired.length
    ? blockBootstrapCi(pd.keys.map((key, i) => ({ key, sum: pd.sums[i], count: pd.counts[i] })), { reps: boot.reps, level: boot.level, seed: `${boot.seed}|${seedKey}` })
    : null;
  const allC2 = rows.flatMap((r) => r.c2All);
  // C1
  const c1Mean = c1.length ? mean(c1.map((r) => r.rNet)) : null;
  const seP = clusteredSe(rows, (r) => r.rNet);
  const seC = clusteredSe(c1, (r) => r.rNet);
  const meanR = n ? mean(rs) : null;
  const c1Excess = meanR !== null && c1Mean !== null ? meanR - c1Mean : null;
  const c1T = c1Excess !== null && seP !== null && seC !== null ? c1Excess / Math.sqrt(seP * seP + seC * seC) : null;
  // By year
  const ys = new Map<number, TRow[]>();
  for (const r of rows) (ys.get(r.year) ?? ys.set(r.year, []).get(r.year)!).push(r);
  const byYear: YearStat[] = [...ys.entries()].sort((a, b) => a[0] - b[0]).map(([year, g]) => {
    const pg = g.filter((r) => r.c2 !== null);
    return {
      year, n: g.length, meanR: mean(g.map((r) => r.rNet)), paired: pg.length,
      excess: pg.length ? mean(pg.map(diff)) : null,
      beatPct: pg.length ? (100 * pg.reduce((a, r) => a + beat(r), 0)) / pg.length : null,
    };
  });
  const counted = byYear.filter((y) => y.paired >= v.minYearTrades && y.excess !== null);
  const sign = t === null ? 0 : Math.sign(t);
  const agree = counted.filter((y) => Math.sign(y.excess as number) === sign && sign !== 0).length;
  const reg = (want: number) => {
    const g = rows.filter((r) => r.spy200 === want);
    const pg = g.filter((r) => r.c2 !== null);
    return { n: g.length, meanR: g.length ? mean(g.map((r) => r.rNet)) : null, excess: pg.length ? mean(pg.map(diff)) : null };
  };
  const p = pOneSidedT(t, pd.sums.length - 1);
  const t1 = paired.filter((r) => r.c2T1 !== null);
  const d1 = (r: TRow) => r.rNet - (r.c2T1 as number);
  const p1 = clustered(t1, d1);
  const unmatchedRows = rows.filter((r) => r.c2 === null);
  const emaAt = paired.filter((r) => r.c2EmaDist !== null && (r.c2EmaDist as number) <= 0);
  const emaExt = paired.filter((r) => r.c2EmaDist !== null && (r.c2EmaDist as number) > 0);
  const minN = tf === 'M' || tf === 'Q' ? v.minNMonthlyQuarterly : v.minN;
  const stats: CellStats = {
    n,
    months: new Set(rows.map((r) => r.month)).size,
    symbols: new Set(rows.map((r) => r.symbol)).size,
    meanR: r4(meanR),
    medianR: n ? sortedMedian(rs) : null,
    winPct: n ? (100 * rs.filter((x) => x > 0).length) / n : null,
    pf: neg > 0 ? pos / neg : null,
    plus1RPct: n ? (100 * rows.filter((r) => r.mfeR >= 1).length) / n : null,
    mfeMean: n ? mean(rows.map((r) => r.mfeR)) : null,
    maeMean: n ? mean(rows.map((r) => r.maeR)) : null,
    holdMedian: n ? sortedMedian(rows.map((r) => r.bars)) : null,
    totalR: rs.reduce((a, b) => a + b, 0),
    drawdownR: drawdownR(rows),
    c2: {
      paired: paired.length,
      meanExcess: paired.length ? mean(paired.map(diff)) : null,
      t, ci, beatPct: paired.length ? (100 * paired.reduce((a, r) => a + beat(r), 0)) / paired.length : null, z,
      matchedMeanR: paired.length ? mean(paired.map((r) => r.c2 as number)) : null,
      allMeanR: allC2.length ? mean(allC2) : null,
      allN: allC2.length,
      clusters: pd.sums.length,
      matchRatePct: n ? (100 * paired.length) / n : null,
      byTier: { 1: paired.filter((r) => r.c2Tier === 1).length, 2: paired.filter((r) => r.c2Tier === 2).length, 3: paired.filter((r) => r.c2Tier === 3).length },
      tier1: {
        paired: t1.length,
        meanExcess: t1.length ? mean(t1.map(d1)) : null,
        t: t1.length ? clusterT(p1.sums, p1.counts, 0) : null,
        ci: t1.length ? blockBootstrapCi(p1.keys.map((key, i) => ({ key, sum: p1.sums[i], count: p1.counts[i] })), { reps: boot.reps, level: boot.level, seed: `${boot.seed}|${seedKey}|t1` }) : null,
      },
      matchedOwnMeanR: paired.length ? mean(paired.map((r) => r.rNet)) : null,
      unmatchedOwnMeanR: unmatchedRows.length ? mean(unmatchedRows.map((r) => r.rNet)) : null,
      unmatched: unmatchedRows.length,
      byEmaSide: {
        atOrThrough: { n: emaAt.length, meanR: emaAt.length ? mean(emaAt.map((r) => r.c2 as number)) : null },
        extended: { n: emaExt.length, meanR: emaExt.length ? mean(emaExt.map((r) => r.c2 as number)) : null },
      },
    },
    c1: { n: c1.length, meanR: c1Mean, excess: c1Excess, t: c1T },
    byYear,
    years: { counted: counted.length, agree },
    regime: { above: reg(1), below: reg(0) },
    p,
    q: null,
    verdict: 'not tested',
    small: n < 30 ? 'small sample (under 30 trades)' : n < minN ? `under ${minN} trades` : null,
    fewClusters: pd.sums.length < 30,
  };
  stats.verdict = provisionalVerdict(stats, tf);
  return stats;
}

/** The verdict before BH (q filled in later by applyBh). */
export function provisionalVerdict(s: CellStats, tf: Timeframe, q: number | null = null): Verdict {
  const v = SPEC.study.verdict;
  const minN = tf === 'M' || tf === 'Q' ? v.minNMonthlyQuarterly : v.minN;
  const t = s.c2.t;
  const ci = s.c2.ci;
  // n counts the trades with a matched control: the test is against C2. The beat rate is never read here.
  if (s.c2.paired < minN || t === null || ci === null) return 'too few to judge';
  if (t <= -v.minT && ci[1] < 0) return 'worse than random';
  const yearsOk = s.years.counted >= v.minYears && s.years.agree / s.years.counted >= v.yearsAgree - 1e-12;
  const ok = t >= v.minT && ci[0] > 0 && yearsOk && (s.meanR ?? -1) > 0 && (q === null || q <= v.bhQ);
  return ok && q !== null ? 'holds up' : 'no edge';
}

/** Can a cell be judged at all (enough matched trades, a t and an interval)? Unjudgeable cells enter BH with p = 1. */
export function judgeable(s: CellStats, tf: Timeframe): boolean {
  const v = SPEC.study.verdict;
  const minN = tf === 'M' || tf === 'Q' ? v.minNMonthlyQuarterly : v.minN;
  return s.c2.paired >= minN && s.c2.t !== null && s.c2.ci !== null;
}

export type Reading = 'holds up' | 'beats random but net loss' | 'net profit but no better than random' | 'no edge' | 'too few to judge' | 'worse than random' | 'beats random and profits, but fails a check';

/**
 * The plain reading of a cell and the criterion that failed, with its
 * numbers, as a clause that reads after "<reading>: ": e.g. "it beat random
 * at t 3.60 but lost money after costs (−0.19R a trade)", "only 14 trades
 * with a matched random entry (needs 100)".
 */
export function explainCell(s: CellStats, tf: Timeframe): { reading: Reading; why: string } {
  const v = SPEC.study.verdict;
  const minN = tf === 'M' || tf === 'Q' ? v.minNMonthlyQuarterly : v.minN;
  // Two decimals, three under half a hundredth (so a +0.004R mean never reads "+0.00R ... net profit").
  const f = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(x !== 0 && Math.abs(x) < 0.005 ? 3 : 2)}`);
  const ft = (x: number) => `${x < 0 ? '−' : ''}${Math.abs(x).toFixed(2)}`;
  const t = s.c2.t;
  const ci = s.c2.ci;
  const net = s.meanR ?? 0;
  if (s.verdict === 'holds up') return { reading: 'holds up', why: `it beat random at t ${ft(t as number)} and made ${f(net)}R a trade after costs` };
  if (s.c2.paired < minN || t === null || ci === null) return { reading: 'too few to judge', why: `only ${s.c2.paired} trades with a matched random entry (needs ${minN})` };
  if (s.verdict === 'worse than random') return { reading: 'worse than random', why: `it did worse than random at t ${ft(t)}` };
  const beats = t >= v.minT && ci[0] > 0;
  const profits = net > 0;
  if (beats && !profits) return { reading: 'beats random but net loss', why: `it beat random at t ${ft(t)} but lost money after costs (${f(net)}R a trade)` };
  if (!beats && profits) {
    const which = t < v.minT ? `t ${ft(t)}, under ${v.minT}` : `its interval reaches ${f(ci[0])}R`;
    return { reading: 'net profit but no better than random', why: `it made ${f(net)}R a trade after costs, but no more than its random twins (${which})` };
  }
  if (!beats && !profits) return { reading: 'no edge', why: `it averaged ${f(net)}R a trade after costs and did no better than random (t ${ft(t)})` };
  const fails: string[] = [];
  if (!(s.years.counted >= v.minYears && s.years.agree / s.years.counted >= v.yearsAgree - 1e-12)) fails.push(`only ${s.years.agree} of ${s.years.counted} years agree`);
  if (s.q !== null && s.q > v.bhQ) fails.push(`q ${s.q.toFixed(2)} after the correction for 70 cells`);
  return { reading: 'beats random and profits, but fails a check', why: `it beat random at t ${ft(t)} and made ${f(net)}R a trade, but ${fails.join(' and ') || 'not every check passed'}` };
}

// ── Loading (one group at a time: a full run holds millions of trades) ──

export interface Group {
  pool: string;
  tf: Timeframe;
  side: Side;
  /** The primary, add and C1 trades (with their controls). */
  rows: TRow[];
  /** The exploratory variants' R (net), already gated and scoped (rt_lite). */
  variants: Map<string, number[]>;
  /** Each symbol's first daily bar in the store (the listed-before-2021 slice); absent in hand-built groups. */
  listed?: Map<string, string | null>;
}

export interface GroupKey { pool: string; tf: Timeframe; side: Side }

const order = (g: GroupKey) => `${['stock', 'etf', 'future'].indexOf(g.pool)}|${TIMEFRAMES.indexOf(g.tf)}|${g.side === 'long' ? 0 : 1}`;

/** Every pool × timeframe × side a run has trades in, in report order. */
export function groupKeys(db: Database.Database, runId: number): GroupKey[] {
  const out = new Map<string, GroupKey>();
  for (const t of ['rt_trades', 'rt_futures_trades', 'rt_lite']) {
    for (const r of db.prepare(`SELECT DISTINCT pool, tf, side FROM ${t} WHERE run_id = ?`).all(runId) as GroupKey[]) out.set(`${r.pool}|${r.tf}|${r.side}`, r);
  }
  return [...out.values()].sort((a, b) => order(a).localeCompare(order(b)));
}

interface C2Read { tier: number; slots: { r: number; gross: number; ema: number | null; exit: string | null }[]; t1: number | null }

const toRow = (r: Record<string, unknown>, c2: C2Read | null): TRow => ({
  id: r.id as number, set: String(r.set_name), variant: String(r.variant), symbol: String(r.symbol), sample: r.sample as SampleName,
  year: r.year as number, month: String(r.month), entryDate: String(r.entry_date), exitDate: String(r.exit_date ?? r.entry_date),
  rNet: r.r_net as number, rGross: (r.r_gross ?? r.r_net) as number, mfeR: r.mfe_r as number, maeR: r.mae_r as number, bars: r.bars as number,
  ordinal: r.ordinal as number, tsf: r.tsf as number, htf3: (r.htf3 ?? null) as number | null, htf1: (r.htf1 ?? null) as number | null,
  quiet: (r.quiet ?? null) as number | null, rsLeader: (r.rs_leader ?? null) as number | null, themeLeader: (r.theme_leader ?? null) as number | null,
  spy200: (r.spy200 ?? null) as number | null, elig: r.elig as number, elig20: (r.elig20 ?? null) as number | null, eligNoGuard: (r.elig_noguard ?? null) as number | null,
  exitReason: String(r.exit_reason),
  c2: c2 && c2.slots.length ? c2.slots[0].r : null,
  c2Tier: c2 && c2.slots.length ? c2.tier : null,
  c2Gross: c2 && c2.slots.length ? c2.slots[0].gross : null,
  c2EmaDist: c2 && c2.slots.length ? c2.slots[0].ema : null,
  c2ExitDate: c2 && c2.slots.length ? c2.slots[0].exit : null,
  c2T1: c2?.t1 ?? null,
  c2All: c2 ? c2.slots.map((x) => x.r) : [],
});

/**
 * One group's trades and controls, streamed from study.db. Each family
 * trade's matched control is the first draw of its best tier; tier 1's first
 * draw is kept apart (c2T1). Variants are read at the run's scope (pooledRows).
 */
export function loadGroup(db: Database.Database, runId: number, k: GroupKey, mode: string): Group {
  const table = k.pool === 'future' ? 'rt_futures_trades' : 'rt_trades';
  const tbl = k.pool === 'future' ? 'futures' : 'trades';
  const c2 = new Map<number, C2Read>();
  for (const r of db.prepare(`SELECT c.trade_id, c.tier, c.slot, c.r_net, c.r_gross, c.ema_dist, c.exit_date FROM rt_c2 c JOIN ${table} t ON t.id = c.trade_id
    WHERE c.run_id = ? AND c.tbl = ? AND t.pool = ? AND t.tf = ? AND t.side = ? ORDER BY c.trade_id, c.tier, c.slot`).iterate(runId, tbl, k.pool, k.tf, k.side) as Iterable<{ trade_id: number; tier: number; slot: number; r_net: number; r_gross: number; ema_dist: number | null; exit_date: string | null }>) {
    let e = c2.get(r.trade_id);
    if (!e) c2.set(r.trade_id, (e = { tier: r.tier, slots: [], t1: null }));
    if (r.tier === 1 && r.slot === 0) e.t1 = r.r_net;
    if (r.tier === e.tier) e.slots.push({ r: r.r_net, gross: r.r_gross, ema: r.ema_dist, exit: r.exit_date });
  }
  const rows: TRow[] = [];
  for (const r of db.prepare(`SELECT * FROM ${table} WHERE run_id = ? AND pool = ? AND tf = ? AND side = ?`).iterate(runId, k.pool, k.tf, k.side) as Iterable<Record<string, unknown>>) {
    rows.push(toRow(r, c2.get(r.id as number) ?? null));
  }
  // The compact rows (other fills, adds, C1); negative ids never collide with a trade table's.
  for (const r of db.prepare("SELECT * FROM rt_lite WHERE run_id = ? AND pool = ? AND tf = ? AND side = ? AND set_name <> 'variant'").iterate(runId, k.pool, k.tf, k.side) as Iterable<Record<string, unknown>>) {
    rows.push(toRow({ ...r, id: -(r.id as number) }, null));
  }
  const variants = new Map<string, number[]>();
  const scope = mode === 'dev' || mode === 'synthetic' ? '' : "AND sample <> 'holdout'";
  for (const r of db.prepare(`SELECT variant, r_net FROM rt_lite WHERE run_id = ? AND pool = ? AND tf = ? AND side = ? AND set_name = 'variant' ${scope}`).iterate(runId, k.pool, k.tf, k.side) as Iterable<{ variant: string; r_net: number }>) {
    (variants.get(r.variant) ?? variants.set(r.variant, []).get(r.variant)!).push(r.r_net);
  }
  // When each symbol's history begins (the listed-before-2021 slice).
  const listed = new Map<string, string | null>();
  for (const r of db.prepare("SELECT symbol, info FROM rt_run_symbols WHERE run_id = ? AND pass = 'trades'").iterate(runId) as Iterable<{ symbol: string; info: string }>) {
    try { listed.set(r.symbol, (JSON.parse(r.info) as { listedFrom?: string | null }).listedFrom ?? null); } catch { listed.set(r.symbol, null); }
  }
  return { ...k, rows, variants, listed };
}

/** Every group of a run at once (small runs and tests). */
export function loadGroups(db: Database.Database, runId: number, mode = 'dev'): Group[] {
  return groupKeys(db, runId).map((k) => loadGroup(db, runId, k, mode));
}

// ── The whole run ──

export interface ExploratoryRow {
  name: string;
  kind: 'reference' | 'variant' | 'filter' | 'control';
  n: number;
  meanR: number | null;
  medianR: number | null;
  winPct: number | null;
  pf: number | null;
  /** vs C2, only where the rows carry matched controls. */
  excessC2: number | null;
  tC2: number | null;
  deltaVsPrimary: number | null;
}

export interface MarginalRow { filter: string; nAll: number; meanAll: number | null; nWithout: number; meanWithout: number | null; effect: number | null }

export interface GroupResult {
  pool: string;
  tf: Timeframe;
  side: Side;
  family: Record<string, Record<SampleName | 'pooled', CellStats>>;
  /** holds up on discovery AND confirm; one sample only is named, never a verdict. In a holdout run: VERDICTS.md's. */
  combined: Record<string, string>;
  /** Holdout runs: per set, the holdout rule's judgement of a recorded hold-up, else 'not judged' (applyRecorded). */
  holdout?: Record<string, HoldoutJudgement | 'not judged'>;
  exploratory: ExploratoryRow[];
  marginal: MarginalRow[];
  coverage: { primary: number; withC2: number; symbols: number; firstEntry: string | null; lastEntry: string | null };
}

/** What a run's rows are evidence for: dev runs never (every date shown, labelled); otherwise discovery + confirm, the holdout apart. */
export const pooledRows = (rows: TRow[], mode: string): TRow[] => (mode === 'dev' || mode === 'synthetic' ? rows : rows.filter((r) => r.sample !== 'holdout'));

function rStats(rs: number[]) {
  const pos = rs.filter((x) => x > 0).reduce((a, b) => a + b, 0);
  const neg = -rs.filter((x) => x < 0).reduce((a, b) => a + b, 0);
  return {
    n: rs.length, meanR: rs.length ? mean(rs) : null, medianR: rs.length ? sortedMedian(rs) : null,
    winPct: rs.length ? (100 * rs.filter((x) => x > 0).length) / rs.length : null, pf: neg > 0 ? pos / neg : null,
  };
}

/** The survivorship slice's cutoff: symbols with daily bars before it were listed before the mined 2021-26 years. */
export const SURVIVOR_CUTOFF = '2021-01-01';

function exploratoryRows(g: Group, mode: string): ExploratoryRow[] {
  const rows = pooledRows(g.rows, mode);
  const prim = rows.filter(SET_FILTERS.primary);
  const pm = prim.length ? mean(prim.map((r) => r.rNet)) : null;
  const intraday = g.tf === '15m' || g.tf === '60m' || g.tf === '240m';
  const mkR = (name: string, kind: ExploratoryRow['kind'], rs: number[]): ExploratoryRow => {
    const s = rStats(rs);
    return { name, kind, ...s, excessC2: null, tC2: null, deltaVsPrimary: s.meanR !== null && pm !== null && name !== 'primary' ? s.meanR - pm : null };
  };
  const mk = (name: string, kind: ExploratoryRow['kind'], xs: TRow[], withC2: boolean): ExploratoryRow => {
    const row = mkR(name, kind, xs.map((r) => r.rNet));
    const paired = withC2 ? xs.filter((r) => r.c2 !== null) : [];
    if (paired.length) {
      const pd = clustered(paired, (r) => r.rNet - (r.c2 as number));
      row.excessC2 = mean(paired.map((r) => r.rNet - (r.c2 as number)));
      row.tC2 = clusterT(pd.sums, pd.counts, 0);
    }
    return row;
  };
  const out: ExploratoryRow[] = [mk('primary', 'reference', prim, true)];
  for (const [v, rs] of [...g.variants.entries()].sort((a, b) => a[0].localeCompare(b[0]))) out.push(mkR(v, 'variant', rs));
  out.push(mk('touchesSinceFlip === 1', 'filter', prim.filter((r) => r.tsf === 1), true));
  out.push(mk('HTF 1-bar instead of 3-bar', 'filter', rows.filter((r) => r.set === 'primary' && r.elig === 1 && r.ordinal === 1 && r.htf1 === 1), true));
  out.push(mk('without the quantization guard (any adjusted price)', 'filter', rows.filter((r) => r.set === 'primary' && r.eligNoGuard === 1 && r.ordinal === 1 && r.htf3 === 1), false));
  if (g.listed?.size) {
    const before = (r: TRow) => { const d = g.listed!.get(r.symbol); return !!d && d < SURVIVOR_CUTOFF; };
    out.push(mk('listed before 2021 (daily bars before 2021-01-01)', 'filter', prim.filter(before), true));
    out.push(mk('listed 2021 or later', 'filter', prim.filter((r) => !before(r)), true));
  }
  out.push(mk('tier-1 matches only (same ATR decile)', 'filter', prim.filter((r) => r.c2Tier === 1), true));
  // Random entries are drawn only for the $50M family trades, so a vs-random figure here would cover only those: none is shown.
  if (intraday) out.push(mk('intraday $20M a day (no vs-random: random entries are drawn for the $50M trades only)', 'filter', rows.filter((r) => r.set === 'primary' && r.elig20 === 1 && r.ordinal === 1 && r.htf3 === 1), false));
  out.push(mk('later touches (ordinal 2+)', 'filter', rows.filter((r) => r.set === 'primary' && r.elig === 1 && r.ordinal >= 2 && r.htf3 === 1), false));
  out.push(mk('2nd-touch adds', 'variant', rows.filter((r) => r.set === 'add' && r.elig === 1), false));
  out.push(mk('C1 (1-5 bar run)', 'control', rows.filter(c1Filter('primary')), false));
  return out;
}

function marginalRows(g: Group, mode: string): MarginalRow[] {
  const rows = pooledRows(g.rows, mode).filter((r) => r.set === 'primary' && r.elig === 1);
  const filters: Record<string, (r: TRow) => boolean> = {
    'HTF 3-bar': (r) => r.htf3 === 1,
    'first touch (ordinal 1)': (r) => r.ordinal === 1,
    'quiet pullback': (r) => r.quiet === 1,
    'theme leader': (r) => r.themeLeader === 1,
  };
  const names = Object.keys(filters);
  const all = rows.filter((r) => names.every((k) => filters[k](r)));
  const mAll = all.length ? mean(all.map((r) => r.rNet)) : null;
  return names.map((f) => {
    const without = rows.filter((r) => names.every((k) => k === f || filters[k](r)));
    const mw = without.length ? mean(without.map((r) => r.rNet)) : null;
    return { filter: f, nAll: all.length, meanAll: mAll, nWithout: without.length, meanWithout: mw, effect: mAll !== null && mw !== null ? mAll - mw : null };
  });
}

/** One group's cells (verdicts before BH), exploratory rows, marginal effects and coverage. */
export function groupResult(g: Group, mode: string): GroupResult {
  const family: GroupResult['family'] = {};
  const pooled = pooledRows(g.rows, mode);
  for (const set of FAMILY_SETS) {
    const f = SET_FILTERS[set];
    const c1f = c1Filter(set);
    const per = {} as Record<SampleName | 'pooled', CellStats>;
    const key = `${g.pool}|${g.tf}|${g.side}|${set}`;
    for (const s of SAMPLES) per[s] = cellStats(g.rows.filter((r) => r.sample === s && f(r)), g.rows.filter((r) => r.sample === s && c1f(r)), g.tf, `${key}|${s}`);
    per.pooled = cellStats(pooled.filter(f), pooled.filter(c1f), g.tf, `${key}|pooled`);
    family[set] = per;
  }
  const prim = pooled.filter(SET_FILTERS.primary);
  return {
    pool: g.pool, tf: g.tf, side: g.side, family, combined: {},
    exploratory: exploratoryRows(g, mode),
    marginal: marginalRows(g, mode),
    coverage: {
      primary: prim.length, withC2: prim.filter((r) => r.c2 !== null).length, symbols: new Set(prim.map((r) => r.symbol)).size,
      firstEntry: prim.length ? prim.reduce((m, r) => (r.entryDate < m ? r.entryDate : m), prim[0].entryDate) : null,
      lastEntry: prim.length ? prim.reduce((m, r) => (r.entryDate > m ? r.entryDate : m), prim[0].entryDate) : null,
    },
  };
}

export interface RunStats {
  runId: number;
  mode: string;
  groups: GroupResult[];
  /** BH per sample across the family (stock pool): cells, tested, how many hold up. */
  bh: Record<string, { cells: number; tested: number; holdsUp: number }>;
  summary: { holdsUp: string[]; oneSampleOnly: string[]; worse: string[]; tooFew: number; noEdge: number; cells: number; familyCells: number };
  /** Holdout runs: the confirm run whose VERDICTS.md record the verdicts and the summary come from. */
  recordedFrom?: number;
}

/** BH within each sample and the combined verdicts, over every group's results. */
export function finalizeStats(results: GroupResult[], run: Pick<RunRow, 'id' | 'mode'>): RunStats {
  // BH within each sample across the pre-registered family (the stock pool: 7 timeframes × 2 sides × 5 sets).
  // Cells the run has no rows for count with p = 1, so the family is always its full size.
  const bh: RunStats['bh'] = {};
  const familySize = SPEC.study.family.timeframes.length * SPEC.study.family.sides.length * FAMILY_SETS.length;
  for (const s of [...SAMPLES, 'pooled'] as const) {
    const cells: CellStats[] = [];
    const tfs: Timeframe[] = [];
    for (const g of results.filter((x) => x.pool === SPEC.study.familyPool)) {
      for (const set of FAMILY_SETS) { cells.push(g.family[set][s]); tfs.push(g.tf); }
    }
    // Unjudgeable cells (too few matched trades, no t or interval) enter with p = 1, so they never move the others' q.
    const ps = cells.map((c, i) => (judgeable(c, tfs[i]) ? c.p : 1));
    while (ps.length < familySize) ps.push(1);
    const qs = bhAdjust(ps);
    cells.forEach((c, i) => { c.q = qs[i]; c.verdict = provisionalVerdict(c, tfs[i], qs[i]); });
    bh[s] = { cells: familySize, tested: cells.filter((c) => c.verdict !== 'too few to judge').length, holdsUp: cells.filter((c) => c.verdict === 'holds up').length };
  }
  // Other pools: their own BH (exploratory, never a verdict of the family).
  for (const pool of ['etf', 'future']) {
    for (const s of [...SAMPLES, 'pooled'] as const) {
      const cells: CellStats[] = [];
      const tfs: Timeframe[] = [];
      for (const g of results.filter((x) => x.pool === pool)) for (const set of FAMILY_SETS) { cells.push(g.family[set][s]); tfs.push(g.tf); }
      const qs = bhAdjust(cells.map((c, i) => (judgeable(c, tfs[i]) ? c.p : 1)));
      cells.forEach((c, i) => { c.q = qs[i]; c.verdict = provisionalVerdict(c, tfs[i], qs[i]); });
    }
  }
  const dev = run.mode === 'dev' || run.mode === 'synthetic';
  const summary: RunStats['summary'] = { holdsUp: [], oneSampleOnly: [], worse: [], tooFew: 0, noEdge: 0, cells: 0, familyCells: familySize };
  for (const g of results) {
    for (const set of FAMILY_SETS) {
      const d = g.family[set].discovery.verdict;
      const c = g.family[set].confirm.verdict;
      let v: string;
      if (dev) v = g.family[set].pooled.verdict;
      else if (d === 'holds up' && c === 'holds up') v = 'holds up';
      else if (d === 'holds up') v = 'discovery only';
      else if (c === 'holds up') v = 'confirm only';
      else if (d === 'worse than random' && c === 'worse than random') v = 'worse than random';
      else if (d === 'too few to judge' && c === 'too few to judge') v = 'too few to judge';
      else v = 'no edge';
      g.combined[set] = v;
      if (g.pool !== SPEC.study.familyPool) continue;
      summary.cells++;
      const label = `${g.tf} ${g.side} ${set}`;
      if (v === 'holds up') summary.holdsUp.push(label);
      else if (v === 'discovery only' || v === 'confirm only') summary.oneSampleOnly.push(`${label} (${v})`);
      else if (v === 'worse than random') summary.worse.push(label);
      else if (v === 'too few to judge') summary.tooFew++;
      else summary.noEdge++;
    }
  }
  return { runId: run.id, mode: run.mode, groups: results, bh, summary };
}

// ── The holdout ──

/** The holdout's minimum matched trades for a cell of this timeframe (SPEC.study.verdict.holdout). */
export const holdoutMinN = (tf: Timeframe): number => {
  const h = SPEC.study.verdict.holdout;
  return tf === 'W' || tf === 'M' || tf === 'Q' ? h.minNWeeklyUp : h.minN;
};

/**
 * The pre-registered holdout rule, for a cell VERDICTS.md records as holding
 * up, read on the holdout sample alone: at least holdoutMinN trades with a
 * matched C2, net mean R > 0 and a positive mean excess vs C2 keep the
 * verdict; under the n it is too few to judge in the holdout.
 */
export function holdoutJudgement(h: CellStats, tf: Timeframe): HoldoutJudgement {
  if (h.c2.paired < holdoutMinN(tf)) return 'too few to judge in the holdout';
  return (h.meanR ?? -1) > 0 && (h.c2.meanExcess ?? -1) > 0 ? 'keeps its verdict' : 'loses it';
}

/** The record a holdout run judges against (prereg.ts VerdictsRecord, its cells). */
export interface RecordedCells {
  runId: number;
  cells: { pool: string; tf: string; side: string; set: string; discovery: string; confirm: string; verdict: string }[];
}

/**
 * A holdout run's statistics take their discovery, confirm and combined
 * verdicts from VERDICTS.md (never from this run's recomputation over the
 * same dates), and each recorded hold-up gets the holdout rule's judgement on
 * the holdout cell; every other holdout cell is 'not judged'. The summary is
 * rebuilt from the record's family cells. In place.
 */
export function applyRecorded(stats: RunStats, rec: RecordedCells): void {
  const key = (pool: string, tf: string, side: string, set: string) => `${pool}|${tf}|${side}|${set}`;
  const byKey = new Map(rec.cells.map((c) => [key(c.pool, c.tf, c.side, c.set), c]));
  for (const g of stats.groups) {
    g.holdout = {};
    for (const set of FAMILY_SETS) {
      const c = byKey.get(key(g.pool, g.tf, g.side, set));
      const cell = g.family[set];
      if (c) {
        cell.discovery.verdict = c.discovery as Verdict;
        cell.confirm.verdict = c.confirm as Verdict;
        g.combined[set] = c.verdict;
      } else {
        g.combined[set] = 'not recorded';
      }
      const judged: HoldoutJudgement | 'not judged' = c?.verdict === 'holds up' ? holdoutJudgement(cell.holdout, g.tf) : 'not judged';
      g.holdout[set] = judged;
      cell.holdout.verdict = judged;
    }
  }
  const summary: RunStats['summary'] = { holdsUp: [], oneSampleOnly: [], worse: [], tooFew: 0, noEdge: 0, cells: 0, familyCells: stats.summary.familyCells };
  for (const c of rec.cells.filter((x) => x.pool === SPEC.study.familyPool)) {
    summary.cells++;
    const label = `${c.tf} ${c.side} ${c.set}`;
    if (c.verdict === 'holds up') summary.holdsUp.push(label);
    else if (c.verdict === 'discovery only' || c.verdict === 'confirm only') summary.oneSampleOnly.push(`${label} (${c.verdict})`);
    else if (c.verdict === 'worse than random') summary.worse.push(label);
    else if (c.verdict === 'too few to judge') summary.tooFew++;
    else summary.noEdge++;
  }
  stats.summary = summary;
  stats.recordedFrom = rec.runId;
}

/** In-memory groups (tests, small runs). */
export function computeStats(groups: Group[], run: Pick<RunRow, 'id' | 'mode'>): RunStats {
  return finalizeStats(groups.map((g) => groupResult(g, run.mode)), run);
}
