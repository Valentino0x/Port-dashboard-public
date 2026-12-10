/**
 * Playbook wire types: mirror the backend's (src/server/playbook.ts) field for
 * field, so a rename there shows up here as a type error.
 */
import type { Regime } from '../brief/checklist/types';
import type { TradeSummary } from './tradeTypes';

export type EntrySection =
  | 'big_picture' | 'intraday_fundamentals' | 'ta_long' | 'ta_short' | 'tape'
  | 'intuition' | 'trade_management' | 'trade_review' | 'trade_idea';
export type Section = EntrySection | 'setup';

export type Grade = 'A' | 'B' | 'C';
export type EntryTimeframe = 'intraday' | 'swing';
export type SetupTimeframe = 'intraday' | 'swing' | 'both';
export type Direction = 'long' | 'short';

export interface PlaybookSetup {
  id: number;
  name: string;
  active: 0 | 1;
  timeframe: SetupTimeframe | null;
  description: string | null;
  ideal_conditions: string | null;
  rules_entry: string | null;
  rules_stop: string | null;
  rules_target: string | null;
  invalidation: string | null;
  /** A JACK named screen whose members become this setup's candidates (Phase 4, D19); null = none. A pre-Phase 4 backend leaves it out. */
  jack_screen: string | null;
  origin: 'seed' | 'user' | null;
  created_at: string | null;
  updated_at: string | null;
  /** Entries whose effective setup is this one (a linked entry's comes from its trade's review). */
  entry_count: number;
  image_count: number;
  /** Trades whose review names it. */
  trade_count: number;
}

export interface PlaybookImage {
  id: number;
  uid: string;
  entry_uid: string | null;
  setup_id: number | null;
  section: Section;
  caption: string | null;
  mime: string;
  width: number | null;
  height: number | null;
  bytes: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
  url: string;
}

export interface PlaybookTag { id: number; name: string; kind: 'good' | 'bad' }

/**
 * A linked entry (trade_key set) reads symbol, direction, net_pnl, r,
 * timeframe, session_date, grade and setup from its trade and the trade's
 * review; when the trade is gone, its own stored columns.
 */
export interface PlaybookEntrySummary {
  uid: string;
  title: string;
  trade_key: string | null;
  setup_id: number | null;
  setup_name: string | null;
  setup_active: 0 | 1 | null;
  timeframe: EntryTimeframe | null;
  session_date: string | null;
  grade: Grade | null;
  symbol: string | null;
  direction: Direction | null;
  net_pnl: number | null;
  r: number | null;
  image_count: number;
  cover_image_url: string | null;
  tags: PlaybookTag[];
  /** The regime on session_date's daily checklist (Phase 3, C9); null when none was recorded. */
  regime: Regime | null;
  created_at: string;
  updated_at: string;
}

export interface PlaybookEntry extends PlaybookEntrySummary {
  id: number;
  /** The linked trade; null when unlinked or when it is gone (trade_missing). */
  trade: TradeSummary | null;
  /** trade_key is set but no such trade exists (a broker corrected a fill). */
  trade_missing: boolean;
  big_picture: string | null;
  intraday_fundamentals: string | null;
  ta_long: string | null;
  ta_short: string | null;
  tape: string | null;
  intuition: string | null;
  trade_management: string | null;
  trade_review: string | null;
  trade_idea: string | null;
  manual_symbol: string | null;
  manual_direction: Direction | null;
  manual_opened_on: string | null;
  manual_closed_on: string | null;
  manual_net_pnl: number | null;
  manual_r: number | null;
  images: PlaybookImage[];
}

export interface SetupDetail {
  setup: PlaybookSetup;
  images: PlaybookImage[];
  entries: PlaybookEntrySummary[];
  gallery: PlaybookImage[];
  /** Trades whose review names it, newest first. */
  trades: TradeSummary[];
}

export interface EntryFilters {
  setup?: string;      // a setup id, or 'none'
  timeframe?: EntryTimeframe | '';
  grade?: Grade | '';
  ticker?: string;
  from?: string;
  to?: string;
  q?: string;
  /** The daily checklist's regime on the entry's session date, or 'none' (Phase 3, C9). */
  regime?: string;
}

