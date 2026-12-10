/**
 * Playbook Phase 2: trades from the stored fills. Pure: no database, and no
 * clock except the `today` / `now` passed in.
 *
 * There is no second matcher here. The legs read the tax desk's FIFO match
 * (src/tax/lots.ts fifoLots, through taxModel().fifo): per account, contract
 * and side, a leg (an "episode") runs from flat to flat, and its P&L is the
 * FIFO lots it opened. Legs a broker order opened together (a spread) are one
 * trade; hand-made merges and splits (playbook_leg_links) override that.
 * Nothing is stored: trades-data.ts builds them on read and attaches reviews.
 * Research and journaling only; nothing here touches orders.
 */
import { getFuturesRootSymbol } from '../config/constants';
import { openFillOf } from '../discipline/ledger';
import { etDay, oneDay, sessionDay } from '../discipline/rules';
import { groupLots, tripKeyOf, type LotRow } from '../db/round-trips';
import { contractMultiplier, futuresOptionParts, normName, optionTerms, underlyingName } from '../tax/instruments';
import type { ExercisedOption, FifoResult, TaxFill, TaxLot } from '../tax/lots';
import { etWallOf, etWallToUtcIso } from '../util/et-wall';
import { nextTradingDay } from '../util/market-hours';
import {
  fmtPrice,
  type FillAction, type ReviewState, type RiskNote, type Trade, type TradeAsset, type TradeBroker, type TradeDirection,
  type TradeFill, type TradeFlag, type TradeLeg, type TradeReview, type TradeSummary, type UnpairedClose,
} from './trade-types';

/** A stored fill as the trade builder reads it: the tax desk's columns plus the order id and multiplier. */
export interface PbFill extends TaxFill { order_id: string | null; multiplier: number }
export interface LegLink { episode_key: string; anchor_key: string; updated_at: string }

const EPS = 1e-9;
const FLAG_ORDER: TradeFlag[] = ['expiry_assumed', 'expiry_unverified', 'exercised', 'orphan_close', 'fees_unknown', 'manual_group'];
/** fifoLots' order key (lots.ts timeKey): the fill time, else its date. */
const timeKey = (f: { time: string | null; et_date: string | null }) => f.time ?? f.et_date ?? '';
/** The ET date of an opened_at / closed_at (UTC ISO, or a bare date). */
const etOf = (iso: string) => (iso.includes('T') ? etDay(iso.slice(0, 10), iso) : iso.slice(0, 10)) ?? iso.slice(0, 10);

/** fills.order_id, else (TradeStation, before the sync backfills it) the OrderID inside 'tradestation-<OrderID>-<leg>'. */
export function orderIdOf(f: { fill_id: string; broker: string; order_id: string | null }): string | null {
  if (f.order_id != null && f.order_id !== '') return f.order_id;
  if (f.broker === 'tradestation') {
    const m = /^tradestation-(\d+)-\d+$/.exec(f.fill_id);
    if (m) return m[1];
  }
  return null;
}

function actionOf(assetType: string, effect: 'open' | 'close', side: 'buy' | 'sell'): FillAction {
  if (assetType === 'option') {
    if (effect === 'open') return side === 'buy' ? 'buy_to_open' : 'sell_to_open';
    return side === 'sell' ? 'sell_to_close' : 'buy_to_close';
  }
  if (effect === 'open') return side === 'buy' ? 'buy' : 'short';
  return side === 'sell' ? 'sell' : 'cover';
}

const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => (m.get(k) ?? m.set(k, []).get(k)!).push(v);

interface LegBuild {
  account_id: string;
  account_tag: string;
  broker: TradeBroker;
  symbol: string;
  asset_type: TradeAsset;
  direction: TradeDirection;
  opens: PbFill[];
  rows: TradeFill[];
  running: number;
  qtyMax: number;
  closedAt: string | null;
  closeSession: string | null;
  orphan: boolean;
}

// ── Legs ──

/**
 * The legs (flat-to-flat episodes) of every account, contract and side, over
 * the fills in FIFO's own order (seq, then a stable sort by time). An opening
 * fill adds its whole quantity; a closing fill takes away only what FIFO
 * matched to the side's lots (an unmatched part opened before the store began
 * and is left out); options FIFO took as expired or exercised close last, at
 * 16:00 ET on the expiry. A wholly unmatched close while the side is flat
 * belongs to no leg. A same-instant flip is two legs, one per side.
 */
