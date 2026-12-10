/**
 * Market monitor: the tape at a glance — index ETFs and futures, volatility,
 * rates, the dollar, sectors — plus breadth across the tracked universe,
 * computed from data JACK already holds (screener rows for today, the bar
 * cache for history).
 *
 * Symbols were checked against TradeStation's feed: @CL isn't entitled on
 * this account and $DXY.X / @ZN don't resolve, so crude, the dollar and
 * bonds use ETF proxies (USO, UUP, TLT). $TNX.X is the 10-year yield ×10.
 *
 * Quotes are fetched on request and cached briefly, so the monitor costs
 * one batched quote call per refresh while a panel is open and nothing
 * otherwise.
 */
import { fetchQuotesDetailed, TSQuote } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { DailyBar } from '../ideas/types';
import { sma } from './indicators';
import { sessionPhase, SessionPhase } from './quotes';
import { buildRows } from './rows';
import { completedBars } from './series';
import { ScreenerRow } from './types';
import { BENCHMARKS, RS_BENCHMARK, trackedSymbols } from './universe';

type Kind = 'equity' | 'future' | 'index' | 'yield';
interface MonitorSymbol { symbol: string; label: string; kind: Kind }

const eq = (symbol: string, label: string): MonitorSymbol => ({ symbol, label, kind: 'equity' });

export const MONITOR_GROUPS: { id: string; label: string; symbols: MonitorSymbol[] }[] = [
  { id: 'indexes', label: 'Indexes', symbols: [eq('SPY', 'S&P 500'), eq('QQQ', 'Nasdaq 100'), eq('IWM', 'Russell 2000'), eq('DIA', 'Dow 30')] },
  {
    id: 'futures', label: 'Futures', symbols: [
      { symbol: '@ES', label: 'E-mini S&P', kind: 'future' },
      { symbol: '@NQ', label: 'E-mini Nasdaq', kind: 'future' },
      { symbol: '@RTY', label: 'E-mini Russell', kind: 'future' },
      { symbol: '@GC', label: 'Gold', kind: 'future' },
      { symbol: '@BTC', label: 'Bitcoin', kind: 'future' },
    ],
  },
  {
    id: 'macro', label: 'Vol · rates · dollar', symbols: [
      { symbol: '$VIX.X', label: 'VIX', kind: 'index' },
      { symbol: '$TNX.X', label: '10Y yield', kind: 'yield' },
      eq('TLT', '20Y+ Treasuries'), eq('UUP', 'US dollar'), eq('USO', 'Crude oil'),
    ],
  },
  {
    id: 'sectors', label: 'Sectors', symbols: [
      eq('XLK', 'Technology'), eq('XLC', 'Communications'), eq('XLY', 'Discretionary'), eq('XLF', 'Financials'),
      eq('XLI', 'Industrials'), eq('XLV', 'Health care'), eq('XLE', 'Energy'), eq('XLB', 'Materials'),
      eq('XLP', 'Staples'), eq('XLU', 'Utilities'), eq('XLRE', 'Real estate'),
      eq('SMH', 'Semiconductors'), eq('IGV', 'Software'), eq('KRE', 'Regional banks'), eq('XBI', 'Biotech'),
    ],
  },
];

export interface MonitorQuote {
  symbol: string;
  label: string;
  kind: Kind;
  /** Yields are in percent (4.25 = 4.25%); everything else is a price. */
  last: number | null;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  /** Yields only: the change in basis points. */
  changeBp: number | null;
}

/**
 * Normalize one TradeStation quote. Equities after the bell use the official
 * Close (Last keeps printing extended-hours trades); futures and cash indexes
 * always use Last — futures trade overnight, and that move is the point.
 */
export function toMonitorQuote(m: MonitorSymbol, q: TSQuote | undefined, phase: SessionPhase): MonitorQuote {
  const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) && x > 0 ? x : null; };
  const empty = { symbol: m.symbol, label: m.label, kind: m.kind, last: null, prevClose: null, change: null, changePct: null, changeBp: null };
  if (!q) return empty;
  const afterBell = phase === 'post' || phase === 'closed';
  let last = m.kind === 'equity' && afterBell ? n(q.Close) ?? n(q.Last) : n(q.Last);
  let prev = n(q.PreviousClose);
  if (last === null) return empty;
  if (m.kind === 'yield') { last /= 10; prev = prev !== null ? prev / 10 : null; }
  const change = prev !== null ? last - prev : null;
  return {
    ...empty,
    last,
    prevClose: prev,
    change,
    changePct: change !== null && prev ? (change / prev) * 100 : null,
    changeBp: m.kind === 'yield' && change !== null ? Math.round(change * 1000) / 10 : null,
  };
}

// ── Breadth (pure) ───────────────────────────────────────────────────────────

export interface Breadth {
  names: number;
  advancers: number;
  decliners: number;
  /** Share of names (0–100) above each moving average. */
  above20: number | null;
  above50: number | null;
  above200: number | null;
  /** Share with AlphaTrend rising. */
  atUp: number | null;
  /** Within 1% of the 52-week high / low (live, so not yet "new" highs). */
  nearHighs: number;
  nearLows: number;
  medianChg: number | null;
}

