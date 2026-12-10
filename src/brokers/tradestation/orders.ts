import { tsGet } from './client';
import { getAccountsByBroker } from '../../config/accounts';

export interface TSOrder {
  OrderID: string;
  AccountID: string;
  Symbol: string;
  Description: string;
  AssetType: string;
  Quantity: string;
  FilledQuantity: string;
  FilledPrice: string;
  Status: string; // Abbreviated code: FLL, FLP, OUT, REJ, EXP
  StatusDescription?: string; // Spelled out: "Filled", "Cancelled", …
  CommissionFee?: string;
  OpenedDateTime: string;
  ClosedDateTime: string;
  OrderType: string;
  Side: string; // "Buy", "Sell", "SellShort", "BuyToCover"
  TimeInForce: string;
  Legs?: TSOrderLeg[];
}

export interface TSOrderLeg {
  Symbol: string;
  Quantity?: string;
  QuantityOrdered?: string;
  ExecQuantity?: string;
  ExecPrice?: string;
  ExecutionPrice?: string;
  AssetType: string;
  /** "Open" | "Close" — which side of the position this leg is. */
  OpenOrClose?: string;
  /** "Buy" | "Sell" | "SellShort" | "BuyToCover" */
  BuyOrSell?: string;
}

interface TSOrdersResponse {
  Orders: TSOrder[];
  Errors?: unknown[];
  NextToken?: string;
}

/**
 * Order statuses that carry real executions. TradeStation returns ABBREVIATED
 * codes here (FLL/FLP/OUT/REJ/EXP) — the spelled-out word is in a separate
 * StatusDescription field. Filtering on 'Filled' silently matched nothing and
 * dropped every TS trade on the floor.
 *
 * FLP (partially filled) is included: the leg's ExecQuantity carries whatever
 * actually filled, which is a real position change.
 */
const EXECUTED_STATUSES = new Set(['FLL', 'FLP']);

/** A page cap (~600) truncates the year, so follow NextToken to the end. */
const MAX_PAGES = 25;

/** The HTTP GET the order fetches use (tests pass a fake). */
export type TsGetter = <T>(path: string, config?: { params?: Record<string, string> }) => Promise<T>;

/**
 * Filled/historical orders for one account, and whether the answer may be
 * short: the page cap cut it, or TradeStation answered HTTP 200 with an entry
 * in its Errors array (it reports per-account failures there, not as a status).
 */
async function fetchHistoricalOrdersPaged(
  accountId: string,
  sinceDate: string,
  get: TsGetter = tsGet,
): Promise<{ orders: TSOrder[]; truncated: boolean; errors: unknown[] }> {
  const all: TSOrder[] = [];
  const errors: unknown[] = [];
  let nextToken: string | undefined;
  let pages = 0;
  let truncated = false;

  do {
    // `since` is required on EVERY page — passing nextToken alone returns
    // 400 "since date is not provided".
    const params: Record<string, string> = { since: sinceDate };
    if (nextToken) params.nextToken = nextToken;
    const data = await get<TSOrdersResponse>(
      `/brokerage/accounts/${accountId}/historicalorders`,
      { params }
    );
    all.push(...(data.Orders ?? []));
    if (Array.isArray(data.Errors) && data.Errors.length > 0) errors.push(...data.Errors);
    nextToken = data.NextToken;
    pages++;
    if (nextToken && pages >= MAX_PAGES) {
      console.warn(`[ts-orders] ${accountId}: stopped at ${MAX_PAGES} pages — history may be truncated`);
      truncated = true;
      break;
    }
  } while (nextToken);

  return { orders: all.filter((o) => EXECUTED_STATUSES.has(o.Status)), truncated, errors };
}

/** Fetch filled/historical orders for a single account. */
export async function fetchHistoricalOrders(
  accountId: string,
  sinceDate: string // ISO date string e.g. '2026-01-01'
): Promise<TSOrder[]> {
  return (await fetchHistoricalOrdersPaged(accountId, sinceDate)).orders;
}

/** Today's filled orders for one account, with TradeStation's Errors array. */
async function fetchTodayOrdersChecked(
  accountId: string,
  get: TsGetter = tsGet,
): Promise<{ orders: TSOrder[]; errors: unknown[] }> {
  const data = await get<TSOrdersResponse>(`/brokerage/accounts/${accountId}/orders`);
  return {
    orders: (data.Orders ?? []).filter((o) => EXECUTED_STATUSES.has(o.Status)),
    errors: Array.isArray(data.Errors) ? data.Errors : [],
  };
}

/**
 * Fetch TODAY's orders. /historicalorders covers only SETTLED sessions — it
 * excludes the current one entirely, so without this the day's round trips
 * don't surface until tomorrow (which defeats an intraday P&L figure).
 */
export async function fetchTodayOrders(accountId: string): Promise<TSOrder[]> {
  return (await fetchTodayOrdersChecked(accountId)).orders;
}

/**
 * Fetch filled orders from all TradeStation accounts since a given date,
 * spanning both settled history and the live session. Deduped by OrderID —
 * the two endpoints overlap around the session boundary.
 */
export async function fetchAllTSFilledOrders(sinceDate: string): Promise<TSOrder[]> {
  return (await fetchTSFilledOrdersForSync(sinceDate)).orders;
}

export interface TSFilledOrdersPull {
  /** Deduped by OrderID, in fetch order (account by account, history then today). */
  orders: TSOrder[];
  /**
   * Accounts whose history since `sinceDate` came back whole: both requests
   * succeeded, neither carried an Errors entry, and no page cap was hit. Only
   * these may have recent stored fills that the fetch didn't return removed
   * (src/db/fills.ts mergeBrokerFills).
   */
  completeAccounts: string[];
}

/** fetchAllTSFilledOrders, plus which accounts came back complete. */
export async function fetchTSFilledOrdersForSync(sinceDate: string, get: TsGetter = tsGet): Promise<TSFilledOrdersPull> {
  const accounts = getAccountsByBroker('tradestation');
  const perAccount = await Promise.all(
    accounts.map(async (account) => {
      let complete = true;
      const [history, today] = await Promise.all([
        fetchHistoricalOrdersPaged(account.id, sinceDate, get).catch((err) => {
          console.warn(`[ts-orders] Historical failed for ${account.id}:`, String(err));
          complete = false;
          return { orders: [] as TSOrder[], truncated: false, errors: [] as unknown[] };
        }),
        fetchTodayOrdersChecked(account.id, get).catch((err) => {
          console.warn(`[ts-orders] Today failed for ${account.id}:`, String(err));
          complete = false;
          return { orders: [] as TSOrder[], errors: [] as unknown[] };
        }),
      ]);
      if (history.truncated) complete = false;
      const errors = [...history.errors, ...today.errors];
      if (errors.length > 0) {
        console.warn(`[ts-orders] ${account.id}: TradeStation reported errors — treated as incomplete:`,
          JSON.stringify(errors).slice(0, 500));
        complete = false;
      }
      return { id: account.id, orders: [...history.orders, ...today.orders], complete };
    })
  );

  const byId = new Map<string, TSOrder>();
  for (const a of perAccount) for (const order of a.orders) byId.set(order.OrderID, order);
  return {
    orders: [...byId.values()],
    completeAccounts: perAccount.filter((a) => a.complete).map((a) => a.id),
  };
}
