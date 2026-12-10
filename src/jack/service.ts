/**
 * What the /api/jack routes call: rows per list, formula filtering, the
 * per-symbol header, status, and universe edits.
 */
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { addTickers, removeTicker } from '../db/ideas';
import { refreshBars } from '../ideas/bars';
import { parseTickerText } from '../ideas/universe';
import {
  barCoverage, eventCount, getSymbolMeta, lastRun, listScreens, screenMemberCounts,
} from './db';
import { compileFormula, FormulaContext } from './formula';
import { BenchmarkCloses, computeRow } from './metrics';
import { backfillDates, benchmarkCalendar, detectFor, getPipelineProgress } from './pipeline';
import { getQuote, quoteNow, quoteStatus } from './quotes';
import { buildRows, heatOf, listsOf, refreshRowContext, screensOf, symbolMeta } from './rows';
import { completedBars, dropSeries, liveBars } from './series';
import { ScreenerRow } from './types';
import { isIndexSymbol, positionSymbols, RS_BENCHMARK, trackedSymbols } from './universe';
import { getDb } from '../db/schema';
import { spendSummary } from './brief';
import { secUserAgent } from './filings';
import { newsAvailable, newsPrefetchStatus } from './news';
import { filingWatchStatus } from './filing-watch';
import { SetupTag, setupGroups, setupsOf, setupTagsOf, symbolsWithSetup } from './setups';
import { basketLists, basketSymbols } from './factors';
import { earningsStatus, earningsView, EarningsView, nextEarnings, reportingWithin } from './earnings';
import { flowAggregates } from './flow';
import { etClock } from './quotes';
import { ensureFuturesBars, FUTURES, futureSpec, futuresBars, isFuturesSymbol } from './futures';

/** A future's header: TradeStation's continuous quote, no stock metadata. */
async function futuresHeader(sym: string): Promise<SymbolHeader> {
  const spec = futureSpec(sym);
  const f = await futuresBars(sym).catch(() => null);
  const q = f?.quote ?? null;
  const bars = f?.bars ?? [];
  const last = q?.last ?? bars[bars.length - 1]?.close ?? null;
  const prev = q?.prevClose ?? (bars.length >= 2 ? bars[bars.length - 2].close : null);
  const change = last !== null && prev !== null ? last - prev : null;
  return {
    symbol: sym,
    name: spec ? `${spec.name}${q?.contract ? ` (${q.contract})` : ''}` : null,
    sector: 'Futures',
    industry: spec?.group ?? null,
    kind: 'future',
    mcap: null,
    tracked: false,
    last,
    change,
    changePct: change !== null && prev ? (change / prev) * 100 : null,
    quoteTime: q?.tradeTime ?? null,
    screens: [],
    lists: [],
    setups: [],
    row: spec ? standaloneRow(sym) : null,
  };
}

export interface ListInfo {
  id: string;
  label: string;
  count: number;
  description?: string;
  kind: 'universe' | 'screen' | 'setup' | 'factor' | 'theme';
  /** Screens: the formula, and the field members are ranked by. */
  formula?: string;
  rankBy?: string | null;
  rankDesc?: boolean;
}

export async function availableLists(): Promise<ListInfo[]> {
  const tracked = trackedSymbols();
  const positions = await positionSymbols();
  const ndx = (getDb().prepare("SELECT COUNT(*) AS c FROM jack_lists WHERE list = 'ndx100'").get() as { c: number }).c;
  const counts = screenMemberCounts();
  const out: ListInfo[] = [
    { id: 'tracked', label: 'Tracked', count: tracked.length, kind: 'universe' },
    { id: 'positions', label: 'Positions', count: positions.length, kind: 'universe' },
  ];
  if (ndx) out.push({ id: 'list:ndx100', label: 'Nasdaq-100', count: ndx, kind: 'universe' });
  out.push({ id: 'futures', label: 'Futures', count: FUTURES.length, description: 'CME, CBOT and COMEX continuous contracts (NYMEX is not entitled)', kind: 'universe' });
  out.push({ id: 'earnings:7', label: 'Reports ≤ 7d', count: reportingWithin(tracked, 7).length, description: 'Tracked names with an earnings report in the next 7 calendar days, soonest first', kind: 'universe' });
  for (const s of listScreens().filter((x) => x.enabled)) {
    out.push({
      id: `screen:${s.name}`, label: s.name, count: counts.get(s.name)?.count ?? 0, description: s.description, kind: 'screen',
      formula: s.formula, rankBy: s.rankBy, rankDesc: s.rankDesc,
    });
  }
  for (const g of setupGroups()) {
    out.push({ id: `setup:${g.tag}`, label: g.label, count: g.count, description: `setup("${g.tag}")`, kind: 'setup' });
  }
  out.push(...basketLists());
  return out;
}

