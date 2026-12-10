import { fetchTSFilledOrdersForSync, TSOrder } from '../brokers/tradestation/orders';
import { fetchSchwabTransactionsForSync, SchwabTransaction } from '../brokers/schwab/transactions';
import { getAccountById } from '../config/accounts';
import { getDb } from '../db/schema';
import { contractMultiplier } from '../tax/instruments';
import { replaceBrokerTrades, ClosedTradeRecord } from '../db/trades';
import { mergeBrokerFills, brokerFills, FillRecord, FillRow } from '../db/fills';
import { etDateOf, etToday } from '../util/market-hours';
import { singleFlight } from '../util/single-flight';

/**
 * Days of history to ask each broker's fill endpoint for.
 * - TradeStation: an empirical figure. Its docs put /historicalorders at 90
 *   days, yet it answered every since-January-1 sync of 2026 (fills back to
 *   2026-01-02 in the 2026-11-20 store, 322 days).
 * - Schwab: documents a range of at most a year per request (fetched in
 *   60-day windows) and sends the start as UTC midnight of an ET date, which
 *   sits up to a day and five hours further back than the date itself; 360
 *   keeps the oldest request inside a year.
 * A request past a real limit fails or comes back short. A failed account's
 * stored fills are left untouched, and removals reach back only
 * BUST_WINDOW_DAYS anyway, so a wrong guess costs freshness, never history.
 */
export const HISTORY_DAYS: Record<'tradestation' | 'schwab', number> = { tradestation: 365, schwab: 360 };

/**
 * The first day fills have been kept from: until 2026-11-20 the sync fetched
 * year-to-date, so the store starts at 2026-01-01. The window never reaches
 * before it. Fetching earlier would pull late-2025 fills in once: TS-R has 18
 * closing fills in 2026 whose opens predate 2026, so lots it pairs would start
 * counting in 2026 realized P&L (this year's numbers would move), and the
 * trading-analyzer's dashboard feed (sync/dashboard_feed.py reads `fills`)
 * patches pre-2026 opens itself. Lower it deliberately or not at all.
 */
export const FILL_HISTORY_START = '2026-01-01';

/**
 * Stored fills dated within this many days of the window's first day are
 * upserted but never removed: the brokers' date filters (UTC midnight, ET
 * session, which timestamp) can disagree with ours right at the edge.
 */
export const WINDOW_EDGE_DAYS = 7;

/**
 * A stored fill the broker stops reporting is removed (a bust or correction)
 * only when it is at most this many days old. Busts and corrections land
 * within days; an older fill that goes missing means the answer was short (a
 * clamped history, an orders filter keyed on entry time), and removing it
 * would lose history the broker may no longer serve.
 */
export const BUST_WINDOW_DAYS = 30;

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * First day to ask a broker for: the later of January 1 of last year and a
 * year ago, clamped to the broker's limit (and never before `floor`) — in
 * practice a year back, so a January sync still sees December.
 */
export function syncWindowStart(today: string, limitDays: number, floor = '0000-00-00'): string {
  const janLastYear = `${Number(today.slice(0, 4)) - 1}-01-01`;
  return [janLastYear, addDays(today, -365), addDays(today, -limitDays), floor].sort()[3];
}

/**
 * First day (ET) from which a complete fetch may remove stored fills it no
 * longer reports: the later of the window's start + WINDOW_EDGE_DAYS and
 * today − BUST_WINDOW_DAYS.
 */
export function removalFrom(windowStart: string, today: string): string {
  return [addDays(windowStart, WINDOW_EDGE_DAYS), addDays(today, -BUST_WINDOW_DAYS)].sort()[1];
}

