/**
 * Position view for one symbol: what you hold in it right now (from the risk
 * engine — stop, risk if stopped, R now, days held, plan) and how you have
 * actually traded it (real round trips: win rate, expectancy, R where a
 * journal risk exists, the recent run, your journal notes). The point is the
 * question a terminal can't usually answer: "what's my edge in this name?"
 *
 * Options on the symbol count as trading the symbol — round trips match the
 * underlying, and so do held option positions.
 */
import { getDashboardSnapshot } from '../engine/portfolio';
import { computeHeat, PositionHeat } from '../risk/heat';
import { getRoundTrips, RoundTrip, tripGradeOf, tripSetupOf } from '../db/round-trips';
import { getNote } from './brief';

const HISTORY_YEARS = 3;
const RECENT_TRIPS = 8;

export interface TradeStats {
  trips: number;
  wins: number;
  losses: number;
  winRate: number | null;
  totalPnl: number;
  /** Mean P&L per round trip — dollar expectancy. */
  avgPnl: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  /** Mean R over trips with a journaled initial risk, and how many that is. */
  avgR: number | null;
  rTrips: number;
  avgDaysHeld: number | null;
  /** Most recent run: +3 = three winners in a row, −2 = two losers. */
  streak: number;
  best: number | null;
  worst: number | null;
}

export interface RecentTrip {
  closeDate: string;
  openDate: string;
  accountTag: string;
  assetType: string;
  symbol: string;
  quantity: number;
  pnl: number;
  pnlPct: number;
  rMultiple: number | null;
  daysHeld: number;
  setup: string | null;
  grade: string | null;
  note: string | null;
}

/** Summary stats over round trips (any order — sorted by close date here). */
export function tradeStats(trips: Pick<RoundTrip, 'pnl' | 'rMultiple' | 'daysHeld' | 'closeDate'>[]): TradeStats {
  const n = trips.length;
  const wins = trips.filter((t) => t.pnl > 0);
  const losses = trips.filter((t) => t.pnl < 0);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const rs = trips.map((t) => t.rMultiple).filter((r): r is number => r !== null && Number.isFinite(r));
  const byClose = [...trips].sort((a, b) => (a.closeDate < b.closeDate ? 1 : a.closeDate > b.closeDate ? -1 : 0));
  let streak = 0;
  for (const t of byClose) {
    if (t.pnl === 0) break;
    const s = Math.sign(t.pnl);
    if (streak === 0 || Math.sign(streak) === s) streak += s; else break;
  }
  const total = trips.reduce((a, t) => a + t.pnl, 0);
  return {
    trips: n,
    wins: wins.length,
    losses: losses.length,
    winRate: n ? wins.length / n : null,
    totalPnl: total,
    avgPnl: n ? total / n : null,
    avgWin: mean(wins.map((t) => t.pnl)),
    avgLoss: mean(losses.map((t) => t.pnl)),
    avgR: mean(rs),
    rTrips: rs.length,
    avgDaysHeld: mean(trips.map((t) => t.daysHeld)),
    streak,
    best: n ? Math.max(...trips.map((t) => t.pnl)) : null,
    worst: n ? Math.min(...trips.map((t) => t.pnl)) : null,
  };
}

function tripsFor(symbol: string): RoundTrip[] {
  const year = new Date().getFullYear();
  const out: RoundTrip[] = [];
  for (let y = year; y > year - HISTORY_YEARS; y--) {
    out.push(...getRoundTrips({ symbol, year: y, pageSize: 10_000 }).trips);
  }
  // Exact underlying only: getRoundTrips' symbol match is "SYM" or "SYM …"
  // (options), which is right — but guard against prefix collisions.
  return out.filter((t) => t.underlying.toUpperCase() === symbol);
}

export interface PositionView {
  symbol: string;
  asOf: string;
  positions: PositionHeat[];
  nav: number | null;
  history: TradeStats;
  recent: RecentTrip[];
  note: { note: string; updatedAt: string } | null;
}

export async function positionView(symbol: string): Promise<PositionView> {
  const sym = symbol.toUpperCase();
  let positions: PositionHeat[] = [];
  let nav: number | null = null;
  try {
    const heat = await computeHeat(await getDashboardSnapshot());
    nav = heat.nav;
    positions = heat.positions.filter((p) => p.underlying.toUpperCase() === sym || p.symbol.toUpperCase() === sym);
  } catch (err) {
    console.warn(`[jack] position view for ${sym}: heat unavailable:`, String(err));
  }
  const trips = tripsFor(sym);
  const recent = [...trips]
    .sort((a, b) => (a.closeDate < b.closeDate ? 1 : a.closeDate > b.closeDate ? -1 : 0))
    .slice(0, RECENT_TRIPS)
    .map((t): RecentTrip => ({
      closeDate: t.closeDate, openDate: t.openDate, accountTag: t.accountTag, assetType: t.assetType, symbol: t.symbol,
      quantity: t.quantity, pnl: t.pnl, pnlPct: t.pnlPct, rMultiple: t.rMultiple, daysHeld: t.daysHeld,
      setup: tripSetupOf(t) ?? t.suggestedSetup ?? null, grade: tripGradeOf(t), note: t.journal?.note ?? null,
    }));
  return { symbol: sym, asOf: new Date().toISOString(), positions, nav, history: tradeStats(trips), recent, note: getNote(sym) };
}
