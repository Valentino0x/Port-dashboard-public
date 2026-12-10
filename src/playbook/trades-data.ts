/**
 * Playbook Phase 2: the trade book. Trades are built from the stored fills
 * (trades.ts over the tax desk's FIFO model, taxModel().fifo), memoized until
 * the fills, the hand-made groupings or the order ids change. Each request
 * then attaches what is stored about them, never memoized: the review with
 * its tags and setup name, the linked entry, the review state against the
 * inbox cutoff, the morning checklist's Stocks in Play row and regime for the
 * session (Phase 3: the planned stop, plannedStopOf), R, and the dashboard's
 * marks for open trades. Phase 4 adds the first stop observed on an open leg
 * (D15, the third source of the planned stop), the Inbox's setup suggestion
 * (C3, never written), and the indexes other modules memoize on: the book's
 * version, its open legs by contract (observed-stops.ts) and the round trip →
 * trade index (rollup.ts, the `trip` filter).
 *
 * Reads only. The writes are review-store.ts and reviews.ts, which this
 * module never imports (the layering in the Phase 2 contract §4.5).
 * Journaling only: nothing here touches orders.
 */
import { regimeByDate, sipIndex, sipKeyOf } from '../checklist/read';
import type { Regime, SipRef } from '../checklist/types';
import { getDb } from '../db/schema';
import type { LotRow } from '../db/round-trips';
import { getSetting } from '../db/settings';
import { taxModel } from '../tax/data';
import { contractKey } from '../tax/instruments';
import type { FifoResult, OpenTaxLot } from '../tax/lots';
import type { TaxModel } from '../tax/summary';
import { etDateOf, etToday, futuresSessionOf, isRegularSession } from '../util/market-hours';
import { cleanDate, cleanEnum, cleanId, cleanLine } from './fields';
import {
  buildLegs, groupLegs, reviewStateOf, riskOf, tickerMatches, tradeSpan, tripKeysOf, unpairedCloses,
  type LegLink, type PbFill,
} from './trades';
import type {
  InboxResponse, MarkIndex, ObservedStop, OrphanReview, ReviewState, SetupSuggestion, Trade, TradeLeg, TradeList, TradeMark,
  TradeQuery, TradeReview, TradeStatus, TradeSummary, TradeTimeframe, UnpairedClose,
} from './trade-types';
import { PlaybookError, type Grade, type PlaybookTag } from './types';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 2000;
const STATUSES: readonly TradeStatus[] = ['open', 'closed'];
const STATES: readonly ReviewState[] = ['inbox', 'reviewed', 'dismissed', 'promoted', 'history', 'open'];
const TIMEFRAMES: readonly TradeTimeframe[] = ['intraday', 'swing'];
const GRADES: readonly Grade[] = ['A', 'B', 'C'];
const SORTS = ['recent', 'oldest', 'net', 'r'] as const;

/** 400 on a bad value; limit default 500, max 2000. */
export function cleanTradeQuery(query: Record<string, unknown>): TradeQuery {
  const one = (k: string): string | undefined => {
    const v = query[k];
    if (v === undefined || v === '') return undefined;
    if (typeof v !== 'string') throw new PlaybookError(400, `${k}: give it once`);
    return v;
  };
  const count = (k: string, min: number, max: number): number | undefined => {
    const v = one(k);
    if (v === undefined) return undefined;
    const n = /^\d+$/.test(v) ? Number(v) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new PlaybookError(400, `${k}: a whole number from ${min} to ${max}`);
    return n;
  };
  const q: TradeQuery = {};
  const from = cleanDate('from', one('from'));
  if (from) q.from = from;
  const to = cleanDate('to', one('to'));
  if (to) q.to = to;
  const status = cleanEnum('status', one('status'), STATUSES);
  if (status) q.status = status;
  const state = cleanEnum('state', one('state'), STATES);
  if (state) q.state = state;
  const account = cleanLine('account', one('account'), 40);
  if (account) q.account = account;
  const ticker = cleanLine('ticker', one('ticker'), 40);
  if (ticker) q.ticker = ticker;
  const setup = one('setup');
  if (setup !== undefined) q.setup = setup === 'none' ? 'none' : cleanId('setup', setup);
  const grade = cleanEnum('grade', one('grade')?.toUpperCase(), GRADES);
  if (grade) q.grade = grade;
  const timeframe = cleanEnum('timeframe', one('timeframe'), TIMEFRAMES);
  if (timeframe) q.timeframe = timeframe;
  // A trip key holds the raw symbol, and a Schwab OCC option pads it with spaces ('MSFT  261218P00490000'):
  // trimmed only, never collapsed as cleanLine does, or it matches no trip.
  const trip = one('trip')?.trim();
  if (trip) {
    if (trip.length > 200) throw new PlaybookError(400, 'trip: longer than 200 characters');
    q.trip = trip;
  }
  const linked = one('linked');
  if (linked !== undefined) {
    if (linked === '1' || linked === 'true') q.linked = true;
    else if (linked === '0' || linked === 'false') q.linked = false;
    else throw new PlaybookError(400, 'linked: 0 or 1');
  }
  const sort = cleanEnum('sort', one('sort'), SORTS);
  if (sort) q.sort = sort;
  const limit = count('limit', 1, MAX_LIMIT);
  if (limit !== undefined) q.limit = limit;
  const offset = count('offset', 0, Number.MAX_SAFE_INTEGER);
  if (offset !== undefined) q.offset = offset;
  return q;
}

