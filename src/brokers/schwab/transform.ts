import { AccountConfig, AssetType, UnifiedPosition } from '../types';
import { SchwabPosition } from './positions';
import { getFuturesMultiplier, getFuturesInitialMargin } from '../../config/constants';

/**
 * Transform a Schwab position into a UnifiedPosition.
 *
 * Key: Account 20000000 (Schwab Taxable) can hold equities, options, AND futures.
 * Each position is classified individually by its instrument.assetType.
 */
export function transformPosition(
  pos: SchwabPosition,
  account: AccountConfig
): UnifiedPosition {
  const instrument = pos.instrument;
  const assetType = mapAssetType(instrument.assetType);
  const quantity = pos.longQuantity - pos.shortQuantity;

  // Schwab's marketValue for options/futures includes the contract multiplier,
  // so divide it out to get a per-share/per-unit price consistent with averagePrice.
  let currentPrice: number;
  if (assetType === 'option') {
    const multiplier = instrument.multiplier ?? 100;
    currentPrice = pos.marketValue / ((Math.abs(quantity) || 1) * multiplier);
  } else {
    currentPrice = pos.marketValue / (Math.abs(quantity) || 1);
  }

  const base: UnifiedPosition = {
    id: `${account.id}-${instrument.symbol}`,
    accountId: account.id,
    accountTag: account.tag,
    broker: 'schwab',
    assetType,
    symbol: instrument.symbol,
    description: instrument.description ?? instrument.symbol,
    quantity,
    averageCost: pos.averagePrice,
    currentPrice,
    marketValue: pos.marketValue,
    dayPnL: pos.currentDayProfitLoss,
    dayPnLPercent: pos.currentDayProfitLossPercentage,
    openPnL: 0,
    openPnLPercent: 0,
  };

  // Calculate open P&L
  if (assetType === 'option') {
    const multiplier = instrument.multiplier ?? 100;
    base.openPnL = (currentPrice - pos.averagePrice) * quantity * multiplier;
  } else if (assetType === 'future') {
    const multiplier = getFuturesMultiplier(instrument.symbol);
    base.openPnL = (currentPrice - pos.averagePrice) * quantity * multiplier;
  } else {
    base.openPnL = (currentPrice - pos.averagePrice) * quantity;
  }

  if (pos.averagePrice !== 0 && quantity !== 0) {
    const costBasis = Math.abs(pos.averagePrice * quantity);
    base.openPnLPercent = costBasis !== 0 ? (base.openPnL / costBasis) * 100 : 0;
  }

  // Options fields
  if (assetType === 'option') {
    base.optionType = instrument.putCall?.toLowerCase() === 'call' ? 'call' : 'put';
    base.strikePrice = instrument.strikePrice;
    base.expirationDate = instrument.expirationDate;
    base.underlyingSymbol = instrument.underlyingSymbol;

    // Parse from OCC symbol when API doesn't provide fields.
    // OCC format: "SPXW  260320P06575000" → underlying SPXW, 2026-03-20, Put, strike 6575
    const occMatch = instrument.symbol.match(/^(\S+)\s+(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/);
    if (occMatch) {
      if (!base.strikePrice) {
        base.strikePrice = parseInt(occMatch[6], 10) / 1000;
      }
      if (!base.expirationDate) {
        base.expirationDate = `20${occMatch[2]}-${occMatch[3]}-${occMatch[4]}`;
      }
      if (!base.optionType || !instrument.putCall) {
        base.optionType = occMatch[5] === 'C' ? 'call' : 'put';
      }
    }

    if (base.expirationDate) {
      const expDate = new Date(base.expirationDate);
      const now = new Date();
      base.daysToExpiration = Math.max(
        0,
        Math.ceil((expDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
      );
    }

    // Greeks are populated separately via option chain lookups
  }

  // Futures fields
  if (assetType === 'future') {
    const multiplier = getFuturesMultiplier(instrument.symbol);
    const initialMargin = getFuturesInitialMargin(instrument.symbol);
    base.contractMultiplier = multiplier;
    base.notionalValue = currentPrice * multiplier * Math.abs(quantity);
    base.marketValue = initialMargin * Math.abs(quantity); // Use initial margin for allocation

    if (pos.maintenanceRequirement != null) {
      base.margin = {
        initial: pos.maintenanceRequirement * 1.1, // Approximate initial margin
        maintenance: pos.maintenanceRequirement,
      };
    }
  }

  return base;
}

function mapAssetType(schwabAssetType: string): AssetType {
  switch (schwabAssetType.toUpperCase()) {
    case 'EQUITY':
      return 'equity';
    case 'OPTION':
      return 'option';
    case 'FUTURE':
    case 'FUTURES':
      return 'future';
    case 'MUTUAL_FUND':
    case 'ETF':
      return 'equity';
    default:
      return 'equity';
  }
}
