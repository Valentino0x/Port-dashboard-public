/**
 * Playbook Phase 2: a trade as the HTTP API returns it. Computed on read from
 * the stored fills through the tax desk's FIFO model (src/playbook/trades.ts),
 * never stored. FROZEN by the Phase 2 contract, extended by Phases 3 and 4;
 * frontend/src/components/playbook/tradeTypes.ts mirrors it field for field.
 * Journaling only.
 */
import type { Regime, SipRef } from '../checklist/types';
import type { Grade, PlaybookTag } from './types';

export type TradeAsset = 'equity' | 'option' | 'future';
export type TradeBroker = 'tradestation' | 'schwab';
export type TradeDirection = 'long' | 'short';
export type TradeStatus = 'open' | 'closed';
export type TradeTimeframe = 'intraday' | 'swing';
export type ReviewStatus = 'inbox' | 'reviewed' | 'dismissed' | 'promoted';
/** Where a trade stands: its review's status, else 'inbox' (closed on/after the cutoff), 'history' (closed before it) or 'open'. */
export type ReviewState = ReviewStatus | 'history' | 'open';
export type FillAction =
  | 'buy' | 'sell' | 'short' | 'cover'                                  // equities and futures
  | 'buy_to_open' | 'sell_to_close' | 'sell_to_open' | 'buy_to_close'   // options
  | 'expired' | 'exercised';                                            // no broker fill: the tax desk's expiry rule
export type TradeFlag =
  | 'expiry_assumed'     // an option closed at expiry by rule (OTM → 0, cash-settled ITM → intrinsic)
  | 'expiry_unverified'  // ...with no underlying close to check it against
  | 'exercised'          // an equity option ITM at expiry: exercised or assigned; those contracts are left out of P&L (check the statement), so net is incomplete
  | 'orphan_close'       // a close here also closed units opened before the store began (2026-01-01); that part is left out
  | 'fees_unknown'       // a fill stored before fees were recorded counts its fees as 0
  | 'manual_group';      // legs merged or split by hand (playbook_leg_links)
export type RiskNote =
  | 'no_stop'            // no planned stop and no typed risk $
  | 'stop_beyond_entry'  // the stop is at or past the entry (a trailed stop): type the risk in $
  | 'typed_only'         // a multi-leg trade: only a typed risk $ gives R
  | 'pnl_incomplete';    // an exercised leg: R is not shown

export interface TradeFill {
  /** The stored fill's id; null for an assumed expiry or an exercise row (no broker fill). */
  fill_id: string | null;
  /** fills.order_id, else (TradeStation) the OrderID inside fill_id 'tradestation-<OrderID>-<leg>'. */
  order_id: string | null;
  broker: TradeBroker;
  /** The leg (episode) it belongs to. */
  leg_key: string;
  symbol: string;
  asset_type: TradeAsset;
  /** UTC ISO. Expiry / exercise rows: 16:00 ET on the expiry date. Null only for a fill stored with a bare date. */
  time: string | null;
  /** ET calendar date. */
  et_date: string;
  /** ET date; futures: the Globex session (6 PM → 5 PM ET, dated by the day it ends). */
  session: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  action: FillAction;
  /** An opening fill's whole quantity; a closing fill's quantity matched into this leg (a pre-store part left out). */
  quantity: number;
  /** The fill price: option premium; futures in CME quoting. Expiry rows: 0 or the intrinsic value. Exercise rows: 0. */
  price: number;
  /** This leg's share of the fill's fees; null when the fill was stored before fees were recorded. */
  fees: number | null;
  multiplier: number;
}

export interface TradeLeg {
  /** Episode key: 'E|<account_id>|<symbol>|<long|short>|<key fill id>'. */
  key: string;
  account_id: string;
  account_tag: string;
  broker: TradeBroker;
  symbol: string;
  asset_type: TradeAsset;
  /** underlyingName(): 'NVDA', 'SPXW', 'NQ' (no slash). */
  underlying: string;
  /** Equity and index options only (TS or OCC symbol); null otherwise, futures options included. */
  option: { underlying: string; expiry: string; right: 'call' | 'put'; strike: number } | null;
  direction: TradeDirection;
  status: TradeStatus;
  /** UTC ISO of the first opening fill (its ET date when it had no time). */
  opened_at: string;
  /** UTC ISO of the fill (or expiry) that took the leg flat; null while open. */
  closed_at: string | null;
  session: string;
  close_session: string | null;
  qty_max: number;
  open_qty: number;
  avg_entry: number;
  avg_exit: number | null;
  multiplier: number;
  /** Realized: gross − fees = net. */
  gross: number;
  fees: number;
  net: number;
  flags: TradeFlag[];
  fills: TradeFill[];
}