export function buildLegs(fifo: FifoResult, fills: PbFill[]): TradeLeg[] {
  const live = fills.filter((f) => f.asset_type !== 'crypto');
  const ordered = [...live].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  ordered.sort((a, b) => timeKey(a).localeCompare(timeKey(b)));
  const groups = new Map<string, PbFill[]>();
  for (const f of ordered) push(groups, `${f.account_id}|${f.symbol}`, f);

  const fillById = new Map(live.map((f) => [f.fill_id, f]));
  const lotsByClose = new Map<string, TaxLot[]>();
  const lotsByOpen = new Map<string, TaxLot[]>();
  for (const l of fifo.lots) {
    if (l.closeFillId) push(lotsByClose, l.closeFillId, l);
    push(lotsByOpen, l.openFillId, l);
  }
  const exercisedByOpen = new Map<string, ExercisedOption[]>();
  for (const x of fifo.exercised) push(exercisedByOpen, x.openFillId, x);
  const unmatched = new Set(fifo.unmatched.map((u) => u.fillId));

  const legOfOpen = new Map<string, LegBuild>();
  const built: LegBuild[] = [];
  const row = (b: LegBuild, f: PbFill, effect: 'open' | 'close', quantity: number, fees: number | null): TradeFill => ({
    fill_id: f.fill_id,
    order_id: orderIdOf(f),
    broker: f.broker as TradeBroker,
    leg_key: '',
    symbol: f.symbol,
    asset_type: b.asset_type,
    time: f.time,
    et_date: etDay(f.et_date, f.time) ?? '',
    session: sessionDay(f.asset_type, f.et_date, f.time) ?? '',
    effect,
    side: f.side,
    action: actionOf(f.asset_type, effect, f.side),
    quantity,
    price: f.price,
    fees,
    multiplier: contractMultiplier(f.symbol, f.asset_type),
  });
  const takeAway = (b: LegBuild, q: number, at: string, session: string) => {
    b.running -= q;
    if (b.running <= EPS && b.closedAt == null) { b.closedAt = at; b.closeSession = session; }
  };

  for (const group of groups.values()) {
    for (const direction of ['long', 'short'] as const) {
      const openSide = direction === 'long' ? 'buy' : 'sell';
      let cur: LegBuild | null = null;
      const mine: LegBuild[] = [];
      for (const f of group) {
        const qty = Math.abs(f.quantity);
        if (!(qty > 0)) continue;
        if (f.effect === 'open') {
          if (f.side !== openSide) continue;
          if (!cur) {
            cur = {
              account_id: f.account_id, account_tag: f.account_tag, broker: f.broker as TradeBroker, symbol: f.symbol,
              asset_type: f.asset_type as TradeAsset, direction, opens: [], rows: [], running: 0, qtyMax: 0,
              closedAt: null, closeSession: null, orphan: false,
            };
            built.push(cur);
            mine.push(cur);
          }
          cur.opens.push(f);
          cur.running += qty;
          cur.qtyMax = Math.max(cur.qtyMax, cur.running);
          legOfOpen.set(f.fill_id, cur);
          cur.rows.push(row(cur, f, 'open', qty, f.fees));
          continue;
        }
        // A sell closes longs, a buy closes shorts (fifoLots' rule).
        if (f.side === openSide) continue;
        const matched = lotsByClose.get(f.fill_id);
        if (!matched?.length) continue;
        const per = new Map<LegBuild, number>();
        for (const l of matched) {
          const leg = legOfOpen.get(l.openFillId);
          if (leg) per.set(leg, (per.get(leg) ?? 0) + l.quantity);
        }
        for (const [leg, q] of per) {
          leg.rows.push(row(leg, f, 'close', q, f.fees == null ? null : (f.fees * q) / qty));
          if (unmatched.has(f.fill_id)) leg.orphan = true;
          takeAway(leg, q, timeKey(f), sessionDay(f.asset_type, f.et_date, f.time) ?? '');
        }
        if (cur && cur.running <= EPS) cur = null;
      }
      // After the last fill: what FIFO closed at expiry (no broker fill), in the legs' opening order.
      for (const leg of mine) {
        for (const o of leg.opens) {
          for (const l of lotsByOpen.get(o.fill_id) ?? []) {
            if (!l.expiredAssumed) continue;
            leg.rows.push(expiryRow(leg, 'expired', l.sold, l.quantity, l.cashSettledAt ?? 0));
            takeAway(leg, l.quantity, etWallToUtcIso(l.sold, '16:00'), l.sold);
          }
          for (const x of exercisedByOpen.get(o.fill_id) ?? []) {
            leg.rows.push(expiryRow(leg, 'exercised', x.expiry, x.quantity, 0));
            takeAway(leg, x.quantity, etWallToUtcIso(x.expiry, '16:00'), x.expiry);
          }
        }
      }
    }
  }

  const legs = built.map((b) => finalizeLeg(b, { fillById, lotsByOpen, exercisedByOpen }));
  return legs.sort((a, b) => a.opened_at.localeCompare(b.opened_at) || a.key.localeCompare(b.key));
}

