/**
 * What the parser produces and what a parser profile must provide. Pure data:
 * no database rows here — Phase 3 maps a FlowAlert onto flow_alerts columns.
 */

export type TweetKind = 'flow' | 'news' | 'chart' | 'other';
export type OptionRight = 'C' | 'P';
export type FlowSide = 'buyer' | 'seller';
export type FlowDirection = 'bullish' | 'bearish';

/** One parsed options-flow line. Field names mirror the flow_alerts columns. */
export interface FlowAlert {
  /** 1-based line number within the tweet text (a wrapped premium or note keeps its parent's number). */
  lineNo: number;
  /** The line as posted, with any wrapped premium / note joined back on. */
  rawLine: string;
  ticker: string;
  qty: number;
  /** The expiry as printed: 'November', 'November 6th', 'April 2027'. */
  expiryText: string;
  /** Resolved YYYY-MM-DD, or null when the printed expiry can't be a date. */
  expiryDate: string | null;
  strike: number;
  right: OptionRight;
  side: FlowSide;
  direction: FlowDirection;
  /** Per-contract fill. */
  price: number;
  /** '$1.32M' → 1320000; null when the post has no premium. */
  premiumUsd: number | null;
  /**
   * Trailing text after the premium plus any parser flags ('ambiguous-expiry',
   * 'weekend-expiry', 'invalid-expiry', 'unparsed-premium'), '; '-joined; null when neither.
   */
  note: string | null;
  /** TICKER + YYMMDD + C|P + strike×1000 padded to 8 digits; null until expiryDate resolves. */
  osiSymbol: string | null;
}

export interface ParseOptions {
  /** Which profile reads the text: 'ctl' | 'generic'. */
  profile: string;
  /**
   * "Today" for expiry resolution — the tweet's posting date, never ingestion
   * time. Pass the calendar date as 'YYYY-MM-DD', or an instant (ISO string
   * or Date) which is read as its US-Eastern calendar date, the market's day.
   * A timestamp without a UTC offset (SQLite's 'YYYY-MM-DD HH:MM:SS') is UTC,
   * like every time this module stores. Never pass new Date('YYYY-MM-DD'):
   * that is UTC midnight, i.e. the evening before in New York.
   */
  tweetDate: string | Date;
  /** Attached media count; a media-only post with at most one short line is a 'chart'. */
  mediaCount?: number;
}

export interface ParseResult {
  kind: TweetKind;
  alerts: FlowAlert[];
  /** Every $TICKER in the text, uppercased, in order of first appearance. */
  cashtags: string[];
}

/** What a profile knows how to do. */
export interface ParserProfile {
  name: string;
  /** flow / news / chart / other, given how many flow lines parsed and how much media is attached. */
  classify(text: string, flowCount: number, mediaCount: number): TweetKind;
  /** Flow lines found in the text; [] for profiles that don't read flow. */
  extractFlows(text: string, tweetDate: string): FlowAlert[];
}