/**
 * Pull fills from both brokers, merge them into the stored fills, and rebuild
 * closed_trades from everything stored. Returns the number of trades in the
 * book (both brokers).
 *
 * Fills are durable. A sync upserts every fill it fetched and removes stored
 * ones it no longer reports only for accounts whose fetch came back complete,
 * only over the last BUST_WINDOW_DAYS (removalFrom), and not when so many are
 * missing that the answer looks short (mergeBrokerFills). History older than
 * that is never deleted. The LIFO match then runs over ALL stored fills, so a
 * lot whose open is older than the window still pairs with its close. Until
 * 2026-11-20 each sync cleared every trade and fill of a broker and
 * re-imported from January 1 — the first sync of a new year would have erased
 * the year before.
 */
export async function syncClosedTrades(): Promise<number> {
  const today = etToday();
  const tsFrom = syncWindowStart(today, HISTORY_DAYS.tradestation, FILL_HISTORY_START);
  const schwabFrom = syncWindowStart(today, HISTORY_DAYS.schwab, FILL_HISTORY_START);

  const [ts, schwab] = await Promise.all([
    fetchTSFilledOrdersForSync(tsFrom).catch((err) => {
      console.warn('[trade-sync] TS orders fetch failed:', String(err));
      return { orders: [] as TSOrder[], completeAccounts: [] as string[] };
    }),
    fetchSchwabTransactionsForSync(schwabFrom).catch((err: any) => {
      console.warn('[trade-sync] Schwab transactions fetch failed:', String(err));
      if (err?.response?.data) {
        console.warn('[trade-sync] Schwab error body:', JSON.stringify(err.response.data));
      }
      return { txns: [] as SchwabTransaction[], completeAccounts: [] as string[] };
    }),
  ]);

  console.log(`[trade-sync] Fetched ${ts.orders.length} TS orders, ${schwab.txns.length} Schwab txns`);

  const known = storedFillIds();
  const count = applyTradeSync({
    today,
    tradestation: { windowStart: tsFrom, orders: ts.orders, completeAccounts: ts.completeAccounts },
    schwab: { windowStart: schwabFrom, txns: schwab.txns, completeAccounts: schwab.completeAccounts },
  });
  await alertWashFills(known, today);
  return count;
}

// The boot sync, the periodic tick and POST /api/admin/sync-trades can land
// together; two merges racing one table would number seq twice and rebuild
// closed_trades twice, so they share whichever run is already going.
const shared = singleFlight(syncClosedTrades);

/** syncClosedTrades, or the run already in flight. */
export function syncClosedTradesShared(): Promise<number> {
  return shared.run();
}

/** The sync in flight, if any (a catch-up that must wait for fresh fills awaits it). */
export function tradeSyncInFlight(): Promise<number> | null {
  return shared.inFlight();
}

function storedFillIds(): Set<string> {
  return new Set(getDb().prepare('SELECT fill_id FROM fills').pluck().all() as string[]);
}

/**
 * The tax desk's 'tax-wash' alert (in-app only): fills this sync stored for
 * the first time, from the last week (buys that replace a taxable loss, and
 * losing sales a recent buy washes), checked by src/tax/alerts.ts. Read-only
 * on the trades; never fails the sync. Skipped on a first import (nothing
 * stored before it), so history doesn't arrive as a flood of alerts.
 */
async function alertWashFills(known: Set<string>, today: string): Promise<void> {
  try {
    if (known.size === 0) return;
    const since = addDays(today, -7);
    const fresh = (getDb().prepare(`SELECT fill_id FROM fills WHERE et_date >= ?`).pluck().all(since) as string[])
      .filter((id) => !known.has(id));
    if (!fresh.length) return;
    const { checkWashFills } = await import('../tax/alerts');
    const raised = checkWashFills(fresh);
    if (raised.length) console.log(`[trade-sync] tax-wash: ${raised.length} alert(s) from ${fresh.length} new fill(s)`);
  } catch (err) {
    console.warn('[trade-sync] tax-wash check failed:', String(err));
  }
}

/** What one broker returned to a sync. */
export interface BrokerPull {
  /** The first day the fetch asked for (YYYY-MM-DD). */
  windowStart: string;
  /** Accounts whose window came back whole (no failed request, no Errors entry, no truncated page). */
  completeAccounts: string[];
}

