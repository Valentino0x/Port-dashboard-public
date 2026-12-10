/**
 * Playbook Phase 5 (SPEC §3.5 "Overall Playbook view: setups ranked by
 * expectancy × frequency", contract §4.3): the setups ranked over one window
 * every setup shares. Pure: no database, no clock beyond its arguments.
 *
 * Score = expectancy × trades per month (n × 21 / the window's sessions). The
 * expectancy is the mean over the trades with a value in the basis (an R, or a
 * net), applied to all n of the setup's trades in the window. A setup is
 * ranked from RANK_MIN_N trades in the window (on R: an R on 5 of them and on
 * at least half). Retired setups are listed, never ranked; grade never enters
 * the score. Each row carries ± two standard errors' inputs and the share of
 * its gains its largest trade made, because the order can turn on one trade.
 * Context, not a test.
 */
import { isTradingDay, prevTradingDay, nextTradingDay } from '../util/market-hours';
import { statsLine } from './stats';
import type { SetupStatsSummary, StatsObservation } from './stats-types';
import { STATS_LABEL } from './stats-types';
import {
  RANK_METHOD, RANK_MIN_N, RANK_MIN_R_SHARE, RANK_NO_SETUPS, RANK_SMALL_SAMPLE, SESSIONS_PER_MONTH,
  type RankBasis, type RankRow, type RankWindow, type RankWindowRange, type RankingResponse,
} from './analytics-types';

/** The latest trading day on or before `today`: today itself, else prevTradingDay(today) (market-hours.ts:76, :87). */
export function rankEnd(today: string): string {
  return isTradingDay(today) ? today : prevTradingDay(today);
}

/** The n-th trading day counting `end` as the 1st (n ≥ 1): end for 1; prevTradingDay applied n − 1 times. */
export function sessionsBack(end: string, n: number): string {
  let d = end;
  for (let i = 1; i < n; i++) d = prevTradingDay(d);
  return d;
}

/** Trading days d with from ≤ d ≤ to (isTradingDay); 0 when from > to. */
export function sessionsBetween(from: string, to: string): number {
  if (from > to) return 0;
  let n = isTradingDay(from) ? 1 : 0;
  for (let d = nextTradingDay(from); d <= to; d = nextTradingDay(d)) n++;
  return n;
}

export function windowOf(key: RankWindow, end: string, earliest: string | null): RankWindowRange {
  if (earliest == null) return { key, from: null, to: end, sessions: null, starts_at_first: false };
  let from: string;
  let startsAtFirst: boolean;
  if (key === 'all') {
    from = earliest;
    startsAtFirst = true;
  } else {
    const nominal = sessionsBack(end, Number(key));
    from = earliest > nominal ? earliest : nominal;
    startsAtFirst = earliest > nominal;
  }
  return { key, from, to: end, sessions: sessionsBetween(from, end), starts_at_first: startsAtFirst };
}

/** The mean, and the standard error (sample sd with n − 1, over √n); se null under 2 values, both null for none. */
export function meanSe(values: readonly number[]): { mean: number | null; se: number | null } {
  const n = values.length;
  if (n === 0) return { mean: null, se: null };
  const mean = values.reduce((s, x) => s + x, 0) / n;
  if (n < 2) return { mean, se: null };
  const ss = values.reduce((s, x) => s + (x - mean) ** 2, 0);
  return { mean, se: Math.sqrt(ss / (n - 1)) / Math.sqrt(n) };
}

export interface RankInput {
  /** statsOverview().setups: active by name, then retired ones with observations. */
  setups: readonly SetupStatsSummary[];
  bySetup: ReadonlyMap<number, readonly StatsObservation[]>;
  window: RankWindow;
  /** null = the default rule (step 6). */
  basis: RankBasis | null;
  /** The ET date. */
  today: string;
  now: Date;
}

/** The values a row's best_share / exp_ex_best read on a basis: the non-null R's, or the non-null nets. */
const basisValuesOf = (obs: readonly StatsObservation[], basis: RankBasis): number[] =>
  obs.map((o) => (basis === 'r' ? o.r : o.net)).filter((x): x is number => x != null);