/** getSetting('playbookInboxFrom'). */
export function inboxCutoff(): string {
  return getSetting('playbookInboxFrom');
}

// ── The book (memoized) ──

interface Book {
  model: TaxModel;
  linkSig: string;
  orderSig: number;
  trades: Trade[];
  byKey: Map<string, Trade>;
  /** Every leg key → its trade. */
  legTrade: Map<string, Trade>;
  /** Leg key → its FIFO open lots (the unrealized basis). */
  openLots: Map<string, OpenTaxLot[]>;
  /** Oldest first. */
  unpaired: UnpairedClose[];
  /** closed_trades lots and stored fill ids it was built from (tripIndex's per-year views). */
  lots: LotRow[];
  fillIds: Set<string>;
  /** dataSig() when last confirmed current ('' until then). */
  sig: string;
  /** Built on first use, with the book. */
  openLegs?: Map<string, TradeLeg[]>;
  trips?: Map<string, string[]>;
}

let book: Book | null = null;
/** Bumped on every rebuild of the book, whichever reader caused it. */
let bookVersion = 0;

/** The fills as loadTaxInputs reads them (same order, so FIFO's ties resolve alike), plus order_id and multiplier. */
function loadFills(): PbFill[] {
  return (getDb().prepare(`
    SELECT fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, time, et_date, fees, seq,
           order_id, multiplier
    FROM fills ORDER BY COALESCE(seq, rowid), fill_id`).all() as PbFill[])
    .filter((f) => f.asset_type !== 'crypto');
}

/** Every fill the FIFO result names is in the loaded fills (else the two reads raced a sync). */
function covers(fifo: FifoResult, fills: PbFill[]): boolean {
  const ids = new Set(fills.map((f) => f.fill_id));
  return fifo.lots.every((l) => ids.has(l.openFillId) && (l.closeFillId == null || ids.has(l.closeFillId)))
    && fifo.open.every((o) => ids.has(o.openFillId))
    && fifo.unmatched.every((u) => ids.has(u.fillId))
    && fifo.exercised.every((x) => ids.has(x.openFillId));
}

function linkSig(): string {
  const r = getDb().prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS t FROM playbook_leg_links').get() as { n: number; t: string | null };
  return `${r.n}|${r.t ?? ''}`;
}

const orderSig = () => getDb().prepare('SELECT COUNT(order_id) FROM fills').pluck().get() as number;

function currentBook(): Book {
  const db = getDb();
  let model = taxModel();
  const ls = linkSig();
  const os = orderSig();
  if (book && book.model === model && book.linkSig === ls && book.orderSig === os) return book;
  let fills = loadFills();
  if (!covers(model.fifo, fills)) {
    model = taxModel(undefined, { fresh: true });
    fills = loadFills();
  }
  const legs = buildLegs(model.fifo, fills);
  const links = db.prepare('SELECT episode_key, anchor_key, updated_at FROM playbook_leg_links').all() as LegLink[];
  const now = new Date();
  const trades = groupLegs(legs, links, { today: etToday(now), now });
  const lots = db.prepare(`
    SELECT trade_id, account_id, account_tag, broker, symbol, description, asset_type, quantity, open_date, close_date,
           proceeds, cost_basis, realized_pnl, open_time, close_time, side
    FROM closed_trades WHERE broker IN ('tradestation', 'schwab')`).all() as LotRow[];
  const trips = tripKeysOf(legs, lots, new Set(fills.map((f) => f.fill_id)));
  for (const t of trades) t.trip_keys = [...new Set(t.legs.flatMap((l) => trips.get(l.key) ?? []))].sort();
  const unpaired = unpairedCloses(model.fifo, fills, legs, trades);

  const byKey = new Map(trades.map((t) => [t.key, t]));
  const legTrade = new Map<string, Trade>();
  const legOfOpen = new Map<string, string>();
  for (const t of trades) {
    for (const l of t.legs) {
      legTrade.set(l.key, t);
      for (const f of l.fills) if (f.effect === 'open' && f.fill_id) legOfOpen.set(f.fill_id, l.key);
    }
  }
  const openLots = new Map<string, OpenTaxLot[]>();
  for (const o of model.fifo.open) {
    const leg = legOfOpen.get(o.openFillId);
    if (leg) (openLots.get(leg) ?? openLots.set(leg, []).get(leg)!).push(o);
  }
  book = { model, linkSig: ls, orderSig: os, trades, byKey, legTrade, openLots, unpaired, lots, fillIds: new Set(fills.map((f) => f.fill_id)), sig: '' };
  bookVersion++;
  return book;
}