export interface TradeSyncInput {
  /** The sync's ET date (YYYY-MM-DD); defaults to today. */
  today?: string;
  tradestation: BrokerPull & { orders: TSOrder[] };
  schwab: BrokerPull & { txns: SchwabTransaction[] };
}

/**
 * The database side of a sync, given what the brokers returned (no network,
 * so tests drive it directly). Per broker: merge the fetched fills into the
 * stored ones, then rebuild its closed_trades from ALL stored fills. Returns
 * the number of trades in the book (both brokers).
 */
export function applyTradeSync(input: TradeSyncInput): number {
  const today = input.today ?? etToday();
  syncBroker('tradestation', 'TS', input.tradestation, input.tradestation.orders.length, today,
    () => parseTSOrders(input.tradestation.orders));
  syncBroker('schwab', 'Schwab', input.schwab, input.schwab.txns.length, today,
    () => parseSchwabTransactions(input.schwab.txns));
  return getDb().prepare(
    `SELECT COUNT(*) FROM closed_trades WHERE broker IN ('tradestation', 'schwab')`,
  ).pluck().get() as number;
}

function syncBroker(
  broker: string, label: string, pull: BrokerPull, returned: number, today: string, parse: () => ParsedFill[],
): void {
  // A broker that returned nothing keeps what it had: a lapsed login or an
  // outage reads as an empty list, not as every trade having been busted.
  if (returned === 0) return;

  const records = parse().map((f) => toFillRecord(f, broker));
  const reported = new Set(records.map((r) => r.accountId));
  const from = removalFrom(pull.windowStart, today);
  // Stored fills a fetch no longer reports are removed only for accounts that
  // came back whole and reported something, and only from `from` on.
  // Everything older, and every account whose fetch failed, stays as stored.
  const scopes = pull.completeAccounts.filter((a) => reported.has(a)).map((accountId) => ({ accountId, from }));

  getDb().transaction(() => {
    const merged = mergeBrokerFills(broker, records, scopes);
    const stored = brokerFills(broker);
    // Lots built from fills stored before 2026-11-20 (no fees) keep the fees
    // of their stored rows, lot by lot (carryStoredFees).
    const trades = rebuildClosedTrades(stored, broker);
    const res = replaceBrokerTrades(broker, trades);
    console.log(
      `[trade-sync] ${label}: ${records.length} fills fetched since ${pull.windowStart}, ` +
      `${scopes.length} account(s) checked for busts from ${from} (${merged.removed} fill(s) no longer reported, removed); ` +
      `${stored.length} stored fills → ${trades.length} matched trades (${res.written} written, ${res.removed} removed)`,
    );
    for (const h of merged.held) {
      console.warn(`[trade-sync] ${label}: ${h.accountId} — ${h.missing} of ${h.inScope} stored fills since ${from} ` +
        'missing from a complete fetch; looks short, nothing removed');
    }
    if (res.feesUnknown > 0) {
      console.log(`[trade-sync] ${label}: ${res.feesUnknown} lot(s) use fills stored before fees were recorded — ` +
        `${res.carried} kept their stored fees, ${res.feesUnknown - res.carried} new with those fills' fees as 0`);
    }
  })();
}

/**
 * TradeStation reports ORDERS, not matched round trips — each filled order is
 * one side of a position. Previously each order was written straight out as a
 * "closed trade" with realizedPnL hardcoded to 0, which meant TS contributed
 * nothing to realized P&L and every opening buy looked like a same-day round
 * trip. Now legs are normalized to fills and run through the same LIFO matcher
 * as Schwab, so open and close are actually paired.
 *
 * Legs carry OpenOrClose/BuyOrSell/ExecQuantity/ExecutionPrice — everything the
 * matcher needs. Multi-leg orders (spreads) contribute each leg independently,
 * which is correct: the matcher groups by symbol, and each contract's lifecycle
 * is tracked on its own.
 */
