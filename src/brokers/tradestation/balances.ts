import { tsGet } from './client';
import { getAccountsByBroker } from '../../config/accounts';

export interface TSBalance {
  AccountID: string;
  AccountType: string;
  CashBalance: string;
  BuyingPower: string;
  Equity: string;
  MarketValue: string;
  TodaysProfitLoss: string;
  UnclearedDeposit: string;
  RealizedProfitLoss?: string;
  BalanceDetail?: {
    RealizedProfitLoss?: string;
    UnrealizedProfitLoss?: string;
    CostOfPositions?: string;
    /** Reg-T buying power — what may be carried past the close. Absent on
     *  cash/IRA accounts, which have no separate overnight figure. */
    OvernightBuyingPower?: string;
    [key: string]: string | undefined;
  };
}

interface TSBalancesResponse {
  Balances: TSBalance[];
}

/** Fetch balances for a single TradeStation account. */
export async function fetchBalance(accountId: string): Promise<TSBalance> {
  const data = await tsGet<TSBalancesResponse>(
    `/brokerage/accounts/${accountId}/balances`
  );
  return data.Balances[0];
}

/**
 * Fetch balances for all TradeStation accounts, and say which calls failed
 * (an account that answers with no balance is not a failure). A failed
 * account must not read as "positions, no cash": on 2026-11-17 two timeouts
 * made the book look −$244k on the day and tripped the daily stop, so the
 * caller serves the last good balance and flags the feed stale.
 */
export async function fetchAllTSBalancesDetailed(): Promise<{ balances: Map<string, TSBalance>; failed: string[] }> {
  const accounts = getAccountsByBroker('tradestation');
  const balances = new Map<string, TSBalance>();
  const failed: string[] = [];

  // Catch per-account so one bad call doesn't drop balances for the rest.
  await Promise.all(
    accounts.map(async (account) => {
      try {
        const balance = await fetchBalance(account.id);
        if (balance) balances.set(account.id, balance);
      } catch (err) {
        failed.push(account.id);
        console.warn(`[ts-balances] Failed for ${account.id}:`, String(err));
      }
    })
  );

  return { balances, failed };
}

/** Fetch balances for all TradeStation accounts (failed accounts are left out). */
export async function fetchAllTSBalances(): Promise<Map<string, TSBalance>> {
  return (await fetchAllTSBalancesDetailed()).balances;
}
