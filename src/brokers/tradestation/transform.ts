import { AccountConfig, AssetType, OptionGreeks, UnifiedPosition } from '../types';
import { TSPosition } from './positions';

/**
 * Transform a TradeStation position into a UnifiedPosition.
 *
 * TS AssetType values: "STOCK", "OPTION", "FUTURE" (TS accounts 1-2 don't hold futures,
 * but the transform handles it for completeness).
 */
export function transformPosition(
  pos: TSPosition,
  account: AccountConfig
): UnifiedPosition {
  const assetType = mapAssetType(pos.AssetType, pos.Symbol);
  const quantity = parseFloat(pos.Quantity);
  const averageCost = parseFloat(pos.AveragePrice);
  const currentPrice = parseFloat(pos.Last);
  const marketValue = parseFloat(pos.MarketValue);

  const base: UnifiedPosition = {
    id: `${account.id}-${pos.Symbol}`,
    accountId: account.id,
    accountTag: account.tag,
    broker: 'tradestation',
    assetType,
    symbol: pos.Symbol,
    description: pos.Description,
    quantity,
    averageCost,
    currentPrice,
    marketValue,
    dayPnL: parseFloat(pos.TodaysProfitLoss),
    dayPnLPercent: 0, // Calculated from quotes if needed
    openPnL: parseFloat(pos.UnrealizedProfitLoss),
    openPnLPercent: parseFloat(pos.UnrealizedProfitLossPercent),
  };

  if (assetType === 'option') {
    // TS positions API often omits StrikePrice, OptionType, Underlying.
    // Parse from symbol format: "APP 260320P450" or "RKLB 260417C90"
    const symMatch = pos.Symbol.match(/^(\S+)\s+\d{6}([CP])(\d+(?:\.\d+)?)$/);

    if (pos.OptionType) {
      base.optionType = pos.OptionType.toLowerCase() === 'call' ? 'call' : 'put';
    } else if (symMatch) {
      base.optionType = symMatch[2] === 'C' ? 'call' : 'put';
    } else {
      base.optionType = 'put'; // last resort fallback
    }

    base.strikePrice = pos.StrikePrice
      ? parseFloat(pos.StrikePrice)
      : symMatch ? parseFloat(symMatch[3]) : undefined;

    base.expirationDate = pos.ExpirationDate;
    base.underlyingSymbol = pos.Underlying ?? (symMatch ? symMatch[1] : pos.Symbol.split(' ')[0]);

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

  // Calculate dayPnLPercent from marketValue if possible
  if (marketValue !== 0 && base.dayPnL !== 0) {
    base.dayPnLPercent = (base.dayPnL / (marketValue - base.dayPnL)) * 100;
  }

  return base;
}

function mapAssetType(tsAssetType: string, symbol: string): AssetType {
  switch ((tsAssetType ?? '').toUpperCase()) {
    case 'STOCK':
      return 'equity';
    case 'OPTION':
    case 'STOCKOPTION':
      return 'option';
    case 'FUTURE':
      return 'future';
    default:
      // TradeStation intermittently reports "UNKNOWN" — infer from the symbol so
      // options don't collapse into the equities bucket.
      if (/^\S+\s+\d{6}[CP]\d/.test(symbol)) return 'option'; // e.g. "MSFT 260821C390"
      if (symbol.startsWith('/')) return 'future';            // e.g. "/ESU26"
      return 'equity';
  }
}

/**
 * Attach Greeks to an option position (fetched separately from option chain).
 */
export function attachGreeks(
  position: UnifiedPosition,
  greeks: OptionGreeks
): UnifiedPosition {
  return { ...position, greeks };
}
