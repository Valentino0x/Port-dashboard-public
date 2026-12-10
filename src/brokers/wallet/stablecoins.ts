import axios from 'axios';
import { RawWalletHolding } from './transform';

/** Zerion's feed misprices stablecoins — observed USDC at $1.0124 / +5.57% on 2026-08-24
 *  while the coin was flat at $0.9999. That both inflates market value and invents day
 *  P&L, which the 4:15 PM snapshot then persists into the equity curve. For these symbols
 *  we take price and 24h change from CoinGecko instead. Non-stablecoin prices were spot
 *  checked against CoinGecko (SOL, ETH within 0.05%) and are left alone. */
const COINGECKO_IDS: Record<string, string> = {
  USDC: 'usd-coin',
  USDT: 'tether',
  DAI: 'dai',
  USDE: 'ethena-usde',
  USDS: 'usds',
  PYUSD: 'paypal-usd',
  FDUSD: 'first-digital-usd',
  TUSD: 'true-usd',
  FRAX: 'frax',
  LUSD: 'liquity-usd',
  GUSD: 'gemini-dollar',
  CRVUSD: 'crvusd',
  USDD: 'usdd',
};

interface CoinGeckoPrice {
  usd?: number;
  usd_24h_change?: number;
}

/** Replace stablecoin price / day-change with CoinGecko's. Falls back to the provider's
 *  own numbers (with a warning) when CoinGecko is unreachable: a slightly wrong price is
 *  less damaging than dropping the positions entirely, which would zero the crypto tile. */
export async function repriceStablecoins(holdings: RawWalletHolding[]): Promise<RawWalletHolding[]> {
  const ids = [...new Set(
    holdings.map((h) => COINGECKO_IDS[h.symbol.toUpperCase()]).filter(Boolean),
  )];
  if (!ids.length) return holdings;

  let prices: Record<string, CoinGeckoPrice>;
  try {
    const res = await axios.get<Record<string, CoinGeckoPrice>>(
      'https://api.coingecko.com/api/v3/simple/price',
      {
        params: { ids: ids.join(','), vs_currencies: 'usd', include_24hr_change: true },
        timeout: 12_000,
      },
    );
    prices = res.data ?? {};
  } catch (err) {
    console.warn('[wallet] CoinGecko stablecoin cross-check failed; keeping provider prices:', String(err));
    return holdings;
  }

  return holdings.map((h) => {
    const id = COINGECKO_IDS[h.symbol.toUpperCase()];
    const price = id ? prices[id]?.usd : undefined;
    if (typeof price !== 'number' || !price) return h;

    const percent = prices[id]?.usd_24h_change ?? 0;
    const previous = price / (1 + percent / 100);
    return {
      ...h,
      price,
      value: h.quantity * price,
      dayPnL: (price - previous) * h.quantity,
      dayPnLPercent: percent,
    };
  });
}
