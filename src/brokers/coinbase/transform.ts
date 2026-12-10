import { UnifiedPosition } from '../types';
import { CoinbaseHolding } from './accounts';

/** Map a Coinbase spot holding to a UnifiedPosition (assetType 'crypto'). */
export function transformCoinbaseHolding(h: CoinbaseHolding): UnifiedPosition {
  const currentPrice = h.quantity !== 0 ? h.marketValue / h.quantity : 0;
  const openPnL = h.unrealizedPnL || (h.averageCost > 0 ? (currentPrice - h.averageCost) * h.quantity : 0);
  const costBasis = Math.abs(h.averageCost * h.quantity);
  return {
    id: `coinbase-${h.asset}`,
    accountId: 'coinbase',
    accountTag: 'CB',
    broker: 'coinbase',
    assetType: 'crypto',
    symbol: h.asset,
    description: `${h.asset} · Coinbase`,
    quantity: h.quantity,
    averageCost: h.averageCost,
    currentPrice,
    marketValue: h.marketValue,
    dayPnL: h.dayPnL,
    dayPnLPercent: h.dayPnLPercent,
    openPnL,
    openPnLPercent: costBasis !== 0 ? (openPnL / costBasis) * 100 : 0,
    chain: 'coinbase',
    costBasisAvailable: h.averageCost > 0,
  };
}
