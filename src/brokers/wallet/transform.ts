import { UnifiedPosition } from '../types';

/** Skip dust / spam tokens below this USD value (on-chain wallets accumulate scam airdrops). */
export const DUST_USD = 1;

/** Normalized on-chain holding before mapping to a UnifiedPosition. */
export interface RawWalletHolding {
  symbol: string;
  quantity: number;
  price: number;       // USD per unit
  value: number;       // USD
  dayPnL: number;      // USD (0 when the provider doesn't supply 24h change)
  dayPnLPercent: number;
  chain: string;       // 'ethereum' | 'base' | 'arbitrum' | 'solana' ...
  mint?: string;       // SPL mint address (Solana only) — keys the Jupiter cross-check
}

/** Build a wallet crypto UnifiedPosition. On-chain wallets have no cost basis,
 *  so openPnL is left at 0 and costBasisAvailable is false (UI shows "—"). */
export function buildWalletPosition(h: RawWalletHolding, accountId: string, accountTag: string): UnifiedPosition {
  return {
    id: `${accountId}-${h.chain}-${h.symbol}`,
    accountId,
    accountTag,
    broker: 'wallet',
    assetType: 'crypto',
    symbol: h.symbol,
    description: `${h.symbol} · ${h.chain}`,
    quantity: h.quantity,
    averageCost: 0,
    currentPrice: h.price,
    marketValue: h.value,
    dayPnL: h.dayPnL,
    dayPnLPercent: h.dayPnLPercent,
    openPnL: 0,
    openPnLPercent: 0,
    chain: h.chain,
    costBasisAvailable: false,
  };
}

/** Sum holdings of the same symbol+chain across multiple addresses. */
export function aggregateHoldings(holdings: RawWalletHolding[]): RawWalletHolding[] {
  const map = new Map<string, RawWalletHolding>();
  for (const h of holdings) {
    const key = `${h.symbol}|${h.chain}`;
    const ex = map.get(key);
    if (ex) {
      ex.quantity += h.quantity;
      ex.value += h.value;
      ex.dayPnL += h.dayPnL;
      ex.price = ex.quantity !== 0 ? ex.value / ex.quantity : ex.price;
      // Same symbol+chain from two different mints isn't one asset; drop the mint so the
      // merged row is never repriced against the wrong token (it keeps provider pricing).
      if (ex.mint !== h.mint) ex.mint = undefined;
      const base = ex.value - ex.dayPnL;
      ex.dayPnLPercent = base !== 0 ? (ex.dayPnL / base) * 100 : 0;
    } else {
      map.set(key, { ...h });
    }
  }
  return [...map.values()];
}