/** best_share and exp_ex_best over one basis's values (§4.3 step 4). */
function bestOf(values: number[]): { best_share: number | null; exp_ex_best: number | null } {
  if (!values.length) return { best_share: null, exp_ex_best: null };
  const best = Math.max(...values);
  const gains = values.filter((x) => x > 0).reduce((s, x) => s + x, 0);
  const share = gains > 0 && best > 0 ? best / gains : null;
  if (values.length < 2) return { best_share: share, exp_ex_best: null };
  const rest = [...values];
  rest.splice(rest.indexOf(best), 1);
  return { best_share: share, exp_ex_best: rest.reduce((s, x) => s + x, 0) / rest.length };
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/**
 * A score as the ranking compares it: to 12 significant digits. The same results summed in another order can
 * differ in the last bit (0.34 × 21 = 7.14 vs 7.140000000000001); an exact comparison would let that noise
 * decide the order, so two scores equal in exact arithmetic tie here and go by n, then name (§4.3 step 7).
 * A key, not a tolerance, so the sort stays a total order.
 */
export const scoreSortKey = (x: number): number => Number(x.toPrecision(12));

export function rankSetups(input: RankInput): RankingResponse {
  // 1–3. The window: one for every setup, from the first observation at the earliest.
  const end = rankEnd(input.today);
  let earliest: string | null = null;
  for (const s of input.setups) {
    for (const o of input.bySetup.get(s.setup_id) ?? []) {
      const c = o.close_session;
      if (c != null && c <= end && (earliest == null || c < earliest)) earliest = c;
    }
  }
  const window = windowOf(input.window, end, earliest);

  // 4. One row per setup, in input order.
  const inWindow = new Map<number, readonly StatsObservation[]>();
  const rows: RankRow[] = input.setups.map((s) => {
    const from = window.from;
    const obsW = from == null ? [] : (input.bySetup.get(s.setup_id) ?? [])
      .filter((o) => o.close_session != null && o.close_session >= from && o.close_session <= end);
    inWindow.set(s.setup_id, obsW);
    const line = statsLine([...obsW]);
    const se_r = meanSe(basisValuesOf(obsW, 'r')).se;
    const se_usd = meanSe(basisValuesOf(obsW, 'usd')).se;
    const per_month = window.sessions ? (line.n * SESSIONS_PER_MONTH) / window.sessions : null;
    const score_r = line.r_count >= RANK_MIN_N && line.r_count >= RANK_MIN_R_SHARE * line.n && per_month != null && line.expectancy_r != null
      ? line.expectancy_r * per_month : null;
    const score_usd = line.usd_count >= RANK_MIN_N && per_month != null && line.expectancy_usd != null
      ? line.expectancy_usd * per_month : null;
    return {
      setup_id: s.setup_id,
      name: s.name,
      active: s.active,
      timeframe: s.timeframe,
      rank: null,
      reason: null,
      n: line.n,
      r_count: line.r_count,
      usd_count: line.usd_count,
      wins: line.wins,
      losses: line.losses,
      net: line.net,
      expectancy_r: line.expectancy_r,
      expectancy_usd: line.expectancy_usd,
      se_r,
      se_usd,
      per_month,
      score_r,
      score_usd,
      best_share: null,
      exp_ex_best: null,
      first: obsW.length ? obsW[0].close_session : null,
      last: obsW.length ? obsW[obsW.length - 1].close_session : null,
      open: s.open,
      small_sample: line.n < RANK_SMALL_SAMPLE,
      decay: s.decay,
    };
  });

  // 5. Groups.
  const retired: RankRow[] = [];
  const idle: { setup_id: number; name: string }[] = [];
  const candidates: RankRow[] = [];
  for (const row of rows) {
    if (row.active !== 1) {
      if (row.n > 0) retired.push({ ...row, reason: 'retired' });
    } else if (row.n === 0) idle.push({ setup_id: row.setup_id, name: row.name });
    else candidates.push(row);
  }

  // 6. The basis: R when every setup with 5+ trades in the window qualifies on R, else $; or as chosen.
  const rankable = candidates.filter((r) => r.n >= RANK_MIN_N);
  const basisChosen = input.basis != null;
  const basis: RankBasis = input.basis ?? (rankable.length === 0 || rankable.every((r) => r.score_r != null) ? 'r' : 'usd');
  const scoreOf = (r: RankRow) => (basis === 'r' ? r.score_r : r.score_usd);

  // 7. Ranking.
  const ranked = candidates.filter((r) => scoreOf(r) != null)
    .sort((a, b) => scoreSortKey(scoreOf(b)!) - scoreSortKey(scoreOf(a)!) || b.n - a.n || byName(a, b))
    .map((r, i) => ({ ...r, rank: i + 1, reason: null }));
  const few = candidates.filter((r) => scoreOf(r) == null)
    .sort((a, b) => b.n - a.n || byName(a, b))
    .map((r) => ({
      ...r,
      reason: r.n < RANK_MIN_N ? `${r.n} trade${r.n === 1 ? '' : 's'} in the window: 5 needed`
        : basis === 'r' ? `R on ${r.r_count} of ${r.n}: needs R on 5 and on at least half`
        : `a net on ${r.usd_count} of ${r.n}: 5 needed`,
    }));
  retired.sort(byName);
  idle.sort(byName);
  const withBest = (r: RankRow): RankRow => ({ ...r, ...bestOf(basisValuesOf(inWindow.get(r.setup_id) ?? [], basis)) });

  // 8. Why this basis.
  let basisNote: string;
  if (rankable.length === 0) basisNote = 'Nothing to rank yet: a setup needs 5 closed trades in the window.';
  else if (basisChosen && basis === 'r') basisNote = 'Ranked on R, as chosen: a setup needs an R on 5 of its trades in the window and on at least half of them.';
  else if (basisChosen) basisNote = 'Ranked on $, as chosen.';
  else if (basis === 'r') basisNote = 'Ranked on R: every setup with 5+ trades in the window has an R on 5 of them and on at least half.';
  else {
    const m = rankable.length;
    const k = rankable.filter((r) => r.score_r == null).length;
    basisNote = `Ranked on $: ${k} of ${m} setup${m === 1 ? '' : 's'} with 5+ trades in the window ${k === 1 ? 'has' : 'have'} too few trades with an R (ranking on R needs an R on 5 of a setup's trades and on at least half; a trade has an R once it has a stop or a risk $).`;
  }

  // 9. Notes and labels.
  return {
    as_of: input.now.toISOString(),
    window,
    basis,
    basis_chosen: basisChosen,
    basis_note: basisNote,
    ranked: ranked.map(withBest),
    few: few.map(withBest),
    retired: retired.map(withBest),
    idle,
    note: input.setups.some((s) => s.active === 1) ? null : RANK_NO_SETUPS,
    method: RANK_METHOD,
    label: STATS_LABEL,
  };
}