export interface TradeReview {
  trade_key: string;
  status: ReviewStatus;
  grade: Grade | null;
  setup_id: number | null;
  setup_name: string | null;
  /** In the traded instrument's price: a stock's or future's price, an option's premium. */
  planned_stop: number | null;
  planned_target: number | null;
  /** Typed risk $; overrides the stop. */
  planned_risk_usd: number | null;
  stop_source: 'sip' | 'review' | 'observed' | null;
  note: string | null;
  tags: PlaybookTag[];
  reviewed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TradeMark {
  /** Single-leg trades: the mark; null for multi-leg. */
  price: number | null;
  /** Unrealized $ on the open quantity, fees in (from the FIFO open lots' basis). */
  unrealized: number;
  /** When the dashboard snapshot was taken (UTC ISO). */
  at: string;
}

/** D15: the first stop seen on the trade's single leg while it was open, by the once-a-minute heat pass. */
export interface ObservedStop {
  stop: number;
  /** 'broker': a resting stop order; 'plan': a position plan's stop. */
  source: 'broker' | 'plan';
  seen_at: string;
  /** It is the stop R uses (stop_source 'observed'). */
  used: boolean;
  /** Why not: 'first seen 2026-11-25, after the entry session', "the review's stop comes first", 'the Stocks in Play stop comes first', 'a multi-leg trade takes a typed risk $'; null when used. */
  why_unused: string | null;
}

/** C3: a setup suggested for a trade whose review names none. Shown with its source; never written. */
export interface SetupSuggestion {
  setup_id: number;
  setup_name: string;
  source: 'sip' | 'tags';
  /** 'on the 2026-11-23 Stocks in Play (NVDA, A-list)', '3 of 4 reviewed trades sharing its tags (respected stop) were Pullback'. */
  detail: string;
}

export interface TradeSummary {
  /** trade_key: the anchor (earliest-opened) leg's key. */
  key: string;
  account_id: string;
  account_tag: string;
  broker: TradeBroker;
  /** The anchor leg's contract as stored. */
  symbol: string;
  /** What a person searches by: the stock, an option's underlying, a future's root with slash ('/NQ'). */
  ticker: string;
  /** Display text, e.g. 'NVDA', 'NVDA 261120C200', 'NBIS 261218 C180/C230'. Not parsed. */
  display: string;
  underlying: string;
  /** The anchor leg's. */
  asset_type: TradeAsset;
  /** Single leg: its side. Multi-leg: long = net debit to open, short = net credit. */
  direction: TradeDirection;
  status: TradeStatus;
  timeframe: TradeTimeframe;
  opened_at: string;
  closed_at: string | null;
  session: string;
  close_session: string | null;
  hold_minutes: number | null;
  leg_count: number;
  grouping: 'single' | 'order' | 'manual';
  /** Null when leg_count > 1. */
  qty_max: number | null;
  avg_entry: number | null;
  avg_exit: number | null;
  multiplier: number | null;
  open_qty: number | null;
  gross: number;
  fees: number;
  /**
   * Realized over the FIFO lots. With flag 'exercised' it leaves out the
   * exercised contracts' premium and the shares they delivered: never show it
   * bare, never sum it, and sort it after every other trade (§4.5, §6).
   */
  net: number;
  mark: TradeMark | null;
  risk_usd: number | null;
  /** Closed: net / risk. Open with a mark: (net + unrealized) / risk, r_provisional true. */
  r: number | null;
  r_provisional: boolean;
  risk_note: RiskNote | null;
  /** The stop R uses: the session's active Stocks in Play stop set before the entry, else the review's, else the first stop observed in the entry session (D15); null when none. Options and multi-leg trades never take an underlying stop (C4). */
  planned_stop: number | null;
  stop_source: 'sip' | 'review' | 'observed' | null;
  /** The session's active Stocks in Play row for this ticker (futures by family), whatever its direction; shown, and drawn on an option's underlying chart. */
  sip: SipRef | null;
  /** The regime recorded on the session's daily checklist (C9). */
  regime: Regime | null;
  /** D15: the first stop seen on the trade's anchor leg (the leg whose key is the trade's) while open; null when none was seen. A multi-leg trade with one reads used: false. */
  observed_stop: ObservedStop | null;
  /** C3: null when the review names a setup, or nothing suggests one. */
  setup_suggestion: SetupSuggestion | null;
  flags: TradeFlag[];
  /** The date-chained round trips (round-trips.ts tripKeyOf) its lots sit in, sorted. */
  trip_keys: string[];
  fill_count: number;
  review_state: ReviewState;
  review: TradeReview | null;
  /** The Playbook entry linked to it. */
  entry_uid: string | null;
}

export interface Trade extends TradeSummary {
  legs: TradeLeg[];
  /** Every leg's fills, in time order. */
  fills: TradeFill[];
  /** Closes with no stored opening fill that most likely sold (or covered) the shares this trade's exercised legs delivered (§4.4). Empty unless flag 'exercised'. */
  deliveries: UnpairedClose[];
}

/**
 * A closing fill, or the part of one, that no stored opening fill pairs with
 * (fifo.unmatched): opened before the store began (2026-01-01), or shares an
 * exercise or assignment delivered (no fill exists for a delivery). It belongs
 * to no trade and carries no P&L here. Listed so it never silently disappears.
 */
export interface UnpairedClose {
  fill_id: string;
  account_id: string;
  account_tag: string;
  broker: TradeBroker;
  symbol: string;
  asset_type: TradeAsset;
  time: string | null;
  et_date: string;
  session: string;
  side: 'buy' | 'sell';
  /** The unpaired part. */
  quantity: number;
  /** The fill's whole quantity (larger when part of it paired into a trade, flag orphan_close). */
  fill_quantity: number;
  price: number;
  /** The trade the paired part of the same fill belongs to, else null. */
  trade_key: string | null;
  /** An exercised option leg of the same account and underlying, expired within the 5 sessions before, whose delivery this close fits (§4.4). Null otherwise. */
  likely_exercise: { leg_key: string; trade_key: string; option_symbol: string; expiry: string; contracts: number } | null;
}

/** A review no trade shows. Never deleted automatically. */
export interface OrphanReview {
  trade_key: string;
  /**
   * 'missing': no trade or leg has this key (a broker busted or re-issued the key fill);
   * 'leg': the key is now a non-anchor leg of another trade (an opening order joined two open trades).
   */
  reason: 'missing' | 'leg';
  /**
   * Where POST /api/playbook/reviews/:key/rekey can attach it. 'leg': the trade
   * holding that leg, when it has no review. 'missing': the one trade with the
   * same account, contract and direction (parsed from the key) and the same
   * session (the review's stored session) that has no review. Else null.
   */
  suggested_key: string | null;
  /** The trade's session when the review was last written; null for a review never written with one. */
  session: string | null;
  review: TradeReview;
  entry_uid: string | null;
}

export interface TradeList {
  total: number;
  /** playbookInboxFrom. */
  cutoff: string;
  trades: TradeSummary[];
}

export interface InboxResponse {
  cutoff: string;
  /** review_state 'inbox', oldest close first. */
  items: TradeSummary[];
  /** Open trades opened on/after the cutoff (shown, not yet reviewable as done). */
  open: TradeSummary[];
  orphans: OrphanReview[];
  /** Unpaired closes with session ≥ the cutoff, oldest first (shown, no actions). */
  unpaired: UnpairedClose[];
  counts: { inbox: number; history: number; reviewed_today: number };
}

/** `${account_id}|${contractKey(symbol, asset_type)}` (src/tax/instruments.ts:143) → the dashboard snapshot's mark. */
export type MarkIndex = Map<string, { price: number; at: string }>;

export interface TradeQuery {
  /** Sessions: a trade's span [session, end] overlaps [from, to]; end = close_session, or for an open trade the later of its session and today's session (§4.5). */
  from?: string;
  to?: string;
  status?: TradeStatus;
  state?: ReviewState;
  /** An account tag ('TS-R'). */
  account?: string;
  /** §4.5 tickerMatches. */
  ticker?: string;
  setup?: number | 'none';
  grade?: Grade;
  timeframe?: TradeTimeframe;
  linked?: boolean;
  /** A round trip's key as getRoundTrips gives it (round-trips.ts tripKeyOf): the trades tripIndex() maps it to. */
  trip?: string;
  sort?: 'recent' | 'oldest' | 'net' | 'r';
  limit?: number;
  offset?: number;
}

/**
 * A price as text, for the fill timeline and chart marker labels: at least 2
 * decimals; up to 4 from 1 up, up to 7 significant digits below 1; trailing
 * zeros past the second decimal trimmed. 145.2 → '145.20', 2.455 → '2.455',
 * 4.0266666667 → '4.0267', 0.0062495 → '0.0062495', 0 → '0.00'.
 */
export function fmtPrice(p: number): string {
  if (!Number.isFinite(p)) return '—';
  const a = Math.abs(p);
  let s = a >= 1 || a === 0 ? p.toFixed(4) : p.toPrecision(7);
  if (s.includes('e')) s = p.toFixed(10);
  if (s.includes('.')) s = s.replace(/0+$/, '');
  const [i, d = ''] = s.split('.');
  return `${i}.${d.padEnd(2, '0')}`;
}
