/**
 * Broker-neutral view of resting orders, cached so the heat calculator
 * (polled every few seconds by the dashboard) doesn't hammer either API.
 *
 * Stale-while-revalidate: callers always get an answer immediately — the
 * last-good list if one exists, else whatever arrives within a short grace
 * period — and a background refresh keeps it fresh. A broker that errors or
 * times out contributes nothing for that cycle and never blocks the caller.
 */
import { fetchTSWorkingOrders } from './tradestation/open-orders';
import { fetchSchwabWorkingOrders } from './schwab/open-orders';
import { isAuthenticated as tsAuthed } from './tradestation/auth';
import { isAuthenticated as schwabAuthed } from './schwab/auth';

export interface WorkingOrder {
  broker: 'tradestation' | 'schwab';
  accountId: string;
  orderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  quantity: number;
  orderType: 'market' | 'limit' | 'stop' | 'stop_limit';
  stopPrice: number | null;
  limitPrice: number | null;
  duration: string | null;
}

const TTL_MS = 45_000;
/** How long a cold caller waits for the first fetch before proceeding empty. */
const COLD_GRACE_MS = 3_000;

let cache: { at: number; orders: WorkingOrder[] } | null = null;
let inflight: Promise<WorkingOrder[]> | null = null;

function refresh(): Promise<WorkingOrder[]> {
  if (inflight) return inflight;
  inflight = (async () => {
    const [ts, sc] = await Promise.all([
      tsAuthed() ? fetchTSWorkingOrders() : Promise.resolve([] as WorkingOrder[]),
      schwabAuthed() ? fetchSchwabWorkingOrders() : Promise.resolve([] as WorkingOrder[]),
    ]);
    const orders = [...ts, ...sc];
    cache = { at: Date.now(), orders };
    return orders;
  })()
    .catch((err) => {
      console.warn('[working-orders] fetch failed:', String(err));
      return cache?.orders ?? [];
    })
    .finally(() => { inflight = null; });
  return inflight;
}

export async function getWorkingOrders(): Promise<WorkingOrder[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.orders;
  const pending = refresh();
  if (cache) return cache.orders;            // stale: serve last-good, refresh in background
  const grace = new Promise<WorkingOrder[]>((resolve) => setTimeout(() => resolve([]), COLD_GRACE_MS));
  return Promise.race([pending, grace]);
}

export function getWorkingOrdersAsOf(): string | null {
  return cache ? new Date(cache.at).toISOString() : null;
}

export function invalidateWorkingOrders(): void {
  cache = null;
}
