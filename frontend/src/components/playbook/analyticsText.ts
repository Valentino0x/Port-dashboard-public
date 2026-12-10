/**
 * Words for Playbook → Analytics (Phase 5): the ranking's score, trades per
 * month and expectancy with their ± (two standard errors), the "one trade =
 * N% of the gains" chip (on a winning row only, with what the rest average
 * without it), a score range that includes 0, a date pair the breakdowns
 * would refuse, the window line, and which breakdown bucket an
 * observation sits in and how its row is dated (the drill-down). Pure (no React, no DOM), so
 * tests/playbook-analytics-ui.test.ts checks the wording. A monthly rate from
 * a few sessions is an extrapolation, so under 21 sessions the score reads as
 * the window's total instead. Context, not a test.
 */
import {
  SESSIONS_PER_MONTH,
  type BookObservation, type BreakdownScope, type BreakdownsResponse, type RankBasis, type RankRow, type RankWindow, type RankWindowRange,
} from './analyticsTypes';
import { dowDate, signedR, signedWhole } from './loopText';
import type { StatsObservation } from './statsTypes';

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);

/** A value in the basis' units with its sign: '+$1,960' / '+4.20R'. */
const fmtBasis = (v: number, basis: RankBasis): string => (basis === 'usd' ? signedWhole(v) : signedR(v, 2));
/** A ± width in the basis' units: '$2,743' / '7.00R'. */
const absBasis = (x: number, basis: RankBasis): string =>
  (basis === 'usd' ? `$${Math.round(Math.abs(x)).toLocaleString('en-US')}` : `${Math.abs(x).toFixed(2)}R`);

/**
 * A row's score on the basis, with its ± and in the window's terms:
 * '+$1,960/mo ± $2,743' | '+4.20R/mo' | '+2.50R in 15 sessions ± 5.00R' | '—'.
 * The ± is the score's own (2 × se × trades per month: the frequency is a
 * count, so its error is the mean's times trades per month); none when se is
 * 0 (identical results) or unknown. Under 21 sessions the score is shown as
 * the window's total (score × sessions / 21 = the expectancy × n).
 */
export function scoreText(score: number | null, se: number | null, perMonth: number | null, basis: RankBasis, sessions: number | null): string {
  if (score == null || !Number.isFinite(score)) return '—';
  const band = se != null && se > 0 && perMonth != null ? 2 * se * perMonth : null;
  if (sessions != null && sessions < SESSIONS_PER_MONTH) {
    const k = sessions / SESSIONS_PER_MONTH;
    return `${fmtBasis(score * k, basis)} in ${sessions} ${plural(sessions, 'session', 'sessions')}${band != null ? ` ± ${absBasis(band * k, basis)}` : ''}`;
  }
  return `${fmtBasis(score, basis)}/mo${band != null ? ` ± ${absBasis(band, basis)}` : ''}`;
}

/** '8.4/mo' (one decimal) | '4 in 2 sessions' while the window is under 21 sessions | '—'. */
export function perMonthText(v: number | null, n: number, sessions: number | null): string {
  if (v == null || sessions == null) return '—';
  if (sessions < SESSIONS_PER_MONTH) return `${n} in ${sessions} ${plural(sessions, 'session', 'sessions')}`;
  return `${v.toFixed(1)}/mo`;
}

/**
 * '+0.50R ± 0.89R' | '+$50 ± $89': the mean with two standard errors;
 * without se, or se 0 (identical results): '+0.50R' | '+$50'; mean null: '—'.
 */
export function expText(mean: number | null, se: number | null, basis: RankBasis): string {
  if (mean == null || !Number.isFinite(mean)) return '—';
  const base = basis === 'r' ? signedR(mean) : signedWhole(mean);
  if (se == null || !(se > 0)) return base;
  return basis === 'r' ? `${base} ± ${(2 * se).toFixed(2)}R` : `${base} ± $${Math.round(2 * se).toLocaleString('en-US')}`;
}

/**
 * best_share and exp_ex_best over one basis's values, as the ranking computes them (src/playbook/ranking.ts bestOf):
 * the largest result ÷ the sum of the positive ones (null when none is positive), and the mean with that one left out
 * (null under 2 values). The setup page reads them off the observations it already loads.
 */