export function invalidateTradeBook(): void {
  book = null;
}

/**
 * What the book is built from, cheaply: the fills, the TradeStation and Schwab
 * lots, the hand-made groupings, the order ids and the ET date (options expire
 * by it). The tax model is rebuilt on a one-minute TTL whatever changed, and
 * currentBook() follows it; the readers that run on a clock (the heat pass
 * once a minute) or must stay fast (getRoundTrips) check this instead, so
 * they rebuild the book only when something it is built from changed.
 */
function dataSig(): string {
  const db = getDb();
  const f = db.prepare('SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS s, COALESCE(SUM(quantity * price), 0) AS v FROM fills').get() as { n: number; s: number; v: number };
  const c = db.prepare(`SELECT COUNT(*) AS n, COALESCE(MAX(rowid), 0) AS r FROM closed_trades WHERE broker IN ('tradestation', 'schwab')`).get() as { n: number; r: number };
  return `${f.n}:${f.s}:${f.v}|${c.n}:${c.r}|${linkSig()}|${orderSig()}|${etToday()}`;
}

/** The book, rebuilt only when dataSig() moved since it was last confirmed (then through currentBook()). */
function freshBook(): Book {
  const sig = dataSig();
  if (book && book.sig === sig) return book;
  const b = currentBook();
  b.sig = sig;
  return b;
}

/**
 * The book's version: brings the book up to date with what it is built from
 * first (freshBook: a sync is never missed, while the tax model's one-minute
 * TTL alone doesn't rebuild it), then returns a counter bumped on every
 * rebuild, whichever reader caused it. Memos key on it.
 */
export function tradeBookVersion(): number {
  freshBook();
  return bookVersion;
}

/** `${account_id}|${contractKey(symbol, asset_type)}` → the book's open legs (status 'open'), memoized with the book. */
export function openLegsByContract(): Map<string, TradeLeg[]> {
  const b = freshBook();
  if (b.openLegs) return b.openLegs;
  const out = new Map<string, TradeLeg[]>();
  for (const t of b.trades) {
    for (const l of t.legs) {
      if (l.status !== 'open') continue;
      const k = `${l.account_id}|${contractKey(l.symbol, l.asset_type)}`;
      (out.get(k) ?? out.set(k, []).get(k)!).push(l);
    }
  }
  b.openLegs = out;
  return out;
}

/**
 * A round trip's key → its Playbook trade keys, earliest opened first,
 * memoized with the book: Trade.trip_keys inverted, plus the keys getRoundTrips
 * gives in each close year's view. getRoundTrips groups one year's lots at a
 * time (round-trips.ts close_date bounds), so a trip whose lots close in two
 * years has another openDate, so another key, in each year's view.
 */
export function tripIndex(): Map<string, string[]> {
  const b = freshBook();
  if (b.trips) return b.trips;
  const sets = new Map<string, Set<Trade>>();
  const add = (trip: string, t: Trade) => (sets.get(trip) ?? sets.set(trip, new Set()).get(trip)!).add(t);
  for (const t of b.trades) for (const k of t.trip_keys) add(k, t);
  const legs = b.trades.flatMap((t) => t.legs);
  for (const y of new Set(b.lots.map((l) => l.close_date.slice(0, 4)))) {
    const lotsOfYear = b.lots.filter((l) => l.close_date >= `${y}-01-01` && l.close_date <= `${y}-12-31`);
    for (const [legKey, trips] of tripKeysOf(legs, lotsOfYear, b.fillIds)) {
      const t = b.legTrade.get(legKey);
      if (t) for (const k of trips) add(k, t);
    }
  }
  const byOpen = (x: Trade, y: Trade) => x.opened_at.localeCompare(y.opened_at) || x.key.localeCompare(y.key);
  b.trips = new Map([...sets].map(([k, ts]) => [k, [...ts].sort(byOpen).map((t) => t.key)]));
  return b.trips;
}