function expiryRow(b: LegBuild, action: 'expired' | 'exercised', expiry: string, quantity: number, price: number): TradeFill {
  return {
    fill_id: null, order_id: null, broker: b.broker, leg_key: '', symbol: b.symbol, asset_type: b.asset_type,
    time: etWallToUtcIso(expiry, '16:00'), et_date: expiry, session: expiry, effect: 'close',
    side: b.direction === 'long' ? 'sell' : 'buy', action, quantity, price, fees: 0,
    multiplier: contractMultiplier(b.symbol, b.asset_type),
  };
}

function finalizeLeg(
  b: LegBuild,
  ix: { fillById: Map<string, PbFill>; lotsByOpen: Map<string, TaxLot[]>; exercisedByOpen: Map<string, ExercisedOption[]> },
): TradeLeg {
  const first = b.opens[0];
  // Stable across a re-sync that renumbers seq: the smallest id among the opens at the leg's first instant.
  const t0 = timeKey(first);
  const keyFill = b.opens.filter((f) => timeKey(f) === t0).map((f) => f.fill_id).sort()[0];
  const key = `E|${b.account_id}|${b.symbol}|${b.direction}|${keyFill}`;
  for (const r of b.rows) r.leg_key = key;

  const mult = contractMultiplier(b.symbol, b.asset_type);
  const dir = b.direction === 'long' ? 1 : -1;
  const lots = b.opens.flatMap((f) => ix.lotsByOpen.get(f.fill_id) ?? []);
  let gross = 0;
  let net = 0;
  for (const l of lots) {
    const openPx = ix.fillById.get(l.openFillId)?.price ?? 0;
    const closePx = l.closeFillId ? (ix.fillById.get(l.closeFillId)?.price ?? 0) : (l.cashSettledAt ?? 0);
    gross += dir * (closePx - openPx) * l.quantity * mult;
    net += l.pnl;
  }

  const opens = b.rows.filter((r) => r.effect === 'open');
  const exits = b.rows.filter((r) => r.effect === 'close' && r.action !== 'exercised');
  const avg = (rows: TradeFill[]) => {
    const q = rows.reduce((s, r) => s + r.quantity, 0);
    return q > 0 ? rows.reduce((s, r) => s + r.price * r.quantity, 0) / q : null;
  };

  const flags = new Set<TradeFlag>();
  for (const l of lots) {
    if (l.expiredAssumed) {
      flags.add('expiry_assumed');
      if (l.expiryClose == null) flags.add('expiry_unverified');
    }
    if (l.feesUnknown) flags.add('fees_unknown');
  }
  if (b.opens.some((f) => (ix.exercisedByOpen.get(f.fill_id) ?? []).length > 0)) flags.add('exercised');
  if (b.orphan) flags.add('orphan_close');
  if (b.rows.some((r) => r.fill_id != null && r.fees == null)) flags.add('fees_unknown');

  const terms = b.asset_type === 'option' ? optionTerms(b.symbol) : null;
  const openQty = b.running > EPS ? b.running : 0;
  return {
    key,
    account_id: b.account_id,
    account_tag: b.account_tag,
    broker: b.broker,
    symbol: b.symbol,
    asset_type: b.asset_type,
    underlying: underlyingName(b.symbol, b.asset_type),
    option: terms ? { underlying: terms.underlying, expiry: terms.expiry, right: terms.type, strike: terms.strike } : null,
    direction: b.direction,
    status: openQty > EPS ? 'open' : 'closed',
    opened_at: t0,
    closed_at: openQty > EPS ? null : b.closedAt,
    session: sessionDay(first.asset_type, first.et_date, first.time) ?? '',
    close_session: openQty > EPS ? null : b.closeSession,
    qty_max: b.qtyMax,
    open_qty: openQty,
    avg_entry: avg(opens) ?? 0,
    avg_exit: avg(exits),
    multiplier: mult,
    gross,
    fees: gross - net,
    net,
    flags: FLAG_ORDER.filter((f) => flags.has(f)),
    fills: b.rows,
  };
}

