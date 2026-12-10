import { getDb } from './schema';
import { ClosedTrade, EquityCurvePoint, YtdPnLSummary } from '../brokers/types';
import type { StatementPnLData } from '../history/statement-parser';
import { closedAccountsYtd } from '../history/closed-accounts';
import { etToday } from '../util/market-hours';

/** The current year on the ET calendar (the year a P&L figure defaults to). */
export function etYear(now = new Date()): number {
  return Number(etToday(now).slice(0, 4));
}

/** First and last day of a calendar year, as stored dates compare (YYYY-MM-DD). */
export function yearBounds(year: number): { from: string; to: string } {
  return { from: `${year}-01-01`, to: `${year}-12-31` };
}

/** Get today's realized P&L from closed trades (trades closed today). */
export function getTodayRealizedPnL(): number {
  const db = getDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

  const row = db.prepare(
    'SELECT COALESCE(SUM(realized_pnl), 0) as total FROM closed_trades WHERE close_date = ?'
  ).get(today) as { total: number };

  return row.total;
}

/** True daytrade P&L — only round trips OPENED AND CLOSED today.
 *
 *  Distinct from getTodayRealizedPnL (everything closed today, including lots
 *  carried in from prior sessions) and from the NAV-delta Day P&L (which also
 *  carries open-position marks). Lots come from the sync's LIFO matching, so a
 *  same-day buy paired against a same-day sell counts even when an older lot in
 *  the same symbol stays open. */
export function getTodayDaytradePnL(): { pnl: number; tradeCount: number } {
  const db = getDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

  const row = db.prepare(
    `SELECT COALESCE(SUM(realized_pnl), 0) as total, COUNT(*) as n
       FROM closed_trades
      WHERE open_date IS NOT NULL
        AND date(open_date) = ?
        AND date(close_date) = ?`
  ).get(today, today) as { total: number; n: number };

  return { pnl: row.total, tradeCount: row.n };
}

/** Start-of-day = the most recent daily portfolio snapshot before today (prior
 *  trading day's close): its date and total NAV. Basis for NAV-based day P&L. */
export function getStartOfDay(): { date: string; totalValue: number } | null {
  const db = getDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const row = db.prepare(
    'SELECT date, total_value FROM portfolio_snapshots WHERE date < ? ORDER BY date DESC LIMIT 1'
  ).get(today) as { date: string; total_value: number } | undefined;
  return row ? { date: row.date, totalValue: row.total_value } : null;
}

/** Per-account NAV (total_value) from the daily snapshots on a specific date.
 *  Used to give each account the same NAV-delta day P&L as the portfolio total. */
export function getAccountNAVsForDate(date: string): Map<string, number> {
  const db = getDb();
  const rows = db.prepare(
    'SELECT account_id, total_value FROM daily_snapshots WHERE date = ?'
  ).all(date) as { account_id: string; total_value: number }[];
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.account_id, r.total_value);
  return m;
}

/** Today's realized P&L grouped by account tag — for per-account day P&L on
 *  accounts whose broker doesn't report an account-level day P&L. */
export function getTodayRealizedByAccount(): Map<string, number> {
  const db = getDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  const rows = db.prepare(
    'SELECT account_tag, COALESCE(SUM(realized_pnl), 0) as total FROM closed_trades WHERE close_date = ? GROUP BY account_tag'
  ).all(today) as { account_tag: string; total: number }[];
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.account_tag, r.total);
  return m;
}

/** Get previous trading day's total_value per account for day P&L computation. */
export function getPreviousDayBalances(): Map<string, number> {
  const db = getDb();
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());

  // Get the most recent snapshot date BEFORE today
  const row = db.prepare(
    'SELECT MAX(date) as prev_date FROM daily_snapshots WHERE date < ?'
  ).get(today) as { prev_date: string | null } | undefined;

  const prevDate = row?.prev_date;
  if (!prevDate) return new Map();

  const rows = db.prepare(
    'SELECT account_id, total_value FROM daily_snapshots WHERE date = ?'
  ).all(prevDate) as { account_id: string; total_value: number }[];

  const map = new Map<string, number>();
  for (const r of rows) {
    map.set(r.account_id, r.total_value);
  }
  return map;
}

