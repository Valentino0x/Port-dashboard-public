/**
 * Morning Orientation Checklist (Playbook Phase 3): what the API returns and
 * the readers the sessions call. FROZEN by the Phase 3 contract, extended by
 * Phase 4: frontend/src/components/brief/checklist/types.ts mirrors
 * everything above "Readers" field for field. Research and journaling only:
 * nothing in the checklist places, changes or cancels an order.
 */
import type { DisciplineDayState } from '../discipline/day-types';
import type { PostCloseAuto } from '../playbook/run-types';

export type ChecklistKind = 'daily' | 'weekly';
export type ChecklistSection = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H';
export type ItemType = 'auto' | 'manual' | 'hybrid';
/** What the trader enters on an item: nothing (look and mark it), text, one of `options`, or a number. */
export type InputKind = 'none' | 'text' | 'choice' | 'number';
export type Bias = 'risk_on' | 'neutral' | 'risk_off';
export type Regime = 'uptrend' | 'downtrend' | 'range' | 'volatile';
export type ReviewCall = 'yes' | 'partly' | 'no';
export type SipStatus = 'suggested' | 'active' | 'dismissed';
export type SipDirection = 'long' | 'short' | 'either';
export type SipSource = 'user' | 'daily_five' | 'idea' | 'earnings' | 'flow' | 'gap' | 'watchlist' | 'candidate' | 'setup_screen';
export type CatalystKind = 'earnings' | 'news' | 'upgrade' | 'sector' | 'volume' | 'flow' | 'technical' | 'other';
export type SessionCreatedBy = 'cron' | 'catch-up' | 'manual';

