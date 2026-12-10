/**
 * TradeStation bar source for the Doji & Coil scan.
 *
 * Daily bars come from the Idea Engine's SQLite cache (idea_bars, ~5 years
 * per symbol, refreshed incrementally), so a scan over the whole universe
 * costs zero daily requests once the nightly refresh has run. The cache
 * deliberately omits today's developing session until 4:10 PM ET, so during
 * the day the current daily bar is rebuilt from the 240-minute bars, which
 * are fetched live (one request per symbol, throttled).
 */
import { tsGet } from '../../brokers/tradestation/client';
import { withTsBackoff } from '../../brokers/tradestation/throttle';
import { getBars as cachedDaily } from '../../db/ideas';
import { refreshBars } from '../../ideas/bars';
import { DailyBar } from '../../ideas/types';
import { GetBars, ScanOptions } from './scan';

interface TSBarRaw {
  TimeStamp: string;
  Open: string | number;
  High: string | number;
  Low: string | number;
  Close: string | number;
  TotalVolume: string | number;
}

const REQUEST_GAP_MS = 150;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Session date (YYYY-MM-DD, US Eastern) of an intraday bar timestamp. TS
 * stamps RTH bars in UTC; converting to ET keeps a 4 PM bar on its own day.
 */
function sessionDate(ts: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(ts));
}

function toBar(raw: TSBarRaw): DailyBar {
  return {
    date: sessionDate(raw.TimeStamp),
    open: Number(raw.Open),
    high: Number(raw.High),
    low: Number(raw.Low),
    close: Number(raw.Close),
    volume: Number(raw.TotalVolume ?? 0),
  };
}

/** Fold intraday bars for one session into a single daily bar. */
export function sessionBar(intraday: DailyBar[]): DailyBar | null {
  if (!intraday.length) return null;
  const first = intraday[0];
  return intraday.slice(1).reduce<DailyBar>((acc, b) => ({
    ...acc,
    high: Math.max(acc.high, b.high),
    low: Math.min(acc.low, b.low),
    close: b.close,
    volume: acc.volume + b.volume,
  }), { ...first });
}

/**
 * Append today's developing daily bar (built from intraday bars dated after
 * the last cached daily) so every timeframe sees the current session.
 */
export function withDevelopingBar(daily: DailyBar[], intraday: DailyBar[]): DailyBar[] {
  const lastDate = daily.length ? daily[daily.length - 1].date : '';
  const newer = intraday.filter((b) => b.date > lastDate);
  if (!newer.length) return daily;
  const latest = newer[newer.length - 1].date;
  const dev = sessionBar(newer.filter((b) => b.date === latest));
  return dev ? [...daily, dev] : daily;
}

export interface TradeStationSourceOptions {
  /** e.g. 'USEQPreAndPost' — default is the regular session. */
  sessionTemplate?: string;
  minIntervalMs?: number;
}

/**
 * Build the `getBars` + `prepare` pair for scan(). Intraday bars are fetched
 * once per symbol and remembered so the Daily call can borrow them for the
 * developing bar without a second request.
 */
export function makeTradeStationSource(opts: TradeStationSourceOptions = {}): Pick<ScanOptions, 'getBars' | 'prepare'> {
  const gap = opts.minIntervalMs ?? REQUEST_GAP_MS;
  let lastCall = 0;
  const intradayBySymbol = new Map<string, DailyBar[]>();

  async function fetchIntraday(symbol: string, interval: number, barsback: number): Promise<DailyBar[]> {
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const params: Record<string, string | number> = { interval, unit: 'Minute', barsback };
    if (opts.sessionTemplate) params.sessiontemplate = opts.sessionTemplate;
    const get = () => tsGet<{ Bars?: TSBarRaw[] }>(`/marketdata/barcharts/${encodeURIComponent(symbol)}`, { params });
    const data = await withTsBackoff(get);
    const bars = (data.Bars ?? []).map(toBar).filter((b) => Number.isFinite(b.close));
    intradayBySymbol.set(symbol, bars);
    return bars;
  }

  const getBars: GetBars = async (symbol, spec) => {
    if (spec.unit === 'Minute') return fetchIntraday(symbol, spec.interval, spec.barsback);
    const daily = cachedDaily(symbol, spec.barsback);
    // The scan asks for intraday AFTER daily; fetch here so the developing
    // bar is available, and let the later Minute call reuse the result.
    let intraday = intradayBySymbol.get(symbol);
    if (!intraday) {
      try {
        intraday = await fetchIntraday(symbol, 240, 80);
      } catch {
        intraday = [];
      }
    }
    return withDevelopingBar(daily, intraday);
  };

  // Ensure the intraday result is reused by the scan's explicit Minute call.
  const getBarsMemo: GetBars = async (symbol, spec) => {
    if (spec.unit === 'Minute') {
      const hit = intradayBySymbol.get(symbol);
      if (hit) return hit.slice(-spec.barsback);
    }
    return getBars(symbol, spec);
  };

  const prepare: ScanOptions['prepare'] = async (symbols, onProgress) => {
    intradayBySymbol.clear();
    const r = await refreshBars(symbols, onProgress);
    if (r.failed.length) {
      console.warn(`[doji-coil] daily refresh failed for ${r.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}`);
    }
  };

  return { getBars: getBarsMemo, prepare };
}
