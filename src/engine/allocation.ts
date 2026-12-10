import {
  AllocationBreakdown,
  AssetClassSummary,
  CashSummary,
  TotalSummary,
  UnifiedPosition,
  AccountSummary,
} from '../brokers/types';
import { GroupedPositions } from './grouper';
import { totalDayPnL, totalMarketValue, totalOpenPnL } from './pnl';

/**
 * Compute allocation breakdown across asset classes.
 *
 * equities.value = sum of equity marketValues across all accounts
 * options.value  = sum of option marketValues across all accounts
 * futures.value  = sum of futures notionalValues (marketValue already set to notional in transform)
 * cash.value     = sum of cash balances across all accounts
 * total.value    = equities + options + futures + cash
 */
export function computeAllocation(
  grouped: GroupedPositions,
  cashByAccount: { accountTag: string; balance: number }[],
  accountLiquidationTotal?: number,
  brokerDayPnL?: number,
  todayRealizedPnL?: number
): AllocationBreakdown {
  const cashTotal = cashByAccount.reduce((sum, c) => sum + c.balance, 0);

  const equities = buildAssetClassSummary(grouped.equities);
  const options = buildAssetClassSummary(grouped.options);
  const futures = buildAssetClassSummary(grouped.futures);
  const crypto = buildAssetClassSummary(grouped.crypto);

  // Use broker-reported account liquidation values when available,
  // as summed position marketValues may miss unsettled cash, accrued interest, etc.
  const totalValue = accountLiquidationTotal
    ?? (equities.value + options.value + futures.value + crypto.value + cashTotal);

  // Calculate percentages
  equities.percent = totalValue !== 0 ? (equities.value / totalValue) * 100 : 0;
  options.percent = totalValue !== 0 ? (options.value / totalValue) * 100 : 0;
  futures.percent = totalValue !== 0 ? (futures.value / totalValue) * 100 : 0;
  crypto.percent = totalValue !== 0 ? (crypto.value / totalValue) * 100 : 0;

  const cashPercent = totalValue !== 0 ? (cashTotal / totalValue) * 100 : 0;

  // Day P&L = open position mark-to-market + today's realized P&L from closed trades.
  // Use broker-reported day P&L when available; otherwise sum open positions + DB realized.
  const positionDayPnL = equities.dayPnL + options.dayPnL + futures.dayPnL + crypto.dayPnL;
  const totalDayPnLValue = brokerDayPnL ?? (positionDayPnL + (todayRealizedPnL ?? 0));
  const totalOpenPnLValue = totalOpenPnL([
    ...grouped.equities,
    ...grouped.options,
    ...grouped.futures,
    ...grouped.crypto,
  ]);

  const cash: CashSummary = {
    value: cashTotal,
    percent: cashPercent,
    dayPnL: 0, // Cash day P&L (interest/sweeps) not tracked in real-time
    byAccount: cashByAccount,
  };

  const total: TotalSummary = {
    value: totalValue,
    percent: 100,
    dayPnL: totalDayPnLValue,
    dayPnLPercent: totalValue !== 0
      ? (totalDayPnLValue / (totalValue - totalDayPnLValue)) * 100
      : 0,
    openPnL: totalOpenPnLValue,
  };

  return { equities, options, futures, crypto, cash, total };
}

function buildAssetClassSummary(positions: UnifiedPosition[]): AssetClassSummary {
  return {
    value: totalMarketValue(positions),
    percent: 0, // Set after total is known
    dayPnL: totalDayPnL(positions),
    positionCount: positions.length,
    positions,
  };
}

/**
 * Build per-account summaries from positions and balances.
 */
export function buildAccountSummaries(
  positions: UnifiedPosition[],
  balancesByAccount: Map<string, { cashBalance: number; overnightBuyingPower: number; intradayBuyingPower: number; totalValue?: number; marginUsed?: number; maintenanceMargin?: number; brokerDayPnL?: number }>,
  accountConfigs: import('../brokers/types').AccountConfig[],
  realizedByTag?: Map<string, number>,
  priorAccountNAVs?: Map<string, number>,
  /** Net external cash flows since the baseline snapshot, keyed by account
   *  tag — subtracted so deposits/withdrawals don't read as day P&L. */
  flowsByTag?: Map<string, number>
): AccountSummary[] {
  return accountConfigs.map((config) => {
    const acctPositions = positions.filter((p) => p.accountId === config.id);
    const balance = balancesByAccount.get(config.id);

    const equityPositions = acctPositions.filter((p) => p.assetType === 'equity');
    const optionPositions = acctPositions.filter((p) => p.assetType === 'option');
    const futurePositions = acctPositions.filter((p) => p.assetType === 'future');
    const cryptoPositions = acctPositions.filter((p) => p.assetType === 'crypto');

    const acctTotalValue = balance?.totalValue ?? totalMarketValue(acctPositions) + (balance?.cashBalance ?? 0);

    // Uniform NAV-based day P&L: current account NAV − its start-of-day NAV, so
    // it captures realized and the account rows sum to the portfolio total. Until
    // a start-of-day snapshot exists for this account, fall back to the broker
    // figure / open-position marks + today's realized from closed trades.
    const priorNAV = priorAccountNAVs?.get(config.id);
    const realized = realizedByTag?.get(config.tag) ?? 0;
    const flow = flowsByTag?.get(config.tag) ?? 0;
    const dayPnL = priorNAV != null
      ? acctTotalValue - priorNAV - flow
      : (balance?.brokerDayPnL ?? (totalDayPnL(acctPositions) + realized));

    return {
      config,
      totalValue: acctTotalValue,
      cashBalance: balance?.cashBalance ?? 0,
      overnightBuyingPower: balance?.overnightBuyingPower ?? 0,
      intradayBuyingPower: balance?.intradayBuyingPower ?? 0,
      dayPnL,
      dayPnLPercent: acctTotalValue !== 0
        ? (dayPnL / (acctTotalValue - dayPnL)) * 100
        : 0,
      positionCounts: {
        equities: equityPositions.length,
        options: optionPositions.length,
        futures: futurePositions.length,
        crypto: cryptoPositions.length,
      },
      marginUsed: balance?.marginUsed,
      maintenanceMargin: balance?.maintenanceMargin,
    };
  });
}