export const SECTIONS: readonly ChecklistSection[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
export const SECTION_TITLES: Record<ChecklistSection, string> = {
  A: 'Big Picture', B: 'Calendar and catalysts', C: 'Themes', D: 'Stocks in Play',
  E: 'Portfolio', F: 'Risk for the day', G: 'Bias and focus', H: 'Post-close review',
};
/** In key order: 1 = risk on, 2 = neutral, 3 = risk off. */
export const BIASES: readonly Bias[] = ['risk_on', 'neutral', 'risk_off'];
export const REGIMES: readonly Regime[] = ['uptrend', 'downtrend', 'range', 'volatile'];
export const REVIEW_CALLS: readonly ReviewCall[] = ['yes', 'partly', 'no'];
export const SIP_SOURCES: readonly SipSource[] = ['user', 'daily_five', 'idea', 'earnings', 'flow', 'gap', 'watchlist', 'candidate', 'setup_screen'];
export const CATALYST_KINDS: readonly CatalystKind[] = ['earnings', 'news', 'upgrade', 'sector', 'volume', 'flow', 'technical', 'other'];
/** The item whose answer is a session's regime (amendment C9). Its key, input kind and options are fixed. */
export const REGIME_ITEM_KEY = 'regime';

// ── Auto readings ──

export interface AutoLine {
  label: string;
  value: string;
  tone?: 'up' | 'down' | 'warn' | 'muted';
}

/** One source's reading, stored in checklist_responses.auto_value_json. */
export interface AutoValue {
  /** UTC ISO: the data's own time where the source has one (a quote's time, a settled close), else when it was read. */
  asOf: string;
  /** What the numbers describe, shown beside them: 'settled 2026-11-20 close', 'live 09:24 ET', 'since the 11-20 settle'. */
  basis: string;
  /** Ready to show, in order. */
  lines: AutoLine[];
  /** The source's numbers (contract §5.2), for the AI prompt and later phases. */
  data: Record<string, unknown>;
  /** Labelled gaps and caveats ('no bar for $SPX.X on 11-20', 'tracked universe, not the S&P 500'). */
  notes: string[];
  /** The newest data is older than this source should have by now (contract §5.2, per source). */
  stale: boolean;
}

/** A source that couldn't be read. Never a number. */
export interface AutoError {
  asOf: string;
  error: string;
}

export type AutoReading = AutoValue | AutoError;
export const isAutoError = (r: AutoReading | null | undefined): r is AutoError => !!r && 'error' in r;

// ── Templates ──

export interface SourceInfo {
  key: string;
  label: string;
  /** Where an item using it usually sits (the editor groups by it; not enforced). */
  sections: ChecklistSection[];
  /** The template kinds it reads for; an item of another kind can't use it. */
  kinds: ChecklistKind[];
  description: string;
}

export interface TemplateItem {
  item_key: string;
  section: ChecklistSection;
  label: string;
  help: string | null;
  item_type: ItemType;
  /** A SOURCE_INFO key, set exactly when item_type is auto or hybrid. */
  source_key: string | null;
  input_kind: InputKind;
  /** A 'choice' item's choices; null otherwise. */
  options: string[] | null;
  sort_order: number;
  enabled: boolean;
  origin: 'seed' | 'user';
  /** A session holds an answer, a note or a check mark for it (an empty row isn't one): it can be disabled, not deleted, and its type, input and source stay. */
  used: boolean;
  updated_at: string;
}

export interface TemplateView {
  kind: ChecklistKind;
  /** Counts saved edits; 1 = as seeded. */
  version: number;
  /** Every item, disabled ones included, by section then sort_order. */
  items: TemplateItem[];
  /** The sources an auto or hybrid item of this kind can use. */
  sources: SourceInfo[];
}

/** One item of a PUT /api/checklist/templates/:kind body, in the order wanted (sort_order is assigned from it within each section). */
export interface TemplateItemInput {
  /** An existing item's key; omitted for a new item (the server assigns one). */
  item_key?: string;
  section: ChecklistSection;
  label: string;
  help?: string | null;
  item_type: ItemType;
  source_key?: string | null;
  input_kind: InputKind;
  options?: string[] | null;
  enabled: boolean;
}

// ── Sessions ──

export interface ItemView {
  item_key: string;
  section: ChecklistSection;
  label: string;
  help: string | null;
  item_type: ItemType;
  source_key: string | null;
  input_kind: InputKind;
  options: string[] | null;
  sort_order: number;
  /** Disabled in the template since (the row is kept, with what was entered). */
  enabled: boolean;
  /** The last reading; null for a manual item, or before the first read. */
  auto: AutoReading | null;
  auto_at: string | null;
  user_value: string | null;
  note: string | null;
  /** Marked (Tab/Enter) at this time; null = not marked. */
  checked_at: string | null;
  /** The trader's last edit of this row; null = never touched. */
  updated_at: string | null;
}

/** Prior session high / low / close; pre-market high / low (stocks 4:00–9:30 ET; futures the overnight session from 6 PM ET). */
export interface SipLevels {
  pdh: number | null;
  pdl: number | null;
  pdc: number | null;
  pmh: number | null;
  pml: number | null;
}

export interface SipLevelsAuto extends SipLevels {
  basis: string;
  asOf: string;
  notes: string[];
}

export interface SipRow {
  uid: string;
  session_id: number;
  ticker: string;
  status: SipStatus;
  /** The first source; `sources` lists every one that suggested it, with why. */
  source: SipSource;
  sources: { source: SipSource; reason: string }[];
  direction: SipDirection | null;
  catalyst: string | null;
  catalyst_kind: CatalystKind | null;
  // Auto columns: a read writes them, the trader never does.
  last: number | null;
  gap_pct: number | null;
  rvol: number | null;
  /** How gap and RVOL were read, e.g. 'gap: pre-market last 08:12 ET vs the 11-20 close · RVOL: prior session'. */
  auto_note: string | null;
  auto_at: string | null;
  levels_auto: SipLevelsAuto | null;
  // The trader's columns. Accepting a suggestion keeps the plan it came with.
  /** The trader's levels; null = use levels_auto. */
  levels: SipLevels | null;
  playbook_entry_uid: string | null;
  playbook_entry_title: string | null;
  setup_id: number | null;
  setup_name: string | null;
  resembles_text: string | null;
  entry_plan: string | null;
  /** In the ticker's own price. */
  stop: number | null;
  /** When the current stop became the plan (a write that set it, or the row turning active with it); null while suggested or without a stop. The server sets it; R uses the stop only when this is before the trade opened (contract §5.7). */
  stop_set_at: string | null;
  targets: number[];
  size: string | null;
  invalidation: string | null;
  a_list: boolean;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** POST / PUT body of a Stocks in Play row: any subset; a key present with null clears it. */
export interface SipPatch {
  direction?: SipDirection | null;
  catalyst?: string | null;
  catalyst_kind?: CatalystKind | null;
  levels?: SipLevels | null;
  playbook_entry_uid?: string | null;
  setup_id?: number | null;
  resembles_text?: string | null;
  entry_plan?: string | null;
  stop?: number | null;
  targets?: number[];
  size?: string | null;
  invalidation?: string | null;
  a_list?: boolean;
}

export interface AiBias {
  bias: Bias;
  conviction: number;
  /** Three short reasons, each citing a reading. */
  rationale: string[];
  model: string;
  at: string;
  cost_usd: number | null;
}

/** Why an AI request stored nothing ('No ANTHROPIC_API_KEY: nothing was sent.', a cap, a refusal); reason null when stored. */
export interface AiOutcome {
  stored: boolean;
  reason: string | null;
}

export interface SessionView {
  id: number;
  kind: ChecklistKind;
  /** The ET trading day (daily) or the week's Monday (weekly). */
  session_date: string;
  template_version: number;
  created_by: SessionCreatedBy;
  created_at: string;
  /** The trader's last edit, the AI suggestion or a lock; created_at until then. */
  updated_at: string;
  /** When the auto readings were last read; null while the first read runs. */
  refreshed_at: string | null;
  /** A read is running; when it ends a WS 'checklist' message (reason 'refreshed') goes out. */
  refreshing: boolean;
  locked_at: string | null;
  /** The last unlock after a lock. */
  unlocked_at: string | null;
  /** The morning fields (sections A–G and Stocks in Play) can be changed: not locked, and today's session (daily) or this week's (weekly). */
  editable: boolean;
  user_bias: Bias | null;
  user_conviction: number | null;
  game_plan: string | null;
  ai: AiBias | null;
  review: { bias_correct: ReviewCall | null; ai_correct: ReviewCall | null; lesson: string | null; auto: PostCloseAuto | null };
  /** All eight sections in order; D, G and H can have no items (their fields are `sip`, the bias and `review`). */
  sections: { section: ChecklistSection; title: string; items: ItemView[] }[];
  /** Daily only (weekly: []): active by sort_order, then suggested, then dismissed. */
  sip: SipRow[];
  /** Set when more active rows are on the A-list than settings.aListMax. Soft: nothing is refused. */
  sip_warning: string | null;
  /** Marked items out of the items shown. */
  progress: { checked: number; total: number };
}

export interface SessionSummary {
  id: number;
  kind: ChecklistKind;
  session_date: string;
  user_bias: Bias | null;
  user_conviction: number | null;
  ai_bias: Bias | null;
  locked_at: string | null;
  review_bias_correct: ReviewCall | null;
  review_ai_correct: ReviewCall | null;
}

export interface ChecklistLimits {
  dailyLossCap: number | null;
  riskUnitUsd: number | null;
  maxTradesPerDay: number | null;
  givebackPct: number | null;
  givebackMinPeak: number;
  aListMax: number;
  nearStopPct: number;
  checklistAutoAiBias: boolean;
}

export interface TodayResponse {
  /** ET date. */
  today: string;
  trading_day: boolean;
  now: string;
  /** Today's daily session; null before 07:30 ET, on a closed day, or until it is created. */
  daily: SessionView | null;
  /** The weekly of weekOf(now).monday (contract §4.2): Mon–Sat this week's, Sunday before 18:00 the week just ended, from Sunday 18:00 the coming week. */
  weekly: SessionView | null;
  /** UTC ISO of the next daily creation (07:30 ET) when today's doesn't exist yet; null otherwise. */
  next_daily: string | null;
  /** True when today's daily is due (a trading day, 07:30–20:00 ET) but not there yet: the UI offers "Create now". */
  daily_due: boolean;
  limits: ChecklistLimits;
  /** Null when it couldn't be read. */
  discipline: DisciplineDayState | null;
}

export interface ChecklistRun {
  kind: ChecklistKind;
  date: string;
  action: 'create' | 'refresh' | 'lock-prompt' | 'ai';
  by: string;
  at: string;
  ms: number;
  errors: string[];
}

export interface ChecklistStatus {
  started: boolean;
  seeded: boolean;
  /** Cron lines, e.g. '30 7 * * 1-5 daily create'. */
  schedule: string[];
  /** Session ids being read now. */
  refreshing: number[];
  /** Newest first, at most 20, since the backend started. */
  runs: ChecklistRun[];
}

/** Sent with broadcastMessage (src/server/ws.ts:103) as `broadcastMessage({ ...msg })` (an interface has no index signature) after each change; clients reload the session. */
export interface ChecklistWsMessage {
  type: 'checklist';
  session_id: number;
  kind: ChecklistKind;
  session_date: string;
  reason: 'created' | 'refreshed' | 'updated' | 'locked' | 'unlocked' | 'ai' | 'sip' | 'template';
}

// ── Readers (B implements them; A calls them; tests inject fakes). Not mirrored in the frontend. ──

export interface SourceContext {
  kind: ChecklistKind;
  sessionDate: string;
  now: Date;
  reason: 'create' | 'refresh';
}

/** Every key gets an entry; never throws (a failing source is an AutoError). */
export type SourceReader = (keys: string[], ctx: SourceContext) => Promise<Map<string, AutoReading>>;

export interface SipSuggestion {
  ticker: string;
  source: SipSource;
  reason: string;
  direction: SipDirection | null;
  catalyst: string | null;
  catalyst_kind: CatalystKind | null;
  entry_plan: string | null;
  stop: number | null;
  targets: number[];
  /** A setup the suggestion comes from (a setup-screen candidate, Phase 4): written to the row's setup_id when it names an active setup. */
  setup_id?: number | null;
}

/**
 * Suggestions for tickers NOT in `existing` (upper case); weekly → []. Never throws.
 * `pending` = the session's rows still 'suggested' (untriaged) by source, from earlier reads: the read's caps
 * (25 in all, 8 for a source a read caps at 8) hold for those plus the new ones, so the Suggested list a refresh
 * adds to never grows past them. Omitted = none stored.
 */
export type SuggestReader = (ctx: SourceContext, existing: string[], pending?: Readonly<Partial<Record<SipSource, number>>>) => Promise<SipSuggestion[]>;

export interface SipAuto {
  last: number | null;
  gap_pct: number | null;
  rvol: number | null;
  note: string | null;
  /** Null when levels weren't asked for, or couldn't be read. */
  levels: SipLevelsAuto | null;
  at: string;
}

/** One entry per ticker it could read. Never throws. */
export type SipAutoReader = (rows: { ticker: string; levels: boolean }[], ctx: SourceContext) => Promise<Map<string, SipAuto>>;

export interface ChecklistReaders {
  sources: SourceReader;
  suggest: SuggestReader;
  sipAuto: SipAutoReader;
}

// ── For the Playbook (read.ts) ──

/** The active Stocks in Play row behind a trade (C2): matched by session date and sipKeyOf(ticker). */
export interface SipRef {
  session_date: string;
  uid: string;
  ticker: string;
  direction: SipDirection | null;
  stop: number | null;
  /** SipRow.stop_set_at. */
  stop_set_at: string | null;
  targets: number[];
  setup_id: number | null;
  a_list: boolean;
  catalyst: string | null;
}

export interface SipDigestRow {
  uid: string;
  ticker: string;
  direction: SipDirection | null;
  catalyst: string | null;
  catalyst_kind: CatalystKind | null;
  gap_pct: number | null;
  rvol: number | null;
  /** The trader's levels where set, else the auto copy's. */
  levels: SipLevels | null;
  entry_plan: string | null;
  stop: number | null;
  targets: number[];
  size: string | null;
  invalidation: string | null;
  a_list: boolean;
  /** A setup's name, else a Playbook entry's title, else the free text. */
  resembles: string | null;
}

/** A daily session as the Playbook's pre-fills read it. */
export interface ChecklistDigest {
  session_id: number;
  session_date: string;
  user_bias: Bias | null;
  user_conviction: number | null;
  game_plan: string | null;
  regime: Regime | null;
  locked_at: string | null;
  /**
   * Every row of the session, by section and template order; `lines` = the auto reading's lines as 'label: value'.
   * `as_of` / `stale` (optional, added 2026-11-23 for the pre-fill's as-of): the reading's own asOf and stale, null / false without one.
   */
  items: { section: ChecklistSection; item_key: string; label: string; lines: string[]; user_value: string | null; as_of?: string | null; stale?: boolean }[];
  /** Active rows only. */
  sip: SipDigestRow[];
}
