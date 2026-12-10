/**
 * Playbook Phase 5: the checklist's history. The trader's bias calls as they
 * graded them (GET /api/checklist/bias-history) and the review of a week
 * (GET /api/checklist/weeks/:monday/review), both computed on read from
 * stored rows: nothing here is stored. FROZEN by the Phase 5 contract;
 * frontend/src/components/brief/checklist/reviewTypes.ts mirrors it field
 * for field. Every yes / partly / no is the trader's own answer: nothing
 * grades a bias automatically (SPY's session move sits beside a call as a
 * fact, never as a grade), and a call is scored only when it was in by the
 * cutoff (yours locked, the AI's run). Research and journaling only.
 */
import type { DecayStatus, StatsLine } from '../playbook/stats-types';
import type { ReviewState } from '../playbook/trade-types';
import type { Grade } from '../playbook/types';
import type { Bias, ReviewCall } from './types';

export const ACCURACY_LABEL = 'your own yes / partly / no answers; context, not a test';
/** Under this many scored sessions a line says "small sample". */
export const ACCURACY_SMALL_SAMPLE = 30;
/** A call's weight in the score: partly counts half. */
export const CALL_VALUE: Record<ReviewCall, number> = { yes: 1, partly: 0.5, no: 0 };
/**
 * A call is scored only when it was in by this ET time on its session's date (a weekly's: its week's first
 * session): yours locked (locked_at at or before it), the AI's run (ai_at at or before it). The lock prompt comes at 9:30.
 */
export const CALL_CUTOFF_HHMM = '10:00';
export const CALL_CUTOFF_TEXT =
  "A call is scored only when it was in by 10:00 ET on its session (a weekly's: its week's first session): yours locked, the AI's run. "
  + 'One never locked, locked later or unlocked since, or an AI run after 10:00 ET, could have been made after the market moved: it is counted as late, never scored.';
export const BIAS_HISTORY_EMPTY =
  'No graded sessions yet: answer "Was your bias right?" in a session\'s post-close review (section H) and it shows here.';

/** A recorded call against the cutoff: in_time = in by it; pending = not in yet and the cutoff hasn't passed; late = neither. */
export type CallTiming = 'in_time' | 'pending' | 'late';

// ── Accuracy ──

/** One side's calls (yours or the AI's) over a set of sessions. */
export interface AccuracyLine {
  /** Sessions with this side's bias recorded, in time, and answered: the scored ones. */
  answered: number;
  yes: number;
  partly: number;
  no: number;
  /** (yes + ½ partly) / answered; null when answered = 0. */
  score: number | null;
  /** yes / answered; null when answered = 0. */
  yes_rate: number | null;
  /** Sessions with this side's bias recorded, in time or pending, and no answer yet. */
  open: number;
  /** Answers on sessions without this side's bias recorded: not counted. */
  ignored: number;
  /** Sessions with this side's bias recorded whose call was late, answered or not: counted here, never scored. */
  late: number;
  /** answered < ACCURACY_SMALL_SAMPLE. */
  small_sample: boolean;
}

/** The sessions where both your call and the AI's are scored (both recorded, both in time, both answered). */
export interface HeadToHead {
  sessions: number;
  /** Each side's score over just these sessions; null when sessions = 0. */
  user_score: number | null;
  ai_score: number | null;
  /** By CALL_VALUE: your answer above the AI's, below it, equal. */
  user_better: number;
  ai_better: number;
  same: number;
  /** Of these, sessions where your bias and the AI's were the same. */
  agreed: number;
}

export interface BiasAccuracy {
  user: AccuracyLine;
  ai: AccuracyLine;
  both: HeadToHead;
  /** Each side's line by that side's own bias, every bias present (risk_on, neutral, risk_off). */
  by_bias: { user: Record<Bias, AccuracyLine>; ai: Record<Bias, AccuracyLine> };
}

// ── Bias history ──