// ── What is stored about the trades (read per request) ──

interface StoredReview extends TradeReview { session: string | null }

/** A playbook_observed_stops row (D15): the first stop the heat pass saw on an open leg. */
export interface ObservedRow {
  leg_key: string;
  account_id: string;
  symbol: string;
  stop: number;
  source: 'broker' | 'plan';
  quantity: number | null;
  seen_at: string;
}

/** C3's tag index: a reviewed trade or an unlinked entry whose setup is active, under one of its tags. */
interface TaggedItem { item: string; setup_id: number }

interface Stored {
  reviews: Map<string, StoredReview>;
  /** trade_key → the linked entry's uid. */
  entries: Map<string, string>;
  cutoff: string;
  /** `${session}|${sipKeyOf(ticker)}` → the daily checklist's active Stocks in Play row (Phase 3, C2). */
  sip: Map<string, SipRef>;
  /** Session → the regime on its daily checklist (C9). */
  regimes: Map<string, Regime>;
  /** Leg key → its first observed stop (D15). */
  observed: Map<string, ObservedRow>;
  setupNames: Map<number, { name: string; active: boolean }>;
  /** Tag id → the items carrying it (C3). */
  tagItems: Map<number, TaggedItem[]>;
}

function loadStored(): Stored {
  const db = getDb();
  const rows = db.prepare(`
    SELECT r.trade_key, r.status, r.grade, r.setup_id, s.name AS setup_name, r.planned_stop, r.planned_target, r.planned_risk_usd,
           r.stop_source, r.note, r.session, r.reviewed_at, r.created_at, r.updated_at
    FROM playbook_reviews r LEFT JOIN rc_setups s ON s.id = r.setup_id`).all() as Omit<StoredReview, 'tags'>[];
  const tags = db.prepare(`
    SELECT tt.trade_key, tt.tag_id AS id, COALESCE(t.name, tt.tag_name) AS name, COALESCE(t.kind, tt.tag_kind) AS kind
    FROM playbook_trade_tags tt LEFT JOIN rc_tags t ON t.id = tt.tag_id
    ORDER BY kind, name COLLATE NOCASE`).all() as Array<PlaybookTag & { trade_key: string }>;
  const tagsBy = new Map<string, PlaybookTag[]>();
  for (const { trade_key, ...tag } of tags) (tagsBy.get(trade_key) ?? tagsBy.set(trade_key, []).get(trade_key)!).push(tag);
  const reviews = new Map<string, StoredReview>();
  for (const r of rows) reviews.set(r.trade_key, { ...r, tags: tagsBy.get(r.trade_key) ?? [] });
  const entries = new Map(
    (db.prepare('SELECT uid, trade_key FROM playbook_entries WHERE trade_key IS NOT NULL').all() as { uid: string; trade_key: string }[])
      .map((e) => [e.trade_key, e.uid]),
  );
  const observed = new Map(
    (db.prepare('SELECT leg_key, account_id, symbol, stop, source, quantity, seen_at FROM playbook_observed_stops').all() as ObservedRow[])
      .map((o) => [o.leg_key, o]),
  );
  const setupNames = new Map(
    (db.prepare('SELECT id, name, active FROM rc_setups').all() as { id: number; name: string; active: number | null }[])
      .map((r) => [r.id, { name: r.name, active: r.active === 1 }]),
  );
  // What C3 counts: reviewed trades and unlinked entries that name an active setup, by tag.
  const tagged = db.prepare(`
    SELECT tt.tag_id, 'trade:' || r.trade_key AS item, r.setup_id
    FROM playbook_trade_tags tt JOIN playbook_reviews r ON r.trade_key = tt.trade_key JOIN rc_setups s ON s.id = r.setup_id
    WHERE s.active = 1
    UNION ALL
    SELECT et.tag_id, 'entry:' || e.uid AS item, e.setup_id
    FROM playbook_entry_tags et JOIN playbook_entries e ON e.uid = et.entry_uid JOIN rc_setups s ON s.id = e.setup_id
    WHERE e.trade_key IS NULL AND s.active = 1`).all() as Array<TaggedItem & { tag_id: number }>;
  const tagItems = new Map<number, TaggedItem[]>();
  for (const { tag_id, ...it } of tagged) (tagItems.get(tag_id) ?? tagItems.set(tag_id, []).get(tag_id)!).push(it);
  return { reviews, entries, cutoff: inboxCutoff(), sip: sipIndex(), regimes: regimeByDate(), observed, setupNames, tagItems };
}

