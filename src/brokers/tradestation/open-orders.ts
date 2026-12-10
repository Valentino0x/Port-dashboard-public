import { tsGet } from './client';
import { getAccountsByBroker } from '../../config/accounts';
import type { WorkingOrder } from '../working-orders';

/**
 * Working (resting) orders from TradeStation. /orders returns today's orders
 * plus all open orders, so GTC stops placed weeks ago are included. Only
 * non-terminal statuses are kept — see the abbreviated-code note in orders.ts.
 */
const WORKING_STATUSES = new Set(['ACK', 'DON', 'OPN', 'REC', 'QUE', 'CND', 'OSO', 'PLA', 'SUS', 'FLP']);

interface TSWorkingOrder {
  OrderID: string;
  AccountID: string;
  Status: string;
  OrderType: string;      // Market | Limit | StopMarket | StopLimit
  StopPrice?: string;
  LimitPrice?: string;
  Duration?: string;
  Legs?: {
    Symbol: string;
    BuyOrSell?: string;   // Buy | Sell | SellShort | BuyToCover
    QuantityOrdered?: string;
    QuantityRemaining?: string;
    ExecQuantity?: string;
    OpenOrClose?: string;
  }[];
}

export async function fetchTSWorkingOrders(): Promise<WorkingOrder[]> {
  const accounts = getAccountsByBroker('tradestation');
  const out: WorkingOrder[] = [];
  await Promise.all(accounts.map(async (account) => {
    try {
      const data = await tsGet<{ Orders?: TSWorkingOrder[] }>(`/brokerage/accounts/${account.id}/orders`);
      for (const o of data.Orders ?? []) {
        if (!WORKING_STATUSES.has(o.Status)) continue;
        for (const leg of o.Legs ?? []) {
          const remaining = parseFloat(leg.QuantityRemaining ?? '') ;
          const ordered = parseFloat(leg.QuantityOrdered ?? '0') || 0;
          const exec = parseFloat(leg.ExecQuantity ?? '0') || 0;
          const qty = Number.isFinite(remaining) ? remaining : Math.max(0, ordered - exec);
          if (qty <= 0) continue;
          const side = /sell/i.test(leg.BuyOrSell ?? '') ? 'sell' : 'buy';
          const stop = o.StopPrice != null ? parseFloat(o.StopPrice) : NaN;
          const limit = o.LimitPrice != null ? parseFloat(o.LimitPrice) : NaN;
          out.push({
            broker: 'tradestation',
            accountId: account.id,
            orderId: o.OrderID,
            symbol: leg.Symbol,
            side,
            quantity: qty,
            orderType: /stop/i.test(o.OrderType) ? (/limit/i.test(o.OrderType) ? 'stop_limit' : 'stop') : /limit/i.test(o.OrderType) ? 'limit' : 'market',
            stopPrice: Number.isFinite(stop) ? stop : null,
            limitPrice: Number.isFinite(limit) ? limit : null,
            duration: o.Duration ?? null,
          });
        }
      }
    } catch (err) {
      console.warn(`[ts-open-orders] ${account.id}:`, String(err));
    }
  }));
  return out;
}
