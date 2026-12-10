import { UnifiedPosition } from '../brokers/types';

/**
 * Recalculate day P&L for a position given a previous close price.
 *
 * Day P&L:
 *   equity:  (currentPrice - previousClose) × quantity
 *   option:  (currentPrice - previousClose) × quantity × 100
 *   future:  (currentPrice - previousClose) × quantity × contractMultiplier
 */
export function calculateDayPnL(
  position: UnifiedPosition,
  previousClose: number
): { dayPnL: number; dayPnLPercent: number } {
  const priceDiff = position.currentPrice - previousClose;
  let dayPnL: number;

  switch (position.assetType) {
    case 'option':
      dayPnL = priceDiff * position.quantity * 100;
      break;
    case 'future':
      dayPnL = priceDiff * position.quantity * (position.contractMultiplier ?? 1);
      break;
    default:
      dayPnL = priceDiff * position.quantity;
  }

  const basis = previousClose * Math.abs(position.quantity);
  const dayPnLPercent = basis !== 0 ? (dayPnL / basis) * 100 : 0;

  return { dayPnL, dayPnLPercent };
}

/**
 * Recalculate open (unrealized) P&L for a position.
 *
 * Open P&L:
 *   equity:  (currentPrice - averageCost) × quantity
 *   option:  (currentPrice - averageCost) × quantity × 100
 *   future:  (currentPrice - averageCost) × quantity × contractMultiplier
 */
export function calculateOpenPnL(
  position: UnifiedPosition
): { openPnL: number; openPnLPercent: number } {
  const priceDiff = position.currentPrice - position.averageCost;
  let openPnL: number;

  switch (position.assetType) {
    case 'option':
      openPnL = priceDiff * position.quantity * 100;
      break;
    case 'future':
      openPnL = priceDiff * position.quantity * (position.contractMultiplier ?? 1);
      break;
    default:
      openPnL = priceDiff * position.quantity;
  }

  const costBasis = Math.abs(position.averageCost * position.quantity);
  const openPnLPercent = costBasis !== 0 ? (openPnL / costBasis) * 100 : 0;

  return { openPnL, openPnLPercent };
}

/** Sum day P&L across a list of positions. */
export function totalDayPnL(positions: UnifiedPosition[]): number {
  return positions.reduce((sum, p) => sum + p.dayPnL, 0);
}

/** Sum open P&L across a list of positions. */
export function totalOpenPnL(positions: UnifiedPosition[]): number {
  return positions.reduce((sum, p) => sum + p.openPnL, 0);
}

/** Sum market value across a list of positions. */
export function totalMarketValue(positions: UnifiedPosition[]): number {
  return positions.reduce((sum, p) => sum + p.marketValue, 0);
}