/** The stop was the plan before the trade opened. A bare-date opened_at (no time of day) can't be ordered: allowed. */
function setBeforeEntry(setAt: string | null, openedAt: string): boolean {
  if (setAt == null) return false;
  if (!openedAt.includes('T')) return true;
  return Date.parse(setAt) <= Date.parse(openedAt);
}

/**
 * How long after its entry a leg's first observed stop still counts (D15). The
 * heat pass runs once a minute but sees a leg only once the fill sync has
 * stored it: every 2 minutes in the regular session, every 30 outside it
 * (src/history/snapshot-scheduler.ts). A stop placed with the entry is seen
 * within these; one first seen later (the first pass after a restart, an
 * evening futures entry first seen at the next morning's pass) may have been
 * trailed since, so it is never R's stop. By the entry's time: 9:30–16:00 ET
 * on a weekday, else the longer one.
 */
export const OBSERVED_WITHIN_MS = { regular: 15 * 60_000, other: 35 * 60_000 } as const;

/** 44 min, 1h 44m, 14h 05m. */
function delayText(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
}

/**
 * The stop R uses (C2, C4, D15): the session's active Stocks in Play stop for
 * the ticker (futures by family), when it was set before the trade opened,
 * the row's direction allows the trade's, and the trade is one leg of a stock
 * or a future; else the review's; else the first stop the heat pass saw on
 * the trade's single leg, when it saw it in the entry session, within
 * OBSERVED_WITHIN_MS of the entry and not after the trade closed (one first
 * seen later may be a moved stop, not the plan, or the next position's; a
 * bare-date entry can't be timed, so only its session is checked); else none.
 * A typed risk $ still overrides every one (riskOf). An option or multi-leg
 * trade carries the row for display but never takes its stop: it is the
 * underlying's price. An option's observed stop is its own (a broker stop
 * order on the contract).
 */
export function plannedStopOf(
  t: Pick<TradeSummary, 'asset_type' | 'symbol' | 'ticker' | 'session' | 'leg_count' | 'direction' | 'opened_at'> & { closed_at?: string | null },
  sipRows: Map<string, SipRef>,
  review: Pick<TradeReview, 'planned_stop'> | null,
  observed: Pick<ObservedRow, 'stop' | 'source' | 'seen_at'> | null = null,
): Pick<TradeSummary, 'planned_stop' | 'stop_source' | 'sip' | 'observed_stop'> {
  const key = t.asset_type === 'future' ? sipKeyOf(t.symbol) : sipKeyOf(t.ticker);
  const sip = sipRows.get(`${t.session}|${key}`) ?? null;
  const usable = !!sip && sip.stop != null && t.leg_count === 1 && (t.asset_type === 'equity' || t.asset_type === 'future')
    && (sip.direction == null || sip.direction === 'either' || sip.direction === t.direction)
    && setBeforeEntry(sip.stop_set_at, t.opened_at);
  const reviewed = review?.planned_stop != null;
  let observed_stop: ObservedStop | null = null;
  if (observed) {
    const seen = t.asset_type === 'future' ? futuresSessionOf(observed.seen_at) : etDateOf(observed.seen_at);
    // The heat pass runs on live positions, the book on the last sync: a row seen after the close (a bare-date
    // close can't be ordered) is the next position's stop, landed on this leg before the sync showed it closed.
    const afterClose = t.closed_at != null && t.closed_at.includes('T') && Date.parse(observed.seen_at) > Date.parse(t.closed_at);
    const lateBy = t.opened_at.includes('T') ? Date.parse(observed.seen_at) - Date.parse(t.opened_at) : NaN;
    const within = isRegularSession(new Date(t.opened_at)) ? OBSERVED_WITHIN_MS.regular : OBSERVED_WITHIN_MS.other;
    const why = t.leg_count > 1 ? 'a multi-leg trade takes a typed risk $'
      : usable ? 'the Stocks in Play stop comes first'
      : reviewed ? "the review's stop comes first"
      : afterClose ? 'first seen after the trade closed'
      : seen !== t.session ? `first seen ${seen ?? observed.seen_at}, after the entry session`
      : Number.isFinite(lateBy) && lateBy > within ? `first seen ${delayText(lateBy)} after the entry`
      : null;
    observed_stop = { stop: observed.stop, source: observed.source, seen_at: observed.seen_at, used: why == null, why_unused: why };
  }
  const used = observed_stop?.used === true;
  const planned_stop = usable ? sip!.stop : reviewed ? review!.planned_stop : used ? observed_stop!.stop : null;
  const stop_source = usable ? 'sip' : reviewed ? 'review' : used ? 'observed' : null;
  return { planned_stop, stop_source, sip, observed_stop };
}

