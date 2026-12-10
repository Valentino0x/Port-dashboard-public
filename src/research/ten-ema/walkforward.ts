/**
 * Walk-forward (pure): per pool × timeframe × side, the honest "what holds
 * up" when the filters are chosen as one would have chosen them at the time.
 *
 * For each year Y with earlier data: among the candidate filter sets (every
 * combination of the HTF 3-bar gate, the quiet pullback and the leader
 * reading — none, RS leader or theme leader — always with ordinal 1 and
 * eligibility), pick the one with the best month-clustered t of its excess R
 * over the matched C2 on the trades that had EXITED before Y-01-01, they and
 * their matched controls both (at least 30 of them; a trade or a control still
 * open then was not known yet), and
 * record that set's trades IN Y. The concatenated series is the result: its
 * n, mean R, mean excess vs C2 and t, overall and split by the
 * pre-registered samples. Per-year stability (the primary's own year by year)
 * comes from stats.ts's byYear.
 */
import type { Timeframe } from '../../strategies/ten-ema/spec';
import { clusterT, type Group, pooledRows, type SampleName, type TRow } from './stats';

/** When a paired trade is known: once it and its matched control have both exited (an older file without the control's exit: the trade's). */
export const knownAt = (r: TRow): string => (r.c2ExitDate && r.c2ExitDate > r.exitDate ? r.c2ExitDate : r.exitDate);

export interface WfSet { name: string; test: (r: TRow) => boolean }

const base = (r: TRow) => r.set === 'primary' && r.elig === 1 && r.ordinal === 1;

/** The 12 candidate sets. */
export function candidateSets(): WfSet[] {
  const out: WfSet[] = [];
  for (const htf of [true, false]) {
    for (const quiet of [false, true]) {
      for (const lead of ['none', 'rs', 'theme'] as const) {
        const parts = [htf ? 'HTF' : 'no HTF', ...(quiet ? ['quiet'] : []), ...(lead === 'rs' ? ['RS leader'] : lead === 'theme' ? ['theme leader'] : [])];
        out.push({
          name: parts.join(' + '),
          test: (r) => base(r) && (!htf || r.htf3 === 1) && (!quiet || r.quiet === 1)
            && (lead === 'none' || (lead === 'rs' ? r.rsLeader === 1 : r.themeLeader === 1)),
        });
      }
    }
  }
  return out;
}

const MIN_PRIOR = 30;


export interface WfSeries { n: number; meanR: number | null; paired: number; meanExcess: number | null; t: number | null }

function seriesStats(rows: TRow[]): WfSeries {
  const p = rows.filter((r) => r.c2 !== null);
  const m = new Map<string, { s: number; c: number }>();
  for (const r of p) {
    const e = m.get(r.month) ?? m.set(r.month, { s: 0, c: 0 }).get(r.month)!;
    e.s += r.rNet - (r.c2 as number);
    e.c++;
  }
  return {
    n: rows.length,
    meanR: rows.length ? rows.reduce((a, r) => a + r.rNet, 0) / rows.length : null,
    paired: p.length,
    meanExcess: p.length ? p.reduce((a, r) => a + r.rNet - (r.c2 as number), 0) / p.length : null,
    t: p.length ? clusterT([...m.values()].map((e) => e.s), [...m.values()].map((e) => e.c), 0) : null,
  };
}

export interface WalkForward {
  pool: string;
  tf: Timeframe;
  side: string;
  picks: { year: number; set: string; priorT: number | null; n: number; meanR: number | null }[];
  series: WfSeries;
  bySample: Partial<Record<SampleName | 'dev', WfSeries>>;
}

export function walkForward(g: Group, mode: string): WalkForward {
  const rows = pooledRows(g.rows, mode);
  const sets = candidateSets();
  const years = [...new Set(rows.filter(base).map((r) => r.year))].sort((a, b) => a - b);
  // Per set: its rows by entry year, its matched rows in the order they became known (the later of the
  // trade's and its control's exit), and the running month sums of the paired excess of the trades known
  // before the year being chosen for (a trade or a control still open on Jan 1 isn't known yet).
  const per = sets.map((s) => {
    const byYear = new Map<number, TRow[]>();
    for (const r of rows) if (s.test(r)) (byYear.get(r.year) ?? byYear.set(r.year, []).get(r.year)!).push(r);
    const byExit = rows.filter((r) => s.test(r) && r.c2 !== null).map((r) => ({ r, at: knownAt(r) }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.r.id - b.r.id));
    return { set: s, byYear, byExit, next: 0, months: new Map<string, { s: number; c: number }>(), paired: 0 };
  });
  const picks: WalkForward['picks'] = [];
  const chosen: TRow[] = [];
  for (const y of years) {
    // Everything known (trade and control exited) before Jan 1 of year y joins the prior data.
    const jan1 = `${y}-01-01`;
    for (const p of per) {
      while (p.next < p.byExit.length && p.byExit[p.next].at < jan1) {
        const r = p.byExit[p.next++].r;
        const e = p.months.get(r.month) ?? p.months.set(r.month, { s: 0, c: 0 }).get(r.month)!;
        e.s += r.rNet - (r.c2 as number);
        e.c++;
        p.paired++;
      }
    }
    let best: { k: number; t: number } | null = null;
    per.forEach((p, k) => {
      if (p.paired < MIN_PRIOR) return;
      const v = [...p.months.values()];
      const t = clusterT(v.map((e) => e.s), v.map((e) => e.c), 0);
      if (t !== null && (!best || t > best.t)) best = { k, t };
    });
    if (best) {
      const b = best as { k: number; t: number };
      const inY = per[b.k].byYear.get(y) ?? [];
      chosen.push(...inY);
      picks.push({ year: y, set: per[b.k].set.name, priorT: b.t, n: inY.length, meanR: inY.length ? inY.reduce((a, r) => a + r.rNet, 0) / inY.length : null });
    }
  }
  const bySample: WalkForward['bySample'] = {};
  if (mode === 'dev' || mode === 'synthetic') bySample.dev = seriesStats(chosen);
  else for (const s of ['discovery', 'confirm', 'holdout'] as const) {
    const xs = chosen.filter((r) => r.sample === s);
    if (xs.length) bySample[s] = seriesStats(xs);
  }
  return { pool: g.pool, tf: g.tf, side: g.side, picks, series: seriesStats(chosen), bySample };
}
