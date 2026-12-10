/**
 * Factor basket math. A factor is an equal-weight basket of tickers,
 * rebalanced daily. Its z20 is the z-score of the trailing 20-session
 * (compounded) basket return against the rolling 1-year distribution of that
 * same 20-day return — the window includes today, like pandas' rolling(252) z.
 */
import { DailyBar } from '../ideas/types';

export const R20_WINDOW = 20;
export const Z_WINDOW = 252;

export interface BasketReturns {
  /** Session each return ends on. */
  dates: string[];
  /** Mean close-to-close return of the members that traded both sessions. */
  returns: number[];
}

export interface FactorStat {
  asOf: string | null;
  /** Trailing 20-session basket return as a fraction (0.031 = +3.1%). */
  r20: number | null;
  z20: number | null;
  /** 20-day returns in the z window (Z_WINDOW when fully seeded). */
  obs: number;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/**
 * Daily basket returns over every session any member traded. A member joins
 * from its first bar (a recent IPO doesn't blank the basket's history) and
 * sits out a session it has no bar for on either side.
 */
export function basketReturns(tickers: string[], bars: Record<string, DailyBar[]>): BasketReturns {
  const closes: Map<string, number>[] = [];
  for (const sym of tickers) {
    const m = new Map<string, number>();
    for (const b of bars[sym] ?? []) if (b.close > 0) m.set(b.date, b.close);
    if (m.size) closes.push(m);
  }
  const sessions = [...new Set(closes.flatMap((m) => [...m.keys()]))].sort();

  const out: BasketReturns = { dates: [], returns: [] };
  for (let i = 1; i < sessions.length; i++) {
    const [prev, cur] = [sessions[i - 1], sessions[i]];
    const rets = closes.filter((m) => m.has(prev) && m.has(cur)).map((m) => m.get(cur)! / m.get(prev)! - 1);
    if (rets.length === 0) continue;
    out.dates.push(cur);
    out.returns.push(mean(rets));
  }
  return out;
}

/** Compounded trailing returns; entry i covers returns[i-window+1..i], null until seeded. */
export function trailingReturns(returns: number[], window = R20_WINDOW): (number | null)[] {
  return returns.map((_, i) => {
    if (i < window - 1) return null;
    let g = 1;
    for (let j = i - window + 1; j <= i; j++) g *= 1 + returns[j];
    return g - 1;
  });
}

/** z of the last value vs the last `window` values (sample sd); null until seeded or flat. */
export function latestZ(values: (number | null)[], window = Z_WINDOW): { z: number | null; obs: number } {
  const tail = values.slice(-window).filter((v): v is number => v !== null);
  if (tail.length < window) return { z: null, obs: tail.length };
  const m = mean(tail);
  const sd = Math.sqrt(tail.reduce((a, v) => a + (v - m) ** 2, 0) / (tail.length - 1));
  // A flat series leaves only rounding noise in sd (~1e-18), which would turn z into noise too.
  if (!(sd > 1e-12)) return { z: null, obs: tail.length };
  return { z: (tail[tail.length - 1] - m) / sd, obs: tail.length };
}

export function factorStat(tickers: string[], bars: Record<string, DailyBar[]>): FactorStat {
  const { dates, returns } = basketReturns(tickers, bars);
  if (dates.length === 0) return { asOf: null, r20: null, z20: null, obs: 0 };
  const r20 = trailingReturns(returns);
  const { z, obs } = latestZ(r20);
  return { asOf: dates[dates.length - 1], r20: r20[r20.length - 1], z20: z, obs };
}
