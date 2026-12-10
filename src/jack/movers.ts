/**
 * Live movers across the tracked universe: gainers, losers, gaps, unusual
 * volume, and names pressing their high or low of day — computed from the
 * quotes JACK already polls (no extra API calls) plus the screener rows
 * (time-adjusted RVOL, average dollar volume, setups).
 *
 *  - Pre-market: the quote's Last is the premarket print against yesterday's
 *    close, so the premarket move IS the gap; open / high / low aren't
 *    meaningful yet and HOD / LOD lists stay empty.
 *  - A liquidity floor (average dollar volume) keeps thin names from topping
 *    every list on noise, and quotes that haven't traded today are ignored.
 */
import { buildRows } from './rows';
import { etClock, getQuote, sessionPhase, SessionPhase } from './quotes';
import { LiveQuote, ScreenerRow } from './types';
import { positionSymbols, trackedSymbols, BENCHMARKS } from './universe';

export const MIN_DOLLAR_VOL = 5e6;
const TOP_N = 20;
/** Within this fraction of the day's extreme counts as "at" it. */
const AT_EXTREME = 0.001;

export interface Mover {
  symbol: string;
  name: string | null;
  last: number;
  chgPct: number;
  /** RTH: open vs prior close. Pre-market: the premarket move. */
  gapPct: number | null;
  /** Last vs today's open (RTH only) — did the gap hold or fade? */
  fromOpenPct: number | null;
  rvol: number | null;
  /** 0 = at the day's low, 1 = at the high (RTH only). */
  rangePos: number | null;
  atHigh: boolean;
  atLow: boolean;
  volume: number;
  dollarVol: number | null;
  held: boolean;
  setups: string[];
}

export interface Movers {
  phase: SessionPhase;
  asOf: string;
  universe: number;
  priced: number;
  gainers: Mover[];
  losers: Mover[];
  gaps: Mover[];
  rvol: Mover[];
  highs: Mover[];
  lows: Mover[];
}

export function toMover(row: ScreenerRow, q: LiveQuote, phase: SessionPhase, held: boolean): Mover | null {
  if (!(q.last > 0) || !(q.prevClose > 0)) return null;
  const pre = phase === 'pre';
  const chgPct = (q.last / q.prevClose - 1) * 100;
  const rth = !pre && q.open > 0 && q.high > 0 && q.low > 0;
  const range = rth ? q.high - q.low : 0;
  return {
    symbol: row.symbol,
    name: row.name,
    last: q.last,
    chgPct,
    gapPct: pre ? chgPct : q.open > 0 ? (q.open / q.prevClose - 1) * 100 : null,
    fromOpenPct: rth ? (q.last / q.open - 1) * 100 : null,
    rvol: pre ? null : row.rvol,
    rangePos: rth && range > 0 ? (q.last - q.low) / range : null,
    atHigh: rth && range > 0 && q.last >= q.high * (1 - AT_EXTREME),
    atLow: rth && range > 0 && q.last <= q.low * (1 + AT_EXTREME),
    volume: q.volume,
    dollarVol: row.dollarVol,
    held,
    setups: row.setups ?? [],
  };
}

/** Rank pre-filtered movers into the board's lists (top TOP_N each). */
export function rankMovers(movers: Mover[], phase: SessionPhase): Omit<Movers, 'phase' | 'asOf' | 'universe' | 'priced'> {
  const top = (xs: Mover[], key: (m: Mover) => number) => [...xs].sort((a, b) => key(b) - key(a)).slice(0, TOP_N);
  return {
    gainers: top(movers.filter((m) => m.chgPct > 0), (m) => m.chgPct),
    losers: top(movers.filter((m) => m.chgPct < 0), (m) => -m.chgPct),
    gaps: top(movers.filter((m) => m.gapPct !== null && Math.abs(m.gapPct) >= 1), (m) => Math.abs(m.gapPct!)),
    rvol: phase === 'pre' ? [] : top(movers.filter((m) => (m.rvol ?? 0) >= 1.5), (m) => m.rvol ?? 0),
    highs: top(movers.filter((m) => m.atHigh && m.chgPct > 0), (m) => m.chgPct),
    lows: top(movers.filter((m) => m.atLow && m.chgPct < 0), (m) => -m.chgPct),
  };
}

export async function liveMovers(): Promise<Movers> {
  const phase = sessionPhase();
  const today = etClock().ymd;
  const held = new Set(await positionSymbols());
  const symbols = trackedSymbols();
  const rows = buildRows(symbols).rows;
  const movers: Mover[] = [];
  for (const row of rows) {
    if (BENCHMARKS.includes(row.symbol) || row.kind === 'etf') continue;
    if ((row.dollarVol ?? 0) < MIN_DOLLAR_VOL) continue;
    const q = getQuote(row.symbol);
    if (!q || q.tradeDate !== today) continue;
    const m = toMover(row, q, phase, held.has(row.symbol));
    if (m) movers.push(m);
  }
  return { phase, asOf: new Date().toISOString(), universe: symbols.length, priced: movers.length, ...rankMovers(movers, phase) };
}