/** A row for a symbol outside the tracked universe (no cross-sectional ranks). */
function standaloneRow(symbol: string): ScreenerRow {
  const lb = liveBars(symbol);
  const bench = new BenchmarkCloses(liveBars(RS_BENCHMARK).bars);
  return computeRow({
    symbol, bars: lb.bars, live: lb.live, meta: symbolMeta(symbol), bench,
    heat: heatOf(symbol), screens: screensOf(symbol), lists: listsOf(symbol), setups: setupTagsOf(symbol),
    earnings: nextEarnings(symbol, etClock().ymd), flow: flowAggregates().get(symbol) ?? null,
  });
}

/** Symbols for a list id (tracked | positions | earnings:<days> | list:<name> | screen:<name> | setup:<tag> | factor:<key>:long|short | theme:<id>). */
export async function listSymbols(list: string): Promise<string[]> {
  if (list === 'positions') return positionSymbols();
  if (list === 'futures') {
    for (const f of FUTURES) await ensureFuturesBars(f.symbol);
    return FUTURES.map((f) => f.symbol);
  }
  if (list.startsWith('earnings:')) return reportingWithin(trackedSymbols(), Math.max(0, Math.min(90, Number(list.slice(9)) || 7)));
  if (list.startsWith('setup:')) return symbolsWithSetup(list.slice(6));
  if (list.startsWith('factor:') || list.startsWith('theme:')) return basketSymbols(list);
  if (list.startsWith('list:')) {
    const rows = getDb().prepare('SELECT symbol FROM jack_lists WHERE list = ? ORDER BY symbol').all(list.slice(5)) as { symbol: string }[];
    return rows.map((r) => r.symbol);
  }
  if (list.startsWith('screen:')) {
    const name = list.slice(7);
    const rows = getDb().prepare(`
      SELECT symbol FROM jack_screen_members
      WHERE screen = ? AND date = (SELECT MAX(date) FROM jack_screen_members WHERE screen = ?)
      ORDER BY rank
    `).all(name, name) as { symbol: string }[];
    return rows.map((r) => r.symbol);
  }
  return trackedSymbols();
}

export async function rowsFor(list: string): Promise<ScreenerRow[]> {
  const tracked = buildRows(trackedSymbols());
  if (list === 'tracked') return tracked.rows;
  const wanted = await listSymbols(list);
  const bySym = new Map(tracked.rows.map((r) => [r.symbol, r]));
  return wanted.map((s) => bySym.get(s) ?? standaloneRow(s));
}

export type FilterResult =
  | { ok: true; symbols: string[]; count: number; evaluated: number; errors: number; ms: number }
  | { ok: false; error: string; pos: number };

export async function filterList(formula: string, list: string): Promise<FilterResult> {
  const compiled = compileFormula(formula);
  if (!compiled.ok) return compiled;
  const t0 = Date.now();
  const rows = await rowsFor(list);
  const out: string[] = [];
  let errors = 0;
  for (const row of rows) {
    const ctx: FormulaContext = {
      bars: liveBars(row.symbol).bars,
      row,
      screens: new Set(row.screens.map((s) => s.toLowerCase())),
      lists: new Set(row.lists.map((s) => s.toLowerCase())),
    };
    try {
      if (compiled.formula.test(ctx)) out.push(row.symbol);
    } catch {
      errors++;
    }
  }
  return { ok: true, symbols: out, count: out.length, evaluated: rows.length, errors, ms: Date.now() - t0 };
}

export interface SymbolHeader {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  kind: string | null;
  mcap: number | null;
  tracked: boolean;
  last: number | null;
  change: number | null;
  changePct: number | null;
  quoteTime: string | null;
  screens: string[];
  lists: string[];
  /** Idea Engine / Doji & Coil / Shadow flags on this name, with detail text. */
  setups: SetupTag[];
  row: ScreenerRow | null;
}

