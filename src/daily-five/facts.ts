/**
 * The deterministic half of a Daily Five list: per-name bar statistics as of
 * the list's session and the market line. Everything here is computed from
 * the shared bar cache — nothing is written by a model — and it is the only
 * source of numbers the posts may use (with the setups' own plans and stats).
 */
import { getBars } from '../db/ideas';
import { avgDollarVolume, adrPct, sma } from '../ideas/indicators';
import { DailyBar } from '../ideas/types';
import { BarStats, MarketLine } from './types';

/** Enough history for the monthly 10 EMA to match the scanner (~5 years). */
export const BAR_HISTORY = 1400;

const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Bars up to and including `date` (the cache can already hold a later session). */
export function barsAsOf(symbol: string, date: string, limit = BAR_HISTORY): DailyBar[] {
  const all = getBars(symbol, limit + 10);
  let i = all.length;
  while (i > 0 && all[i - 1].date > date) i--;
  return all.slice(Math.max(0, i - limit), i);
}

function pct(from: number | undefined, to: number): number | null {
  return from && Number.isFinite(from) && from !== 0 ? r1(((to - from) / from) * 100) : null;
}

/** Statistics of the last bar in `bars` (which must end on the list's session). */
export function barStats(bars: DailyBar[]): BarStats | null {
  const n = bars.length;
  if (n === 0) return null;
  const last = bars[n - 1];
  const closes = bars.map((b) => b.close);
  const s50 = sma(closes, 50)[n - 1];
  const s200 = sma(closes, 200)[n - 1];
  const vol20 = bars.slice(-21, -1);
  const avgVol = vol20.length ? vol20.reduce((s, b) => s + b.volume, 0) / vol20.length : 0;
  const hi52 = Math.max(...bars.slice(-252).map((b) => b.close));
  return {
    close: r2(last.close),
    chg1d: pct(bars[n - 2]?.close, last.close),
    chg5d: pct(bars[n - 6]?.close, last.close),
    chg20d: pct(bars[n - 21]?.close, last.close),
    volVsAvg: avgVol > 0 ? r2(last.volume / avgVol) : null,
    avgDollarVolM: n >= 5 ? r1(avgDollarVolume(bars, 20) / 1e6) : null,
    adrPct: n >= 5 ? r2(adrPct(bars, 20)) : null,
    off52wHigh: hi52 > 0 ? r1(((last.close - hi52) / hi52) * 100) : null,
    vsSma50: Number.isFinite(s50) && s50 > 0 ? r1(((last.close - s50) / s50) * 100) : null,
    vsSma200: Number.isFinite(s200) && s200 > 0 ? r1(((last.close - s200) / s200) * 100) : null,
  };
}

export function marketLines(date: string, symbols = ['SPY', 'QQQ', 'IWM']): { lines: MarketLine[]; spyVsSma50: number | null; spyVsSma200: number | null } {
  const lines: MarketLine[] = [];
  let spyVsSma50: number | null = null;
  let spyVsSma200: number | null = null;
  for (const s of symbols) {
    const bars = barsAsOf(s, date, 260);
    const st = barStats(bars);
    if (!st || bars[bars.length - 1].date !== date) continue;
    lines.push({ symbol: s, close: st.close, chg1d: st.chg1d });
    if (s === 'SPY') { spyVsSma50 = st.vsSma50; spyVsSma200 = st.vsSma200; }
  }
  return { lines, spyVsSma50, spyVsSma200 };
}
