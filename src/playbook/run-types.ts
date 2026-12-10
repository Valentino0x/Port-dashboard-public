/**
 * Playbook Phase 4: the nightly job's shapes (src/playbook/nightly.ts). GET
 * /api/playbook/runs returns them, playbook_runs.summary_json stores them per
 * step, and checklist_sessions.review_auto_json stores PostCloseAuto (section
 * H's automatic part). FROZEN by the Phase 4 contract;
 * frontend/src/components/playbook/runTypes.ts mirrors it field for field.
 * Journaling and research only: nothing here places, changes or cancels an order.
 */
import type { CatalystKind, SipDirection } from '../checklist/types';
import type { TradeOpened } from '../discipline/day-types';
import type { CaptureResult } from './chart-types';

export type RunJob = 'post-close' | 'evening';
export type RunTrigger = 'cron' | 'catch-up' | 'pipeline' | 'manual';
export type RunStepName = 'sync' | 'bars' | 'inbox' | 'stats' | 'post-close' | 'summary' | 'candidates';
export type RunStepStatus = 'running' | 'ok' | 'failed' | 'skipped';
/** A run as a whole: 'running' while a step runs; 'failed' when every step that ran failed; 'partial' when some did; else 'ok' (skipped steps count as ok). */
export type RunStatus = 'running' | 'ok' | 'partial' | 'failed';

/** Each job's steps, in the order they run. */
export const JOB_STEPS: Record<RunJob, readonly RunStepName[]> = {
  'post-close': ['sync', 'bars', 'inbox', 'stats', 'post-close', 'summary'],
  evening: ['bars', 'post-close', 'candidates'],
};

// ── Step summaries (playbook_runs.summary_json) ──

export interface SyncStepSummary {
  /** syncClosedTradesShared()'s answer: closed_trades rows after the sync. */
  closed_trades: number;
  fills_before: number;
  fills_after: number;
  /** Stored fills of the run's session, by broker: stocks and options by ET date, futures by Globex session (D12: a Monday 18:40 fill is Tuesday's). Recounted for this session when the sync is reused. */
  session_fills: { tradestation: number; schwab: number };
  /** The newest stored fill time per broker (UTC ISO); null when none. Read at this run. */
  last_fill_at: { tradestation: string | null; schwab: string | null };
  ts_authed: boolean;
  /** Schwab's refresh token is still live (isConnectionHealthy), not merely present. */
  schwab_authed: boolean;
  /** True when this run used the sync of an earlier session's run in the same catch-up pass (one sync per pass): closed_trades and fills_before/after are that sync's. */
  reused: boolean;
  /** e.g. 'Schwab not connected: fills since its newest stored one (Fri 11-20 3:58 PM ET) may be missing'. Non-empty → the alert says the fills may be incomplete. */
  warnings: string[];
}

export interface BarsStepSummary extends CaptureResult {
  /** 1-minute sessions left for later because they hadn't settled (equities settle 20:05 ET): the 20:10 chart capture stores them. */
  deferred: number;
  /** How long the step waited for a chart capture already running. */
  waited_ms: number;
}

/** C8: a trade still open at the post-close run, marked at the dashboard snapshot's price. */
export interface MtmNote {
  trade_key: string;
  display: string;
  account_tag: string;
  ticker: string;
  direction: 'long' | 'short';
  timeframe: 'intraday' | 'swing';
  opened_session: string;
  /** Trading sessions from the entry session to the run's, both counted. */
  sessions_held: number;
  open_qty: number | null;
  avg_entry: number | null;
  /** Single-leg trades: the mark; null for multi-leg or when unmarked. */
  mark_price: number | null;
  /** TradeSummary.mark.unrealized; null when unmarked. */
  unrealized: number | null;
  /** The provisional R on the mark (TradeSummary.r when r_provisional); null without a risk. */
  r: number | null;
  marked_at: string | null;
  /** unrealized less this trade's note in the latest earlier post-close run that marked it; null for the first. */
  change: number | null;
  /** Why unmarked, or a caveat ('marked 07:04 ET, after the session'); null otherwise. */
  note: string | null;
}

export interface InboxStepSummary {
  session: string;
  /** Trades opened or closed in the session, each once. */
  trades: number;
  opened: number;
  closed: number;
  /** Closed in the session and still in the inbox (review_state 'inbox'). */
  need_review: number;
  /** The whole inbox: getInbox().counts.inbox. */
  inbox_total: number;
  /** Σ net of the trades closed in the session, the 'exercised' ones left out (their net is incomplete). */
  net: number;
  exercised_left_out: number;
  /** Σ R over the trades closed in the session that have one; null when none does. */
  r_sum: number | null;
  r_count: number;
  /** Trades opened in or before the session and still open at the run (never a later session's: an evening futures entry, a next-morning buy). For a run that isn't the latest session's, read it as "open now". */
  open: number;
  /** Σ unrealized over the marked open trades; null when none is marked. */
  open_unrealized: number | null;
  /** Every `open` trade (at most 50, largest |unrealized| first, unmarked last). Empty for a caught-up session that isn't the latest. */
  open_marks: MtmNote[];
  /** Unpaired closes in the session (getInbox().unpaired). */
  unpaired: number;
  orphan_reviews: number;
  note: string | null;
}

