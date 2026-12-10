import { schwabGet } from './client';
import { getAccountId, isHashMapInitialized, initAccountHashMap } from './account-hash';
import { getAccountsByBroker } from '../../config/accounts';
import { transformPosition } from './transform';
import { UnifiedPosition } from '../types';

// Schwab position response types
export interface SchwabPosition {
  shortQuantity: number;
  averagePrice: number;
  currentDayProfitLoss: number;
  currentDayProfitLossPercentage: number;
  longQuantity: number;
  settledLongQuantity: number;
  settledShortQuantity: number;
  marketValue: number;
  instrument: SchwabInstrument;
  maintenanceRequirement?: number;
  currentDayCost: number;
}

export interface SchwabInstrument {
  assetType: string; // 'EQUITY', 'OPTION', 'FUTURE', 'MUTUAL_FUND', etc.
  cusip?: string;
  symbol: string;
  description?: string;
  type?: string; // For options: 'VANILLA'
  putCall?: string; // 'CALL' | 'PUT'
  underlyingSymbol?: string;
  strikePrice?: number;
  expirationDate?: string;
  multiplier?: number;
}

interface SchwabAccount {
  securitiesAccount: {
    accountNumber: string;
    type: string;
    positions?: SchwabPosition[];
    currentBalances?: SchwabBalances;
  };
}

interface SchwabBalances {
  cashBalance: number;
  liquidationValue: number;
  buyingPower: number;
  availableFunds: number;
  maintenanceRequirement?: number;
}

/**
 * Fetch all Schwab accounts with positions in a single API call.
 * This is more efficient than fetching per-account (saves rate limit).
 */
export async function fetchAllAccountsWithPositions(): Promise<SchwabAccount[]> {
  if (!isHashMapInitialized()) {
    await initAccountHashMap();
  }

  const data = await schwabGet<SchwabAccount[]>(
    '/trader/v1/accounts',
    { params: { fields: 'positions' } }
  );

  return data;
}

/** Fetch and transform positions for all Schwab accounts. */
export async function fetchAllSchwabPositions(): Promise<UnifiedPosition[]> {
  const accounts = await fetchAllAccountsWithPositions();
  const schwabConfigs = getAccountsByBroker('schwab');
  const positions: UnifiedPosition[] = [];

  for (const acct of accounts) {
    const accountNumber = acct.securitiesAccount.accountNumber;

    // Map hash → raw account ID, then check if we track this account
    let rawId: string;
    try {
      rawId = getAccountId(accountNumber);
    } catch {
      // accountNumber might already be the raw ID, or an untracked account
      rawId = accountNumber;
    }

    const config = schwabConfigs.find((c) => c.id === rawId)
      ?? schwabConfigs.find((c) => c.id === accountNumber);
    if (!config) continue; // Skip accounts we don't track

    for (const pos of acct.securitiesAccount.positions ?? []) {
      positions.push(transformPosition(pos, config));
    }
  }

  return positions;
}
