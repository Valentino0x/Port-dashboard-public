import { getDb } from './schema';
import { DashboardSnapshot } from '../brokers/types';
import { groupByAssetClass } from '../engine/grouper';
import { totalMarketValue, totalDayPnL, totalOpenPnL } from '../engine/pnl';

/** Record daily per-account snapshots and a portfolio-level snapshot. */
export function insertDailySnapshots(
  snapshot: DashboardSnapshot,
  ytdRealizedPnL: number
): void {
  const db = getDb();
  // Use Eastern Time date — snapshots fire at 8:05 PM ET which is 00:05 UTC next day
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(snapshot.timestamp);

  const insertAccount = db.prepare(`
    INSERT OR REPLACE INTO daily_snapshots
      (date, account_id, account_tag, total_value, cash_balance,
       equity_value, option_value, futures_value, day_pnl, open_pnl)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertPortfolio = db.prepare(`
    INSERT OR REPLACE INTO portfolio_snapshots
      (date, total_value, equity_value, option_value, futures_value,
       cash_value, day_pnl, open_pnl, ytd_realized_pnl, ytd_unrealized_pnl)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const transaction = db.transaction(() => {
    // Per-account snapshots
    for (const acct of snapshot.accounts) {
      const acctPositions = snapshot.positions.filter(
        (p) => p.accountId === acct.config.id
      );
      const grouped = groupByAssetClass(acctPositions);

      insertAccount.run(
        date,
        acct.config.id,
        acct.config.tag,
        acct.totalValue,
        acct.cashBalance,
        totalMarketValue(grouped.equities),
        totalMarketValue(grouped.options),
        totalMarketValue(grouped.futures),
        acct.dayPnL,
        totalOpenPnL(acctPositions)
      );
    }

    // Portfolio-level snapshot
    const alloc = snapshot.allocation;
    insertPortfolio.run(
      date,
      alloc.total.value,
      alloc.equities.value,
      alloc.options.value,
      alloc.futures.value,
      alloc.cash.value,
      alloc.total.dayPnL,
      alloc.total.openPnL,
      ytdRealizedPnL,
      alloc.total.openPnL
    );
  });

  transaction();
}

/** Get the most recent portfolio snapshot date. */
export function getLastSnapshotDate(): string | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT date FROM portfolio_snapshots ORDER BY date DESC LIMIT 1'
  ).get() as { date: string } | undefined;
  return row?.date ?? null;
}

/** Latest recorded portfolio snapshot (date + NAV) for the status readout. */
export function getLatestSnapshot(): { date: string; totalValue: number } | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT date, total_value FROM portfolio_snapshots ORDER BY date DESC LIMIT 1'
  ).get() as { date: string; total_value: number } | undefined;
  return row ? { date: row.date, totalValue: row.total_value } : null;
}
