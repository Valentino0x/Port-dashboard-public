import { Contract, SecType } from '@stoqey/ib';
import { AccountConfig, AssetType, UnifiedPosition } from '../types';
import { getFuturesMultiplier, getFuturesInitialMargin } from '../../config/constants';

/**
 * Transform an IBKR position into a UnifiedPosition.
 *
 * Note: IBKR avgCost for options is total cost per contract (price * multiplier).
 * We normalize to per-share price to match TS/Schwab convention.
 */
export function transformPosition(
  contract: Contract,
  pos: number,
  avgCost: number,
  account: AccountConfig,
  extras?: { marketPrice?: number; marketValue?: number; unrealizedPNL?: number },
): UnifiedPosition {
  const assetType = mapSecType(contract.secType as SecType);
  const symbol = buildSymbol(contract, assetType);
  const multiplier = parseFloat(String(contract.multiplier)) || 1;

  // Normalize avgCost: IBKR reports total per-contract cost for options and futures
  let averageCost = avgCost;
  if ((assetType === 'option' || assetType === 'future') && multiplier > 1) {
    averageCost = avgCost / multiplier;
  }

  // Use TWS-reported market price if available, otherwise fall back to averageCost
  const currentPrice = extras?.marketPrice ?? averageCost;
  const openPnL = extras?.unrealizedPNL ?? 0;

  const base: UnifiedPosition = {
    id: `ibkr-${account.id}-${contract.conId}`,
    accountId: account.id,
    accountTag: account.tag,
    broker: 'ibkr',
    assetType,
    symbol,
    description: contract.localSymbol || contract.symbol || symbol,
    quantity: pos,
    averageCost,
    currentPrice,
    marketValue: extras?.marketValue ? Math.abs(extras.marketValue) : 0,
    dayPnL: 0,
    dayPnLPercent: 0,
    openPnL,
    openPnLPercent: averageCost !== 0
      ? ((currentPrice - averageCost) / averageCost) * 100
      : 0,
  };

  // Options fields
  if (assetType === 'option') {
    base.optionType = contract.right?.toUpperCase() === 'C' || contract.right?.toUpperCase() === 'CALL'
      ? 'call' : 'put';
    base.strikePrice = contract.strike;
    base.underlyingSymbol = contract.symbol;

    if (contract.lastTradeDateOrContractMonth) {
      const raw = contract.lastTradeDateOrContractMonth;
      // IBKR format: YYYYMMDD or YYYYMM
      if (raw.length >= 8) {
        base.expirationDate = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
      }
    }

    if (base.expirationDate) {
      const expDate = new Date(base.expirationDate);
      base.daysToExpiration = Math.max(
        0,
        Math.ceil((expDate.getTime() - Date.now()) / (1000 * 60 * 60 * 24)),
      );
    }
  }

  // Futures fields
  if (assetType === 'future') {
    const futMultiplier = getFuturesMultiplier(symbol) || multiplier;
    const initialMargin = getFuturesInitialMargin(symbol);
    base.contractMultiplier = futMultiplier;
    base.notionalValue = currentPrice * futMultiplier * Math.abs(pos);
    base.marketValue = initialMargin * Math.abs(pos);
  }

  return base;
}

function mapSecType(secType: SecType): AssetType {
  switch (secType) {
    case SecType.STK: return 'equity';
    case SecType.OPT: return 'option';
    case SecType.FUT: return 'future';
    case SecType.FOP: return 'option'; // futures options → treat as option
    default: return 'equity';
  }
}

/** Build a human-readable symbol from the IBKR contract. */
function buildSymbol(contract: Contract, assetType: AssetType): string {
  if (assetType === 'future' && contract.symbol) {
    // Convert to /ROOT format used by the rest of the dashboard (e.g., NQ → /NQ)
    const sym = contract.localSymbol || contract.symbol;
    return sym.startsWith('/') ? sym : `/${sym}`;
  }
  return contract.localSymbol || contract.symbol || String(contract.conId);
}
