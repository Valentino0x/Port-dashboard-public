/**
 * P&L contribution: which names, weekdays and accounts made (and lost) the
 * year. Top-5 names produced more than 100% of this year's realized P&L
 * while the ten worst lots took back nearly half — the panel makes that
 * concentration visible so the trader can see where edge actually lives.
 */
import { getDb } from './schema';
import { etYear, yearBounds } from './queries';

export interface NameContribution {
  underlying: string;
  pnl: number;
  lots: number;
  wins: number;
  winRate: number;
  grossWin: number;
  grossLoss: number;
  cumulativeShare: number;   // running share of total P&L, sorted by |pnl| desc among winners / losers
}

export interface ContributionStats {
  year: number;
  total: number;
  winners: NameContribution[];      // top 12 by P&L
  losers: NameContribution[];       // bottom 12 by P&L
  top5Share: number;                // Σ top-5 winners / total (×100)
  worst10LotsShare: number;         // |Σ 10 worst lots| / total (×100)
  namesTraded: number;
  namesProfitable: number;
  byWeekday: { weekday: string; pnl: number; lots: number; winRate: number }[];   // by ENTRY weekday
  byCloseWeekday: { weekday: string; pnl: number; lots: number; winRate: number }[];
  byAccount: { accountTag: string; pnl: number; lots: number; winRate: number; grossWin: number; grossLoss: number }[];
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function underlyingSql(): string {
  // Options: "AAPL 250117C150" → AAPL. Futures: "/GCZ26" → GC (strip slash + month/year suffix).
  return `CASE
    WHEN asset_type = 'option' THEN substr(symbol, 1, instr(symbol || ' ', ' ') - 1)
    WHEN asset_type = 'future' THEN rtrim(rtrim(ltrim(symbol, '/'), '0123456789'), 'FGHJKMNQUVXZ')
    ELSE symbol END`;
}

export function getContribution(year = etYear()): ContributionStats {
  const db = getDb();
  // Every query is bounded on both ends: closed_trades holds more than one year from 2027 on.
  const { from, to } = yearBounds(year);

  const names = db.prepare(`
    SELECT ${underlyingSql()} AS u,
           SUM(realized_pnl) AS pnl, COUNT(*) AS lots, SUM(realized_pnl > 0) AS wins,
           COALESCE(SUM(CASE WHEN realized_pnl > 0 THEN realized_pnl END), 0) AS gw,
           COALESCE(SUM(CASE WHEN realized_pnl < 0 THEN realized_pnl END), 0) AS gl
      FROM closed_trades WHERE close_date >= ? AND close_date <= ?
     GROUP BY u ORDER BY pnl DESC
  `).all(from, to) as { u: string; pnl: number; lots: number; wins: number; gw: number; gl: number }[];

  const total = names.reduce((s, n) => s + n.pnl, 0);
  const mk = (n: typeof names[number], cum: number): NameContribution => ({
    underlying: n.u, pnl: n.pnl, lots: n.lots, wins: n.wins, winRate: n.lots ? (n.wins / n.lots) * 100 : 0,
    grossWin: n.gw, grossLoss: n.gl, cumulativeShare: total !== 0 ? (cum / total) * 100 : 0,
  });
  let cum = 0;
  const winners = names.filter((n) => n.pnl > 0).slice(0, 12).map((n) => { cum += n.pnl; return mk(n, cum); });
  cum = 0;
  const losers = [...names].filter((n) => n.pnl < 0).reverse().slice(0, 12).map((n) => { cum += n.pnl; return mk(n, cum); });
  const top5 = names.slice(0, 5).reduce((s, n) => s + n.pnl, 0);

  const worst10 = db.prepare(`
    SELECT COALESCE(SUM(realized_pnl), 0) AS s FROM (
      SELECT realized_pnl FROM closed_trades WHERE close_date >= ? AND close_date <= ? ORDER BY realized_pnl ASC LIMIT 10)
  `).get(from, to) as { s: number };

  const weekday = (col: string) => db.prepare(`
    SELECT CAST(strftime('%w', ${col}) AS INTEGER) AS d, SUM(realized_pnl) AS pnl, COUNT(*) AS lots, SUM(realized_pnl > 0) AS wins
      FROM closed_trades WHERE close_date >= ? AND close_date <= ? AND ${col} IS NOT NULL
     GROUP BY d ORDER BY d
  `).all(from, to) as { d: number; pnl: number; lots: number; wins: number }[];
  const wk = (rows: ReturnType<typeof weekday>) => rows
    .filter((r) => r.d >= 1 && r.d <= 5)
    .map((r) => ({ weekday: WEEKDAYS[r.d], pnl: r.pnl, lots: r.lots, winRate: r.lots ? (r.wins / r.lots) * 100 : 0 }));

  const accounts = db.prepare(`
    SELECT account_tag, SUM(realized_pnl) AS pnl, COUNT(*) AS lots, SUM(realized_pnl > 0) AS wins,
           COALESCE(SUM(CASE WHEN realized_pnl > 0 THEN realized_pnl END), 0) AS gw,
           COALESCE(SUM(CASE WHEN realized_pnl < 0 THEN realized_pnl END), 0) AS gl
      FROM closed_trades WHERE close_date >= ? AND close_date <= ? GROUP BY account_tag ORDER BY pnl DESC
  `).all(from, to) as { account_tag: string; pnl: number; lots: number; wins: number; gw: number; gl: number }[];

  return {
    year,
    total,
    winners,
    losers,
    top5Share: total !== 0 ? (top5 / total) * 100 : 0,
    worst10LotsShare: total !== 0 ? (Math.abs(worst10.s) / Math.abs(total)) * 100 : 0,
    namesTraded: names.length,
    namesProfitable: names.filter((n) => n.pnl > 0).length,
    byWeekday: wk(weekday('open_date')),
    byCloseWeekday: wk(weekday('close_date')),
    byAccount: accounts.map((a) => ({
      accountTag: a.account_tag, pnl: a.pnl, lots: a.lots, winRate: a.lots ? (a.wins / a.lots) * 100 : 0, grossWin: a.gw, grossLoss: a.gl,
    })),
  };
}
