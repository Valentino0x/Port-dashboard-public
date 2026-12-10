/**
 * Playbook: shared shapes and constants (Phase 1: setups, entries, markdown
 * notes and screenshots; docs/playbook/PLAN.md; Phase 2's trade shapes are in
 * trade-types.ts). The HTTP API returns exactly these field names, and
 * frontend/src/components/playbook/types.ts mirrors them. Research and
 * journaling only: nothing here touches orders.
 */
import type { Regime } from '../checklist/types';
import type { TradeSummary } from './trade-types';

/** The nine write-up sections of an entry, in display order. */
export const ENTRY_SECTIONS = [
  'big_picture', 'intraday_fundamentals', 'ta_long', 'ta_short', 'tape',
  'intuition', 'trade_management', 'trade_review', 'trade_idea',
] as const;

export type EntrySection = (typeof ENTRY_SECTIONS)[number];
/** 'setup' holds a setup's own images; the rest belong to entries. */
export type Section = EntrySection | 'setup';
export const SECTIONS: readonly Section[] = [...ENTRY_SECTIONS, 'setup'];

export const IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type ImageMime = (typeof IMAGE_MIMES)[number];

export type SetupTimeframe = 'intraday' | 'swing' | 'both';
export type EntryTimeframe = 'intraday' | 'swing';
export type Grade = 'A' | 'B' | 'C';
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
  /** A JACK named screen whose members become this setup's candidates (Phase 4, D19); null = none. */
  jack_screen: string | null;
  origin: 'seed' | 'user' | null;
  created_at: string | null;
  updated_at: string | null;
  /** Entries whose effective setup it is (a linked entry's comes from its trade's review). */
  entry_count: number;
  /** Trades whose review names it. */
  trade_count: number;
  /** Its own images (section 'setup'). */
  image_count: number;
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
  /** '/api/playbook/images/<id>': served by id only. */
  url: string;
}

export interface PlaybookTag {
  id: number;
  name: string;
  kind: 'good' | 'bad';
}

/**
 * For a linked entry (trade_key set) whose trade exists, symbol (the trade's
 * ticker), direction, net_pnl, r, timeframe and session_date come from the
 * trade, and grade / setup from its review; otherwise the entry's own columns.
 */
export interface PlaybookEntrySummary {
  uid: string;
  title: string;
  setup_id: number | null;
  setup_name: string | null;
  setup_active: 0 | 1 | null;
  timeframe: EntryTimeframe | null;
  session_date: string | null;
  grade: Grade | null;
  /** manual_symbol, or a linked trade's ticker. */
  symbol: string | null;
  direction: Direction | null;
  net_pnl: number | null;
  r: number | null;
  /** The linked trade (Phase 2), else null. */
  trade_key: string | null;
  image_count: number;
  /** The first image by section order, then sort order. */
  cover_image_url: string | null;
  tags: PlaybookTag[];
  /** The regime on session_date's daily checklist (Phase 3, C9); null when none was recorded. */
  regime: Regime | null;
  created_at: string;
  updated_at: string;
}

export interface PlaybookEntry extends PlaybookEntrySummary {
  id: number;
  /** The linked trade as it is now (getEntry loads no marks; the routes add an open one's, withEntryMark); null when unlinked or gone. */
  trade: TradeSummary | null;
  /** trade_key is set but no such trade exists (a broker corrected a fill); the write-up is kept. */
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

/** A request the Playbook refuses; the router answers `{ error, ...extra }` with this status. */
export class PlaybookError extends Error {
  constructor(readonly status: number, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
  }
}

/** Timestamps are UTC ISO 8601 (displayed in US/Eastern by the UI). */
export const nowIso = (): string => new Date().toISOString();

export const imageUrl = (id: number): string => `/api/playbook/images/${id}`;

/** ORDER BY expression putting sections in display order (constant text, safe to inline). */
export function sectionRankSql(col: string): string {
  return `CASE ${col} ${SECTIONS.map((s, i) => `WHEN '${s}' THEN ${i}`).join(' ')} ELSE ${SECTIONS.length} END`;
}
