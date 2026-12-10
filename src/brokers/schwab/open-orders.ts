import { schwabGet } from './client';
import { getAccountsByBroker } from '../../config/accounts';
import { getHash, isHashMapInitialized } from './account-hash';
import type { WorkingOrder } from '../working-orders';

/**
 * Working orders from the Schwab Trader API. The endpoint requires an entered-
 * time window; a year covers any GTC stop still resting. Statuses that mean
 * "live on the book" are kept; everything else (filled, canceled, rejected,
 * expired) is dropped.
 */
const WORKING = new Set(['WORKING', 'QUEUED', 'ACCEPTED', 'PENDING_ACTIVATION', 'AWAITING_STOP_CONDITION', 'AWAITING_CONDITION', 'PENDING_ACKNOWLEDGEMENT', 'NEW']);

interface SchwabOrder {
  orderId: number;
  status: string;
  orderType: string;     // MARKET | LIMIT | STOP | STOP_LIMIT | TRAILING_STOP …
  stopPrice?: number;
  price?: number;
  duration?: string;
  orderStrategyType?: string;
  orderLegCollection?: {
    instruction: string; // BUY | SELL | SELL_SHORT | BUY_TO_COVER | BUY_TO_OPEN | SELL_TO_CLOSE …
    quantity: number;
    instrument: { symbol: string; assetType?: string };
  }[];
  childOrderStrategies?: SchwabOrder[];
  filledQuantity?: number;
  remainingQuantity?: number;
}

function flatten(orders: SchwabOrder[]): SchwabOrder[] {
  const out: SchwabOrder[] = [];
  for (const o of orders) {
    out.push(o);
    if (o.childOrderStrategies?.length) out.push(...flatten(o.childOrderStrategies));
  }
  return out;
}

export async function fetchSchwabWorkingOrders(): Promise<WorkingOrder[]> {
  if (!isHashMapInitialized()) return [];
  const accounts = getAccountsByBroker('schwab');
  const to = new Date();
  // Schwab GTC orders live at most 180 days; a slightly wider window catches them all
  // without the year-long query that times out the 8s client.
  const from = new Date(to.getTime() - 185 * 86_400_000);
  const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, '.000Z');
  const out: WorkingOrder[] = [];

  await Promise.all(accounts.map(async (account) => {
    let hash: string;
    try { hash = getHash(account.id); } catch { return; }
    try {
      const orders = await schwabGet<SchwabOrder[]>(`/trader/v1/accounts/${hash}/orders`, {
        params: { fromEnteredTime: iso(from), toEnteredTime: iso(to), maxResults: 500 },
      });
      for (const o of flatten(orders ?? [])) {
        if (!WORKING.has(o.status)) continue;
        for (const leg of o.orderLegCollection ?? []) {
          const qty = o.remainingQuantity != null && o.remainingQuantity > 0 ? o.remainingQuantity : leg.quantity;
          if (!qty || qty <= 0) continue;
          const side = /SELL/i.test(leg.instruction) ? 'sell' : 'buy';
          const type = o.orderType ?? '';
          out.push({
            broker: 'schwab',
            accountId: account.id,
            orderId: String(o.orderId),
            symbol: leg.instrument.symbol,
            side,
            quantity: qty,
            orderType: /STOP_LIMIT/.test(type) ? 'stop_limit' : /STOP/.test(type) ? 'stop' : /LIMIT/.test(type) ? 'limit' : 'market',
            stopPrice: o.stopPrice ?? null,
            limitPrice: o.price ?? null,
            duration: o.duration ?? null,
          });
        }
      }
    } catch (err) {
      console.warn(`[schwab-open-orders] ${account.id}:`, String(err));
    }
  }));
  return out;
}
