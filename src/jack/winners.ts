/**
 * Held winners: for every open position (grouped by underlying), how the
 * name has moved since you entered it, against stocks of the same volatility
 * over the same sessions. That is the right-tail study's yardstick
 * (reports/right-tail-study/REPORT.md, 2026-11-12): your +1%-of-NW trips
 * were mostly top-decile movers held 5–6 sessions, adds to winners made
 * +10.5% of NW over 2024–26, and averaging down was flat.
 *
 * Facts, not exit rules: no path-dependent exit rule was tested out of
 * sample, so nothing here says "hold" or "sell".
 *
 * Move = the underlying's close-to-now change from the close before the
 * first day the position was seen (position_first_seen), direction-adjusted
 * (a bearish position gains when the stock falls). Peers = tracked names in
 * the same ATR14% decile at that starting close, over the same window; the
 * percentile is where your name's move sits among theirs. Futures have no
 * stock peers and are shown unranked.
 */
import { fillsSince } from '../db/fills';
import { getBars } from '../db/ideas';
import { getFirstSeen } from '../db/position-plans';
import { biasOf } from '../db/trip-context';
import { getDashboardSnapshot } from '../engine/portfolio';
import type { DailyBar } from '../ideas/types';
import { computeHeat, type PositionHeat } from '../risk/heat';
import { futureSpec, futuresBars } from './futures';
import { liveBars } from './series';
import { trackedSymbols } from './universe';

export type WinnerStatus = 'top-decile' | 'ahead' | 'behind' | 'new' | 'unranked' | 'no-data';

export interface WinnerRow {
  underlying: string;
  kind: 'stock' | 'option' | 'future' | 'mixed';
  bias: 'bullish' | 'bearish';
  accounts: string[];
  legs: string[];
  entryDate: string | null;
  /** The entry date is when tracking began, not the real first buy: the true holding is older. */
  entryApprox: boolean;
  /** Sessions from the entry date through the latest bar. */
  sessionsHeld: number | null;
  startDate: string | null;
  startClose: number | null;
  endDate: string | null;
  last: number | null;
  /** Direction-adjusted % move of the underlying since the close before entry. */
  move: number | null;
  peers: { n: number; median: number | null; pctile: number | null; decile: number | null };
  excess: number | null;
  status: WinnerStatus;
  openPnl: number;
  exposure: number;
  exposurePct: number;
  rNow: number | null;
  adds: { pyramids: number; averagingDown: number };
}

export interface WinnersView {
  asOf: string;
  nav: number;
  rows: WinnerRow[];
  universe: number;
}

// ── Pure pieces ──────────────────────────────────────────────────────────────

/** Index of the last bar dated before `date`, or −1. */
export function lastBefore(bars: DailyBar[], date: string): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].date < date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Mean true range of the 14 bars ending at `i`, as % of that close; null without 15 bars. */
export function atrPctAt(bars: DailyBar[], i: number, n = 14): number | null {
  if (i < n || bars[i].close <= 0) return null;
  let sum = 0;
  for (let k = i - n + 1; k <= i; k++) {
    const b = bars[k], pc = bars[k - 1].close;
    sum += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
  }
  return (sum / n / bars[i].close) * 100;
}

export interface PeerPoint { atrPct: number; ret: number }

/** Index of the bar dated exactly `date`, or −1. */
export function indexOfDate(bars: DailyBar[], date: string): number {
  const last = bars.length - 1;
  if (last >= 0 && bars[last].date === date) return last;
  const i = lastBefore(bars, date) + 1;
  return i < bars.length && bars[i].date === date ? i : -1;
}

/**
 * Every series' ATR14% at its last bar before `before` and its raw % move
 * from that close to its bar dated `end` (a series without that bar is left
 * out). The peer set for held winners (entry → now) and the exit review
 * (exit → 5 / 20 sessions on).
 */
export function peerPoints(series: Iterable<DailyBar[]>, before: string, end: string): PeerPoint[] {
  const out: PeerPoint[] = [];
  for (const b of series) {
    const i = lastBefore(b, before);
    if (i < 0) continue;
    const j = indexOfDate(b, end);
    if (j <= i) continue;
    const a = atrPctAt(b, i);
    if (a === null || b[i].close <= 0) continue;
    out.push({ atrPct: a, ret: (b[j].close / b[i].close - 1) * 100 });
  }
  return out;
}

/**
 * Where `self` sits among peers of the same volatility decile: the decile
 * (0–9) of its ATR% in the universe, the peers' median move and the share of
 * peers it beat (0–100). Moves are already direction-adjusted.
 */
