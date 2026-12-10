import { getDb } from './schema';
import { etYear, yearBounds } from './queries';

/**
 * Realized P&L sliced by holding period. The point of this view: the closed-
 * trade table already knows whether intraday scalps or multi-day swings are
 * paying, but nothing on the dashboard said so. Buckets are by calendar days
 * between the lot's open and close (lot-level rows from the LIFO matcher, so
 * a scale-in on a swing can produce a short-hold lot — read the aggregate,
 * not one row).
 */
export type HoldBucket = 'intraday' | 'short' | 'swing' | 'position';

export const HOLD_BUCKETS: { key: HoldBucket; label: string; test: string }[] = [
  { key: 'intraday', label: '< 1 day', test: 'd < 1' },
  { key: 'short', label: '1–5 days', test: 'd >= 1 AND d < 5' },
  { key: 'swing', label: '5–20 days', test: 'd >= 5 AND d < 20' },
  { key: 'position', label: '> 20 days', test: 'd >= 20' },
];

export interface BucketStats {
  bucket: HoldBucket;
  label: string;
  n: number;
  pnl: number;
  wins: number;
  losses: number;
  winRate: number;        // 0..100
  avgWin: number;
  avgLoss: number;        // negative
  expectancy: number;     // pnl / n
  grossWin: number;
  grossLoss: number;      // negative
}

export interface HoldingPeriodStats {
  year: number;
  asOf: string;
  buckets: BucketStats[];
  /** Per close-month: intraday (<1d) vs everything held overnight or longer. */
  byMonth: { month: string; intraday: number; overnight: number; intradayN: number; overnightN: number }[];
  /** Per account: intraday vs overnight P&L + win rates. */
  byAccount: {
    accountTag: string;
    intraday: { n: number; pnl: number; winRate: number };
    overnight: { n: number; pnl: number; winRate: number };
  }[];
  /** Rolling last-20-session intraday P&L, for "is this still bleeding" at a glance. */
  recent: { intraday20: number; intraday20N: number; overnight20: number };
}

const BUCKET_SQL = `
  CASE
    WHEN julianday(close_date) - julianday(open_date) < 1 THEN 'intraday'
    WHEN julianday(close_date) - julianday(open_date) < 5 THEN 'short'
    WHEN julianday(close_date) - julianday(open_date) < 20 THEN 'swing'
    ELSE 'position'
  END`;

export function getHoldingPeriodStats(year = etYear()): HoldingPeriodStats {
  const db = getDb();
  // Both ends bounded: closed_trades holds more than one year from 2027 on.
  const { from, to } = yearBounds(year);
  const base = `FROM closed_trades WHERE open_date IS NOT NULL AND close_date >= ? AND close_date <= ?`;

  const bucketRows = db.prepare(`
    SELECT ${BUCKET_SQL} AS bucket,
           COUNT(*) AS n,
           COALESCE(SUM(realized_pnl), 0) AS pnl,
           SUM(realized_pnl > 0) AS wins,
           SUM(realized_pnl < 0) AS losses,
           COALESCE(SUM(CASE WHEN realized_pnl > 0 THEN realized_pnl END), 0) AS gross_win,
           COALESCE(SUM(CASE WHEN realized_pnl < 0 THEN realized_pnl END), 0) AS gross_loss
    ${base}
    GROUP BY bucket
  `).all(from, to) as {
    bucket: HoldBucket; n: number; pnl: number; wins: number; losses: number; gross_win: number; gross_loss: number;
  }[];

  const byKey = new Map(bucketRows.map((r) => [r.bucket, r]));
  const buckets: BucketStats[] = HOLD_BUCKETS.map(({ key, label }) => {
    const r = byKey.get(key);
    const n = r?.n ?? 0;
    const wins = r?.wins ?? 0;
    const losses = r?.losses ?? 0;
    return {
      bucket: key,
      label,
      n,
      pnl: r?.pnl ?? 0,
      wins,
      losses,
      winRate: n > 0 ? (wins / n) * 100 : 0,
      avgWin: wins > 0 ? (r!.gross_win / wins) : 0,
      avgLoss: losses > 0 ? (r!.gross_loss / losses) : 0,
      expectancy: n > 0 ? (r!.pnl / n) : 0,
      grossWin: r?.gross_win ?? 0,
      grossLoss: r?.gross_loss ?? 0,
    };
  });

  const monthRows = db.prepare(`
    SELECT substr(close_date, 1, 7) AS month,
           COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) < 1 THEN realized_pnl END), 0) AS intraday,
           COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) >= 1 THEN realized_pnl END), 0) AS overnight,
           SUM(julianday(close_date) - julianday(open_date) < 1) AS intraday_n,
           SUM(julianday(close_date) - julianday(open_date) >= 1) AS overnight_n
    ${base}
    GROUP BY month ORDER BY month
  `).all(from, to) as { month: string; intraday: number; overnight: number; intraday_n: number; overnight_n: number }[];

  const acctRows = db.prepare(`
    SELECT account_tag,
           SUM(julianday(close_date) - julianday(open_date) < 1) AS i_n,
           COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) < 1 THEN realized_pnl END), 0) AS i_pnl,
           SUM(julianday(close_date) - julianday(open_date) < 1 AND realized_pnl > 0) AS i_w,
           SUM(julianday(close_date) - julianday(open_date) >= 1) AS o_n,
           COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) >= 1 THEN realized_pnl END), 0) AS o_pnl,
           SUM(julianday(close_date) - julianday(open_date) >= 1 AND realized_pnl > 0) AS o_w
    ${base}
    GROUP BY account_tag ORDER BY (i_pnl + o_pnl) DESC
  `).all(from, to) as {
    account_tag: string; i_n: number; i_pnl: number; i_w: number; o_n: number; o_pnl: number; o_w: number;
  }[];

  // Last 20 distinct close dates = roughly the last 20 sessions, up to the
  // end of the year shown (the same as "now" for this year; a past year's
  // own last 20 sessions, not this January's).
  const recentRow = db.prepare(`
    WITH days AS (
      SELECT DISTINCT date(close_date) AS d FROM closed_trades WHERE close_date <= ? ORDER BY d DESC LIMIT 20
    )
    SELECT COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) < 1 THEN realized_pnl END), 0) AS intraday,
           SUM(julianday(close_date) - julianday(open_date) < 1) AS intraday_n,
           COALESCE(SUM(CASE WHEN julianday(close_date) - julianday(open_date) >= 1 THEN realized_pnl END), 0) AS overnight
      FROM closed_trades
     WHERE open_date IS NOT NULL AND date(close_date) IN (SELECT d FROM days)
  `).get(to) as { intraday: number; intraday_n: number; overnight: number };

  return {
    year,
    asOf: new Date().toISOString(),
    buckets,
    byMonth: monthRows.map((r) => ({
      month: r.month, intraday: r.intraday, overnight: r.overnight, intradayN: r.intraday_n, overnightN: r.overnight_n,
    })),
    byAccount: acctRows.map((r) => ({
      accountTag: r.account_tag,
      intraday: { n: r.i_n, pnl: r.i_pnl, winRate: r.i_n > 0 ? (r.i_w / r.i_n) * 100 : 0 },
      overnight: { n: r.o_n, pnl: r.o_pnl, winRate: r.o_n > 0 ? (r.o_w / r.o_n) * 100 : 0 },
    })),
    recent: { intraday20: recentRow.intraday, intraday20N: recentRow.intraday_n, overnight20: recentRow.overnight },
  };
}