/**
 * C3: a setup for a trade whose review names none, shown with its source and
 * never written. The session's Stocks in Play row for the ticker (an option's
 * underlying, a future's family) when it names an active setup; else the
 * active setup named by the most reviewed trades and unlinked entries that
 * share one of the trade's tags (ties by name), when at least two do.
 */
function setupSuggestionOf(t: Trade, review: TradeReview | null, sip: SipRef | null, s: Stored): SetupSuggestion | null {
  if (review?.setup_id != null) return null;
  const sipSetup = sip?.setup_id != null ? s.setupNames.get(sip.setup_id) : undefined;
  if (sip && sipSetup?.active) {
    return {
      setup_id: sip.setup_id!, setup_name: sipSetup.name, source: 'sip',
      detail: `on the ${sip.session_date} Stocks in Play (${sip.ticker}${sip.a_list ? ', A-list' : ''})`,
    };
  }
  const tags = review?.tags ?? [];
  if (!tags.length) return null;
  const self = `trade:${t.key}`;
  // Each item once, by its setup; the tags it was found under, in the trade's order.
  const items = new Map<string, number>();
  const shared: string[] = [];
  for (const tag of tags) {
    let hit = false;
    for (const it of s.tagItems.get(tag.id) ?? []) {
      if (it.item === self) continue;
      items.set(it.item, it.setup_id);
      hit = true;
    }
    if (hit) shared.push(tag.name);
  }
  const counts = new Map<number, number>();
  for (const id of items.values()) counts.set(id, (counts.get(id) ?? 0) + 1);
  let best: { id: number; n: number; name: string } | null = null;
  for (const [id, n] of counts) {
    const name = s.setupNames.get(id)?.name ?? '';
    if (!best || n > best.n || (n === best.n && name.localeCompare(best.name) < 0)) best = { id, n, name };
  }
  if (!best || best.n < 2) return null;
  return {
    setup_id: best.id, setup_name: best.name, source: 'tags',
    detail: `${best.n} of ${items.size} reviewed trades sharing its tags (${shared.join(', ')}) were ${best.name}`,
  };
}

const publicReview = (r: StoredReview): TradeReview => {
  const { session: _session, ...review } = r;
  return review;
};

/** Unrealized over the open legs' FIFO lots at the snapshot's marks; null unless every open leg is marked. */
function markOf(t: Trade, b: Book, marks: MarkIndex | null): TradeMark | null {
  if (!marks || t.status !== 'open') return null;
  let unrealized = 0;
  let at: string | null = null;
  let price: number | null = null;
  for (const leg of t.legs) {
    if (leg.status !== 'open') continue;
    const m = marks.get(`${leg.account_id}|${contractKey(leg.symbol, leg.asset_type)}`);
    if (!m || !Number.isFinite(m.price)) return null;
    at ??= m.at;
    price = m.price;
    for (const lot of b.openLots.get(leg.key) ?? []) {
      const value = m.price * lot.quantity * lot.multiplier;
      unrealized += lot.side === 'long' ? value - lot.basis : lot.basis - value;
    }
  }
  if (at == null) return null;
  return { price: t.leg_count === 1 ? price : null, unrealized, at };
}

function summaryOf(t: Trade, s: Stored, b: Book, marks: MarkIndex | null): TradeSummary {
  const { legs: _legs, fills: _fills, deliveries: _deliveries, ...base } = t;
  const stored = s.reviews.get(t.key);
  const review = stored ? publicReview(stored) : null;
  const plan = plannedStopOf(t, s.sip, review, s.observed.get(t.key) ?? null);
  const out: TradeSummary = {
    ...base,
    mark: markOf(t, b, marks),
    review,
    entry_uid: s.entries.get(t.key) ?? null,
    review_state: reviewStateOf(t, review, s.cutoff),
    ...plan,
    regime: s.regimes.get(t.session) ?? null,
    setup_suggestion: setupSuggestionOf(t, review, plan.sip, s),
  };
  // SIP → review → observed → null for the stop; a typed risk $ overrides them all.
  return Object.assign(out, riskOf(out, { planned_stop: plan.planned_stop, planned_risk_usd: review?.planned_risk_usd ?? null }));
}