interface PnLRow {
  account_tag: string;
  asset_type: string;
  total_pnl: number;
  trade_count: number;
  wins: number;
  losses: number;
}

/**
 * Realized P&L for one calendar year (default: this ET year), by account and
 * asset class. closed_trades holds every year the fills reach back to, so the
 * year is bounded on both sides: from 2027 on it holds 2026 too.
 */
export function getYtdRealizedPnL(year?: number): {
  total: number;
  byAccount: { accountTag: string; pnl: number }[];
  byAssetClass: { equities: number; options: number; futures: number };
  tradeCount: number;
  winCount: number;
  lossCount: number;
} {
  const db = getDb();
  const y = year ?? etYear();
  const { from, to } = yearBounds(y);

  const rows = db.prepare(`
    SELECT
      account_tag,
      asset_type,
      SUM(realized_pnl) as total_pnl,
      COUNT(*) as trade_count,
      SUM(CASE WHEN realized_pnl > 0 THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN realized_pnl < 0 THEN 1 ELSE 0 END) as losses
    FROM closed_trades
    WHERE close_date >= ? AND close_date <= ?
    GROUP BY account_tag, asset_type
  `).all(from, to) as PnLRow[];

  // Aggregate by account
  const accountMap = new Map<string, number>();
  let equities = 0, options = 0, futures = 0;
  let total = 0, tradeCount = 0, winCount = 0, lossCount = 0;

  for (const row of rows) {
    total += row.total_pnl;
    tradeCount += row.trade_count;
    winCount += row.wins;
    lossCount += row.losses;

    accountMap.set(
      row.account_tag,
      (accountMap.get(row.account_tag) ?? 0) + row.total_pnl
    );

    switch (row.asset_type) {
      case 'equity': equities += row.total_pnl; break;
      case 'option': options += row.total_pnl; break;
      case 'future': futures += row.total_pnl; break;
    }
  }

  // Accounts that are closed (old TS / Schwab, IBKR): imported from the
  // trading-analyzer database, since no broker API reports them any more.
  for (const c of closedAccountsYtd(y)) {
    total += c.pnl;
    tradeCount += c.trades;
    winCount += c.wins;
    lossCount += c.losses;
    accountMap.set(c.accountTag, (accountMap.get(c.accountTag) ?? 0) + c.pnl);
    equities += c.byAssetClass.equities;
    options += c.byAssetClass.options;
    futures += c.byAssetClass.futures;
  }

  return {
    total,
    byAccount: Array.from(accountMap, ([accountTag, pnl]) => ({ accountTag, pnl })),
    byAssetClass: { equities, options, futures },
    tradeCount,
    winCount,
    lossCount,
  };
}

/** Get the total YTD realized P&L as a single number. */
export function getYtdRealizedTotal(year?: number): number {
  return getYtdRealizedPnL(year).total;
}

/** Get equity curve data points for charting. */
export function getEquityCurve(startDate?: string, endDate?: string): EquityCurvePoint[] {
  const db = getDb();

  let sql = `
    SELECT date, total_value, day_pnl
    FROM portfolio_snapshots
  `;
  const params: string[] = [];
  const conditions: string[] = [];

  if (startDate) {
    conditions.push('date >= ?');
    params.push(startDate);
  }
  if (endDate) {
    conditions.push('date <= ?');
    params.push(endDate);
  }

  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY date ASC';

  const rows = db.prepare(sql).all(...params) as {
    date: string;
    total_value: number;
    day_pnl: number;
  }[];

  let cumulativePnL = 0;
  return rows.map((row) => {
    cumulativePnL += row.day_pnl;
    return {
      date: row.date,
      totalValue: row.total_value,
      dayPnL: row.day_pnl,
      cumulativePnL,
    };
  });
}