// ── Grouping ──

class UnionFind {
  private p: number[];
  constructor(n: number) { this.p = Array.from({ length: n }, (_, i) => i); }
  find(i: number): number {
    while (this.p[i] !== i) { this.p[i] = this.p[this.p[i]]; i = this.p[i]; }
    return i;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.p[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

const byOpen = (a: TradeLeg, b: TradeLeg) => a.opened_at.localeCompare(b.opened_at) || a.key.localeCompare(b.key);

/**
 * Both legs were open at once: the same opening instant, or overlapping
 * [opened, closed) spans. One Schwab working order can fill a spread, see it
 * closed flat and fill it again; only the legs it opened together join.
 */
function openTogether(a: TradeLeg, b: TradeLeg): boolean {
  const ao = Date.parse(a.opened_at);
  const bo = Date.parse(b.opened_at);
  if (ao === bo) return true;
  const ac = a.closed_at ? Date.parse(a.closed_at) : Infinity;
  const bc = b.closed_at ? Date.parse(b.closed_at) : Infinity;
  return Math.max(ao, bo) < Math.min(ac, bc);
}

/**
 * Legs into trades. Automatically: two legs of one account on DIFFERENT
 * contracts join when an opening fill of each came from the same broker order
 * while both were open (a spread; never two episodes of one contract, directly
 * or through another leg of the order, which a Schwab working order filled
 * across a flat would otherwise join; a roll's closing leg never joins, since
 * only opening fills count). Then the hand-made rows, each of which decides
 * where its episode goes, so its order edges no longer count: 'solo' keeps it
 * alone, any other row joins it to the group holding its anchor (a row whose
 * anchor is gone does nothing, and is kept). A leg split out of a spread and
 * merged elsewhere therefore never brings its old partner along.
 * A trade's key is its earliest-opened leg's, so a leg joining later never
 * re-keys a saved review.
 */
export function groupLegs(legs: TradeLeg[], links: LegLink[], opts: { today: string; now: Date }): Trade[] {
  const idx = new Map(legs.map((l, i) => [l.key, i]));
  // The rows that apply: anchor null = 'solo'.
  const rows: { e: number; a: number | null }[] = [];
  for (const r of links) {
    const e = idx.get(r.episode_key);
    if (e === undefined) continue;
    if (r.anchor_key === 'solo') { rows.push({ e, a: null }); continue; }
    const a = idx.get(r.anchor_key);
    if (a !== undefined && a !== e) rows.push({ e, a });
  }
  const hand = new Set(rows.map((r) => r.e));

  const uf = new UnionFind(legs.length);
  const byOrder = new Map<string, number[]>();
  legs.forEach((l, i) => {
    if (hand.has(i)) return;
    for (const f of l.fills) {
      if (f.effect !== 'open' || !f.order_id) continue;
      const list = byOrder.get(`${l.account_id}|${f.order_id}`) ?? [];
      if (!list.includes(i)) list.push(i);
      byOrder.set(`${l.account_id}|${f.order_id}`, list);
    }
  });
  for (const list of byOrder.values()) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const x = legs[list[a]];
        const y = legs[list[b]];
        if (x.symbol !== y.symbol && openTogether(x, y)) uf.union(list[a], list[b]);
      }
    }
  }

  const touched = new Set<number>();
  for (const r of rows) {
    touched.add(r.e);
    if (r.a === null) continue;
    touched.add(r.a);
    uf.union(r.e, r.a);
  }
  const groups = new Map<number, number[]>();
  legs.forEach((_, i) => push(groups, uf.find(i), i));

  const trades: Trade[] = [];
  for (const members of groups.values()) {
    const manual = members.some((i) => touched.has(i));
    const grouping = manual ? 'manual' : members.length === 1 ? 'single' : 'order';
    trades.push(buildTrade(members.map((i) => legs[i]), grouping, opts));
  }
  return trades.sort((a, b) => a.opened_at.localeCompare(b.opened_at) || a.key.localeCompare(b.key));
}