function fullOf(t: Trade, s: Stored, b: Book, marks: MarkIndex | null): Trade {
  return { ...summaryOf(t, s, b, marks), legs: t.legs, fills: t.fills, deliveries: t.deliveries };
}

// ── Reading ──

const lastAt = (t: TradeSummary) => t.closed_at ?? t.opened_at;
const exercisedLast = (t: TradeSummary) => (t.flags.includes('exercised') ? 1 : 0);

function sortTrades(rows: TradeSummary[], sort: NonNullable<TradeQuery['sort']>): void {
  const byKey = (a: TradeSummary, b: TradeSummary) => a.key.localeCompare(b.key);
  switch (sort) {
    case 'oldest': rows.sort((a, b) => lastAt(a).localeCompare(lastAt(b)) || byKey(a, b)); break;
    // An exercised trade's net leaves out the exercised contracts: it sorts after every other trade.
    case 'net': rows.sort((a, b) => exercisedLast(a) - exercisedLast(b) || b.net - a.net || byKey(a, b)); break;
    case 'r': rows.sort((a, b) => (a.r == null ? 1 : 0) - (b.r == null ? 1 : 0) || (b.r ?? 0) - (a.r ?? 0) || byKey(a, b)); break;
    default: rows.sort((a, b) => lastAt(b).localeCompare(lastAt(a)) || byKey(a, b));
  }
}

export function listTrades(q: TradeQuery = {}, opts: { marks?: MarkIndex | null } = {}): TradeList {
  const b = currentBook();
  const s = loadStored();
  const marks = opts.marks ?? null;
  const now = new Date();
  const today = etToday(now);
  const rows: TradeSummary[] = [];
  const inTrip = q.trip !== undefined ? new Set(tripIndex().get(q.trip) ?? []) : null;
  for (const t of b.trades) {
    if (inTrip && !inTrip.has(t.key)) continue;
    if (q.status && t.status !== q.status) continue;
    if (q.account && t.account_tag !== q.account && t.account_id !== q.account) continue;
    if (q.timeframe && t.timeframe !== q.timeframe) continue;
    if (q.ticker && !tickerMatches(t, q.ticker)) continue;
    if (q.from || q.to) {
      const span = tradeSpan(t, { today, now });
      if (q.from && span.to < q.from) continue;
      if (q.to && span.from > q.to) continue;
    }
    const sum = summaryOf(t, s, b, marks);
    if (q.state && sum.review_state !== q.state) continue;
    if (q.setup !== undefined) {
      const id = sum.review?.setup_id ?? null;
      if (q.setup === 'none' ? id !== null : id !== q.setup) continue;
    }
    if (q.grade && sum.review?.grade !== q.grade) continue;
    if (q.linked !== undefined && (sum.entry_uid != null) !== q.linked) continue;
    rows.push(sum);
  }
  sortTrades(rows, q.sort ?? 'recent');
  const limit = Math.min(Math.max(Math.floor(q.limit ?? DEFAULT_LIMIT), 0), MAX_LIMIT);
  const offset = Math.max(Math.floor(q.offset ?? 0), 0);
  return { total: rows.length, cutoff: s.cutoff, trades: rows.slice(offset, offset + limit) };
}

/** A non-anchor leg key resolves to its trade. */
export function getTrade(key: string, opts: { marks?: MarkIndex | null } = {}): Trade | null {
  const b = currentBook();
  const t = b.byKey.get(key) ?? b.legTrade.get(key);
  return t ? fullOf(t, loadStored(), b, opts.marks ?? null) : null;
}

/** Trades by their exact trade keys (a leg key is not resolved), marks null. */
export function getTradesByKey(keys: string[]): Map<string, Trade> {
  const out = new Map<string, Trade>();
  if (!keys.length) return out;
  const b = currentBook();
  const s = loadStored();
  for (const k of keys) {
    const t = b.byKey.get(k);
    if (t) out.set(k, fullOf(t, s, b, null));
  }
  return out;
}

export function getTradeSummaries(keys: string[]): Map<string, TradeSummary> {
  const out = new Map<string, TradeSummary>();
  if (!keys.length) return out;
  const b = currentBook();
  const s = loadStored();
  for (const k of keys) {
    const t = b.byKey.get(k);
    if (t) out.set(k, summaryOf(t, s, b, null));
  }
  return out;
}