export function bestOfValues(values: readonly number[]): { best_share: number | null; exp_ex_best: number | null } {
  if (!values.length) return { best_share: null, exp_ex_best: null };
  const best = Math.max(...values);
  const gains = values.filter((x) => x > 0).reduce((s, x) => s + x, 0);
  const share = gains > 0 && best > 0 ? best / gains : null;
  if (values.length < 2) return { best_share: share, exp_ex_best: null };
  const rest = [...values];
  rest.splice(rest.indexOf(best), 1);
  return { best_share: share, exp_ex_best: rest.reduce((s, x) => s + x, 0) / rest.length };
}

/**
 * The setup page's headline chip: bestShareChip's rule over the setup's own observations, on R once two have an R
 * (the curve's rule), else on the net.
 */
export function setupBestShareChip(
  observations: readonly Pick<StatsObservation, 'r' | 'net'>[],
  s: { r_count: number; expectancy_r: number | null; expectancy_usd: number | null },
): ReturnType<typeof bestShareChip> {
  const basis: RankBasis = s.r_count >= 2 ? 'r' : 'usd';
  const values = observations.map((o) => (basis === 'r' ? o.r : o.net)).filter((x): x is number => x != null && Number.isFinite(x));
  return bestShareChip({ ...bestOfValues(values), expectancy_r: s.expectancy_r, expectancy_usd: s.expectancy_usd }, basis);
}

/** 'one trade = 85% of the gains' when best_share > 0.5 (Math.round of × 100); else null. */
export function bestShareText(bestShare: number | null): string | null {
  if (bestShare == null || !(bestShare > 0.5)) return null;
  return `one trade = ${Math.round(bestShare * 100)}% of the gains`;
}

/**
 * A ranking row's "one trade = N% of the gains" chip, shown only where it warns of something: a row whose expectancy
 * on the basis is positive, with two or more trades valued on it (on a losing row it read as though one trade made the
 * setup; on one trade it is always 100%, and 'small sample' says that already). The chip says on the screen what the
 * other trades average without it (`without`), since that is what turns a ranked row into a loser (`flips`: < 0).
 */
export function bestShareChip(
  r: Pick<RankRow, 'best_share' | 'exp_ex_best' | 'expectancy_r' | 'expectancy_usd'>,
  basis: RankBasis,
): { share: string; without: string; flips: boolean; title: string } | null {
  const share = bestShareText(r.best_share);
  const mean = basis === 'r' ? r.expectancy_r : r.expectancy_usd;
  const ex = r.exp_ex_best;
  if (share == null || mean == null || !(mean > 0) || ex == null || !Number.isFinite(ex)) return null;
  const without = `without it ${basis === 'r' ? signedR(ex) : signedWhole(ex)}/trade`;
  const flips = ex < 0;
  return {
    share,
    without,
    flips,
    title: `The best trade is ${share.slice('one trade = '.length)}: the other trades average ${basis === 'r' ? signedR(ex) : signedWhole(ex)} a trade`
      + (flips ? ', a loss: the setup is ahead on that one trade' : ''),
  };
}

/**
 * 'range includes 0' when a ranked row's score ± its band (2 × se × trades per month) reaches across zero: these
 * trades don't tell its sign apart from none. Null without a band (se 0 or unknown) or when the range stays on one side.
 */
export function spansZeroText(score: number | null, se: number | null, perMonth: number | null): string | null {
  if (score == null || !Number.isFinite(score) || se == null || !(se > 0) || perMonth == null) return null;
  const band = 2 * se * perMonth;
  return score - band <= 0 && score + band >= 0 ? 'range includes 0' : null;
}

/** A breakdowns date pair the server would refuse (from after to), said in the inputs' own words; null when fine. */
export function rangeProblem(from: string, to: string): string | null {
  if (from && to && from > to) return `Closed from (${dowDate(from)}) is after to (${dowDate(to)}): pick a later "to", or clear one`;
  return null;
}