function tickerOf(l: TradeLeg): string {
  if (l.asset_type === 'future') return getFuturesRootSymbol(l.symbol);
  if (l.asset_type === 'option') {
    if (l.option) return normName(l.option.underlying);
    const fop = futuresOptionParts(l.symbol);
    if (fop) return fop.futuresRoot ?? `/${fop.code}`;
    return l.underlying;
  }
  return l.symbol;
}

const legDisplay = (l: TradeLeg) => l.symbol.trim().replace(/\s+/g, ' ');

/** One equity / index option as '<underlying> <yymmdd> <C|P><strike>', the way a spread reads ('NBIS 271217 C180/C230'). */
const optionDisplay = (o: NonNullable<TradeLeg['option']>) =>
  `${o.underlying} ${o.expiry.slice(2).replace(/-/g, '')} ${o.right === 'call' ? 'C' : 'P'}${o.strike}`;

/**
 * The trade's label. Display only: keys, search (tickerMatches) and storage read
 * the contract symbol. A single equity / index option reads like a spread's legs
 * whichever broker spelled it (TradeStation 'PLTR 261127C165' and Schwab's OCC
 * 'MSFT  261218P00490000' alike); futures options and anything unparsed show the
 * symbol as stored.
 */
function displayOf(legs: TradeLeg[]): string {
  if (legs.length === 1) return legs[0].option ? optionDisplay(legs[0].option) : legDisplay(legs[0]);
  const terms = legs.map((l) => l.option);
  if (terms.every((o) => o != null)
    && new Set(terms.map((o) => o!.underlying)).size === 1 && new Set(terms.map((o) => o!.expiry)).size === 1) {
    const o0 = terms[0]!;
    const strikes = [...terms].sort((a, b) => a!.strike - b!.strike || a!.right.localeCompare(b!.right))
      .map((o) => `${o!.right === 'call' ? 'C' : 'P'}${o!.strike}`);
    return `${o0.underlying} ${o0.expiry.slice(2).replace(/-/g, '')} ${strikes.join('/')}`;
  }
  return legs.map(legDisplay).join(' + ');
}

function buildTrade(members: TradeLeg[], grouping: 'single' | 'order' | 'manual', opts: { today: string; now: Date }): Trade {
  const legs = [...members].sort(byOpen);
  const anchor = legs[0];
  const one = legs.length === 1;
  const status = legs.some((l) => l.status === 'open') ? 'open' : 'closed';
  const last = status === 'closed'
    ? legs.reduce((m, l) => ((l.closed_at ?? '') > (m.closed_at ?? '') ? l : m))
    : null;
  const opened_at = anchor.opened_at;
  const closed_at = last?.closed_at ?? null;
  const session = anchor.session;
  const close_session = last?.close_session ?? null;

  let direction: TradeDirection = anchor.direction;
  if (!one) {
    // Net premium (or cash) to open: a debit is long, a credit short.
    let flow = 0;
    for (const l of legs) for (const f of l.fills) if (f.effect === 'open') flow += (f.side === 'buy' ? -1 : 1) * f.price * f.quantity * f.multiplier;
    direction = flow < 0 ? 'long' : 'short';
  }

  const start = { session, et: etOf(opened_at) };
  const end = closed_at && close_session
    ? { session: close_session, et: etOf(closed_at) }
    : { session: sessionDay(anchor.asset_type, opts.today, opts.now.toISOString()) ?? opts.today, et: opts.today };
  const timeframe = oneDay(start, end) ? 'intraday' : 'swing';

  const fills = legs
    .flatMap((l, li) => l.fills.map((f, fi) => ({ f, li, fi })))
    .sort((a, b) => timeKey(a.f).localeCompare(timeKey(b.f)) || a.li - b.li || a.fi - b.fi)
    .map((x) => x.f);
  const flagSet = new Set(legs.flatMap((l) => l.flags));
  if (grouping === 'manual') flagSet.add('manual_group');
  const gross = legs.reduce((s, l) => s + l.gross, 0);
  const net = legs.reduce((s, l) => s + l.net, 0);

  const t: Trade = {
    key: anchor.key,
    account_id: anchor.account_id,
    account_tag: anchor.account_tag,
    broker: anchor.broker,
    symbol: anchor.symbol,
    ticker: tickerOf(anchor),
    display: displayOf(legs),
    underlying: anchor.underlying,
    asset_type: anchor.asset_type,
    direction,
    status,
    timeframe,
    opened_at,
    closed_at,
    session,
    close_session,
    hold_minutes: closed_at && opened_at.includes('T') && closed_at.includes('T')
      ? Math.round((Date.parse(closed_at) - Date.parse(opened_at)) / 60_000) : null,
    leg_count: legs.length,
    grouping,
    qty_max: one ? anchor.qty_max : null,
    avg_entry: one ? anchor.avg_entry : null,
    avg_exit: one ? anchor.avg_exit : null,
    multiplier: one ? anchor.multiplier : null,
    open_qty: one ? anchor.open_qty : null,
    gross,
    fees: legs.reduce((s, l) => s + l.fees, 0),
    net,
    mark: null,
    risk_usd: null,
    r: null,
    r_provisional: false,
    risk_note: null,
    // Phase 3's planned stop and regime read the checklist tables per request, never here.
    planned_stop: null,
    stop_source: null,
    sip: null,
    regime: null,
    observed_stop: null,
    setup_suggestion: null,
    flags: FLAG_ORDER.filter((f) => flagSet.has(f)),
    trip_keys: [],
    fill_count: fills.length,
    review_state: 'open',
    review: null,
    entry_uid: null,
    legs,
    fills,
    deliveries: [],
  };
  Object.assign(t, riskOf(t, null));
  t.review_state = reviewStateOf(t, null, '0000-00-00');
  return t;
}