/** The one trade of a 'missing' review's account, contract and direction on its stored session that has no review. */
function suggestFor(key: string, session: string | null, b: Book, s: Stored): string | null {
  if (!session) return null;
  const p = key.split('|');
  if (p[0] !== 'E' || p.length < 5) return null;
  const account = p[1];
  const direction = p[p.length - 2];
  const symbol = p.slice(2, -2).join('|');
  const free = b.trades.filter((t) => !s.reviews.has(t.key) && t.legs.some((l) =>
    l.account_id === account && l.symbol === symbol && l.direction === direction && (t.session === session || l.session === session)));
  return free.length === 1 ? free[0].key : null;
}

export function getInbox(opts: { marks?: MarkIndex | null } = {}): InboxResponse {
  const b = currentBook();
  const s = loadStored();
  const marks = opts.marks ?? null;
  const all = b.trades.map((t) => summaryOf(t, s, b, marks));
  const items = all.filter((t) => t.review_state === 'inbox')
    .sort((x, y) => (x.closed_at ?? '').localeCompare(y.closed_at ?? '') || x.key.localeCompare(y.key));
  const open = all.filter((t) => t.status === 'open' && t.session >= s.cutoff)
    .sort((x, y) => x.opened_at.localeCompare(y.opened_at) || x.key.localeCompare(y.key));

  const orphans: OrphanReview[] = [];
  for (const [key, r] of s.reviews) {
    if (b.byKey.has(key)) continue;
    const holder = b.legTrade.get(key);
    orphans.push({
      trade_key: key,
      reason: holder ? 'leg' : 'missing',
      suggested_key: holder ? (s.reviews.has(holder.key) ? null : holder.key) : suggestFor(key, r.session, b, s),
      session: r.session,
      review: publicReview(r),
      entry_uid: s.entries.get(key) ?? null,
    });
  }
  orphans.sort((x, y) => x.review.updated_at.localeCompare(y.review.updated_at) || x.trade_key.localeCompare(y.trade_key));

  // Trades taken out of the inbox today. Dismissing history in bulk (trades closed before the cutoff, never in
  // the inbox) isn't reviewing: on ship day it would read "hundreds reviewed today".
  const today = etToday();
  let reviewedToday = 0;
  for (const [key, r] of s.reviews) {
    if (!r.reviewed_at || etDateOf(r.reviewed_at) !== today) continue;
    const t = b.byKey.get(key);
    if (r.status === 'dismissed' && t?.status === 'closed' && (t.close_session ?? '') < s.cutoff) continue;
    reviewedToday++;
  }
  return {
    cutoff: s.cutoff,
    items,
    open,
    orphans,
    unpaired: b.unpaired.filter((u) => u.session >= s.cutoff),
    counts: { inbox: items.length, history: all.filter((t) => t.review_state === 'history').length, reviewed_today: reviewedToday },
  };
}

/** Every unpaired close, newest first. */
export function listUnpaired(): UnpairedClose[] {
  const key = (u: UnpairedClose) => u.time ?? u.et_date;
  return [...currentBook().unpaired].sort((a, b) => key(b).localeCompare(key(a)) || b.fill_id.localeCompare(a.fill_id));
}

// ── Marks ──

/** The dashboard snapshot's marks, by account and contract. Imported lazily: loading this module loads no broker code. */
async function snapshotMarks(): Promise<MarkIndex | null> {
  const { getDashboardSnapshot } = await import('../engine/portfolio');
  const snap = await getDashboardSnapshot();
  const at = new Date(snap.timestamp).toISOString();
  const out: MarkIndex = new Map();
  for (const p of snap.positions) {
    if (!Number.isFinite(p.currentPrice)) continue;
    out.set(`${p.accountId}|${contractKey(p.symbol, p.assetType)}`, { price: p.currentPrice, at });
  }
  return out;
}

let marksLoader: () => Promise<MarkIndex | null> = snapshotMarks;

/** The current marks loader, raced against `timeoutMs`; null on failure or timeout. */
export async function loadMarks(timeoutMs = 4000): Promise<MarkIndex | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    return await Promise.race([marksLoader(), timeout]);
  } catch (err) {
    console.warn('[playbook] marks unavailable:', String(err));
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Replace the marks source (tests: `async () => null`); null restores the default (the dashboard snapshot). */
export function setMarksLoader(fn: (() => Promise<MarkIndex | null>) | null): void {
  marksLoader = fn ?? snapshotMarks;
}