export function parseTSOrders(orders: TSOrder[]): ParsedFill[] {
  const fills: ParsedFill[] = [];

  for (const order of orders) {
    const account = getAccountById(order.AccountID);
    const legs = order.Legs ?? [];
    if (legs.length === 0) continue;

    // Commission is order-level; split it across legs by executed quantity so a
    // spread doesn't charge the whole ticket's fee to one leg.
    const orderFee = Math.abs(parseFloat(order.CommissionFee ?? '0')) || 0;
    const legQtys = legs.map((l) => Math.abs(parseFloat(l.ExecQuantity ?? l.QuantityOrdered ?? l.Quantity ?? '0')) || 0);
    const totalQty = legQtys.reduce((s, q) => s + q, 0);

    // ClosedDateTime is when the order finished filling; fall back to the
    // placement time for anything still open-ended.
    const time = order.ClosedDateTime || order.OpenedDateTime;
    if (!time) continue;

    legs.forEach((leg, i) => {
      const qty = legQtys[i];
      if (qty === 0) return; // unfilled leg of a partial

      const price = parseFloat(leg.ExecutionPrice ?? leg.ExecPrice ?? order.FilledPrice ?? '0');
      if (!Number.isFinite(price) || price === 0) return;

      const openOrClose = (leg.OpenOrClose ?? '').toUpperCase();
      if (openOrClose !== 'OPEN' && openOrClose !== 'CLOSE') return;

      const side = (leg.BuyOrSell ?? order.Side ?? '').toUpperCase();
      const isBuy = side === 'BUY' || side === 'BUYTOCOVER';

      fills.push({
        fillId: `${order.OrderID}-${i}`,
        accountId: order.AccountID,
        accountTag: account?.tag ?? order.AccountID,
        symbol: leg.Symbol || order.Symbol,
        assetType: mapTSAssetType(leg.AssetType || order.AssetType),
        description: order.Description ?? null,
        positionEffect: openOrClose === 'OPEN' ? 'OPENING' : 'CLOSING',
        price,
        signedQty: isBuy ? qty : -qty,
        fees: totalQty > 0 ? orderFee * (qty / totalQty) : 0,
        time,
        // The same OrderID the fill id carries; a spread's legs share it.
        orderId: order.OrderID,
      });
    });
  }

  return fills;
}

/**
 * A single normalized fill, ready for LIFO matching. Both brokers reduce to
 * this shape so one matcher serves both: Schwab from transaction transferItems,
 * TradeStation from historical-order legs.
 */
export interface ParsedFill {
  /** Unique within the broker — used to build a stable trade_id. */
  fillId: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  assetType: string;
  description: string | null;
  positionEffect: 'OPENING' | 'CLOSING';
  price: number;
  /** Signed: positive = bought, negative = sold. Sets long/short direction. */
  signedQty: number;
  fees: number;
  time: string;
  /** A stored fill from before fills carried fees: `fees` is 0 standing in for an unknown. */
  feesUnknown?: boolean;
  /** The broker's order id (TradeStation OrderID, Schwab orderId): groups a spread's legs in the Playbook. */
  orderId?: string | null;
}

export function toFillRecord(f: ParsedFill, broker: string): FillRecord {
  const time = isoUtc(f.time);
  return {
    fillId: `${broker}-${f.fillId}`,
    broker,
    accountId: f.accountId,
    accountTag: f.accountTag,
    symbol: f.symbol,
    assetType: f.assetType,
    effect: f.positionEffect === 'OPENING' ? 'open' : 'close',
    side: f.signedQty > 0 ? 'buy' : 'sell',
    quantity: Math.abs(f.signedQty),
    price: f.price,
    // An option on a future takes the future's multiplier (/LOX26_P95: crude, 1,000), not 100.
    multiplier: contractMultiplier(f.symbol, f.assetType),
    time,
    etDate: time ? etDateOf(time) : (/^\d{4}-\d{2}-\d{2}/.test(f.time) ? f.time.slice(0, 10) : null),
    fees: Number.isFinite(f.fees) ? f.fees : 0,
    description: f.description,
    orderId: f.orderId ?? null,
  };
}