// ── Round trips ──

/** Leg key → the date-chained round trips (round-trips.ts tripKeyOf) its closed_trades lots sit in, sorted. */
export function tripKeysOf(legs: TradeLeg[], lots: LotRow[], fillIds: Set<string>): Map<string, string[]> {
  const legOfOpen = new Map<string, string>();
  for (const l of legs) for (const f of l.fills) if (f.effect === 'open' && f.fill_id) legOfOpen.set(f.fill_id, l.key);
  const keys = new Map<string, Set<string>>();
  for (const group of groupLots(lots)) {
    const trip = tripKeyOf(group);
    for (const lot of group) {
      const open = openFillOf(lot.trade_id, lot.broker, fillIds);
      const leg = open ? legOfOpen.get(open) : undefined;
      if (leg) (keys.get(leg) ?? keys.set(leg, new Set()).get(leg)!).add(trip);
    }
  }
  return new Map([...keys].map(([k, v]) => [k, [...v].sort()]));
}

// ── Risk, R and review state ──

/**
 * R on signed per-unit risk. A typed risk $ wins; a multi-leg trade has R
 * only from one; otherwise the planned stop against the average entry, in the
 * traded instrument's own price (an option's premium, never its underlying).
 * A stop at or past the entry (trailed) gives no R. An exercised leg leaves
 * the P&L incomplete, so no R. An open trade with a mark gets a provisional R.
 */
export function riskOf(
  t: TradeSummary, review: Pick<TradeReview, 'planned_stop' | 'planned_risk_usd'> | null,
): Pick<TradeSummary, 'risk_usd' | 'r' | 'r_provisional' | 'risk_note'> {
  let risk: number | null = null;
  let note: RiskNote | null = null;
  const typed = review?.planned_risk_usd;
  const stop = review?.planned_stop;
  if (typed != null && typed > 0) risk = typed;
  else if (t.leg_count > 1) note = 'typed_only';
  else if (stop == null) note = 'no_stop';
  else {
    const entry = t.avg_entry ?? 0;
    const perUnit = t.direction === 'long' ? entry - stop : stop - entry;
    if (!(perUnit > 0)) note = 'stop_beyond_entry';
    else risk = perUnit * (t.qty_max ?? 0) * (t.multiplier ?? 1);
  }
  if (t.flags.includes('exercised')) return { risk_usd: risk, r: null, r_provisional: false, risk_note: 'pnl_incomplete' };
  let r: number | null = null;
  let provisional = false;
  if (risk != null && risk > 0) {
    if (t.status === 'closed') r = t.net / risk;
    else if (t.mark) { r = (t.net + t.mark.unrealized) / risk; provisional = true; }
  }
  return { risk_usd: risk, r, r_provisional: provisional, risk_note: note };
}