/** Get closed trades with pagination and filtering. */
export function getClosedTrades(options: {
  page?: number;
  pageSize?: number;
  accountTag?: string;
  assetType?: string;
  startDate?: string;
  endDate?: string;
}): { trades: ClosedTrade[]; total: number } {
  const db = getDb();
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? 50;
  const offset = (page - 1) * pageSize;

  const conditions: string[] = [];
  const params: (string | number)[] = [];

  if (options.accountTag) {
    conditions.push('account_tag = ?');
    params.push(options.accountTag);
  }
  if (options.assetType) {
    conditions.push('asset_type = ?');
    params.push(options.assetType);
  }
  if (options.startDate) {
    conditions.push('close_date >= ?');
    params.push(options.startDate);
  }
  if (options.endDate) {
    conditions.push('close_date <= ?');
    params.push(options.endDate);
  }

  const whereClause = conditions.length > 0
    ? 'WHERE ' + conditions.join(' AND ')
    : '';

  const countRow = db.prepare(
    `SELECT COUNT(*) as cnt FROM closed_trades ${whereClause}`
  ).get(...params) as { cnt: number };

  const rows = db.prepare(`
    SELECT trade_id, account_id, account_tag, symbol, description, asset_type,
           quantity, close_date, proceeds, cost_basis, realized_pnl
    FROM closed_trades
    ${whereClause}
    ORDER BY close_date DESC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, offset) as {
    trade_id: string;
    account_id: string;
    account_tag: string;
    symbol: string;
    description: string;
    asset_type: string;
    quantity: number;
    close_date: string;
    proceeds: number;
    cost_basis: number;
    realized_pnl: number;
  }[];

  const trades: ClosedTrade[] = rows.map((r) => ({
    tradeId: r.trade_id,
    accountId: r.account_id,
    accountTag: r.account_tag,
    symbol: r.symbol,
    description: r.description ?? '',
    assetType: r.asset_type as ClosedTrade['assetType'],
    quantity: r.quantity,
    closeDate: r.close_date,
    proceeds: r.proceeds,
    costBasis: r.cost_basis,
    realizedPnL: r.realized_pnl,
    realizedPnLPercent: r.cost_basis !== 0
      ? (r.realized_pnl / Math.abs(r.cost_basis)) * 100
      : 0,
  }));

  return { trades, total: countRow.cnt };
}

// ── Statement P&L Queries ──

export interface StatementPnLRow {
  id: number;
  account_id: string;
  account_tag: string;
  broker: string;
  period_start: string;
  period_end: string;
  st_gain: number;
  st_loss: number;
  lt_gain: number;
  lt_loss: number;
  realized_total: number;
  ytd_realized: number;
  unrealized: number;
  source_file: string;
  imported_at: string;
}

/** Upsert a statement P&L record (dedup by account_id + period_end). */
export function upsertStatementPnL(
  data: StatementPnLData,
  accountTag: string,
  sourceFile: string
): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO statement_pnl (
      account_id, account_tag, broker, period_start, period_end,
      st_gain, st_loss, lt_gain, lt_loss, realized_total,
      ytd_realized, unrealized, source_file
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, period_end) DO UPDATE SET
      account_tag = excluded.account_tag,
      st_gain = excluded.st_gain,
      st_loss = excluded.st_loss,
      lt_gain = excluded.lt_gain,
      lt_loss = excluded.lt_loss,
      realized_total = excluded.realized_total,
      ytd_realized = excluded.ytd_realized,
      unrealized = excluded.unrealized,
      source_file = excluded.source_file,
      imported_at = datetime('now')
  `).run(
    data.accountId, accountTag, data.broker,
    data.periodStart, data.periodEnd,
    data.stGain, data.stLoss, data.ltGain, data.ltLoss,
    data.realizedTotal, data.ytdRealized, data.unrealized,
    sourceFile
  );
}

