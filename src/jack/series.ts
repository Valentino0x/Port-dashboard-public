/**
 * In-memory daily bars for the tracked universe (the newest BARS_KEEP
 * completed sessions from idea_bars), plus a developing bar built from the
 * live quote so the screener and formulas see today's action intraday.
 * Reloaded by the pipeline after the nightly bar refresh.
 */
import { getBars } from '../db/ideas';
import { onBarsRewritten } from '../ideas/bar-events';
import { DailyBar } from '../ideas/types';
import { getQuote, sessionPhase, etClock } from './quotes';
import { LiveQuote } from './types';

/** 52-week lookbacks + the SMA200 + ~60 sessions of event backfill. */
export const BARS_KEEP = 420;

const cache = new Map<string, DailyBar[]>();

export function loadSeries(symbols: string[]): void {
  cache.clear();
  for (const s of symbols) cache.set(s, getBars(s, BARS_KEEP));
}

/** Completed daily bars, ascending (cache, else straight from the DB). */
export function completedBars(symbol: string): DailyBar[] {
  const hit = cache.get(symbol);
  if (hit) return hit;
  const bars = getBars(symbol, BARS_KEEP);
  cache.set(symbol, bars);
  return bars;
}

export function dropSeries(symbol: string): void {
  cache.delete(symbol);
}

// A split heal rewrote the symbol's stored bars (src/ideas/bars.ts): reread them next time.
onBarsRewritten(dropSeries);

/**
 * Today's partial bar from a quote, when the quote is from a session newer
 * than the last completed bar — during the regular session, and after the
 * bell until the nightly refresh lands the official bar.
 */
export function developingBar(last: DailyBar | undefined, q: LiveQuote | null, now = new Date()): DailyBar | null {
  if (!q || !q.tradeDate) return null;
  const phase = sessionPhase(now);
  if (phase === 'pre') return null;
  const { ymd } = etClock(now);
  if (q.tradeDate !== ymd && phase !== 'closed') return null;
  if (last && q.tradeDate <= last.date) return null;
  if (!(q.open > 0) || !(q.last > 0)) return null;
  return {
    date: q.tradeDate,
    open: q.open,
    high: Math.max(q.high || q.last, q.last),
    low: Math.min(q.low > 0 ? q.low : q.last, q.last),
    close: q.last,
    volume: q.volume,
  };
}

/** Completed bars plus today's developing bar when there is one. */
export function liveBars(symbol: string): { bars: DailyBar[]; live: boolean } {
  const bars = completedBars(symbol);
  const dev = developingBar(bars[bars.length - 1], getQuote(symbol));
  return dev ? { bars: [...bars, dev], live: true } : { bars, live: false };
}
