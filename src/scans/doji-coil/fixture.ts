/**
 * Deterministic synthetic bars for tests and the sample report: a seeded
 * random walk with intraday structure, plus a few sculpted tails so every
 * signal state appears in the fixture output.
 */
import { DailyBar } from '../../ideas/types';
import { GetBars } from './scan';

function mulberry32(seed: number): () => number {
  return function () {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(s: string): number {
  let h = 2166136261;
  for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  return h >>> 0;
}

/** Weekday calendar ending on `endDate`, oldest first. */
function tradingDays(endDate: string, count: number): string[] {
  const days: string[] = [];
  const d = new Date(endDate + 'T00:00:00Z');
  while (days.length < count) {
    const dow = d.getUTCDay();
    if (dow !== 0 && dow !== 6) days.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return days.reverse();
}

function fix(b: DailyBar): DailyBar {
  b.high = Math.max(b.high, b.open, b.close);
  b.low = Math.min(b.low, b.open, b.close);
  return b;
}

export function makeDaily(symbol: string, endDate: string, n = 450): DailyBar[] {
  const rnd = mulberry32(hash(symbol));
  const days = tradingDays(endDate, n);
  let px = 20 + rnd() * 300;
  const drift = (rnd() - 0.45) * 0.002;
  const vol = 0.012 + rnd() * 0.02;
  const bars: DailyBar[] = [];
  for (const date of days) {
    const open = px * (1 + (rnd() - 0.5) * vol * 0.6);
    const move = (rnd() - 0.5) * 2 * vol + drift;
    const close = open * (1 + move);
    const wick = vol * px * (0.3 + rnd());
    bars.push(fix({
      date, open, close,
      high: Math.max(open, close) + wick * rnd(),
      low: Math.min(open, close) - wick * rnd(),
      volume: Math.round(1e6 * (0.5 + rnd() * 2)),
    }));
    px = close;
  }
  return bars;
}

/** Split each daily bar into two 240-minute bars. */
export function makeH4(daily: DailyBar[]): DailyBar[] {
  const out: DailyBar[] = [];
  for (const d of daily) {
    const mid = d.open + (d.close - d.open) * 0.55;
    const upWick = d.high - Math.max(d.open, d.close);
    const dnWick = Math.min(d.open, d.close) - d.low;
    out.push(
      fix({ date: d.date, open: d.open, high: Math.max(d.open, mid) + upWick * 0.6, low: Math.min(d.open, mid) - dnWick * 0.4, close: mid, volume: d.volume * 0.6 }),
      fix({ date: d.date, open: mid, high: Math.max(mid, d.close) + upWick * 0.4, low: Math.min(mid, d.close) - dnWick * 0.6, close: d.close, volume: d.volume * 0.4 }),
    );
  }
  return out;
}

// ---------- sculpted patterns ------------------------------------------------
// Each mutates the tail of a daily series so a specific state is guaranteed.

/** Current month nets to a doji -> "MO Watch". */
export function sculptMonthWatch(bars: DailyBar[]): DailyBar[] {
  const n = bars.length;
  const key = bars[n - 1].date.slice(0, 7);
  let first = n - 1;
  while (first > 0 && bars[first - 1].date.slice(0, 7) === key) first--;
  bars[n - 1].close = bars[first].open * 1.002;
  fix(bars[n - 1]);
  return bars;
}

/** Prior ISO week nets to a doji; this week closes above its high -> "WK Trigger". */
export function sculptWeekTrigger(bars: DailyBar[]): DailyBar[] {
  const n = bars.length;
  const dow = (t: string) => new Date(t + 'T00:00:00Z').getUTCDay();
  let i = n - 1;
  while (i > 0 && dow(bars[i - 1].date) < dow(bars[i].date)) i--;   // start of this week
  const curStart = i;
  let j = curStart - 1;
  while (j > 0 && dow(bars[j - 1].date) < dow(bars[j].date)) j--;   // start of prev week
  const prevStart = j;
  const prevEnd = curStart - 1;
  bars[prevEnd].close = bars[prevStart].open * 1.001;
  fix(bars[prevEnd]);
  let hi = -Infinity;
  for (let k = prevStart; k <= prevEnd; k++) hi = Math.max(hi, bars[k].high);
  bars[n - 1].close = hi * 1.015;
  fix(bars[n - 1]);
  return bars;
}

/**
 * 2D bars anchored from the end: pattern at [-3], trigger at [-2], retest at
 * [-1] -> "2D Pullback".
 */
export function sculpt2DPullback(bars: DailyBar[]): DailyBar[] {
  const n = bars.length;
  const p0 = n - 6, p1 = n - 5;      // pattern 2D bar
  const t0 = n - 4, t1 = n - 3;      // trigger 2D bar
  const r0 = n - 2, r1 = n - 1;      // retest 2D bar
  const o = bars[p0].open;
  bars[p1].close = o * 1.001; fix(bars[p1]);
  const hi = Math.max(bars[p0].high, bars[p1].high);
  const lo = Math.min(bars[p0].low, bars[p1].low);
  bars[t0].close = o * 1.004; fix(bars[t0]);
  bars[t1].close = hi * 1.02; bars[t1].low = hi * 1.002; fix(bars[t1]);
  bars[r0].open = hi * 1.015; bars[r0].low = hi * 0.995; bars[r0].close = hi * 1.004; fix(bars[r0]);
  bars[r1].open = hi * 1.004; bars[r1].low = Math.max(lo * 1.001, hi * 0.99); bars[r1].close = hi * 1.006; fix(bars[r1]);
  return bars;
}

/** Last two daily bars are consecutive inside bars -> coil Watch on 2D/4H. */
export function sculptCoilWatch(bars: DailyBar[]): DailyBar[] {
  const n = bars.length;
  const m = bars[n - 3];
  const mid = (m.high + m.low) / 2;
  const r = m.high - m.low;
  Object.assign(bars[n - 2], { open: mid - r * 0.15, close: mid + r * 0.12, high: mid + r * 0.25, low: mid - r * 0.25 }); fix(bars[n - 2]);
  Object.assign(bars[n - 1], { open: mid + r * 0.02, close: mid - r * 0.05, high: mid + r * 0.12, low: mid - r * 0.12 }); fix(bars[n - 1]);
  return bars;
}

const SCULPT: Record<string, (bars: DailyBar[]) => DailyBar[]> = {
  SEI: sculptMonthWatch,
  IAG: sculptWeekTrigger,
  CAT: sculpt2DPullback,
  MO: sculptCoilWatch,
};

export function makeFixtureBars(endDate = '2026-09-18', n = 450): GetBars {
  const cache = new Map<string, DailyBar[]>();
  const daily = (symbol: string) => {
    let bars = cache.get(symbol);
    if (!bars) {
      bars = makeDaily(symbol, endDate, n);
      if (SCULPT[symbol]) bars = SCULPT[symbol](bars);
      cache.set(symbol, bars);
    }
    return bars;
  };
  return async (symbol, spec) => {
    const d = daily(symbol);
    if (spec.unit === 'Daily') return d.slice(-spec.barsback);
    if (spec.unit === 'Minute' && spec.interval === 240) return makeH4(d).slice(-spec.barsback);
    throw new Error(`fixture: unsupported spec ${spec.unit}${spec.interval}`);
  };
}

export const FIXTURE_SYMBOLS = ['SEI', 'IAG', 'CAT', 'FANUY', 'FAST', 'SONO', 'MO', 'NVAX', 'AZN', 'LLY', 'IREN', 'QUBT', 'AMKR', 'TER', 'MRVL', 'ADI', 'INTC', 'NXPI', 'IMOS', 'RMBS', 'GOOGL'];