const pct = (k: number, n: number) => (n > 0 ? Math.round((k / n) * 1000) / 10 : null);

/** Breadth over stock rows (ETFs and the benchmarks excluded). */
export function breadthFromRows(rows: ScreenerRow[]): Breadth {
  const stocks = rows.filter((r) => r.kind === 'stock' && !BENCHMARKS.includes(r.symbol));
  const share = (get: (r: ScreenerRow) => number | null, test: (v: number) => boolean) => {
    const have = stocks.map(get).filter((v): v is number => v !== null && Number.isFinite(v));
    return pct(have.filter(test).length, have.length);
  };
  const chg = stocks.map((r) => r.chg1d).filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  const mid = chg.length >> 1;
  return {
    names: stocks.length,
    advancers: chg.filter((v) => v > 0).length,
    decliners: chg.filter((v) => v < 0).length,
    above20: share((r) => r.distSma20, (v) => v > 0),
    above50: share((r) => r.distSma50, (v) => v > 0),
    above200: share((r) => r.distSma200, (v) => v > 0),
    atUp: share((r) => r.atRegime, (v) => v > 0),
    nearHighs: stocks.filter((r) => r.distHigh52 !== null && r.distHigh52 >= -1).length,
    nearLows: stocks.filter((r) => r.distLow52 !== null && r.distLow52 <= 1).length,
    medianChg: chg.length === 0 ? null : chg.length % 2 ? chg[mid] : (chg[mid - 1] + chg[mid]) / 2,
  };
}

export interface BreadthPoint { date: string; above50: number | null; above200: number | null; up: number | null }

/**
 * Per-session breadth for each date in `dates` from completed daily bars: the
 * share of names closing above their 50- and 200-day SMA, and the share
 * closing up on the day.
 */
export function breadthHistory(series: DailyBar[][], dates: string[]): BreadthPoint[] {
  const want = new Map(dates.map((d, i) => [d, i]));
  const acc = dates.map(() => ({ a50: 0, n50: 0, a200: 0, n200: 0, up: 0, nUp: 0 }));
  for (const bars of series) {
    if (bars.length < 2) continue;
    const closes = bars.map((b) => b.close);
    const s50 = sma(closes, 50);
    const s200 = sma(closes, 200);
    for (let i = 1; i < bars.length; i++) {
      const k = want.get(bars[i].date);
      if (k === undefined) continue;
      const a = acc[k];
      if (Number.isFinite(s50[i])) { a.n50++; if (closes[i] > s50[i]) a.a50++; }
      if (Number.isFinite(s200[i])) { a.n200++; if (closes[i] > s200[i]) a.a200++; }
      a.nUp++; if (closes[i] > closes[i - 1]) a.up++;
    }
  }
  return dates.map((date, i) => ({
    date,
    above50: pct(acc[i].a50, acc[i].n50),
    above200: pct(acc[i].a200, acc[i].n200),
    up: pct(acc[i].up, acc[i].nUp),
  }));
}

// ── Service ──────────────────────────────────────────────────────────────────

const HISTORY_SESSIONS = 30;
const quoteCache = new Map<string, TSQuote>();
let quotesAt = 0;
let quoteErrors: string[] = [];
let inflight: Promise<void> | null = null;
let historyCache: { key: string; points: BreadthPoint[] } | null = null;

async function refreshMonitorQuotes(): Promise<void> {
  const phase = sessionPhase();
  const maxAge = phase === 'rth' ? 20_000 : 60_000;
  if (!tsAuthed() || Date.now() - quotesAt < maxAge) return;
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const symbols = MONITOR_GROUPS.flatMap((g) => g.symbols.map((s) => s.symbol));
      const { quotes, errors } = await fetchQuotesDetailed(symbols);
      for (const q of quotes) quoteCache.set(q.Symbol.toUpperCase(), q);
      quoteErrors = errors.map((e) => `${e.Symbol}: ${e.Error}`);
      quotesAt = Date.now();
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

function historyFor(): BreadthPoint[] {
  const calendar = completedBars(RS_BENCHMARK).map((b) => b.date);
  const dates = calendar.slice(-HISTORY_SESSIONS);
  const stocks = trackedSymbols().filter((s) => !BENCHMARKS.includes(s));
  const key = `${dates[dates.length - 1] ?? ''}|${stocks.length}`;
  if (historyCache?.key === key) return historyCache.points;
  const points = breadthHistory(stocks.map((s) => completedBars(s)), dates);
  historyCache = { key, points };
  return points;
}

export async function marketMonitor() {
  let error: string | null = null;
  try { await refreshMonitorQuotes(); } catch (err) { error = `quotes: ${String(err)}`; }
  const phase = sessionPhase();
  const groups = MONITOR_GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    quotes: g.symbols.map((m) => toMonitorQuote(m, quoteCache.get(m.symbol.toUpperCase()), phase)),
  }));
  return {
    phase,
    quotesAt: quotesAt ? new Date(quotesAt).toISOString() : null,
    groups,
    breadth: breadthFromRows(buildRows(trackedSymbols()).rows),
    history: historyFor(),
    errors: quoteErrors,
    error: error ?? (tsAuthed() ? null : 'TradeStation not authenticated — quotes unavailable'),
  };
}
