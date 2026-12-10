import { PortfolioGreeks, UnifiedPosition } from '../brokers/types';

/**
 * Aggregate Greeks across ALL positions from ALL accounts.
 *
 * Options:
 *   totalDelta += delta × qty × 100
 *   totalGamma += gamma × qty × 100
 *   totalTheta += theta × qty × 100   — daily $ burn
 *   totalVega  += vega  × qty × 100
 *
 * Equities: each share has delta = 1, gamma/theta/vega = 0.
 *   totalDelta += qty
 */
export function aggregateGreeks(positions: UnifiedPosition[]): PortfolioGreeks {
  let totalDelta = 0;
  let totalGamma = 0;
  let totalTheta = 0;
  let totalVega = 0;

  for (const pos of positions) {
    if (pos.assetType === 'equity') {
      // Each share of stock has delta of 1
      totalDelta += pos.quantity;
    } else if (pos.assetType === 'option' && pos.greeks) {
      const multiplier = pos.quantity * 100;
      totalDelta += pos.greeks.delta * multiplier;
      totalGamma += pos.greeks.gamma * multiplier;
      totalTheta += pos.greeks.theta * multiplier;
      totalVega += pos.greeks.vega * multiplier;
    }
  }

  return {
    totalDelta,
    totalGamma,
    totalTheta,
    totalVega,
    betaWeightedDelta: 0, // Calculated separately when SPY beta data is available
  };
}

/**
 * Calculate beta-weighted delta: normalize all delta exposure to SPY equivalent.
 *
 * For each option position:
 *   dollarDelta = delta × qty × 100 × underlyingPrice
 *   spyEquivalent = dollarDelta × underlyingBeta / spyPrice
 *
 * @param optionPositions - All option positions with Greeks
 * @param betaMap - Map of underlying symbol → beta to SPY
 * @param priceMap - Map of symbol → current price
 * @param spyPrice - Current SPY price
 */
export function calculateBetaWeightedDelta(
  optionPositions: UnifiedPosition[],
  betaMap: Map<string, number>,
  priceMap: Map<string, number>,
  spyPrice: number
): number {
  if (spyPrice === 0) return 0;

  let bwDelta = 0;

  for (const pos of optionPositions) {
    if (pos.assetType !== 'option' || !pos.greeks) continue;

    const underlying = pos.underlyingSymbol ?? pos.symbol;
    const underlyingPrice = priceMap.get(underlying) ?? 0;
    const beta = betaMap.get(underlying) ?? 1;

    const dollarDelta = pos.greeks.delta * pos.quantity * 100 * underlyingPrice;
    bwDelta += (dollarDelta * beta) / spyPrice;
  }

  return bwDelta;
}
