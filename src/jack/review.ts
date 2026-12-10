/**
 * End-of-day review: every round trip closed on a session, with the fills
 * inside it (times, direction, per-unit entry and exit), journal status, and
 * a day summary — daytrades vs swings, wins vs losses, what's still
 * untagged. Plus `fillsFor`, which charts use to plot your actual entries and
 * exits on any symbol you traded.
 *
 * Per-unit prices are reconstructed from the matched lot: cost or proceeds ÷
 * quantity ÷ multiplier (options 100, futures their contract multiplier).
 */
import { getDb } from '../db/schema';
import { getRoundTrips, RoundTrip, tripSetupOf } from '../db/round-trips';
import { getFuturesMultiplier } from '../config/constants';

export interface ReviewFill {
  openTime: string | null;
  closeTime: string | null;
  side: 'long' | 'short' | null;
  quantity: number;
  entry: number | null;
  exit: number | null;
  pnl: number;
}

export interface ReviewTrip extends RoundTrip {
  fills: ReviewFill[];
  daytrade: boolean;
}

export interface DayReview {
  date: string;
  trips: ReviewTrip[];
  summary: {
    trips: number;
    net: number;
    wins: number;
    losses: number;
    winRate: number | null;
    grossWin: number;
    grossLoss: number;
    largestWin: number | null;
    largestLoss: number | null;
    daytrades: { count: number; net: number };
    swings: { count: number; net: number };
    untagged: number;
  };
}

interface LotRow {
  account_id: string; symbol: string; asset_type: string; quantity: number; open_date: string | null; close_date: string;
  proceeds: number; cost_basis: number; realized_pnl: number; open_time: string | null; close_time: string | null; side: string | null;
}

export function unitMultiplier(symbol: string, assetType: string): number {
  if (assetType === 'option') return 100;
  if (assetType === 'future') return getFuturesMultiplier(symbol) || 1;
  return 1;
}

export function toFill(l: Pick<LotRow, 'symbol' | 'asset_type' | 'quantity' | 'cost_basis' | 'proceeds' | 'realized_pnl' | 'open_time' | 'close_time' | 'side'>): ReviewFill {
  const qty = Math.abs(l.quantity);
  const per = qty * unitMultiplier(l.symbol, l.asset_type);
  return {
    openTime: l.open_time,
    closeTime: l.close_time,
    side: l.side === 'long' || l.side === 'short' ? l.side : null,
    quantity: qty,
    entry: per > 0 ? Math.abs(l.cost_basis) / per : null,
    exit: per > 0 ? Math.abs(l.proceeds) / per : null,
    pnl: l.realized_pnl,
  };
}

export function summarize(trips: Pick<ReviewTrip, 'pnl' | 'daytrade' | 'journal'>[]): DayReview['summary'] {
  const wins = trips.filter((t) => t.pnl > 0);
  const losses = trips.filter((t) => t.pnl < 0);
  const sum = (xs: { pnl: number }[]) => xs.reduce((s, t) => s + t.pnl, 0);
  const day = trips.filter((t) => t.daytrade);
  const swing = trips.filter((t) => !t.daytrade);
  return {
    trips: trips.length,
    net: sum(trips),
    wins: wins.length,
    losses: losses.length,
    winRate: trips.length ? wins.length / trips.length : null,
    grossWin: sum(wins),
    grossLoss: sum(losses),
    largestWin: wins.length ? Math.max(...wins.map((t) => t.pnl)) : null,
    largestLoss: losses.length ? Math.min(...losses.map((t) => t.pnl)) : null,
    daytrades: { count: day.length, net: sum(day) },
    swings: { count: swing.length, net: sum(swing) },
    untagged: trips.filter((t) => !tripSetupOf(t)).length,
  };
}

/** The newest session with a closed trade on or before `date`. */
export function latestTradingDate(onOrBefore: string): string | null {
  const r = getDb().prepare('SELECT MAX(close_date) AS d FROM closed_trades WHERE close_date <= ?').get(onOrBefore) as { d: string | null };
  return r.d;
}

export function dayReview(date: string): DayReview {
  const trips = getRoundTrips({ year: Number(date.slice(0, 4)), pageSize: 100_000 }).trips.filter((t) => t.closeDate === date);
  const lots = getDb().prepare(`
    SELECT account_id, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time, side
    FROM closed_trades WHERE close_date = ?
  `).all(date) as LotRow[];

  const out: ReviewTrip[] = trips.map((t) => {
    // A lot belongs to the trip on the same account + symbol whose span holds its open date.
    const mine = lots.filter((l) => l.account_id === t.accountId && l.symbol === t.symbol
      && (l.open_date ?? l.close_date).slice(0, 10) >= t.openDate && l.close_date.slice(0, 10) <= t.closeDate);
    const fills = mine.map(toFill).sort((a, b) => (a.openTime ?? '').localeCompare(b.openTime ?? ''));
    return { ...t, fills, daytrade: t.openDate === t.closeDate };
  }).sort((a, b) => (a.entryTime ?? a.openDate).localeCompare(b.entryTime ?? b.openDate));

  return { date, trips: out, summary: summarize(out) };
}

export interface ChartFill {
  /** ISO time of the fill. */
  time: string;
  price: number;
  /** buy = long entry or short cover; sell = long exit or short entry. */
  action: 'buy' | 'sell';
  quantity: number;
  /** Whether this fill opened or closed the lot. */
  kind: 'open' | 'close';
}

/**
 * Your equity fills in `symbol` between two ISO instants, as chart markers.
 * Options and futures are left out: their prices aren't on the stock's axis.
 */
export function fillsFor(symbol: string, fromIso: string, toIso: string): ChartFill[] {
  const rows = getDb().prepare(`
    SELECT symbol, asset_type, quantity, cost_basis, proceeds, realized_pnl, open_time, close_time, side FROM closed_trades
    WHERE symbol = ? AND asset_type = 'equity' AND side IS NOT NULL
      AND ((open_time >= ? AND open_time <= ?) OR (close_time >= ? AND close_time <= ?))
  `).all(symbol.toUpperCase(), fromIso, toIso, fromIso, toIso) as LotRow[];
  const out: ChartFill[] = [];
  for (const r of rows) {
    const f = toFill(r);
    const long = f.side === 'long';
    if (f.openTime && f.entry !== null && f.openTime >= fromIso && f.openTime <= toIso) {
      out.push({ time: f.openTime, price: f.entry, action: long ? 'buy' : 'sell', quantity: f.quantity, kind: 'open' });
    }
    if (f.closeTime && f.exit !== null && f.closeTime >= fromIso && f.closeTime <= toIso) {
      out.push({ time: f.closeTime, price: f.exit, action: long ? 'sell' : 'buy', quantity: f.quantity, kind: 'close' });
    }
  }
  return out.sort((a, b) => a.time.localeCompare(b.time));
}
