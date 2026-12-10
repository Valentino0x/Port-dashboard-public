/**
 * Screener row metrics from daily bars. Pure functions: the same code builds
 * today's live rows and the as-of-date rows used to backfill screen
 * membership, so a screen means the same thing in both.
 */
import { DailyBar } from '../ideas/types';
import { alphaTrend, atr, lastValue, rsi, sma } from './indicators';
import { ScreenerRow, SymbolMeta } from './types';

const pct = (a: number | null | undefined, b: number | null | undefined): number | null =>
  a !== null && a !== undefined && b !== null && b !== undefined && b !== 0 && Number.isFinite(a) && Number.isFinite(b)
    ? (a / b - 1) * 100
    : null;

const r2 = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : Math.round(v * 100) / 100);
const r4 = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : Math.round(v * 10000) / 10000);

/** Benchmark close lookup by date, carrying the last close over gaps. */
export class BenchmarkCloses {
  private byDate = new Map<string, number>();
  private dates: string[] = [];
  constructor(bars: DailyBar[]) {
    for (const b of bars) {
      this.byDate.set(b.date, b.close);
      this.dates.push(b.date);
    }
  }
  at(date: string): number | null {
    const hit = this.byDate.get(date);
    if (hit !== undefined) return hit;
    // Binary search for the last date ≤ `date`.
    let lo = 0, hi = this.dates.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.dates[mid] <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans >= 0 ? this.byDate.get(this.dates[ans]) ?? null : null;
  }
}

export interface RowInputs {
  symbol: string;
  bars: DailyBar[];
  live: boolean;
  meta: SymbolMeta | null;
  bench: BenchmarkCloses | null;
  heat?: number;
  ai?: number | null;
  screens?: string[];
  lists?: string[];
  /** Setup tags from the Idea Engine / Doji & Coil / Shadow (see setups.ts). */
  setups?: string[];
  /** Fraction (0–1] of the regular session elapsed — scales intraday RVOL. */
  sessionFraction?: number | null;
  /** Next earnings report — live rows only; as-of rows (screen backfill) leave it unknown. */
  earnings?: { date: string; time: 'bmo' | 'amc' | null; days: number } | null;
  /** Recent options flow — live rows only, like setups. */
  flow?: { n2d: number; net2d: number; n7d: number; net7d: number } | null;
}