/**
 * A stored fill back as the matcher's input. The time is the stored UTC ISO
 * (the brokers' own stamps are UTC too, so the date part and the order within
 * an account and symbol are the same), or the bare date when that's all the
 * broker gave.
 */
export function fillFromRow(r: FillRow): ParsedFill {
  const prefix = `${r.broker}-`;
  const f: ParsedFill = {
    fillId: r.fill_id.startsWith(prefix) ? r.fill_id.slice(prefix.length) : r.fill_id,
    accountId: r.account_id,
    accountTag: r.account_tag,
    symbol: r.symbol,
    assetType: r.asset_type,
    description: r.description ?? null,
    positionEffect: r.effect === 'open' ? 'OPENING' : 'CLOSING',
    price: r.price,
    signedQty: r.side === 'buy' ? r.quantity : -r.quantity,
    fees: r.fees ?? 0,
    time: r.time ?? r.et_date ?? '',
  };
  if (r.fees == null) f.feesUnknown = true;
  return f;
}

/**
 * A broker's closed trades, rebuilt from its stored fills. `rows` must be in
 * fetch order (brokerFills returns them so): fills stamped with the same
 * instant are matched in that order, exactly as when matched straight off
 * the fetch.
 */
export function rebuildClosedTrades(rows: FillRow[], broker: string): ClosedTradeRecord[] {
  return matchLifo(rows.filter((r) => r.broker === broker).map(fillFromRow), broker);
}

/**
 * Brokers stamp fills differently (TradeStation "…Z", Schwab "+0000" offsets,
 * sometimes a bare date). Stored times are canonical UTC ISO so they compare
 * correctly as strings; an unparseable or date-only stamp is kept as null
 * rather than pretending to a time of day it doesn't have.
 */