/** 'Last 63 sessions · Mon 11-02 – Fri 11-20 · 15 sessions (from the first trade in reach)'; 'All · …'; '… · no closed trades yet'. */
export function windowText(w: RankWindowRange): string {
  const label = w.key === 'all' ? 'All' : `Last ${w.key} sessions`;
  if (w.sessions == null || w.from == null) return `${label} · no closed trades yet`;
  const first = w.starts_at_first && w.key !== 'all' ? ' (from the first trade in reach)' : '';
  return `${label} · ${dowDate(w.from)} – ${dowDate(w.to)} · ${w.sessions} ${plural(w.sessions, 'session', 'sessions')}${first}`;
}

/**
 * For each ranked row (best first), the rank of the row just above it when
 * their score ranges (± two standard errors × trades per month) overlap, so
 * these numbers don't tell the two apart; else null. A true tie overlaps.
 */
export function overlapAbove(
  rows: readonly Pick<RankRow, 'rank' | 'score_r' | 'score_usd' | 'se_r' | 'se_usd' | 'per_month'>[],
  basis: RankBasis,
): (number | null)[] {
  const band = (r: (typeof rows)[number]): number => {
    const se = basis === 'r' ? r.se_r : r.se_usd;
    return se != null && se > 0 && r.per_month != null ? 2 * se * r.per_month : 0;
  };
  const score = (r: (typeof rows)[number]): number | null => (basis === 'r' ? r.score_r : r.score_usd);
  return rows.map((r, i) => {
    if (i === 0) return null;
    const above = rows[i - 1];
    const a = score(above);
    const s = score(r);
    if (a == null || s == null) return null;
    return a - band(above) <= s + band(r) ? above.rank ?? i : null;
  });
}

export const WINDOW_LABEL: Record<RankWindow, string> = { '63': '3 mo', '126': '6 mo', '252': '1 yr', all: 'all' };
/** The Window control's one title (Choice takes one for the group). */
export const WINDOW_TITLE = '3 mo = the last 63 sessions · 6 mo = 126 · 1 yr = 252 · all = since the first trade';
export const SCOPE_LABEL: Record<BreakdownScope, string> = { reviewed: 'Reviewed trades', setups: 'Trades with a setup' };
export const BASIS_LABEL: Record<RankBasis, string> = { r: 'R', usd: '$' };

export type BreakdownDim = keyof BreakdownsResponse['breakdowns'];

/**
 * A drill-down row's dates. The regime, SPY trend, time-of-entry and weekday
 * buckets go by the ENTRY session, while the list is ordered (and the date
 * range filtered) by the close, so a trade entered Friday and closed Monday
 * reads 'Fri 11-20 → Mon 11-23' and never looks misfiled under Fri. Entered
 * and closed in one session: 'Mon 11-23'. No close date: 'Mon 11-16 → —'. No
 * entry session: the close alone. Neither: '—'. `spans` = the entry shows.
 */
export function obsDatesText(o: Pick<BookObservation, 'session' | 'close_session'>): { text: string; title: string; spans: boolean } {
  const entry = o.session;
  const close = o.close_session;
  if (entry == null && close == null) return { text: '—', title: 'No session date', spans: false };
  if (entry == null) return { text: dowDate(close!), title: "The close session (ET); the entry session isn't known", spans: false };
  if (entry === close) return { text: dowDate(close), title: 'Entered and closed in this session (ET; futures: the Globex session)', spans: false };
  return {
    text: `${dowDate(entry)} → ${close != null ? dowDate(close) : '—'}`,
    title: close != null
      ? 'Entry session → close session (ET; futures: the Globex session). Regime, SPY trend, time of entry and weekday go by the entry; the order and the date range by the close.'
      : 'Entry session (ET; futures: the Globex session) → no close date. Regime, SPY trend, time of entry and weekday go by the entry.',
    spans: true,
  };
}

/** The bucket key the server put an observation in: regime ?? 'none', spy_trend ?? 'unknown', entry_bucket ?? 'unknown', weekday (null: none), grade ?? 'none'. */
export function bucketKeyOf(o: BookObservation, dim: BreakdownDim): string | null {
  switch (dim) {
    case 'regime': return o.regime ?? 'none';
    case 'spy_trend': return o.spy_trend ?? 'unknown';
    case 'entry_bucket': return o.entry_bucket ?? 'unknown';
    case 'weekday': return o.weekday ?? null;
    case 'grade': return o.grade ?? 'none';
    default: return null;
  }
}
