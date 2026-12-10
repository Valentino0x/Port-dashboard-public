import axios from 'axios';
import { RawWalletHolding } from './transform';

/** Zerion prices Solana tokens off a cross-chain symbol match, which silently picks the
 *  wrong asset for pump.fun-style tokens: observed CATE (mint Ai66LHZ…q5ppump) at
 *  $0.26123 / +536% on 2026-08-24 while Jupiter and DexScreener both had it near $0.0690
 *  / +77%. That overstated one position by ~$22.6k and invented ~$22.4k of day P&L, which
 *  the 4:15 PM snapshot then persists into the equity curve — the same failure mode as the
 *  stablecoin mispricing handled in ./stablecoins.
 *
 *  Jupiter is keyed by MINT ADDRESS rather than symbol, so it can't collide the way a
 *  symbol lookup does. It is the on-chain source of truth for Solana, so we take its price
 *  and 24h change for every Solana holding whose mint we know. Stablecoins are repriced
 *  afterwards by ./stablecoins, which keeps CoinGecko authoritative for those. */
const JUPITER_URL = 'https://lite-api.jup.ag/price/v3';

/** Wrapped SOL. Providers report native SOL with no mint of its own; this is the mint
 *  Jupiter prices it under, and it tracks native SOL. */
export const WRAPPED_SOL_MINT = 'So11111111111111111111111111111111111111112';

/** Jupiter's lite tier caps the `ids` list per request. */
const MAX_IDS_PER_REQUEST = 50;

interface JupiterPrice {
  usdPrice?: number;
  priceChange24h?: number;   // percent
}

/** Replace price / day-change for Solana holdings with Jupiter's, keyed by mint.
 *  Holdings we can't price (no mint, or Jupiter unreachable / silent on that mint) keep
 *  the provider's numbers: a stale price is less damaging than dropping the position,
 *  which would zero the crypto tile. */
export async function repriceSolanaTokens(holdings: RawWalletHolding[]): Promise<RawWalletHolding[]> {
  const mints = [...new Set(
    holdings.filter((h) => h.chain === 'solana' && h.mint).map((h) => h.mint as string),
  )];
  if (!mints.length) return holdings;

  const prices: Record<string, JupiterPrice> = {};
  for (let i = 0; i < mints.length; i += MAX_IDS_PER_REQUEST) {
    const batch = mints.slice(i, i + MAX_IDS_PER_REQUEST);
    try {
      const res = await axios.get<Record<string, JupiterPrice>>(JUPITER_URL, {
        params: { ids: batch.join(',') },
        timeout: 12_000,
      });
      Object.assign(prices, res.data ?? {});
    } catch (err) {
      // Keep whatever other batches returned rather than abandoning the whole pass.
      console.warn('[wallet] Jupiter price lookup failed for a batch; keeping provider prices:', String(err));
    }
  }

  return holdings.map((h) => {
    if (h.chain !== 'solana' || !h.mint) return h;
    const price = prices[h.mint]?.usdPrice;
    if (typeof price !== 'number' || !price) return h;

    const percent = prices[h.mint]?.priceChange24h ?? 0;
    // A token down 100%+ over 24h has no meaningful prior price to divide back to.
    const factor = 1 + percent / 100;
    const previous = factor > 0 ? price / factor : 0;
    return {
      ...h,
      price,
      value: h.quantity * price,
      dayPnL: previous ? (price - previous) * h.quantity : 0,
      dayPnLPercent: previous ? percent : 0,
    };
  });
}
