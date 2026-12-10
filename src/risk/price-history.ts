import { tsGet } from '../brokers/tradestation/client';
import { Cache } from '../engine/cache';
import { getFuturesRootSymbol } from '../config/constants';

interface TSBar {
  TimeStamp: string;
  /** TradeStation sends bar prices as strings ("512.34"). */
  Close: string | number;
}

interface TSBarchartResponse {
  Bars: TSBar[];
}

export interface DailyClose {
  date: string;
  close: number;
}

/** Map futures root symbols to quotable TS symbols for historical correlation. */
const FUTURES_PROXY: Record<string, string> = {
  '/ES': '@ES',
  '/MES': '@ES',
  '/NQ': '@NQ',
  '/MNQ': '@NQ',
  '/RTY': '@RTY',
  '/GC': '@GC',
  '/MGC': '@GC',
  '/SI': '@SI',
  '/SIL': '@SI',
  '/CL': '@CL',
  '/MCL': '@CL',
  '/NG': '@NG',
  '/ZN': '@ZN',
  '/ZB': '@ZB',
  '/ZT': '@ZT',
  '/HG': '@HG',
  '/PL': '@PL',
  '/ZW': '@ZW',
  '/ZC': '@ZC',
  '/ZS': '@ZS',
};

const symbolCache = new Cache<DailyClose[]>();
const CACHE_TTL = 300_000; // 5 minutes

/** Resolve a portfolio symbol to a quotable TradeStation symbol for historical bars. */
export function resolveSymbol(symbol: string): string {
  if (symbol.startsWith('/')) {
    const root = getFuturesRootSymbol(symbol);
    return FUTURES_PROXY[root] ?? symbol.replace(/^\//, '');
  }
  // Index options like $SPX → use the index symbol with .X suffix for TS
  if (symbol.startsWith('$') && !symbol.endsWith('.X')) {
    return symbol + '.X';
  }
  return symbol;
}

/** Fetch daily closes for a single symbol (cached per-symbol). */
async function fetchDailyBars(symbol: string, count: number): Promise<DailyClose[]> {
  const cached = symbolCache.get(symbol);
  if (cached) return cached;

  const data = await tsGet<TSBarchartResponse>(
    `/marketdata/barcharts/${encodeURIComponent(symbol)}`,
    { params: { interval: '1', unit: 'Daily', barsback: count } },
  );

  // Number() at the source: a string close would concatenate in a sum and
  // compare as text. A bar without a usable close is dropped.
  const bars: DailyClose[] = (data.Bars ?? [])
    .map((b) => ({ date: b.TimeStamp.slice(0, 10), close: Number(b.Close) }))
    .filter((b) => Number.isFinite(b.close) && b.close > 0);

  symbolCache.set(symbol, bars, CACHE_TTL);
  return bars;
}

/**
 * Fetch and date-align daily closes for multiple symbols.
 * Returns only dates where ALL symbols have data.
 */
export async function fetchAlignedHistory(
  symbols: string[],
  days = 90,
  /** When true, symbols are already valid TS API symbols — skip resolveSymbol. */
  raw = false,
): Promise<{ dates: string[]; closes: Map<string, number[]> }> {
  const resolve = raw ? (s: string) => s : resolveSymbol;
  const resolved = symbols.map(resolve);
  const unique = [...new Set(resolved)];

  // Fetch all in parallel
  const results = await Promise.all(
    unique.map(async (sym) => {
      try {
        const bars = await fetchDailyBars(sym, days + 10);
        if (bars.length === 0) console.warn('[corr] No bars for', sym);
        return { sym, bars };
      } catch (err) {
        console.warn('[corr] Failed:', sym, (err as Error).message);
        return { sym, bars: [] as DailyClose[] };
      }
    }),
  );

  const barMaps = new Map<string, Map<string, number>>();
  for (const { sym, bars } of results) {
    barMaps.set(sym, new Map(bars.map((b) => [b.date, b.close])));
  }

  // Only align dates across symbols that actually returned data.
  // Symbols with no bars get an empty closes array; pearsonCorr returns 0 for empty inputs,
  // which is preferable to dropping every date because of one bad symbol.
  const validSymbols = symbols.filter((sym) => (barMaps.get(resolve(sym))?.size ?? 0) > 0);
  const refSym = validSymbols[0] ? resolve(validSymbols[0]) : null;
  const refBars = refSym ? results.find((r) => r.sym === refSym)?.bars ?? [] : [];

  const dates: string[] = [];
  const closes = new Map<string, number[]>();
  for (const sym of symbols) closes.set(sym, []);

  for (const bar of refBars) {
    const date = bar.date;
    let allHave = true;
    for (const sym of validSymbols) {
      const rSym = resolve(sym);
      if (rSym === refSym) continue;
      if (!barMaps.get(rSym)?.has(date)) { allHave = false; break; }
    }
    if (!allHave) continue;

    dates.push(date);
    for (const sym of validSymbols) {
      const rSym = resolve(sym);
      closes.get(sym)!.push(barMaps.get(rSym)!.get(date)!);
    }
  }

  return { dates, closes };
}

/** Compute log returns from a price series. */
export function logReturns(prices: number[]): number[] {
  const returns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    returns.push(Math.log(prices[i] / prices[i - 1]));
  }
  return returns;
}