/** Text fields an entry PUT accepts (everything but ids, keys and stamps). */
export type EntryPatch = Partial<Pick<PlaybookEntry,
  | 'title' | 'setup_id' | 'timeframe' | 'session_date' | 'grade'
  | EntrySection
  | 'manual_symbol' | 'manual_direction' | 'manual_opened_on' | 'manual_closed_on' | 'manual_net_pnl' | 'manual_r'>>;

export type SetupTextField = 'description' | 'ideal_conditions' | 'rules_entry' | 'rules_stop' | 'rules_target' | 'invalidation';
export type SetupPatch = Partial<Pick<PlaybookSetup, 'name' | 'timeframe' | SetupTextField | 'jack_screen'>>;

/**
 * The five variables (Bellafiore, The PlayBook), as nine write-up sections in
 * display order. Prompts follow SPEC.md §1/§3.4.
 */
export const ENTRY_SECTIONS: { key: EntrySection; label: string; prompt: string }[] = [
  {
    key: 'big_picture',
    label: 'Big Picture',
    prompt: 'What was the market doing? Regime (uptrend, downtrend, range, volatile), what was driving it, the indexes against their moving averages, VIX.',
  },
  {
    key: 'intraday_fundamentals',
    label: 'Intraday Fundamentals',
    prompt: 'Why was this stock in play? The catalyst: earnings, news, an upgrade, a sector move, unusual volume, flow.',
  },
  {
    key: 'ta_long',
    label: 'Technical Analysis: long term',
    prompt: 'The daily and weekly picture: trend, key levels, moving averages, where this sat in the bigger move.',
  },
  {
    key: 'ta_short',
    label: 'Technical Analysis: short term',
    prompt: 'The intraday chart: prior-day and premarket levels, VWAP, the pattern you traded.',
  },
  {
    key: 'tape',
    label: 'Reading the Tape',
    prompt: 'What did price and volume tell you? How it acted at the level, the bids and offers, the prints.',
  },
  {
    key: 'intuition',
    label: 'Intuition',
    prompt: 'What did your gut say, and did you listen to it?',
  },
  {
    key: 'trade_management',
    label: 'Trade Management',
    prompt: 'Entry, adds, stop and exits: what you did and why. (Promoting a trade fills in its fill timeline.)',
  },
  {
    key: 'trade_review',
    label: 'Trade Review',
    prompt: 'What went right, what went wrong, what you would do differently.',
  },
  {
    key: 'trade_idea',
    label: 'Trade Idea',
    prompt: 'The repeatable rule this trade teaches: when this happens, do that.',
  },
];

/** Where a paste lands until another section is clicked: the intraday chart. */
export const DEFAULT_PASTE_SECTION: EntrySection = 'ta_short';

export const SECTION_LABEL: Record<Section, string> = {
  ...Object.fromEntries(ENTRY_SECTIONS.map((s) => [s.key, s.label])) as Record<EntrySection, string>,
  setup: 'Setup',
};

export const SECTION_ORDER: Record<Section, number> = {
  ...Object.fromEntries(ENTRY_SECTIONS.map((s, i) => [s.key, i])) as Record<EntrySection, number>,
  setup: ENTRY_SECTIONS.length,
};

export const SETUP_FIELDS: { key: SetupTextField; label: string; prompt: string }[] = [
  { key: 'description', label: 'Description', prompt: 'What the pattern is, in a few lines.' },
  { key: 'ideal_conditions', label: 'Ideal conditions', prompt: 'Which Big Picture regimes and catalysts it works in.' },
  { key: 'rules_entry', label: 'Entry rules', prompt: 'What has to be true to get in, and the trigger.' },
  { key: 'rules_stop', label: 'Stop rules', prompt: 'Where the stop goes and why.' },
  { key: 'rules_target', label: 'Target rules', prompt: 'Where you take profits, and how you scale.' },
  { key: 'invalidation', label: 'Invalidation', prompt: 'What tells you the setup is off, before or after entry.' },
];

export const SETUP_TIMEFRAME_LABEL: Record<SetupTimeframe, string> = { intraday: 'Intraday', swing: 'Swing', both: 'Intraday + swing' };