export function isoUtc(t: string | null | undefined): string | null {
  if (!t || !t.includes('T')) return null;
  const ms = Date.parse(t.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** An open lot waiting to be matched against a closing trade. */
interface OpenLot {
  price: number;
  remainingQty: number;
  originalQty: number;
  totalFees: number;
  date: string;
  /** Full timestamp of the opening fill. */
  time: string;
  fillId: string;
  direction: number; // +1 for long, -1 for short
  feesUnknown: boolean;
}

/**
 * LIFO-match opening fills against closing fills within each (account, symbol)
 * group and emit one closed-trade record per matched lot. Broker-agnostic —
 * callers normalize their own API shape to ParsedFill first.
 *
 * Unmatched closing quantity (position opened before the first stored fill) is
 * skipped rather than guessed at, so realized P&L never invents a cost basis.
 */
export function matchLifo(fills: ParsedFill[], broker: string): ClosedTradeRecord[] {
  const groups = new Map<string, ParsedFill[]>();
  for (const f of fills) {
    const key = `${f.accountId}|${f.symbol}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }

  const records: ClosedTradeRecord[] = [];

  for (const [, group] of groups) {
    group.sort((a, b) => a.time.localeCompare(b.time));

    const openStack: OpenLot[] = [];

    for (const fill of group) {
      const qty = Math.abs(fill.signedQty);
      if (qty === 0) continue;

      if (fill.positionEffect === 'OPENING') {
        openStack.push({
          price: fill.price,
          remainingQty: qty,
          originalQty: qty,
          totalFees: fill.fees,
          date: fill.time.split('T')[0],
          time: fill.time,
          fillId: fill.fillId,
          direction: fill.signedQty > 0 ? 1 : -1,
          feesUnknown: fill.feesUnknown === true,
        });
        continue;
      }

      // CLOSING — LIFO match from top of stack, against lots on the other
      // side only: a sell closes longs, a buy closes shorts. Without the
      // check, a flip stamped at one instant (Schwab /NQU26 2026-08-18: an
      // opening buy and a closing buy at 10:49:35) closed the new long with
      // the buy and left the short to the next sell, mispricing both.
      let closeRemaining = qty;
      const closePrice = fill.price;
      const closes = fill.signedQty < 0 ? 1 : -1;

      for (let i = openStack.length - 1; i >= 0 && closeRemaining > 0; i--) {
        const lot = openStack[i];
        if (lot.remainingQty <= 0 || lot.direction !== closes) continue;

        const matchQty = Math.min(lot.remainingQty, closeRemaining);

        // Prorate fees based on matched portion
        const openFeesProrated = lot.totalFees * (matchQty / lot.originalQty);
        const closeFeesProrated = fill.fees * (matchQty / qty);

        // Multiplier: futures by root, options 100 (options on futures: the
        // future's, e.g. crude 1,000), equities 1.
        const multiplier = contractMultiplier(fill.symbol, fill.assetType);

        // P&L: direction × (closePrice - openPrice) × qty × multiplier - fees
        const grossPnL = lot.direction * (closePrice - lot.price) * matchQty * multiplier;
        const netPnL = grossPnL - openFeesProrated - closeFeesProrated;

        records.push({
          tradeId: `${broker}-${lot.fillId}-${fill.fillId}`,
          accountId: fill.accountId,
          accountTag: fill.accountTag,
          broker,
          symbol: fill.symbol,
          description: fill.description,
          assetType: fill.assetType,
          quantity: matchQty,
          openDate: lot.date,
          closeDate: fill.time.split('T')[0],
          costBasis: lot.price * matchQty * multiplier,
          proceeds: closePrice * matchQty * multiplier,
          realizedPnL: netPnL,
          isShortTerm: null,
          openTime: isoUtc(lot.time),
          closeTime: isoUtc(fill.time),
          side: lot.direction > 0 ? 'long' : 'short',
          ...(lot.feesUnknown || fill.feesUnknown ? { feesUnknown: true } : {}),
        });

        lot.remainingQty -= matchQty;
        closeRemaining -= matchQty;
      }
      // Unmatched closing qty (opened before the first stored fill) is skipped
    }
  }

  return records;
}

export function parseSchwabTransactions(txns: SchwabTransaction[]): ParsedFill[] {
  // Parse transactions into a flat list, keeping only trades with positionEffect
  const parsed: ParsedFill[] = [];

  for (const txn of txns) {
    const account = getAccountById(txn.accountNumber);
    const item = txn.transferItems?.find(
      (ti) => ti.instrument?.assetType !== 'CURRENCY'
    );
    if (!item) continue;

    const positionEffect = item.positionEffect;
    if (positionEffect !== 'OPENING' && positionEffect !== 'CLOSING') continue;

    // Clean symbol: strip exchange suffixes like :XCEC
    const rawSymbol = item.instrument?.symbol ?? '';
    const symbol = rawSymbol.replace(/:.*$/, '');

    parsed.push({
      fillId: String(txn.activityId),
      accountId: txn.accountNumber,
      accountTag: account?.tag ?? txn.accountNumber,
      symbol,
      assetType: mapSchwabAssetType(item.instrument?.assetType ?? ''),
      description: txn.description ?? null,
      positionEffect,
      price: item.price,
      signedQty: item.amount,
      fees: Math.abs(txn.netAmount - item.cost),
      time: txn.time ?? txn.tradeDate,
      // Every TRADE transaction carries its order's id, one leg per transaction.
      orderId: txn.orderId != null ? String(txn.orderId) : null,
    });
  }

  return parsed;
}

function mapTSAssetType(assetType: string): string {
  switch (assetType.toUpperCase()) {
    case 'STOCK': return 'equity';
    // INDEXOPTION (SPX etc.) previously fell through to 'equity', which priced
    // it at 1× instead of the 100× contract multiplier.
    case 'OPTION': case 'STOCKOPTION': case 'INDEXOPTION': return 'option';
    case 'FUTURE': return 'future';
    default: return 'equity';
  }
}

function mapSchwabAssetType(assetType: string): string {
  switch (assetType.toUpperCase()) {
    case 'EQUITY': return 'equity';
    case 'OPTION': return 'option';
    case 'FUTURE': case 'FUTURES': return 'future';
    default: return 'equity';
  }
}
