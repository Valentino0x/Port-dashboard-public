import { schwabGet } from './client';
import { getAccountId, isHashMapInitialized, initAccountHashMap } from './account-hash';
import { getAccountsByBroker } from '../../config/accounts';

export interface SchwabBalance {
  accountNumber: string;
  cashBalance: number;
  liquidationValue: number;
  buyingPower: number;
  availableFunds: number;
  maintenanceRequirement: number;
  dayTradingBuyingPower?: number;
  equity?: number;
}

interface SchwabAccountResponse {
  securitiesAccount: {
    accountNumber: string;
    type: string;
    currentBalances?: {
      cashBalance?: number;
      liquidationValue?: number;
      buyingPower?: number;
      availableFunds?: number;
      maintenanceRequirement?: number;
      dayTradingBuyingPower?: number;
      equity?: number;
    };
  };
  /** Account total INCLUDING the linked futures division (which never appears
   *  in securitiesAccount). Tracks internal cash sweeps between the two sides
   *  that make the securities-only liquidationValue jump around. */
  aggregatedBalance?: {
    currentLiquidationValue?: number;
    liquidationValue?: number;
  };
}

/** Fetch balance for a single Schwab account by raw account ID. */
export async function fetchBalance(accountId: string): Promise<SchwabBalance> {
  // Use the bulk endpoint and find the matching account
  const all = await fetchAllSchwabBalances();
  const balance = all.get(accountId);
  if (!balance) {
    throw new Error(`Schwab: No balance found for account ${accountId}`);
  }
  return balance;
}

/**
 * Fetch balances for all Schwab accounts using the bulk accounts endpoint.
 * This is more reliable than individual per-account calls (no hash lookups needed)
 * and matches the same endpoint used for positions.
 */
export async function fetchAllSchwabBalances(): Promise<Map<string, SchwabBalance>> {
  if (!isHashMapInitialized()) {
    await initAccountHashMap();
  }

  const data = await schwabGet<SchwabAccountResponse[]>('/trader/v1/accounts');

  const schwabConfigs = getAccountsByBroker('schwab');
  const balances = new Map<string, SchwabBalance>();

  for (const acct of data) {
    const accountNumber = acct.securitiesAccount.accountNumber;

    // Map hash → raw account ID, then check if we track this account
    let rawId: string;
    try {
      rawId = getAccountId(accountNumber);
    } catch {
      // accountNumber might already be the raw ID
      rawId = accountNumber;
    }

    const config = schwabConfigs.find((c) => c.id === rawId) ?? schwabConfigs.find((c) => c.id === accountNumber);
    if (!config) continue;

    const bal = acct.securitiesAccount.currentBalances;
    if (!bal) continue;

    // Prefer the aggregated total: it includes the linked futures division's
    // cash + P&L (invisible as positions), so internal sweeps between the
    // securities and futures sides don't read as phantom account moves.
    const liquidation = acct.aggregatedBalance?.currentLiquidationValue
      ?? acct.aggregatedBalance?.liquidationValue
      ?? bal.liquidationValue
      ?? 0;

    balances.set(config.id, {
      accountNumber: config.id,
      cashBalance: bal.cashBalance ?? 0,
      liquidationValue: liquidation,
      buyingPower: bal.buyingPower ?? 0,
      availableFunds: bal.availableFunds ?? 0,
      maintenanceRequirement: bal.maintenanceRequirement ?? 0,
      dayTradingBuyingPower: bal.dayTradingBuyingPower,
      equity: bal.equity,
    });
  }

  return balances;
}