export interface BiasDay {
  session_id: number;
  /** The ET trading day. */
  date: string;
  /** When the session was locked; null while it isn't (never locked, or unlocked since). */
  locked_at: string | null;
  user_bias: Bias | null;
  user_conviction: number | null;
  ai_bias: Bias | null;
  ai_conviction: number | null;
  /** When the AI's bias was stored (its last run); null without one. */
  ai_at: string | null;
  /** Each side's call against CALL_CUTOFF_HHMM on `date`: yours by locked_at, the AI's by ai_at; null when that side has no bias. */
  user_timing: CallTiming | null;
  ai_timing: CallTiming | null;
  /** The trader's answers (review_bias_correct, review_ai_correct). */
  bias_correct: ReviewCall | null;
  ai_correct: ReviewCall | null;
  /** Both biases recorded: whether they are the same; else null. */
  agree: boolean | null;
  lesson: string | null;
  /**
   * SPY from idea_bars, in percent, a fact beside the calls, never a grade: the close against the previous
   * session's close (that bar must be prevTradingDay(date)'s), the open against that close (the gap, known
   * before a morning call), and the close against the day's open. Each null without its bars.
   */
  spy_pct: number | null;
  spy_gap_pct: number | null;
  spy_oc_pct: number | null;
  /** From the post-close run's record (review_auto_json, v 1): its rules_followed; null when not recorded, not measured or no limit set. */
  rules_followed: boolean | null;
  /** The same record's trades.net_closed; null when not recorded. */
  net_closed: number | null;
}

export interface WeekCall {
  session_id: number;
  /** The weekly's session_date: the week's Monday. */
  monday: string;
  locked_at: string | null;
  user_bias: Bias | null;
  ai_bias: Bias | null;
  ai_at: string | null;
  /** Against CALL_CUTOFF_HHMM on the week's first session (weekCutoffDay); null when that side has no bias. */
  user_timing: CallTiming | null;
  ai_timing: CallTiming | null;
  bias_correct: ReviewCall | null;
  ai_correct: ReviewCall | null;
  lesson: string | null;
}

export interface BiasHistoryResponse {
  as_of: string;
  /** The range asked for (inclusive); null = open-ended. */
  from: string | null;
  to: string | null;
  /** Every daily session in the range, oldest first. */
  days: BiasDay[];
  /** Every weekly session whose week (Monday to Sunday) overlaps the range, oldest first. */
  weeks: WeekCall[];
  daily: BiasAccuracy;
  weekly: { user: AccuracyLine; ai: AccuracyLine };
  /** BIAS_HISTORY_EMPTY when no session in the range (daily or weekly) has an answer from either side, scored or not; else null. */
  note: string | null;
  label: string;
}

// ── The week's review ──

export type WeekState = 'not_started' | 'in_progress' | 'complete';
/** done: its post-close time (17:20 ET) has passed; today: today before it; ahead: a later day. */
export type WeekDayStatus = 'done' | 'today' | 'ahead';

/** Counts over a set of trades: opened in it (by entry session), closed in it (by close session). */
export interface WeekCounts {
  opened: number;
  closed: number;
  /**
   * Σ net of the closed trades, the 'exercised' ones left out (their net is incomplete). Each trade counts whole, on the
   * session it went flat, so a trade carried in brings the sales it made before the set; `realized` books each sale on its own session.
   */
  net: number;
  exercised_left_out: number;
  /** Among the closed trades counted in net: net > 0 / net < 0. */
  wins: number;
  losses: number;
  /** Σ R over the counted closed trades that have one; null when none does. */
  r_sum: number | null;
  r_count: number;
  /**
   * Added after the Phase 5 review (optional, additive): the P&L realized by the sales whose closing fill's session is in
   * the set (FIFO lots, fees in), over every trade whether or not it went flat there, the 'exercised' ones left out as in
   * `net`. It differs from `net` when a trade closed in pieces across the set's edge. Absent when the reader gave no lots;
   * null when a trade's lots couldn't be read (they didn't add up to its net: a sync raced the read).
   */
  realized?: number | null;
}

export interface WeekTradeLine {
  key: string;
  display: string;
  account_tag: string;
  close_session: string | null;
  net: number;
  r: number | null;
  setup_name: string | null;
  grade: Grade | null;
  review_state: ReviewState;
}

export interface WeekDayRules {
  /** The post-close run wrote section H for the day (review_auto_json, v 1). */
  recorded: boolean;
  /** That record's as_of; null when not recorded. */
  as_of: string | null;
  /** Each rule's `followed` from the record: null when its limit wasn't set or it wasn't measured (the *_set flags tell which). */
  max_loss: boolean | null;
  giveback: boolean | null;
  max_trades: boolean | null;
  /** The record had the rule's limit set (max_loss.cap / giveback.pct / max_trades.max != null); false when not recorded. */
  max_loss_set: boolean;
  giveback_set: boolean;
  max_trades_set: boolean;
  rules_followed: boolean | null;
}