export interface DecayFlag {
  setup_id: number;
  name: string;
  /** DecayState.reason. */
  reason: string;
  /** DecayState.small_sample: fewer than 30 observations in the basis. */
  small_sample: boolean;
  /** DecayState.basis ('usd': fewer than 20 observations have R). */
  basis: 'r' | 'usd';
  /** Not flagged in the previous post-close run's stats step. */
  new: boolean;
}

export interface StatsStepSummary {
  /** Active setups. */
  setups: number;
  /** Setups with at least one counted observation. */
  with_observations: number;
  decay: DecayFlag[];
  note: string | null;
}

/** Section H's automatic part: checklist_sessions.review_auto_json and SessionView.review.auto. */
export interface PostCloseAuto {
  v: 1;
  session: string;
  /** When it was computed (UTC ISO, the run's clock): the 17:20 run, refreshed by the evening run. The checks themselves are always as of `session` (sessionAsOf). */
  as_of: string;
  /**
   * open_now: open at the session's close — opened in or before it and still open at the run, or closed after
   * it (a run for a past session). closed_since: how many of open_now closed after the session (usually 0 on
   * the session's own run; absent on rows stored before 2026-11-23's fix); their part of the day is not known
   * unless the session's own run marked them.
   */
  trades: { opened: number; closed: number; open_now: number; closed_since?: number; net_closed: number; exercised_left_out: number };
  /** Did the A-list produce the day's P&L: the session's trades split by the Stocks in Play A-list (by underlying; futures by family). */
  a_list: {
    /** The session's active A-list tickers, as typed. */
    names: string[];
    /** Realized: the session's closed trades, the 'exercised' ones left out. */
    a_list_net: number;
    others_net: number;
    a_list_trades: number;
    other_trades: number;
    /** a_list_net / (a_list_net + others_net) × 100 when that total is > 0 and a_list_net ≥ 0; else null (read the two numbers). */
    share_pct: number | null;
    /**
     * The open trades' part of the day, from the run's marks (MtmNote): a trade opened in the session counts its
     * unrealized; one opened earlier, its change since the previous post-close run's mark. A trade with neither
     * (unmarked, or no earlier note) counts in `unknown` only. null when the run had no marks (a caught-up session
     * that isn't the latest, or marks unavailable). Approximate: an open trade's partial exits in the session aren't in it.
     */
    open: { a_list_net: number; others_net: number; a_list_trades: number; other_trades: number; unknown: number } | null;
    /** share_pct's rule over realized + open; null when `open` is null. */
    share_with_open_pct: number | null;
    /** Each underlying closed in the session or open at the run, A-list first, then by |net + (open ?? 0)|. `open` null when not known; `open_trades` counts its open trades. */
    by_name: { ticker: string; a_list: boolean; net: number; trades: number; open: number | null; open_trades: number }[];
    /** 'no daily checklist for 2026-11-23', 'no A-list names on the checklist'; null otherwise. */
    note: string | null;
  };
  /** The daily stop (dailyLossCap): followed = nothing opened after it hit. */
  max_loss: {
    cap: number | null;
    hit_at: string | null;
    /** The daily stop's last confirmed reading (discipline_day_peak.day_pnl, or .last on a day recorded before 2026-11-27) and its time. */
    day_pnl: number | null;
    day_pnl_at: string | null;
    /** What day_pnl measured: 'realized' (from 2026-12-04) or 'nav' (NAV-delta day P&L, before); absent on runs before 2026-12-04 (= nav). */
    day_basis?: 'realized' | 'nav' | null;
    /** The monitor recorded a reading for the session (discipline_day_peak has its row), or the stop or the giveback fired. */
    measured: boolean;
    entries_after: TradeOpened[];
    /** cap set and measured: entries_after is empty; else null ("not measured" when cap is set). */
    followed: boolean | null;
  };
  /** The giveback rule: followed = nothing opened after it fired. peak / last are realized P&L (closed trades) since 2026-11-27. */
  giveback: {
    pct: number | null;
    min_peak: number;
    peak: number | null;
    peak_at: string | null;
    last: number | null;
    given_back_pct: number | null;
    armed: boolean;
    hit_at: string | null;
    /** The monitor recorded a reading for the session (discipline_day_peak has its row) or the giveback fired; the daily stop's alert alone doesn't count. */
    measured: boolean;
    entries_after: TradeOpened[];
    /** pct set and measured: entries_after is empty; else null. */
    followed: boolean | null;
  };
  /** Max trades per day (discipline's count: flat-to-open entries, a spread's legs once). */
  max_trades: {
    max: number | null;
    count: number;
    /** When the max-trades alert fired, else null. */
    alert_at: string | null;
    trades: TradeOpened[];
    /** max set: count ≤ max; else null. */
    followed: boolean | null;
  };
  /** false when any `followed` is false; true when every non-null `followed` is true and at least one is non-null; else null. */
  rules_followed: boolean | null;
  notes: string[];
}