export async function symbolHeader(symbol: string): Promise<SymbolHeader> {
  const sym = symbol.toUpperCase();
  if (isFuturesSymbol(sym)) return futuresHeader(sym);
  const meta = symbolMeta(sym) ?? getSymbolMeta(sym);
  const tracked = trackedSymbols().includes(sym);
  const q = await quoteNow(sym, 10_000).catch(() => getQuote(sym));
  const row = tracked ? buildRows(trackedSymbols()).rows.find((r) => r.symbol === sym) ?? null : standaloneRow(sym);
  // Prefer the live quote; fall back to the newest bar's close vs the one before.
  let last: number | null = q?.last ?? row?.last ?? null;
  let prev: number | null = q?.prevClose && q.prevClose > 0 ? q.prevClose : null;
  if (prev === null) {
    const bars = completedBars(sym);
    if (bars.length >= 2) {
      last = last ?? bars[bars.length - 1].close;
      prev = bars[bars.length - 2].close;
    }
  }
  const change = last !== null && prev !== null ? last - prev : null;
  return {
    symbol: sym,
    name: meta?.name ?? null,
    sector: meta?.sector ?? null,
    industry: meta?.industry ?? null,
    kind: meta?.kind ?? null,
    mcap: meta?.marketCap ?? null,
    tracked,
    last,
    change,
    changePct: change !== null && prev ? (change / prev) * 100 : null,
    quoteTime: q?.tradeTime ?? null,
    screens: screensOf(sym),
    lists: listsOf(sym),
    setups: setupsOf(sym),
    row,
  };
}

export function jackStatus() {
  const run = lastRun();
  const done = lastRun('done');
  const cov = barCoverage();
  return {
    tracked: trackedSymbols().length,
    withBars: cov.symbols,
    barLatest: cov.latest,
    events: eventCount(),
    lastRun: run,
    lastDetect: done?.barDate ?? null,
    lastDetectAt: done?.finishedAt ?? null,
    pipeline: getPipelineProgress(),
    quotes: quoteStatus(),
    tsAuthed: tsAuthed(),
    spend: spendSummary(),
    secDocuments: secUserAgent() !== null,
    newsEnabled: newsAvailable(),
    newsPrefetch: newsPrefetchStatus(),
    filingWatch: filingWatchStatus(),
    earnings: earningsStatus(),
    serverStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  };
}

/**
 * Bring newly added tickers up to date: fetch their bars and backfill events,
 * so they show up with history instead of waiting for the nightly run.
 * Without TradeStation auth they stay tracked and the next pipeline run
 * fetches them. Returns the symbols whose bar fetch failed.
 */
async function onboard(added: string[]): Promise<string[]> {
  if (!added.length || !tsAuthed()) return [];
  const r = await refreshBars(added);
  for (const s of added) dropSeries(s);
  detectFor(added, backfillDates());
  refreshRowContext(benchmarkCalendar());
  return r.failed.map((f) => f.symbol);
}

/** Add tickers to the shared universe; fetch their bars and backfill events. */
export async function addTracked(text: string, note: string | null = null): Promise<{ added: string[]; existing: string[]; failed: string[] }> {
  const res = addTickers(parseTickerText(text), note);
  return { ...res, failed: await onboard(res.added) };
}

/**
 * Held symbols that should join the tracked universe. Index symbols go first
 * — parseTickerText strips a leading "$" (pasted cashtags), which would turn
 * an index-option underlying like "$SPX" into the stock-shaped "SPX". Then
 * parseTickerText validates shape and de-duplicates.
 */
export function holdingsToTrack(held: string[], tracked: Set<string>): string[] {
  return parseTickerText(held.filter((s) => !isIndexSymbol(s)).join('\n')).filter((s) => !tracked.has(s));
}

/** Note on universe rows added because they were held, not picked. */
export const HOLDING_NOTE = 'auto: held position';

/**
 * Every held name belongs in the tracked universe — otherwise JACK runs no
 * event detectors on it and the digest can't show it. Adds any that are
 * missing (labelled HOLDING_NOTE). A ticker paused in the Idea Engine
 * universe (active = 0) is left paused: that was a deliberate choice. A
 * ticker deleted while still held comes back — holdings are always tracked.
 * Closed positions stay tracked; nothing here removes.
 */
export async function trackHoldings(): Promise<{ added: string[]; failed: string[] }> {
  const missing = holdingsToTrack(await positionSymbols(), new Set(trackedSymbols()));
  if (!missing.length) return { added: [], failed: [] };
  const res = addTickers(missing, HOLDING_NOTE);
  if (!res.added.length) return { added: [], failed: [] };
  const failed = await onboard(res.added);
  console.log(`[jack] auto-tracked held names: ${res.added.join(', ')}${failed.length ? ` (bars failed: ${failed.join(', ')})` : ''}`);
  return { added: res.added, failed };
}

/** Next report + reaction history, today's developing bar included so a reaction in progress shows. */
export function symbolEarnings(symbol: string): EarningsView {
  const lb = liveBars(symbol.toUpperCase());
  return earningsView(symbol, lb.live ? lb.bars[lb.bars.length - 1] ?? null : null);
}

export function removeTracked(symbol: string): boolean {
  const ok = removeTicker(symbol.toUpperCase());
  if (ok) refreshRowContext(benchmarkCalendar());
  return ok;
}