/** Check if a source file has already been imported. */
export function isStatementImported(sourceFile: string): boolean {
  const db = getDb();
  const row = db.prepare(
    'SELECT COUNT(*) as cnt FROM statement_pnl WHERE source_file = ?'
  ).get(sourceFile) as { cnt: number };
  return row.cnt > 0;
}

/** Get all statement P&L records, optionally filtered by account. */
export function getStatementPnL(accountId?: string): StatementPnLRow[] {
  const db = getDb();
  if (accountId) {
    return db.prepare(
      'SELECT * FROM statement_pnl WHERE account_id = ? ORDER BY period_end DESC'
    ).all(accountId) as StatementPnLRow[];
  }
  return db.prepare(
    'SELECT * FROM statement_pnl ORDER BY period_end DESC'
  ).all() as StatementPnLRow[];
}

/**
 * YTD realized P&L from imported statements for one calendar year (default:
 * this ET year), summed across all accounts. Only statements of that year
 * count: once January's arrive, the newest statement is next year's.
 */
export function getStatementYtdRealized(year?: number): {
  total: number;
  byAccount: { accountId: string; accountTag: string; broker: string; ytdRealized: number }[];
} {
  const db = getDb();
  const { from, to } = yearBounds(year ?? etYear());

  // For Schwab brokerage: use ytd_realized from the year's most recent statement per account
  // (these statements include a YTD total field)
  const schwabBrokerageRows = db.prepare(`
    SELECT s.account_id, s.account_tag, s.broker, s.ytd_realized
    FROM statement_pnl s
    INNER JOIN (
      SELECT account_id, MAX(period_end) as max_end
      FROM statement_pnl
      WHERE broker = 'schwab' AND ytd_realized != 0 AND period_end >= ? AND period_end <= ?
      GROUP BY account_id
    ) latest ON s.account_id = latest.account_id AND s.period_end = latest.max_end
    WHERE s.broker = 'schwab' AND s.ytd_realized != 0
  `).all(from, to) as { account_id: string; account_tag: string; broker: string; ytd_realized: number }[];

  // For Schwab futures (monthly statements with no YTD field):
  // sum realized_total across the year's months
  const schwabFuturesRows = db.prepare(`
    SELECT account_id, account_tag, broker, SUM(realized_total) as ytd_realized
    FROM statement_pnl
    WHERE broker = 'schwab' AND ytd_realized = 0 AND period_start >= ? AND period_start <= ?
    GROUP BY account_id
  `).all(from, to) as { account_id: string; account_tag: string; broker: string; ytd_realized: number }[];

  // For TradeStation: realized_total from the year's latest report (a report
  // spans its whole date range, so one that starts in an earlier year can't
  // be split and is left out)
  const tsRows = db.prepare(`
    SELECT s.account_id, s.account_tag, s.broker, s.realized_total as ytd_realized
    FROM statement_pnl s
    INNER JOIN (
      SELECT account_id, MAX(period_end) as max_end
      FROM statement_pnl
      WHERE broker = 'tradestation' AND period_start >= ? AND period_end <= ?
      GROUP BY account_id
    ) latest ON s.account_id = latest.account_id AND s.period_end = latest.max_end
    WHERE s.broker = 'tradestation'
  `).all(from, to) as { account_id: string; account_tag: string; broker: string; ytd_realized: number }[];

  const allRows = [...schwabBrokerageRows, ...schwabFuturesRows, ...tsRows];
  const total = allRows.reduce((sum, r) => sum + r.ytd_realized, 0);

  return {
    total,
    byAccount: allRows.map((r) => ({
      accountId: r.account_id,
      accountTag: r.account_tag,
      broker: r.broker,
      ytdRealized: r.ytd_realized,
    })),
  };
}