export function computeRow(inp: RowInputs): ScreenerRow {
  const { bars, meta } = inp;
  const n = bars.length;
  const base: ScreenerRow = {
    symbol: inp.symbol,
    name: meta?.name ?? null,
    sector: meta?.sector ?? null,
    industry: meta?.industry ?? null,
    kind: meta?.kind ?? 'stock',
    mcap: meta?.marketCap ?? null,
    barDate: n ? bars[n - 1].date : null,
    live: inp.live,
    bars: n,
    last: null, chg1d: null, chg1w: null, chg1m: null, chg3m: null, chg6m: null, ytd: null,
    rsi14: null, atrPct: null, adrPct: null, rvol: null, avgVol: null, dollarVol: null,
    distSma20: null, distSma50: null, distSma200: null, distHigh52: null, distLow52: null,
    rs1m: null, rs3m: null, rs6m: null, rsRank: null, rsRank1m: null, rsRank3m: null,
    atRegime: null, atLine: null,
    heat: inp.heat ?? 0,
    ai: inp.ai ?? null,
    screens: inp.screens ?? [],
    lists: inp.lists ?? [],
    setups: inp.setups ?? [],
    erDate: inp.earnings?.date ?? null,
    erTime: inp.earnings?.time ?? null,
    daysToEr: inp.earnings?.days ?? null,
    flow2d: inp.flow?.n2d ?? 0,
    flowNet2d: inp.flow?.net2d ?? 0,
    flow7d: inp.flow?.n7d ?? 0,
    flowNet7d: inp.flow?.net7d ?? 0,
  };
  if (n === 0) return base;

  const closes = bars.map((b) => b.close);
  const last = closes[n - 1];
  const back = (k: number) => (n > k ? closes[n - 1 - k] : null);

  base.last = last;
  base.chg1d = r2(pct(last, back(1)));
  base.chg1w = r2(pct(last, back(5)));
  base.chg1m = r2(pct(last, back(21)));
  base.chg3m = r2(pct(last, back(63)));
  base.chg6m = r2(pct(last, back(126)));

  const yearStart = `${bars[n - 1].date.slice(0, 4)}-01-01`;
  for (let i = n - 1; i >= 0; i--) {
    if (bars[i].date < yearStart) { base.ytd = r2(pct(last, closes[i])); break; }
  }

  base.rsi14 = r2(lastValue(rsi(closes, 14)));
  const a = lastValue(atr(bars, 14));
  base.atrPct = r2(a !== null ? (a / last) * 100 : null);

  const k20 = Math.min(20, n);
  let adr = 0;
  for (let i = n - k20; i < n; i++) adr += bars[i].low > 0 ? (bars[i].high / bars[i].low - 1) * 100 : 0;
  base.adrPct = r2(k20 ? adr / k20 : null);

  // Average volume over the 20 sessions BEFORE the newest bar, so a volume
  // spike doesn't dilute its own baseline.
  if (n >= 2) {
    const from = Math.max(0, n - 21);
    let s = 0;
    for (let i = from; i < n - 1; i++) s += bars[i].volume;
    const avg = s / (n - 1 - from);
    base.avgVol = Math.round(avg);
    base.dollarVol = Math.round(avg * last);
    const frac = inp.live && inp.sessionFraction ? Math.max(0.05, Math.min(1, inp.sessionFraction)) : 1;
    base.rvol = r2(avg > 0 ? bars[n - 1].volume / (avg * frac) : null);
  }

  const dist = (period: number) => {
    if (n < period) return null;
    return r2(pct(last, lastValue(sma(closes, period))));
  };
  base.distSma20 = dist(20);
  base.distSma50 = dist(50);
  base.distSma200 = dist(200);

  const k252 = Math.min(252, n);
  let hi = -Infinity, lo = Infinity;
  for (let i = n - k252; i < n; i++) {
    if (bars[i].high > hi) hi = bars[i].high;
    if (bars[i].low < lo) lo = bars[i].low;
  }
  if (n >= 60) {
    base.distHigh52 = r2(pct(last, hi));
    base.distLow52 = r2(pct(last, lo));
  }

  if (inp.bench) {
    const ratio = (i: number) => {
      const b = inp.bench!.at(bars[i].date);
      return b ? closes[i] / b : null;
    };
    const now = ratio(n - 1);
    const rsBack = (k: number) => (n > k ? r2(pct(now, ratio(n - 1 - k))) : null);
    base.rs1m = rsBack(21);
    base.rs3m = rsBack(63);
    base.rs6m = rsBack(126);
  }

  const at = alphaTrend(bars);
  base.atRegime = at.regime[n - 1] || null;
  base.atLine = r4(lastValue(at.line));
  base.last = r4(last);
  return base;
}

/** Fill rsRank / rsRank1m / rsRank3m as 0–100 percentiles across `rows`. */
export function rankRows(rows: ScreenerRow[]): void {
  const fill = (get: (r: ScreenerRow) => number | null, set: (r: ScreenerRow, v: number) => void) => {
    const vals = rows.map(get).filter((v): v is number => v !== null).sort((x, y) => x - y);
    if (vals.length < 2) return;
    for (const r of rows) {
      const v = get(r);
      if (v === null) continue;
      // Count of values strictly below (binary search) → percentile.
      let lo = 0, hi = vals.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (vals[mid] < v) lo = mid + 1; else hi = mid; }
      set(r, Math.round((lo / (vals.length - 1)) * 100));
    }
  };
  fill((r) => r.rs6m, (r, v) => { r.rsRank = v; });
  fill((r) => r.rs1m, (r, v) => { r.rsRank1m = v; });
  fill((r) => r.rs3m, (r, v) => { r.rsRank3m = v; });
}