export function rankAmongPeers(self: PeerPoint, universe: PeerPoint[]): WinnerRow['peers'] {
  if (universe.length < 20) return { n: 0, median: null, pctile: null, decile: null };
  const sorted = universe.map((p) => p.atrPct).sort((a, b) => a - b);
  const decileOf = (v: number) => {
    let lo = 0, hi = sorted.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] < v) lo = mid + 1; else hi = mid; }
    return Math.min(9, Math.floor((lo / sorted.length) * 10));
  };
  const d = decileOf(self.atrPct);
  const peers = universe.filter((p) => decileOf(p.atrPct) === d).map((p) => p.ret).sort((a, b) => a - b);
  if (peers.length === 0) return { n: 0, median: null, pctile: null, decile: d };
  const m = peers.length;
  const median = m % 2 ? peers[(m - 1) / 2] : (peers[m / 2 - 1] + peers[m / 2]) / 2;
  const below = peers.filter((r) => r < self.ret).length;
  return { n: m, median, pctile: (below / m) * 100, decile: d };
}

export function statusOf(sessionsHeld: number | null, pctile: number | null, ranked: boolean): WinnerStatus {
  if (sessionsHeld === null) return 'no-data';
  if (sessionsHeld < 1) return 'new';
  if (!ranked) return 'unranked';
  if (pctile === null) return 'no-data';
  return pctile >= 90 ? 'top-decile' : pctile >= 50 ? 'ahead' : 'behind';
}

/**
 * Adds after the first entry, split into pyramids (bought above the running
 * average for a long, below it for a short) and averaging down. Fills a
 * couple of minutes apart are one entry, as in the discipline monitor.
 */
export function classifyAdds(fills: { side: 'buy' | 'sell'; quantity: number; price: number; time: string | null; et_date: string | null }[], long: boolean): { pyramids: number; averagingDown: number } {
  const opens = fills
    .filter((f) => (long ? f.side === 'buy' : f.side === 'sell'))
    .sort((a, b) => String(a.time ?? a.et_date).localeCompare(String(b.time ?? b.et_date)));
  let qty = 0, cost = 0, lastMs = -Infinity, pyramids = 0, averagingDown = 0;
  for (const f of opens) {
    const ms = f.time ? Date.parse(f.time) : f.et_date ? Date.parse(`${f.et_date}T12:00:00Z`) : NaN;
    const separate = Number.isFinite(ms) && ms - lastMs > 2 * 60_000;
    if (qty > 0 && separate) {
      const avg = cost / qty;
      if (long ? f.price > avg : f.price < avg) pyramids++; else averagingDown++;
    }
    qty += Math.abs(f.quantity);
    cost += Math.abs(f.quantity) * f.price;
    if (Number.isFinite(ms)) lastMs = ms;
  }
  return { pyramids, averagingDown };
}

// ── Assembly ─────────────────────────────────────────────────────────────────

function groupKey(p: PositionHeat): string {
  if (p.assetType === 'future') return futureSpec(p.symbol)?.symbol ?? p.underlying.toUpperCase();
  return p.underlying.toUpperCase();
}

const legBias = (p: PositionHeat): 'bullish' | 'bearish' =>
  biasOf(p.symbol, p.assetType === 'option' ? 'option' : p.assetType, p.side) ?? (p.side === 'short' ? 'bearish' : 'bullish');

async function barsOf(symbol: string): Promise<DailyBar[]> {
  if (symbol.startsWith('/')) return (await futuresBars(symbol).catch(() => ({ bars: [] as DailyBar[] }))).bars;
  const lb = liveBars(symbol).bars;
  return lb.length ? lb : getBars(symbol, 420);
}