export interface WeekDay extends WeekCounts {
  date: string;
  status: WeekDayStatus;
  /** The day's daily checklist; null when there is none. */
  session_id: number | null;
  user_bias: Bias | null;
  ai_bias: Bias | null;
  /** The daily's calls against the cutoff (as BiasDay); null without a daily or without that side's bias. */
  user_timing: CallTiming | null;
  ai_timing: CallTiming | null;
  bias_correct: ReviewCall | null;
  ai_correct: ReviewCall | null;
  lesson: string | null;
  rules: WeekDayRules;
}

export interface RuleTally {
  /** Recorded days with this rule's limit set and its followed true / false / null (not measured)… */
  followed: number;
  broken: number;
  not_measured: number;
  /** …and recorded days with no limit set for it. The four add up to days_recorded. */
  no_limit: number;
}

export interface WeekSetupPoint {
  n: number;
  r_count: number;
  expectancy_r: number | null;
  expectancy_usd: number | null;
  decay: DecayStatus;
}

export interface WeekSetupLine {
  setup_id: number;
  name: string;
  active: 0 | 1;
  /** Its observations whose close session is one of the week's sessions. */
  week: StatsLine;
  /** Its observations closed before the week's Monday / on or before the week's last session (dated ones only). */
  before: WeekSetupPoint;
  after: WeekSetupPoint;
  decay_changed: boolean;
}

export interface WeekReview {
  /** The week's Monday. */
  monday: string;
  /** Its NYSE trading days, Monday to Friday (a holiday left out). */
  sessions: string[];
  last_session: string;
  state: WeekState;
  /** The latest of its sessions on or before today (ET); null when none is. */
  through: string | null;
  as_of: string;
  trades: WeekCounts & {
    /** Closed in the week, by review_state: reviewed or promoted / inbox or history / dismissed. */
    reviewed: number;
    unreviewed: number;
    dismissed: number;
    /** Of the trades opened in the week's sessions, those still open now (a position carried in from before the week is not counted). */
    open_now: number;
  };
  /** Up to 3 counted closed trades with net > 0, best first (ties: earlier close, then key). */
  top: WeekTradeLine[];
  /** Up to 3 with net < 0, worst first (same ties). */
  bottom: WeekTradeLine[];
  days: WeekDay[];
  rules: {
    days_recorded: number;
    /** Recorded days whose rules_followed is true / false. */
    days_followed: number;
    days_broken: number;
    /** Recorded days whose rules_followed is null: with at least one limit set (not measured) / with no limit set at all. The four add up to days_recorded. */
    days_unmeasured: number;
    days_no_limits: number;
    max_loss: RuleTally;
    giveback: RuleTally;
    max_trades: RuleTally;
  };
  /** The week's daily calls: yours and the AI's (scored only in time, as the bias history). */
  bias: { user: AccuracyLine; ai: AccuracyLine };
  /** The week's own weekly checklist (its call, plan and lesson of the week); null when there is none. */
  weekly: {
    session_id: number;
    user_bias: Bias | null;
    ai_bias: Bias | null;
    /** Against CALL_CUTOFF_HHMM on the week's first session; null when that side has no bias. */
    user_timing: CallTiming | null;
    ai_timing: CallTiming | null;
    bias_correct: ReviewCall | null;
    ai_correct: ReviewCall | null;
    lesson: string | null;
    game_plan: string | null;
  } | null;
  /** The daily lessons, by date. */
  lessons: { date: string; lesson: string }[];
  /** Every setup with an observation closed in the week, by name. */
  setups: WeekSetupLine[];
  /**
   * Per-day notes by date, then the week's state, then a missing weekly (the contract's texts, §4.6); then, when a trade
   * closed in pieces across the week's edge, what the week's sales realized against `trades.net` and the trades that make
   * the difference (added after the Phase 5 review).
   */
  notes: string[];
  label: string;
}

export const WEEK_LABEL = 'from your fills and your own answers; context, not a test';
