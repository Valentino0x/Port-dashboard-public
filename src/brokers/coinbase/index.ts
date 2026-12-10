import { UnifiedPosition } from '../types';
import { fetchCoinbaseBreakdown, CoinbaseBreakdown } from './accounts';
import { transformCoinbaseHolding } from './transform';

export { isConfigured } from './auth';
export { fetchCryptoQuotes } from './accounts';

// Single-flight + cache so positions and balances within one snapshot share a
// single API round-trip (they're fetched in parallel by the engine). 30s keeps
// the request rate well under Coinbase's per-endpoint throttle — crypto prices
// don't need 2s freshness in a portfolio view.
const TTL = 30_000;
let cached: { at: number; data: CoinbaseBreakdown } | null = null;
let inflight: Promise<CoinbaseBreakdown> | null = null;

function getBreakdown(): Promise<CoinbaseBreakdown> {
  if (cached && Date.now() - cached.at < TTL) return Promise.resolve(cached.data);
  if (!inflight) {
    inflight = fetchCoinbaseBreakdown()
      .then((data) => { cached = { at: Date.now(), data }; return data; })
      .finally(() => { inflight = null; });
  }
  return inflight;
}

/** All Coinbase crypto holdings as UnifiedPositions. */
export async function fetchCoinbasePositions(): Promise<UnifiedPosition[]> {
  const { holdings } = await getBreakdown();
  return holdings.map(transformCoinbaseHolding);
}

/** Coinbase USD fiat balance (counts as cash). */
export async function fetchCoinbaseCash(): Promise<number> {
  const { cashUsd } = await getBreakdown();
  return cashUsd;
}