export async function winnersView(now = new Date()): Promise<WinnersView> {
  const heat = await computeHeat(await getDashboardSnapshot());
  const firstSeen = getFirstSeen();
  const groups = new Map<string, PositionHeat[]>();
  for (const p of heat.positions) {
    const k = groupKey(p);
    if (!k) continue;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(p);
  }

  const universe = trackedSymbols();
  const uniBars = new Map<string, DailyBar[]>();
  const peerCache = new Map<string, PeerPoint[]>();
  /** Every tracked name's ATR% at the close before `entry` and its raw move from there to `end`. */
  function* universeSeries(): Generator<DailyBar[]> {
    for (const s of universe) {
      let b = uniBars.get(s);
      if (!b) { b = liveBars(s).bars; uniBars.set(s, b); }
      yield b;
    }
  }
  const pointsFor = (entry: string, end: string): PeerPoint[] => {
    const key = `${entry}|${end}`;
    const hit = peerCache.get(key);
    if (hit) return hit;
    const out = peerPoints(universeSeries(), entry, end);
    peerCache.set(key, out);
    return out;
  };

  const earliest = new Date(now.getTime() - 400 * 86_400_000).toISOString().slice(0, 10);
  const fills = fillsSince(earliest);
  const rows: WinnerRow[] = [];

  for (const [underlying, legs] of groups) {
    const kinds = new Set(legs.map((p) => (p.assetType === 'equity' ? 'stock' : p.assetType)));
    const kind = (kinds.size === 1 ? [...kinds][0] : 'mixed') as WinnerRow['kind'];
    const net = legs.reduce((a, p) => a + (legBias(p) === 'bearish' ? -1 : 1) * Math.abs(p.exposure), 0);
    const bias: WinnerRow['bias'] = net < 0 ? 'bearish' : 'bullish';
    const sign = bias === 'bullish' ? 1 : -1;
    const dates = legs.map((p) => firstSeen.get(`${p.accountId}-${p.symbol}`)?.firstSeen).filter((d): d is string => !!d).sort();
    const entryDate = dates[0] ?? null;

    const bars = await barsOf(underlying);
    let startDate: string | null = null, startClose: number | null = null, endDate: string | null = null, last: number | null = null;
    let move: number | null = null, sessionsHeld: number | null = null;
    let peers: WinnerRow['peers'] = { n: 0, median: null, pctile: null, decile: null };
    if (entryDate && bars.length) {
      const i = lastBefore(bars, entryDate);
      const j = bars.length - 1;
      endDate = bars[j].date;
      last = bars[j].close;
      sessionsHeld = bars.filter((b) => b.date >= entryDate).length;
      if (i >= 0 && bars[i].close > 0) {
        startDate = bars[i].date;
        startClose = bars[i].close;
        move = sign * (last / startClose - 1) * 100;
        const selfAtr = atrPctAt(bars, i);
        if (kind !== 'future' && selfAtr !== null) {
          const uni = pointsFor(entryDate, endDate).map((p) => ({ atrPct: p.atrPct, ret: sign * p.ret }));
          peers = rankAmongPeers({ atrPct: selfAtr, ret: move }, uni);
        }
      }
    }

    const legSet = new Set(legs.map((p) => `${p.accountId}|${p.symbol}`));
    const mine = fills.filter((f) => legSet.has(`${f.account_id}|${f.symbol}`) && (!entryDate || (f.et_date ?? '') >= entryDate) && f.effect === 'open');
    const adds = { pyramids: 0, averagingDown: 0 };
    for (const p of legs) {
      const legLong = p.side === 'long';
      const c = classifyAdds(mine.filter((f) => f.account_id === p.accountId && f.symbol === p.symbol), legLong);
      adds.pyramids += c.pyramids;
      adds.averagingDown += c.averagingDown;
    }

    const exposure = legs.reduce((a, p) => a + Math.abs(p.exposure), 0);
    const withR = legs.filter((p) => p.rNow !== null).sort((a, b) => Math.abs(b.exposure) - Math.abs(a.exposure))[0];
    const ranked = kind !== 'future' && peers.pctile !== null;
    rows.push({
      underlying, kind, bias,
      accounts: [...new Set(legs.map((p) => p.accountTag))],
      legs: [...new Set(legs.map((p) => p.symbol))],
      entryDate, entryApprox: legs.some((p) => p.daysHeldApprox), sessionsHeld, startDate, startClose, endDate, last, move, peers,
      excess: move !== null && peers.median !== null ? move - peers.median : null,
      status: statusOf(sessionsHeld, peers.pctile, ranked),
      openPnl: legs.reduce((a, p) => a + p.openPnL, 0),
      exposure,
      exposurePct: heat.nav > 0 ? (exposure / heat.nav) * 100 : 0,
      rNow: withR?.rNow ?? null,
      adds,
    });
  }

  const order: Record<WinnerStatus, number> = { 'top-decile': 0, ahead: 1, behind: 2, unranked: 3, new: 4, 'no-data': 5 };
  rows.sort((a, b) => order[a.status] - order[b.status] || (b.peers.pctile ?? -1) - (a.peers.pctile ?? -1) || b.exposure - a.exposure);
  return { asOf: now.toISOString(), nav: heat.nav, rows, universe: universe.length };
}
