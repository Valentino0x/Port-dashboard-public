/**
 * Vol-regime history and the scorecard. Series come from daily closes
 * (VIX/VIX3M term ratio, VVIX) plus the recorded VIX skew readings; each
 * signal is reduced to event dates, and the scorecard measures SPX after
 * them — forward returns and the worst close over the next 20 sessions —
 * against every session in the same window. That's how "puts over calls, so
 * further downside is less likely" gets tested on this data instead of taken
 * on faith.
 */
import { DailyBar } from '../ideas/types';

export interface DatedValue {
  date: string;
  value: number;
}

/** Sessions an event blocks before the same signal can fire again. */
export const COOLDOWN = 10;
export const HORIZONS = [5, 10, 20] as const;
/** Look-ahead for the drawdown measure; also when an event stops being pending. */
export const DRAWDOWN_DAYS = 20;
/** "Further downside" = a close this far under the event close within DRAWDOWN_DAYS. */
export const LOWER_LOW = 0.03;

/** num / den on the dates both have. */
export function ratioSeries(num: DailyBar[], den: DailyBar[]): DatedValue[] {
  const d = new Map(den.map((b) => [b.date, b.close]));
  return num
    .filter((b) => (d.get(b.date) ?? 0) > 0)
    .map((b) => ({ date: b.date, value: b.close / (d.get(b.date) as number) }));
}

export const closes = (bars: DailyBar[]): DatedValue[] => bars.map((b) => ({ date: b.date, value: b.close }));

/** Share of `history` at or below `x` (0–1). */
export function percentileRank(history: number[], x: number): number | null {
  if (history.length === 0) return null;
  return history.filter((v) => v <= x).length / history.length;
}

function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(q * (s.length - 1))];
}

/** First close back under 1 after ≥ minRun closes at or over 1: backwardation ends. */
export function backwardationEnds(ratio: DatedValue[], minRun = 2, cooldown = COOLDOWN): string[] {
  const out: string[] = [];
  let run = 0;
  let last = -Infinity;
  ratio.forEach((p, i) => {
    if (p.value >= 1) { run++; return; }
    if (run >= minRun && i - last > cooldown) { out.push(p.date); last = i; }
    run = 0;
  });
  return out;
}

/** First close at or over 1 after ≥ calm closes under it: backwardation starts. */
export function backwardationStarts(ratio: DatedValue[], calm = 10): string[] {
  const out: string[] = [];
  let below = 0;
  for (const p of ratio) {
    if (p.value < 1) { below++; continue; }
    if (below >= calm) out.push(p.date);
    below = 0;
  }
  return out;
}

export interface RolloverOpts {
  /** Sessions the spike high is taken over. */
  window: number;
  /** The high must reach this quantile of the trailing year. */
  spikeQuantile: number;
  /** …and today closes this far under it. */
  drop: number;
  year: number;
  cooldown: number;
}

export const ROLLOVER: RolloverOpts = { window: 10, spikeQuantile: 0.9, drop: 0.1, year: 252, cooldown: COOLDOWN };

/**
 * VVIX rolling over from a spike: the last `window` sessions' high reached
 * the trailing year's 90th percentile and today closes ≥ 10% under it — the
 * scramble for VIX calls is fading.
 */
export function vvixRollovers(vvix: DatedValue[], o: RolloverOpts = ROLLOVER): string[] {
  const out: string[] = [];
  let last = -Infinity;
  for (let i = o.year; i < vvix.length; i++) {
    const hi = Math.max(...vvix.slice(i - o.window + 1, i + 1).map((p) => p.value));
    const spike = quantile(vvix.slice(i - o.year, i).map((p) => p.value), o.spikeQuantile);
    if (hi >= spike && vvix[i].value <= hi * (1 - o.drop) && i - last > o.cooldown) {
      out.push(vvix[i].date);
      last = i;
    }
  }
  return out;
}

/** First reading at or under zero after a positive one (or as the first reading). */
export function skewInversions(rows: { date: string; rr25: number | null }[]): string[] {
  const out: string[] = [];
  let prev: number | null = null;
  for (const r of rows) {
    if (r.rr25 === null) continue;
    if (r.rr25 <= 0 && (prev === null || prev > 0)) out.push(r.date);
    prev = r.rr25;
  }
  return out;
}

export interface HorizonStat {
  days: number;
  n: number;
  mean: number | null;
  /** Share of events with a positive return. */
  positive: number | null;
}

export interface ForwardStats {
  events: number;
  /** Events without DRAWDOWN_DAYS of SPX bars after them yet. */
  pending: number;
  horizons: HorizonStat[];
  /** Mean of (worst close in the next DRAWDOWN_DAYS / event close − 1). */
  meanWorst: number | null;
  /** Share of events SPX closed ≥ LOWER_LOW under the event close within DRAWDOWN_DAYS. */
  lowerLow: number | null;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const share = (xs: number[], f: (x: number) => boolean) => (xs.length ? xs.filter(f).length / xs.length : null);

/** SPX after each event date (dates without an SPX bar are dropped). */
export function forwardStats(spx: DailyBar[], dates: string[]): ForwardStats {
  const idx = new Map(spx.map((b, i) => [b.date, i]));
  const at = dates.map((d) => idx.get(d)).filter((i): i is number => i !== undefined);
  const horizons = HORIZONS.map((h) => {
    const rets = at.filter((i) => i + h < spx.length).map((i) => spx[i + h].close / spx[i].close - 1);
    return { days: h, n: rets.length, mean: mean(rets), positive: share(rets, (r) => r > 0) };
  });
  const worst = at
    .filter((i) => i + DRAWDOWN_DAYS < spx.length)
    .map((i) => Math.min(...spx.slice(i + 1, i + 1 + DRAWDOWN_DAYS).map((b) => b.close)) / spx[i].close - 1);
  return {
    events: at.length,
    pending: at.length - worst.length,
    horizons,
    meanWorst: mean(worst),
    lowerLow: share(worst, (w) => w <= -LOWER_LOW),
  };
}

/** Events within the last `sessions` points of a series (the live checklist's "recently"). */
export function firedWithin(events: string[], series: DatedValue[], sessions: number): string | null {
  const recent = new Set(series.slice(-sessions).map((p) => p.date));
  return [...events].reverse().find((d) => recent.has(d)) ?? null;
}
