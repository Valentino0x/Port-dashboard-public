/**
 * Playbook Phase 5: the whole Playbook's numbers, as GET
 * /api/playbook/analytics/breakdowns and /api/playbook/analytics/ranking
 * return them. FROZEN by the Phase 5 contract;
 * frontend/src/components/playbook/analyticsTypes.ts mirrors it field for
 * field. Context, not a test: these are the trader's own few trades with no
 * control, grade is shown and never ranked, and the ranking's order can turn
 * on one trade.
 */
import type { DecayState, SetupStatsDetail, StatsLine, StatsObservation } from './stats-types';
import type { ReviewStatus } from './trade-types';
import type { SetupTimeframe } from './types';

// ── Breakdowns across the Playbook ──

export type BreakdownScope = 'reviewed' | 'setups';
export const BREAKDOWN_SCOPES: readonly BreakdownScope[] = ['reviewed', 'setups'];

/** Who each scope counts (shown under the toggle). */
export const SCOPE_TEXT: Record<BreakdownScope, string> = {
  reviewed: "Closed trades you marked reviewed or promoted, with a setup or not, plus unlinked entries' typed numbers.",
  setups: "Closed trades whose review names a setup (dismissed ones too, as the setup stats count them), plus unlinked entries' typed numbers under a setup.",
};

export const BREAKDOWN_EMPTY: Record<BreakdownScope, string> = {
  reviewed: 'No reviewed trades yet: mark trades reviewed in the Inbox and they show here.',
  setups: "No trades under a setup yet: name a setup on a trade's review and it shows here.",
};
export const BREAKDOWN_EMPTY_RANGE = 'Nothing in this scope closed in that range.';

/** A StatsObservation in the whole-Playbook views, where a trade may name no setup. */
export interface BookObservation extends Omit<StatsObservation, 'setup_id'> {
  setup_id: number | null;
  /** rc_setups.name (retired ones too); null without a setup. */
  setup_name: string | null;
  /** The trade's review status; null for an unlinked entry's typed numbers. */
  review_status: ReviewStatus | null;
}

export interface BreakdownsResponse {
  as_of: string;
  scope: BreakdownScope;
  /** SCOPE_TEXT[scope]. */
  scope_text: string;
  /** The close-session range asked for, inclusive; null = open-ended. */
  from: string | null;
  to: string | null;
  stats: StatsLine;
  /** Open trades the scope would count once closed (no range applies: they haven't closed). */
  open: number;
  /** Closed trades in the scope (and range) left out: an exercised option's net is incomplete. */
  excluded: number;
  /** The setup page's five breakdowns over the same observations: every key in its fixed order, empty buckets included. */
  breakdowns: SetupStatsDetail['breakdowns'];
  /** Newest close first. */
  observations: BookObservation[];
  /** BREAKDOWN_EMPTY[scope] (no range) or BREAKDOWN_EMPTY_RANGE (a range) when there is no observation; else null. */
  note: string | null;
  label: string;
}

// ── The ranking (SPEC §3.5 "setups ranked by expectancy × frequency") ──

export type RankWindow = '63' | '126' | '252' | 'all';
export const RANK_WINDOWS: readonly RankWindow[] = ['63', '126', '252', 'all'];
export const RANK_DEFAULT_WINDOW: RankWindow = '126';
export type RankBasis = 'r' | 'usd';
/** Observations in the window with a value in the basis before a setup is ranked. */
export const RANK_MIN_N = 5;
/** On the R basis, the share of the window's trades that must have an R. */
export const RANK_MIN_R_SHARE = 0.5;
/** A month, in sessions, for the trades-per-month figure. */
export const SESSIONS_PER_MONTH = 21;
/** Under this many trades in the window a row says "small sample". */
export const RANK_SMALL_SAMPLE = 30;

