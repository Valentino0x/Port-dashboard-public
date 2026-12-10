/**
 * Daily Five — shared shapes. A list is built from one session's data: five
 * Idea Engine setups with their trade plans (lists before 2026-11-18 had three
 * setups + two JACK digest movers, kind 'mover', which still render).
 * Every number that reaches a post lives in `DailyFiveFacts`; Claude writes
 * prose around them and is checked against them (write.ts).
 */
import { TradeLevels } from '../ideas/types';

export type PickKind = 'setup' | 'mover';

export interface BarStats {
  close: number;
  /** % change on the session. */
  chg1d: number | null;
  chg5d: number | null;
  chg20d: number | null;
  /** Session volume vs its 20-session average (1.0 = normal). */
  volVsAvg: number | null;
  /** 20-session average dollar volume, $M. */
  avgDollarVolM: number | null;
  /** Average daily range, % (20 sessions). */
  adrPct: number | null;
  /** % from the 52-week closing-high (≤ 0). */
  off52wHigh: number | null;
  /** % above (+) / below (−) the 50- and 200-day SMA. */
  vsSma50: number | null;
  vsSma200: number | null;
}

export interface SetupFacts {
  setupKey: string;
  setupName: string;
  /** 'daily' | 'weekly' | 'monthly' — the chart timeframe. */
  timeframe: 'daily' | 'weekly' | 'monthly';
  direction: 'long' | 'short';
  score: number;
  /** Which plan is shown: the band-edge plan, or the confirmation entry off the daily retest bar. */
  planKind: 'band' | 'confirm' | 'stop-entry';
  plan: { entry: number; stop: number; target: number; riskReward: number | null };
  /** Scanner stats worth quoting (streaks, band, EMA). */
  context: Record<string, string | number>;
  hitId: number;
}

export interface MoverFacts {
  digestScore: number;
  /** 1 bullish, −1 bearish, 0 mixed — the net lean of the session's events. */
  dir: number;
  /** JACK event type (e.g. 'gap_up', 'screen_enter') and its full title. */
  events: { type?: string; title: string; dir: number }[];
  /** Up to three headlines from the last 48h, as published. */
  headlines: { title: string; publisher: string | null; at: string }[];
}

export interface Pick {
  rank: number;
  symbol: string;
  name: string | null;
  kind: PickKind;
  /** Short label: "10 EMA Tag (Monthly) · Long" or "On the move". */
  label: string;
  held: boolean;
  stats: BarStats;
  setup?: SetupFacts;
  mover?: MoverFacts;
  /** Next report, when within 30 days of the list date. */
  earnings: { date: string; time: string | null } | null;
}

export interface MarketLine {
  symbol: string;
  close: number;
  chg1d: number | null;
}

export interface DailyFiveFacts {
  /** The session the list is built from (YYYY-MM-DD). */
  date: string;
  /** The session the list is for (next trading day). */
  forDate: string;
  market: MarketLine[];
  /** SPY vs its 50/200-day SMA, %. */
  spyVsSma50: number | null;
  spyVsSma200: number | null;
  picks: Pick[];
  /** Why candidates were passed over (for the review screen). */
  skipped: { symbol: string; kind: PickKind; reason: string }[];
}

export interface PickText {
  symbol: string;
  /** ≤ ~200 chars — the X post and the image card. */
  take: string;
  /** ≤ ~500 chars — the PDF and Substack. */
  paragraph: string;
}

export interface DailyFiveContent {
  headline: string;
  intro: string;
  picks: PickText[];
  /** 'template' when Claude wasn't used. */
  source: 'claude' | 'template';
  note?: string;
}

/** One post of the X thread. `media` names a rendered file in the list's folder. */
export interface ThreadPost {
  text: string;
  media: string | null;
}

/** Numbers in Claude's text that no fact supports, by field. */
export interface NumberCheck {
  field: string;
  numbers: string[];
}

export type DailyFiveStatus = 'draft' | 'posting' | 'posted' | 'failed' | 'skipped';

export interface DailyFiveRecord {
  date: string;
  status: DailyFiveStatus;
  trigger: string | null;
  createdAt: string;
  updatedAt: string;
  facts: DailyFiveFacts;
  content: DailyFiveContent;
  posts: ThreadPost[];
  checks: NumberCheck[];
  model: string | null;
  costUsd: number;
  renderedAt: string | null;
  renderError: string | null;
  postedIds: (string | null)[];
  postedAt: string | null;
  postError: string | null;
  skipReason: string | null;
}

export type Plan = TradeLevels;
