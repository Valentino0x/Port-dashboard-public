import { YtdPnLSummary, UnifiedPosition } from '../brokers/types';
import { getYtdRealizedPnL, getStatementYtdRealized, etYear } from '../db/queries';
import { ACCOUNTS } from '../config/accounts';
import { totalOpenPnL } from '../engine/pnl';
import { closedAccountsYtd } from './closed-accounts';

/**
 * Calculate full YTD P&L summary for one calendar year (default: this ET year).
 * Uses statement P&L as primary source for realized P&L (more accurate cost basis),
 * falling back to trade-sync data from closed_trades table. Every realized
 * source is bounded to the year (closed_trades holds more than one from 2027
 * on); unrealized is always the live positions' marks.
 */
export function calculateYtdPnL(
  livePositions: UnifiedPosition[],
  year?: number
): YtdPnLSummary {
  const y = year ?? etYear();
  const tradeSyncRealized = getYtdRealizedPnL(y);

  // Try statement-based realized P&L first (more accurate)
  const statementRealized = getStatementYtdRealized(y);
  const hasStatementData = statementRealized.byAccount.length > 0;

  // Build realized by-account: prefer statement data per account, fall back to trade-sync
  const realizedByAccount = ACCOUNTS.map((acct) => {
    const stmtAcct = statementRealized.byAccount.find((a) => a.accountId === acct.id);
    if (stmtAcct) {
      return { accountTag: acct.tag, pnl: stmtAcct.ytdRealized };
    }
    return {
      accountTag: acct.tag,
      pnl: tradeSyncRealized.byAccount.find((a) => a.accountTag === acct.tag)?.pnl ?? 0,
    };
  });

  // Closed accounts (no live positions, no broker feed): realized only.
  const closed = closedAccountsYtd(y);
  for (const c of closed) realizedByAccount.push({ accountTag: c.accountTag, pnl: c.pnl });

  const realizedTotal = realizedByAccount.reduce((sum, a) => sum + a.pnl, 0);

  // Unrealized by account from live positions
  const unrealizedByAccount = ACCOUNTS.map((acct) => {
    const acctPositions = livePositions.filter((p) => p.accountId === acct.id);
    return {
      accountTag: acct.tag,
      pnl: totalOpenPnL(acctPositions),
    };
  });

  const unrealizedTotal = unrealizedByAccount.reduce((sum, a) => sum + a.pnl, 0);

  // Combined
  const combinedByAccount = ACCOUNTS.map((acct) => {
    const realizedAcct = realizedByAccount.find((a) => a.accountTag === acct.tag)?.pnl ?? 0;
    const unrealizedAcct = unrealizedByAccount.find((a) => a.accountTag === acct.tag)?.pnl ?? 0;
    return {
      accountTag: acct.tag,
      pnl: realizedAcct + unrealizedAcct,
    };
  });
  for (const c of closed) combinedByAccount.push({ accountTag: c.accountTag, pnl: c.pnl });

  return {
    asOf: new Date(),
    realized: {
      total: realizedTotal,
      byAccount: realizedByAccount,
      byAssetClass: hasStatementData
        ? tradeSyncRealized.byAssetClass  // Keep asset class breakdown from trade-sync
        : tradeSyncRealized.byAssetClass,
      tradeCount: tradeSyncRealized.tradeCount,
      winCount: tradeSyncRealized.winCount,
      lossCount: tradeSyncRealized.lossCount,
    },
    unrealized: {
      total: unrealizedTotal,
      byAccount: unrealizedByAccount,
    },
    combined: {
      total: realizedTotal + unrealizedTotal,
      byAccount: combinedByAccount,
    },
    closedAccounts: closed.map((c) => ({ accountTag: c.accountTag, label: c.label, pnl: c.pnl, trades: c.trades, lastClose: c.lastClose })),
  };
}
