import { tsGet } from './client';
import { transformPosition } from './transform';
import { getAccountsByBroker } from '../../config/accounts';
import { UnifiedPosition } from '../types';

// TradeStation position response types
export interface TSPosition {
  AccountID: string;
  AssetType: string;
  Symbol: string;
  Description: string;
  Quantity: string;
  AveragePrice: string;
  Last: string;
  MarketValue: string;
  TodaysProfitLoss: string;
  UnrealizedProfitLoss: string;
  UnrealizedProfitLossPercent: string;
  UnrealizedProfitLossQty: string;
  LongShort: string;
  Bid?: string;
  Ask?: string;
  MarkToMarketPrice?: string;
  // Options fields
  OptionType?: string;
  StrikePrice?: string;
  ExpirationDate?: string;
  Underlying?: string;
}

interface TSPositionsResponse {
  Positions: TSPosition[];
}

/** Fetch positions for a single TradeStation account. */
export async function fetchPositions(accountId: string): Promise<TSPosition[]> {
  const data = await tsGet<TSPositionsResponse>(
    `/brokerage/accounts/${accountId}/positions`
  );
  return data.Positions ?? [];
}

/** Fetch and transform positions for all TradeStation accounts. */
export async function fetchAllTSPositions(): Promise<UnifiedPosition[]> {
  const accounts = getAccountsByBroker('tradestation');
  // Catch per-account so a single ECONNRESET/timeout doesn't drop every TS
  // position from the dashboard. Mirrors the pattern in orders.ts.
  const results = await Promise.all(
    accounts.map(async (account) => {
      try {
        const positions = await fetchPositions(account.id);
        return positions.map((pos) => transformPosition(pos, account));
      } catch (err) {
        console.warn(`[ts-positions] Failed for ${account.id}:`, String(err));
        return [] as UnifiedPosition[];
      }
    })
  );
  return results.flat();
}