/** Its review's status when that isn't 'inbox'; else open, or inbox / history by the close against the cutoff. */
export function reviewStateOf(
  t: Pick<TradeSummary, 'status' | 'close_session'>, review: Pick<TradeReview, 'status'> | null, cutoff: string,
): ReviewState {
  if (review && review.status !== 'inbox') return review.status;
  if (t.status === 'open') return 'open';
  return (t.close_session ?? '') >= cutoff ? 'inbox' : 'history';
}

// ── The fill timeline (pre-fills an entry's Trade Management on promote) ──

const ACTION_WORDS: Record<FillAction, string> = {
  buy: 'Buy', sell: 'Sell', short: 'Sell short', cover: 'Cover',
  buy_to_open: 'Buy to open', sell_to_close: 'Sell to close', sell_to_open: 'Sell to open', buy_to_close: 'Buy to close',
  expired: 'Expired (assumed)', exercised: 'Exercised/assigned (check statement)',
};

function money(n: number, signed: boolean): string {
  const c = Math.round(n * 100) / 100;
  const s = `$${Math.abs(c).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return c < 0 ? `-${s}` : signed ? `+${s}` : s;
}

const qtyText = (q: number) => String(Number(q.toFixed(8)));

/** The fills as a markdown table plus the money line; deterministic (times ET, prices as fmtPrice prints them). */
export function fillTimelineMarkdown(t: Trade): string {
  const lines = [
    '**Fills** (times ET; TradeStation shows one line per order, at completion)',
    '',
    '| Time | Leg | Action | Qty | Price | Fees |',
    '|---|---|---|---:|---:|---:|',
  ];
  for (const f of t.fills) {
    const time = f.time ? etWallOf(Date.parse(f.time)).replace('T', ' ') : f.et_date;
    const fees = f.fees == null ? '—' : f.fees.toFixed(2);
    lines.push(`| ${time} | ${f.symbol} | ${ACTION_WORDS[f.action]} | ${qtyText(f.quantity)} | ${fmtPrice(f.price)} | ${fees} |`);
  }
  let money$ = `Gross ${money(t.gross, true)} · fees ${money(t.fees, false)} · net ${money(t.net, true)}`;
  if (t.r != null) money$ += ` · R ${t.r < 0 ? '-' : '+'}${Math.abs(t.r).toFixed(2)}`;
  if (t.status === 'open') money$ += ' (still open)';
  if (t.flags.includes('exercised')) money$ += ' · exercise not counted (check the statement)';
  lines.push('', money$);
  return lines.join('\n');
}

// ── Search and date span ──

/**
 * Index option roots that stand for their index: the weekly / PM-settled
 * series (SPXW, NDXP, RUTW, VIXW) are the index everywhere else in the app
 * (barsSymbolFor charts SPXW on $SPX.X; the tax desk calls them SPX options).
 * XSP (mini-SPX, a tenth the size) is its own product and stays apart.
 */
const INDEX_OF_ROOT: Record<string, string> = { SPXW: 'SPX', NDXP: 'NDX', RUTW: 'RUT', VIXW: 'VIX' };
const indexName = (n: string) => INDEX_OF_ROOT[n] ?? n;

/**
 * The one ticker search rule (listTrades, the link picker, linked entries):
 * normName equality with the trade's ticker, its anchor contract or any leg's
 * contract, an index option's root read as its index ('SPX' and '$SPX.X'
 * find SPXW options, 'SPXW' finds SPX monthlies). Never a prefix: 'MU' finds
 * MU and MU options, not MUR; 'SPX' never finds SPXL.
 */
export function tickerMatches(t: Pick<TradeSummary, 'ticker' | 'symbol'> & { legs?: Pick<TradeLeg, 'symbol'>[] }, q: string): boolean {
  const n = normName(q);
  if (!n) return false;
  const ticker = normName(t.ticker);
  if (n === ticker || n === normName(t.symbol) || indexName(n) === indexName(ticker)) return true;
  return (t.legs ?? []).some((l) => normName(l.symbol) === n);
}

/** The sessions a trade covers, for the from/to filter (§4.5): closed → [session, close_session]; open → [session, max(session, sessionDay(asset_type, today, now.toISOString()))]. */
export function tradeSpan(
  t: Pick<TradeSummary, 'status' | 'session' | 'close_session' | 'asset_type'>, opts: { today: string; now: Date },
): { from: string; to: string } {
  if (t.status === 'closed' && t.close_session) return { from: t.session, to: t.close_session };
  const now = sessionDay(t.asset_type, opts.today, opts.now.toISOString()) ?? opts.today;
  return { from: t.session, to: now > t.session ? now : t.session };
}

// ── Closes with no stored opening fill ──

function sessionsAfter(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < n; i++) d = nextTradingDay(d);
  return d;
}

/**
 * Every closing quantity FIFO found no stored open for (fifo.unmatched):
 * opened before the store began, or shares an exercise or assignment
 * delivered (no fill exists for a delivery). An equity close that fits an
 * exercised option leg of the same account and underlying (within 5 sessions
 * of its expiry, on the delivered side, with shares left to explain) is
 * marked `likely_exercise` and pushed onto that trade's `deliveries`. Oldest
 * first. No P&L: the basis is the strike plus the premium, the statement's.
 */
export function unpairedCloses(fifo: FifoResult, fills: PbFill[], legs: TradeLeg[], trades: Trade[]): UnpairedClose[] {
  const fillById = new Map(fills.map((f) => [f.fill_id, f]));
  const tradeOfLeg = new Map<string, Trade>();
  for (const t of trades) for (const l of t.legs) tradeOfLeg.set(l.key, t);
  const legsOfClose = new Map<string, string[]>();
  for (const l of legs) for (const f of l.fills) if (f.effect === 'close' && f.fill_id) push(legsOfClose, f.fill_id, l.key);

  const exercised = legs
    .filter((l) => l.option && l.fills.some((f) => f.action === 'exercised'))
    .map((l) => {
      const contracts = l.fills.filter((f) => f.action === 'exercised').reduce((s, f) => s + f.quantity, 0);
      return { leg: l, contracts, left: contracts * 100 };
    })
    .sort((a, b) => a.leg.option!.expiry.localeCompare(b.leg.option!.expiry) || a.leg.key.localeCompare(b.leg.key));

  const rows = fifo.unmatched
    .map((u) => ({ u, f: fillById.get(u.fillId) }))
    .filter((x): x is { u: (typeof fifo.unmatched)[number]; f: PbFill } => x.f != null)
    .sort((a, b) => timeKey(a.f).localeCompare(timeKey(b.f)) || a.f.fill_id.localeCompare(b.f.fill_id));

  const out: UnpairedClose[] = [];
  for (const { u, f } of rows) {
    const session = sessionDay(f.asset_type, f.et_date, f.time) ?? '';
    const paired = legsOfClose.get(f.fill_id)?.[0];
    const u$: UnpairedClose = {
      fill_id: f.fill_id,
      account_id: f.account_id,
      account_tag: f.account_tag,
      broker: f.broker as TradeBroker,
      symbol: f.symbol,
      asset_type: f.asset_type as TradeAsset,
      time: f.time,
      et_date: etDay(f.et_date, f.time) ?? '',
      session,
      side: f.side,
      quantity: u.quantity,
      fill_quantity: Math.abs(f.quantity),
      price: f.price,
      trade_key: paired ? (tradeOfLeg.get(paired)?.key ?? null) : null,
      likely_exercise: null,
    };
    if (f.asset_type === 'equity') {
      for (const x of exercised) {
        const o = x.leg.option!;
        if (x.leg.account_id !== f.account_id || normName(o.underlying) !== normName(f.symbol)) continue;
        if (!(o.expiry <= session && session <= sessionsAfter(o.expiry, 5))) continue;
        // A long call or a short put delivers long shares (closed by a sell); a long put or a short call, short ones.
        const deliversLong = (o.right === 'call') === (x.leg.direction === 'long');
        if (f.side !== (deliversLong ? 'sell' : 'buy')) continue;
        if (x.left + EPS < u.quantity) continue;
        x.left -= u.quantity;
        const t = tradeOfLeg.get(x.leg.key);
        if (!t) continue;
        u$.likely_exercise = { leg_key: x.leg.key, trade_key: t.key, option_symbol: x.leg.symbol, expiry: o.expiry, contracts: x.contracts };
        t.deliveries.push(u$);
        break;
      }
    }
    out.push(u$);
  }
  return out;
}