export const RANK_METHOD =
  'Score = expectancy × trades per month: the mean result per trade times how many trades a month (21 sessions) the setup had in the window. '
  + "The mean is over the trades that have a value in the basis (an R, or a net) and is applied to all of the setup's trades in the window. "
  + 'Every setup shares one window, so when each trade has a value this orders the setups by what each added over it. '
  + 'A setup is ranked once it has 5 closed trades in the window (on R: an R on 5 of them and on at least half); under 30 is a small sample. '
  + '± is two standard errors: of the mean on the expectancy, and that times trades per month on the score. '
  + "Setups whose score ranges overlap aren't told apart by these numbers, and one trade can carry a setup: a row says so when its largest trade is over half of its gains. "
  + 'While the window is shorter than 21 sessions the score is shown as the total over the window, not a monthly rate. '
  + 'Grades never enter it. Context, not a test.';
export const RANK_NO_SETUPS = "No setups yet: create one under Setups and name it on a trade's review.";

export interface RankRow {
  setup_id: number;
  name: string;
  active: 0 | 1;
  timeframe: SetupTimeframe | null;
  /** 1 = first among the ranked; null in every other group. */
  rank: number | null;
  /** Why it isn't ranked ('3 trades in the window: 5 needed', 'R on 4 of 10: needs R on 5 and on at least half', 'a net on 4 of 6: 5 needed', 'retired'); null when ranked. */
  reason: string | null;
  /** Observations (closed trades and unlinked entries' typed numbers) whose close session is in the window. */
  n: number;
  r_count: number;
  usd_count: number;
  wins: number;
  losses: number;
  /** Σ net over the window's observations with a net. */
  net: number;
  expectancy_r: number | null;
  expectancy_usd: number | null;
  /** Standard error of the mean: the sample standard deviation (n − 1) / √count; null under 2 values. */
  se_r: number | null;
  se_usd: number | null;
  /** n × SESSIONS_PER_MONTH / window.sessions; null when the window has no sessions. */
  per_month: number | null;
  /** expectancy_r × per_month when r_count ≥ RANK_MIN_N and r_count ≥ RANK_MIN_R_SHARE × n; else null. */
  score_r: number | null;
  /** expectancy_usd × per_month when usd_count ≥ RANK_MIN_N; else null. */
  score_usd: number | null;
  /** On the response's basis: the largest single result ÷ the sum of the positive results (1 = one trade is all of the gains); null when no result is positive. */
  best_share: number | null;
  /** On the response's basis: the expectancy with that largest result left out; null under 2 values. */
  exp_ex_best: number | null;
  /** Close sessions of its first and last observation in the window. */
  first: string | null;
  last: string | null;
  /** Lifetime: its open trades (SetupStatsSummary.open). */
  open: number;
  /** n < RANK_SMALL_SAMPLE. */
  small_sample: boolean;
  /** Lifetime (SetupStatsSummary.decay). */
  decay: DecayState;
}

export interface RankWindowRange {
  key: RankWindow;
  /** The later of the window's first session and the first close among every setup's observations; null with no observation at all. */
  from: string | null;
  /** The latest trading day on or before today (ET). */
  to: string;
  /** Trading days from `from` to `to`, both counted; null when `from` is. */
  sessions: number | null;
  /** `from` is the first observation's close, later than the window's own start ('all' always). */
  starts_at_first: boolean;
}

export interface RankingResponse {
  as_of: string;
  window: RankWindowRange;
  basis: RankBasis;
  /** The request named the basis; false when the default rule chose it. */
  basis_chosen: boolean;
  /** Why this basis (the contract's texts, §4.3). */
  basis_note: string;
  /** Active setups with a score on the basis, best first. */
  ranked: RankRow[];
  /** Active setups with trades in the window but too few (or too few with an R) to rank: by n, then name. */
  few: RankRow[];
  /** Retired setups with trades in the window: listed, never ranked; by name. */
  retired: RankRow[];
  /** Active setups with no observation in the window; by name. */
  idle: { setup_id: number; name: string }[];
  /** RANK_NO_SETUPS when there is no active setup; else null. */
  note: string | null;
  method: string;
  label: string;
}
