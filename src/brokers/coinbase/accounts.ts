import { cbGet } from './client';

export interface CoinbaseHolding {
  asset: string;
  quantity: number;
  marketValue: number;   // USD
  averageCost: number;   // per-unit USD (0 if unknown)
  unrealizedPnL: number; // USD (broker-reported, best-effort)
  dayPnL: number;
  dayPnLPercent: number;
}

export interface CoinbaseBreakdown {
  holdings: CoinbaseHolding[]; // non-USD crypto positions (stablecoins included, per config)
  cashUsd: number;            // USD fiat balance
}

/** Parse Coinbase numeric fields, which arrive as numbers, strings, or {value} objects. */
function num(v: unknown): number {
  if (v == null) return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return parseFloat(v) || 0;
  if (typeof v === 'object' && 'value' in (v as Record<string, unknown>)) {
    return parseFloat(String((v as { value: unknown }).value)) || 0;
  }
  return 0;
}

interface PortfoliosResp { portfolios?: Array<{ uuid: string; type?: string; deleted?: boolean }>; }
interface SpotPosition {
  asset?: string;
  total_balance_fiat?: unknown;
  total_balance_crypto?: unknown;
  average_entry_price?: unknown;
  unrealized_pnl?: unknown;
  is_cash?: boolean;
}
interface BreakdownResp { breakdown?: { spot_positions?: SpotPosition[] }; }

// Drop near-zero holdings (Coinbase keeps fully-sold assets at ~$0).
const DUST_USD = 1;

// The default portfolio UUID never changes — cache it so we don't hit the
// (throttle-prone) portfolios endpoint on every refresh.
let cachedUuid: string | null = null;

async function getDefaultPortfolioUuid(): Promise<string | null> {
  if (cachedUuid) return cachedUuid;
  const data = await cbGet<PortfoliosResp>('/api/v3/brokerage/portfolios');
  const list = (data.portfolios ?? []).filter((p) => !p.deleted);
  const def = list.find((p) => p.type === 'DEFAULT') ?? list[0];
  cachedUuid = def?.uuid ?? null;
  return cachedUuid;
}

/** One batched call for 24h % change across many assets — avoids a request
 *  burst (one-call-per-asset trips Coinbase's rate limiter). Best-effort. */
async function fetchProductStats(assets: string[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (assets.length === 0) return map;
  try {
    const params = new URLSearchParams();
    for (const a of assets) params.append('product_ids', `${a}-USD`);
    const data = await cbGet<{ products?: Array<{ product_id?: string; price_percentage_change_24h?: unknown }> }>(
      '/api/v3/brokerage/market/products', { params },
    );
    for (const p of data.products ?? []) {
      const asset = (p.product_id ?? '').replace(/-USD$/i, '');
      if (asset) map.set(asset, num(p.price_percentage_change_24h));
    }
  } catch { /* best-effort: day P&L stays 0 */ }
  return map;
}

/** Spot price + 24h % change for a set of crypto symbols (batched, one call). */
export async function fetchCryptoQuotes(symbols: string[]): Promise<Record<string, { price: number; changePct: number }>> {
  const out: Record<string, { price: number; changePct: number }> = {};
  if (symbols.length === 0) return out;
  const params = new URLSearchParams();
  for (const s of symbols) params.append('product_ids', `${s}-USD`);
  const data = await cbGet<{ products?: Array<{ product_id?: string; price?: unknown; price_percentage_change_24h?: unknown }> }>(
    '/api/v3/brokerage/market/products', { params },
  );
  for (const p of data.products ?? []) {
    const sym = (p.product_id ?? '').replace(/-USD$/i, '');
    if (sym) out[sym] = { price: num(p.price), changePct: num(p.price_percentage_change_24h) };
  }
  return out;
}

/** Fetch the default portfolio's spot holdings + USD cash, with cost basis. */
export async function fetchCoinbaseBreakdown(): Promise<CoinbaseBreakdown> {
  const uuid = await getDefaultPortfolioUuid();
  if (!uuid) return { holdings: [], cashUsd: 0 };

  const data = await cbGet<BreakdownResp>(`/api/v3/brokerage/portfolios/${uuid}`);
  const spot = data.breakdown?.spot_positions ?? [];

  let cashUsd = 0;
  const holdings: CoinbaseHolding[] = [];
  for (const s of spot) {
    const asset = (s.asset ?? '').toUpperCase();
    const marketValue = num(s.total_balance_fiat);
    const quantity = num(s.total_balance_crypto);
    // USD fiat → cash. Stablecoins (USDC/USDT/DAI) remain crypto per the config choice.
    if (asset === 'USD') { cashUsd += marketValue; continue; }
    if (marketValue < DUST_USD) continue; // drop dust / fully-sold positions
    holdings.push({
      asset,
      quantity,
      marketValue,
      averageCost: num(s.average_entry_price),
      unrealizedPnL: num(s.unrealized_pnl),
      dayPnL: 0,
      dayPnLPercent: 0,
    });
  }

  // One batched 24h-change call for all held assets.
  const stats = await fetchProductStats(holdings.map((h) => h.asset));
  for (const h of holdings) {
    const pct = stats.get(h.asset) ?? 0;
    h.dayPnLPercent = pct;
    h.dayPnL = h.marketValue - h.marketValue / (1 + pct / 100);
  }

  return { holdings, cashUsd };
}