export interface PostCloseStepSummary {
  /** Written to the session's daily checklist; false when there is no daily session. */
  written: boolean;
  checklist_session_id: number | null;
  auto: PostCloseAuto;
}

export interface SummaryStepSummary {
  sent: boolean;
  dedupe_key: string;
  alert_id: number | null;
  title: string;
  body: string;
  /** true: handed to the phone relay (the webhook is set, it lists playbook-nightly, and the run relays; delivery itself is at /api/alerts/relay); false: in-app only; null when not sent. */
  relay: boolean | null;
  /** Why in-app only: 'caught up: not the latest session', 'quiet hours (11 PM–7 AM ET)', 'no ALERT_WEBHOOK_URL', 'playbook-nightly is not in ALERT_WEBHOOK_KINDS'; null otherwise. */
  relay_note: string | null;
  /** Why nothing was sent: 'manual run', 'already sent'; null when sent. */
  reason: string | null;
}

export type CandidateOrigin = 'setup_screen' | 'daily_five' | 'idea' | 'earnings' | 'flow';
export const CANDIDATE_ORIGINS: readonly CandidateOrigin[] = ['setup_screen', 'daily_five', 'idea', 'earnings', 'flow'];

/** One name for tomorrow's Stocks in Play (C16). */
export interface Candidate {
  ticker: string;
  /** The first origin that named it; `origins` lists every one, in priority order. */
  origin: CandidateOrigin;
  origins: CandidateOrigin[];
  /** Display text; later origins are appended with '; '. */
  reason: string;
  direction: SipDirection | null;
  catalyst: string | null;
  catalyst_kind: CatalystKind | null;
  entry_plan: string | null;
  stop: number | null;
  targets: number[];
  /** A setup-screen candidate's setup (rc_setups.id); null otherwise. */
  setup_id: number | null;
}

export interface CandidateList {
  /** The session they are for (the next trading day after data_session). */
  for_date: string;
  /** The session whose close they read. */
  data_session: string;
  computed_at: string;
  candidates: Candidate[];
  /** Candidates by their first origin. */
  counts: Record<CandidateOrigin, number>;
  /** 'no setup links a JACK screen yet', 'no Daily Five for 2026-11-23', 'flow since 16:00 ET: none'. */
  notes: string[];
}

export type StepSummary =
  | SyncStepSummary | BarsStepSummary | InboxStepSummary | StatsStepSummary
  | PostCloseStepSummary | SummaryStepSummary | CandidateList;

// ── The API ──

export interface RunStep {
  step: RunStepName;
  status: RunStepStatus;
  started_at: string;
  finished_at: string | null;
  ms: number | null;
  /** The step's summary (by step name above); null when it failed before having one. */
  summary: StepSummary | null;
  error: string | null;
}

export interface NightlyRun {
  run_uid: string;
  job: RunJob;
  run_date: string;
  trigger: RunTrigger;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
  /** In JOB_STEPS order; a step not reached yet is absent. */
  steps: RunStep[];
}

export interface NightlyStatus {
  started: boolean;
  /** e.g. '20 17 * * 1-5 post-close (trading days)'. */
  schedule: string[];
  running: { run_uid: string; job: RunJob; run_date: string; step: RunStepName | null } | null;
  /** UTC ISO of the next scheduled post-close run (17:20 ET on the next trading day, today's when it is still ahead). */
  next_post_close: string;
  /** The newest session both scanned and piped (the evening run's input), or null. */
  ready_session: string | null;
  /** Sessions whose post-close run the catch-up would make now, oldest first. */
  due: string[];
  /** max(playbookInboxFrom, 2026-11-23): no automatic run (cron, catch-up, pipeline) is made for an earlier session; a manual one may be. */
  floor: string;
}

export interface NightlyRunsResponse {
  status: NightlyStatus;
  /** Newest first. */
  runs: NightlyRun[];
}

export interface TradeMarksResponse {
  trade_key: string;
  /** One per session (the latest run's note for that session), oldest first. */
  marks: (MtmNote & { session: string })[];
}

/** Sent after every step (`broadcastMessage({ ...msg })`): clients reload the runs. */
export interface NightlyWsMessage {
  type: 'playbook';
  kind: 'nightly';
  run_uid: string;
  job: RunJob;
  run_date: string;
  step: RunStepName;
  status: RunStepStatus;
}
