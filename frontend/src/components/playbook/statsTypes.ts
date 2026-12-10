/**
 * Playbook Phase 4 wire types: setup statistics and decay (GET
 * /api/playbook/stats[/:setupId]) and the entry's AI assist with its similar
 * past entries (POST /api/playbook/entries/:uid/assist, GET …/similar).
 * Mirrors src/playbook/stats-types.ts and src/playbook/assist-types.ts field
 * for field, so a rename there shows up here as a type error. Context, not a
 * test: no number here is a backtest or a signal, and grade is shown, never
 * ranked. The assist drafts Trade Management only; nothing it returns is
 * stored on the entry.
 */
import type { Regime } from '../brief/checklist/types';
import type { Grade } from './types';

// ── src/playbook/stats-types.ts ──

export const STATS_LABEL = 'context, not a test';

export type ObservationSource = 'trade' | 'manual';
export type SpyTrend = 'above' | 'below';
/** trip-context's ET entry buckets (sessionOf, src/db/trip-context.ts:123). */
export type EntryBucket = 'pre' | 'open' | 'morning' | 'midday' | 'afternoon' | 'close' | 'after';
export type Weekday = 'Mon' | 'Tue' | 'Wed' | 'Thu' | 'Fri';

/** One closed trade, or an unlinked entry's manual numbers (C5), counted for a setup. */
export interface StatsObservation {
  /** The trade key, or 'entry:<uid>'. */
  id: string;
  source: ObservationSource;
  setup_id: number;
  ticker: string | null;
  display: string | null;
  direction: 'long' | 'short' | null;
  timeframe: 'intraday' | 'swing' | null;
  /** The entry session (ET date; futures: Globex session); a manual entry's session_date (else manual_opened_on). */
  session: string | null;
  /** The close session (the sort key); a manual entry's manual_closed_on, else its session_date. */
  close_session: string | null;
  /** Realized net, fees in; null for a manual entry without a net. */
  net: number | null;
  r: number | null;
  hold_minutes: number | null;
  grade: Grade | null;
  regime: Regime | null;
  /** SPY's close vs its 50-day SMA at the last close before the entry session. */
  spy_trend: SpyTrend | null;
  entry_bucket: EntryBucket | null;
  weekday: Weekday | null;
  /** The linked Playbook entry (trades), or the entry itself (manual). */
  entry_uid: string | null;
}

export interface StatsLine {
  /** Every observation. */
  n: number;
  /** By net when it has one, else by R's sign. Breakeven counts in n only. */
  wins: number;
  losses: number;
  /** wins / n; null when n = 0. */
  win_rate: number | null;
  /** Observations with a net. */
  usd_count: number;
  net: number;
  /** Mean net over usd_count: the $ expectancy. */
  expectancy_usd: number | null;
  avg_win_usd: number | null;
  avg_loss_usd: number | null;
  /** Gross wins / |gross losses|; null without a loss. */
  profit_factor: number | null;
  /** Observations with an R. */
  r_count: number;
  /** Mean R over r_count (= win share × avg win R + loss share × avg loss R over those): the expectancy in R, which is the spec's "avg R". */
  expectancy_r: number | null;
  avg_win_r: number | null;
  avg_loss_r: number | null;
  /** Mean hold over the observations that have one. */
  avg_hold_minutes: number | null;
  /** How many of n are unlinked entries' manual numbers (C5). */
  manual: number;
}

export type DecayStatus = 'insufficient' | 'ok' | 'decay';

export interface DecayState {
  status: DecayStatus;
  /** 'r' when ≥ 20 observations have R; else 'usd' when ≥ 20 have a net; null when neither ('insufficient'). */
  basis: 'r' | 'usd' | null;
  /** Observations in the basis. */
  count: number;
  /** Mean of every value in the basis. */
  lifetime: number | null;
  /** Mean of the latest 20 in the basis (close order); null below 20. */
  rolling20: number | null;
  /** count < 30: shown as "small sample", never hidden (C7). */
  small_sample: boolean;
  /** Why flagged ('rolling-20 -0.31R is below 0', 'rolling-20 +0.20R is under half of lifetime +0.62R'); null when not flagged. */
  reason: string | null;
  label: string;
}

export interface SparkPoint {
  /** The observation's close_session. */
  t: string;
  cum_usd: number;
  /** Cumulative R over the observations with R so far; null before the first. */
  cum_r: number | null;
}

export interface SetupStatsSummary {
  setup_id: number;
  name: string;
  active: 0 | 1;
  timeframe: 'intraday' | 'swing' | 'both' | null;
  jack_screen: string | null;
  stats: StatsLine;
  /** Trades whose review names it that are still open (not counted). */
  open: number;
  /** Closed trades left out because their net is incomplete (flag 'exercised'). */
  excluded: number;
  decay: DecayState;
  /** The latest 60 points, oldest first. */
  spark: SparkPoint[];
}

export interface StatsBucket {
  key: string;
  label: string;
  stats: StatsLine;
}

export interface SetupStatsDetail extends SetupStatsSummary {
  /** Every key in a fixed order, empty buckets included (n 0). */
  breakdowns: {
    /** uptrend, downtrend, range, volatile, none. */
    regime: StatsBucket[];
    /** above, below, unknown. */
    spy_trend: StatsBucket[];
    /** pre, open, morning, midday, afternoon, close, after, unknown. */
    entry_bucket: StatsBucket[];
    /** Mon … Fri. */
    weekday: StatsBucket[];
    /** A, B, C, none: shown, never ranked. */
    grade: StatsBucket[];
  };
  /** Every point, oldest first, with the rolling-20 mean of the decay basis there (null before 20). */
  curve: (SparkPoint & { rolling20: number | null })[];
  /** Newest first. */
  observations: StatsObservation[];
}

export interface StatsOverview {
  as_of: string;
  /** Active setups by name, then retired ones that have observations. */
  setups: SetupStatsSummary[];
  /** 'No setups yet: stats appear once a reviewed trade names one.' when there are none; else null. */
  note: string | null;
  label: string;
}

// ── src/playbook/assist-types.ts ──

export interface SimilarEntry {
  uid: string;
  title: string;
  session_date: string | null;
  symbol: string | null;
  setup_name: string | null;
  grade: Grade | null;
  net_pnl: number | null;
  r: number | null;
  score: number;
  /** What matched: 'same setup', 'same ticker', 'tag "respected stop"', 'same timeframe', 'same direction', 'same regime'. */
  why: string[];
}

export interface AssistOutcome {
  /** A draft came back. Nothing is stored on the entry either way: the trader inserts it. */
  drafted: boolean;
  /** Why not: 'No ANTHROPIC_API_KEY: nothing was sent.', a cap, a refusal, a failure; null when drafted. */
  reason: string | null;
  model: string | null;
  cost_usd: number | null;
}

export interface AssistResponse {
  /** Trade Management only, markdown; null when not drafted. */
  draft: { trade_management: string } | null;
  similar: SimilarEntry[];
  outcome: AssistOutcome;
}
