import { firstValueFrom, timeout } from 'rxjs';
import { getConnection, isConnected } from './connection';
import { getAccountById } from '../../config/accounts';

const REQUEST_TIMEOUT = 10_000;

export interface IBKRBalance {
  accountId: string;
  netLiquidation: number;
  totalCashValue: number;
  buyingPower: number;
  maintenanceMargin: number;
  grossPositionValue: number;
}

const SUMMARY_TAGS = [
  'NetLiquidation',
  'TotalCashValue',
  'BuyingPower',
  'MaintMarginReq',
  'GrossPositionValue',
].join(',');

/**
 * Fetch balances for all IBKR accounts via reqAccountSummary.
 *
 * update.all is ReadonlyMap<AccountId, ReadonlyMap<TagName, ReadonlyMap<Currency, AccountSummaryValue>>>
 */
export async function fetchAllIBKRBalances(): Promise<Map<string, IBKRBalance>> {
  if (!isConnected()) {
    throw new Error('IBKR: Not connected to TWS');
  }

  const api = getConnection();

  const update = await firstValueFrom(
    api.getAccountSummary('All', SUMMARY_TAGS).pipe(timeout(REQUEST_TIMEOUT)),
  );

  const balances = new Map<string, IBKRBalance>();

  if (update.all) {
    for (const [accountId, tagMap] of update.all) {
      if (!getAccountById(accountId)) continue;

      const getValue = (tag: string): number => {
        const currencyMap = tagMap.get(tag);
        if (!currencyMap) return 0;
        // Get USD value, or the first available currency
        const entry = currencyMap.get('USD') ?? currencyMap.values().next().value;
        return entry ? parseFloat(entry.value) || 0 : 0;
      };

      balances.set(accountId, {
        accountId,
        netLiquidation: getValue('NetLiquidation'),
        totalCashValue: getValue('TotalCashValue'),
        buyingPower: getValue('BuyingPower'),
        maintenanceMargin: getValue('MaintMarginReq'),
        grossPositionValue: getValue('GrossPositionValue'),
      });
    }
  }

  return balances;
}
