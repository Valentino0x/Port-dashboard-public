/**
 * Bottom Watch math (pure): the capitulation / bottoming checklist, one
 * detector per signal, each a state per SPY session — fired, near, armed, no,
 * or null where its inputs don't reach — computed point-in-time (every value at
 * a session uses only bars up to that session's close; weekly and FRED readings
 * count from the first session after their date, when they are published).
 *
 * Every reading sits beside its own record (the stretch strip's house rule):
 * an episode is the first firing after more than `episodeGap` sessions without
 * one (stretch/math's episodeStarts), and SPY's next 5 / 20 sessions after each
 * (close to close, median return, share up, median lowest low) are set against
 * every session in the same window. The verdict needs ten episodes whose
 * 20-session windows don't overlap and, among those, a share up at least
 * `edgeZ` standard errors from the baseline's; below that it says so. Like
 * JACK's event study (2026-11-04), expect most of these to say little about
 * direction. Context, never orders.
 *
 * Reused, not copied: stretch/math (stretch = (close − EMA10)/ATR14, EMA,
 * sector correlation, episodes, pandas medians), crash-risk/math (realized
 * vol), vol/signals (VIX/VIX3M back under 1, VVIX rolling over).
 */
import type { DailyBar } from '../ideas/types';
import { realizedVol } from '../crash-risk/math';
import { emaSeeded, episodeStarts, median, sectorCorrelation, stretchSeries } from '../stretch/math';
import { backwardationEnds, closes, ratioSeries, vvixRollovers } from '../vol/signals';
import type { BottomWatchConfig } from './config';

export const SYM = {
  SPY: 'SPY', VIX: '$VIX.X', VIX3M: '$VIX3M.X', VVIX: '$VVIX.X', COR1M: '$COR1M.X', COR3M: '$COR3M.X',
  ADV: '$ADV', DECL: '$DECL', UVOL: '$UVOL', DVOL: '$DVOL',
  AUDJPY: 'AUDJPY', USDMXN: 'USDMXN', USDJPY: 'USDJPY',
  GLD: 'GLD', HYG: 'HYG', IEF: 'IEF', SPHB: 'SPHB', SPLV: 'SPLV',
} as const;
/** Forex daily bars end at 5 PM ET, so these settle later than the equity close. */
export const FX_SYMBOLS: string[] = [SYM.AUDJPY, SYM.USDMXN, SYM.USDJPY];

export type State = 'fired' | 'near' | 'armed' | 'no';
export type Horizon = 'short' | 'long';

export interface AaiiWeek { date: string; bullish: number; neutral: number; bearish: number }
export interface DatedNum { date: string; value: number }
/** Share of tracked-universe stocks above their 20- / 200-day SMA (null below the minimum count). */
export interface BreadthPoint { date: string; above20: number | null; above200: number | null; n20: number; n200: number }

export interface Inputs {
  /** The calendar every state is on. */
  spy: DailyBar[];
  /** Every other daily series by its TradeStation symbol, each on its own calendar. */
  bars: Record<string, DailyBar[]>;
  aaii: AaiiWeek[];
  /** HY OAS (FRED BAMLH0A0HYM2), percent. */
  oas: DatedNum[];
  breadth: BreadthPoint[];
}

export interface SignalOut {
  states: (State | null)[];
  /** The "at the close" line for session i (only where states[i] isn't null). */
  describe(i: number): string;
  /** When the record runs on something other than the fired states (the credit proxy). */
  record?: { flags: boolean[]; from: number; note: string } | null;
  /** A standing caveat for the row (data limits, substitutes). */
  note?: string;
}

// ── Formatting ──

const MINUS = '−';
const num = (x: number, d = 1) => (x < 0 ? `${MINUS}${Math.abs(x).toFixed(d)}` : x.toFixed(d));
const signed = (x: number, d = 1) => (x > 0 ? `+${x.toFixed(d)}` : num(x, d));
/** +1.2% / −3.4% */
export const sPct = (x: number, d = 1) => `${signed(x * 100, d)}%`;
/** 13% */
const pct0 = (x: number) => `${Math.round(x * 100)}%`;
const mmdd = (d: string) => d.slice(5);
/** A 0–1 share as an ordinal percentile: 0.98 → "98th". */
export function ordinal(p: number): string {
  const n = Math.max(0, Math.min(100, Math.round(p * 100)));
  const t = n % 100;
  const suf = t >= 11 && t <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${suf}`;
}

// ── Series helpers ──

const indexOf = (bars: DailyBar[]) => new Map(bars.map((b, i) => [b.date, i]));

/** Mean of xs[i − n .. i − 1]; NaN when short or any value is missing. */
export function prevAvg(xs: number[], i: number, n: number): number {
  if (i < n) return NaN;
  let s = 0;
  for (let j = i - n; j < i; j++) {
    if (!Number.isFinite(xs[j])) return NaN;
    s += xs[j];
  }
  return s / n;
}

function maxIn(xs: number[], from: number, to: number): number {
  let m = -Infinity;
  for (let j = Math.max(0, from); j <= to; j++) if (xs[j] > m) m = xs[j];
  return m;
}
function minIn(xs: number[], from: number, to: number): number {
  let m = Infinity;
  for (let j = Math.max(0, from); j <= to; j++) if (xs[j] < m) m = xs[j];
  return m;
}

/** Share of the values so far (itself included) at or under each value; NaN for NaN inputs. */
export function expandingShareAtOrBelow(values: number[]): number[] {
  const sorted: number[] = [];
  const out = new Array<number>(values.length).fill(NaN);
  const upper = (x: number) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] <= x) lo = m + 1; else hi = m; } return lo; };
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    sorted.splice(upper(v), 0, v);
    out[i] = upper(v) / sorted.length;
  }
  return out;
}

/** vol/signals' quantile: the sorted sample at ⌊q·(n − 1)⌋. */
function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(q * (s.length - 1))];
}

/** Ratio-adjusted McClellan oscillator on two aligned count series: EMA(fast) − EMA(slow) of 1000·(a − d)/(a + d). */
export function mcclellanRatio(adv: number[], dec: number[], fast = 19, slow = 39): number[] {
  const rana = adv.map((a, i) => (a + dec[i] > 0 ? (1000 * (a - dec[i])) / (a + dec[i]) : NaN));
  const f = emaSeeded(rana, fast);
  const s = emaSeeded(rana, slow);
  return rana.map((_, i) => (Number.isFinite(f[i]) && Number.isFinite(s[i]) ? f[i] - s[i] : NaN));
}

/** Two count series joined on the dates both have, oldest first. */
function joinPair(a: DailyBar[], b: DailyBar[]): { dates: string[]; x: number[]; y: number[] } {
  const bm = new Map(b.map((r) => [r.date, r.close]));
  const out = { dates: [] as string[], x: [] as number[], y: [] as number[] };
  for (const r of a) {
    const v = bm.get(r.date);
    if (v === undefined) continue;
    out.dates.push(r.date); out.x.push(r.close); out.y.push(v);
  }
  return out;
}

/**
 * Advances and declines joined, leaving out sessions without a count (a + d ≤ 0
 * or not a number): one bad bar would otherwise turn every EMA after it into NaN.
 */
function joinCounts(a: DailyBar[], b: DailyBar[]): { dates: string[]; x: number[]; y: number[] } {
  const j = joinPair(a, b);
  const out = { dates: [] as string[], x: [] as number[], y: [] as number[] };
  j.dates.forEach((d, k) => {
    if (!(Number.isFinite(j.x[k]) && Number.isFinite(j.y[k]) && j.x[k] + j.y[k] > 0)) return;
    out.dates.push(d); out.x.push(j.x[k]); out.y.push(j.y[k]);
  });
  return out;
}

/** A date for a line on session `cur`: mm-dd in the same year, the full date otherwise. */
const dayTag = (d: string, cur: string) => (d.slice(0, 4) === cur.slice(0, 4) ? mmdd(d) : d);

/**
 * For inputs that settle after SPY's 4 PM close (forex at 5 PM ET): the record
 * counts each firing from the next SPY close, the first one after the signal
 * was known.
 */
function nextSessionRecord(states: (State | null)[], note: string): SignalOut['record'] {
  const from = states.findIndex((s) => s !== null);
  if (from < 0) return null;
  return { flags: states.map((_, i) => i > 0 && states[i - 1] === 'fired'), from: from + 1, note };
}

// ── Context ──

interface Ctx {
  cfg: BottomWatchConfig;
  dates: string[];
  spy: DailyBar[];
  inp: Inputs;
  bars(sym: string): DailyBar[];
}

/** Map a per-date state source onto SPY's calendar. */
function onSpy(c: Ctx, f: (date: string, i: number) => State | null): (State | null)[] {
  return c.dates.map((d, i) => f(d, i));
}

// ── 1. Blowout volume + reversal ──

function blowout(c: Ctx): SignalOut {
  const { volAvg, volMult, closeInRangeTop } = c.cfg.blowout;
  const vol = c.spy.map((b) => b.volume);
  const parts = c.spy.map((b, i) => {
    if (i < volAvg) return null;
    const avg = prevAvg(vol, i, volAvg);
    if (!(avg > 0)) return null;
    const range = b.high - b.low;
    const pos = range > 0 ? (b.close - b.low) / range : 0.5;
    return { mult: b.volume / avg, undercut: b.low < c.spy[i - 1].low, pos };
  });
  const states = parts.map((p) => {
    if (!p) return null;
    const k = Number(p.mult >= volMult) + Number(p.undercut) + Number(p.pos >= 1 - closeInRangeTop);
    return k === 3 ? 'fired' : k === 2 ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => {
      const p = parts[i]!;
      return `SPY volume ${p.mult.toFixed(1)}× average; ${p.undercut ? 'broke' : 'held'} the prior low; closed at ${pct0(p.pos)} of the day's range`;
    },
  };
}

// ── 2. Sector washouts ──

function sectorWashouts(c: Ctx): SignalOut {
  const o = c.cfg.sectors;
  const per = o.symbols.map((sym) => {
    const b = c.bars(sym);
    const st = stretchSeries(b);
    const vol = b.map((x) => x.volume);
    const m = new Map<string, { wash: boolean; volHit: boolean }>();
    b.forEach((x, i) => {
      const avg = prevAvg(vol, i, o.volAvg);
      if (!Number.isFinite(st[i]) || !(avg > 0)) return;
      const volHit = x.volume >= o.volMult * avg;
      m.set(x.date, { wash: st[i] <= o.stretch && volHit, volHit });
    });
    const keys = [...m.keys()];
    return { sym, m, first: keys[0] ?? null, last: b.at(-1)?.date ?? '' };
  });
  const day = c.dates.map((d) => {
    // A name whose bars stop before the session is lagging (not downloaded yet), not absent: the day isn't scored.
    if (per.some((p) => p.first !== null && p.first <= d && p.last < d)) return null;
    const avail = per.filter((p) => p.m.has(d));
    if (avail.length < o.minNames) return null;
    return {
      avail: avail.length,
      washed: avail.filter((p) => p.m.get(d)!.wash).map((p) => p.sym),
      volOnly: avail.filter((p) => { const r = p.m.get(d)!; return r.volHit && !r.wash; }).map((p) => p.sym),
    };
  });
  const n = o.symbols.length;
  const states = day.map((x) => {
    if (!x) return null;
    const share = x.washed.length / x.avail;
    return share >= o.fireCount / n ? 'fired' : share >= o.nearCount / n ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => {
      const x = day[i]!;
      const head = x.washed.length ? `${x.washed.length} of ${x.avail} (${x.washed.join(', ')})` : `none of ${x.avail}`;
      return `${head}${x.volOnly.length ? `; volume only: ${x.volOnly.join(', ')}` : ''}`;
    },
    note: `A washout = a close ≤ ${num(o.stretch, 0)} ATR from the 10 EMA on ≥ ${o.volMult}× volume; fired at ${o.fireCount} of ${n}, counted as a share of the names trading that day (XLC from 2018).`,
  };
}

// ── 3 / 17. NYSE up / down volume ──

function upVolumeShare(c: Ctx): Map<string, number> {
  const j = joinPair(c.bars(SYM.UVOL), c.bars(SYM.DVOL));
  const m = new Map<string, number>();
  j.dates.forEach((d, i) => { const t = j.x[i] + j.y[i]; if (t > 0) m.set(d, j.x[i] / t); });
  return m;
}

function down90(c: Ctx, up: Map<string, number>): SignalOut {
  const { fire, near } = c.cfg.down90;
  const states = onSpy(c, (d) => {
    const u = up.get(d);
    if (u === undefined) return null;
    return 1 - u >= fire ? 'fired' : 1 - u >= near ? 'near' : 'no';
  });
  return { states, describe: (i) => { const u = up.get(c.dates[i])!; return `NYSE up-volume ${pct0(u)} (down ${pct0(1 - u)})`; } };
}

function up90(c: Ctx, up: Map<string, number>): SignalOut {
  const { fire, near } = c.cfg.up90;
  const states = onSpy(c, (d) => {
    const u = up.get(d);
    if (u === undefined) return null;
    return u >= fire ? 'fired' : u >= near ? 'near' : 'no';
  });
  return { states, describe: (i) => `NYSE up-volume ${pct0(up.get(c.dates[i])!)}` };
}

// ── 4. Breadth washout (NYSE McClellan; universe % above the 20-day as context) ──

export function mcclellanZone(x: number, z: BottomWatchConfig['mcclellan']['zones']): string {
  return x <= z.washed ? 'WASHED' : x <= z.weak ? 'WEAK' : x >= z.strong ? 'STRONG' : 'NEUTRAL';
}

function breadthWashout(c: Ctx): SignalOut {
  const o = c.cfg.mcclellan;
  const j = joinCounts(c.bars(SYM.ADV), c.bars(SYM.DECL));
  const mc = mcclellanRatio(j.x, j.y, o.fast, o.slow);
  const m = new Map<string, number>();
  j.dates.forEach((d, i) => { if (Number.isFinite(mc[i])) m.set(d, mc[i]); });
  const breadth = c.inp.breadth.filter((b) => b.above20 !== null);
  const states = onSpy(c, (d) => {
    const x = m.get(d);
    if (x === undefined) return null;
    return x <= o.fire ? 'fired' : x <= o.near ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => {
      const d = c.dates[i];
      const x = m.get(d)!;
      let ctx = '';
      // The latest universe reading on or before the session (the idea scan lands it at 8 PM).
      for (let k = breadth.length - 1; k >= 0; k--) {
        if (breadth[k].date <= d) {
          ctx = `; ${pct0(breadth[k].above20!)} of tracked stocks above their 20-day${breadth[k].date === d ? '' : ` (${mmdd(breadth[k].date)})`}`;
          break;
        }
      }
      return `McClellan ${num(x, 0)} (NYSE, ratio-adjusted), zone ${mcclellanZone(x, o.zones)}${ctx}`;
    },
    note: `Status and record on the NYSE ratio-adjusted McClellan alone (bars from ${j.dates[0] ?? '—'}; the record from SPY's first bar); % above the 20-day is the tracked universe (today's ~2,000 stocks, survivor-biased), context only.`,
  };
}

// ── 5. VIX curve rolls over (the vol tab's detector) ──

function vixCurve(c: Ctx): SignalOut {
  const o = c.cfg.vixCurve;
  const ratio = ratioSeries(c.bars(SYM.VIX), c.bars(SYM.VIX3M));
  // No detector cooldown: episodes are grouped by the record (episodeGap) and the status window.
  const fired = new Set(backwardationEnds(ratio, o.minRun, 0));
  const run = new Map<string, number>();
  let r = 0;
  for (const p of ratio) { r = p.value >= 1 ? r + 1 : 0; run.set(p.date, r); }
  const rv = new Map(ratio.map((p) => [p.date, p.value]));
  const vix = c.bars(SYM.VIX);
  const vi = indexOf(vix);
  const vixCloses = vix.map((b) => b.close);
  const states = onSpy(c, (d) => {
    const v = rv.get(d);
    if (v === undefined) return null;
    if (fired.has(d)) return 'fired';
    // Armed = in backwardation long enough to count, waiting for the close back under 1; near = within `near` of it.
    if ((run.get(d) ?? 0) < o.minRun) return 'no';
    return v <= o.near ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => {
      const d = c.dates[i];
      const k = vi.get(d)!;
      const v = vixCloses[k];
      const hi10 = k >= 9 ? maxIn(vixCloses, k - 9, k) : NaN;
      const n = run.get(d) ?? 0;
      return `VIX ${v.toFixed(1)}${v >= hi10 ? ', at its 10-day high' : ''}; VIX/VIX3M ${rv.get(d)!.toFixed(2)}${n ? `, at or over 1 for ${n} session${n === 1 ? '' : 's'}` : ''}`;
    },
  };
}

// ── 6. VVIX new 20-day high / 6b. VVIX rolls over (the vol tab's detector) ──

function vvixHigh(c: Ctx): SignalOut {
  const o = c.cfg.vvixHigh;
  const b = c.bars(SYM.VVIX);
  const cl = b.map((x) => x.close);
  const m = new Map<string, { v: number; hi: number }>();
  b.forEach((x, k) => { if (k >= o.window) m.set(x.date, { v: cl[k], hi: maxIn(cl, k - o.window, k - 1) }); });
  const states = onSpy(c, (d) => {
    const r = m.get(d);
    if (!r) return null;
    return r.v > r.hi ? 'fired' : r.v >= o.near * r.hi ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => {
      const r = m.get(c.dates[i])!;
      return r.v > r.hi ? `VVIX ${r.v.toFixed(0)}, a new ${o.window}-day high` : `VVIX ${r.v.toFixed(0)}, ${pct0(1 - r.v / r.hi)} under its ${o.window}-day high ${r.hi.toFixed(0)}`;
    },
  };
}

function vvixRollover(c: Ctx): SignalOut {
  const o = c.cfg.vvixRollover;
  const b = c.bars(SYM.VVIX);
  const series = closes(b);
  // No detector cooldown: every session the condition holds fires; the record (episodeGap) and status window group them.
  const fired = new Set(vvixRollovers(series, { window: o.window, spikeQuantile: o.spikeQuantile, drop: o.drop, year: o.year, cooldown: 0 }));
  const cl = b.map((x) => x.close);
  const m = new Map<string, { v: number; hi: number; spike: number }>();
  for (let k = o.year; k < b.length; k++) {
    m.set(b[k].date, { v: cl[k], hi: maxIn(cl, k - o.window + 1, k), spike: quantile(cl.slice(k - o.year, k), o.spikeQuantile) });
  }
  const states = onSpy(c, (d) => {
    const r = m.get(d);
    if (!r) return null;
    if (fired.has(d)) return 'fired';
    if (r.hi < r.spike) return 'no';
    // Near is the band short of the trigger; at or past it the detector fires (a mismatch reads no, never near).
    const off = 1 - r.v / r.hi;
    return off >= o.drop ? 'no' : off >= o.nearDrop ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => {
      const r = m.get(c.dates[i])!;
      if (r.hi < r.spike) return `VVIX ${r.v.toFixed(0)}; no spike (${o.window}-day high ${r.hi.toFixed(0)} under the past year's 90th percentile ${r.spike.toFixed(0)})`;
      const off = 1 - r.v / r.hi;
      return off < 0.005
        ? `VVIX ${r.v.toFixed(0)}, at its ${o.window}-day high (top tenth of the past year); a roll-over needs a close ${pct0(o.drop)} under it`
        : `VVIX ${r.v.toFixed(0)}, ${pct0(off)} off its ${o.window}-day high ${r.hi.toFixed(0)} (top tenth of the past year)`;
    },
  };
}

// ── 7. Implied correlation flips ──

function corrFlip(c: Ctx): SignalOut {
  const o = c.cfg.corrFlip;
  const j = joinPair(c.bars(SYM.COR1M), c.bars(SYM.COR3M));
  const c1 = c.bars(SYM.COR1M);
  const pc = expandingShareAtOrBelow(c1.map((x) => x.close));
  const pm = new Map(c1.map((x, k) => [x.date, pc[k]]));
  const m = new Map<string, { c1: number; c3: number; s: number; prev: number | null }>();
  j.dates.forEach((d, k) => m.set(d, { c1: j.x[k], c3: j.y[k], s: j.x[k] - j.y[k], prev: k ? j.x[k - 1] - j.y[k - 1] : null }));
  const since = c1[0]?.date.slice(0, 4) ?? '';
  const states = onSpy(c, (d) => {
    const r = m.get(d);
    if (!r || r.prev === null) return null;
    if (r.prev > 0 && r.s <= 0) return 'fired';
    // Armed = COR1M over COR3M (short-dated stress), waiting for the flip; near = within `near` points of it.
    if (r.s <= 0) return 'no';
    return r.s <= o.near ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => {
      const d = c.dates[i];
      const r = m.get(d)!;
      const p = pm.get(d);
      return `COR1M ${r.c1.toFixed(1)} vs COR3M ${r.c3.toFixed(1)}, spread ${signed(r.s, 1)}${p !== undefined && Number.isFinite(p) ? ` (COR1M at the ${ordinal(p)} percentile since ${since})` : ''}`;
    },
    note: 'COR1M starts 2022-03, so the record is short.',
  };
}

// ── 8. Everything sold together ──

function sectorCorr(c: Ctx): SignalOut {
  const o = c.cfg.sectorCorr;
  const pts = sectorCorrelation(o.symbols.map((s) => c.bars(s)), o.window);
  const m = new Map(pts.map((p) => [p.date, p.value]));
  const states = onSpy(c, (d) => {
    const v = m.get(d);
    if (v === undefined) return null;
    return v >= o.fire ? 'fired' : v >= o.near ? 'near' : 'no';
  });
  return { states, describe: (i) => `sector ${o.window}-day correlation ${m.get(c.dates[i])!.toFixed(2)}` };
}

// ── 9. Carry stops unwinding / 10. Yen spike ──

const roc = (cl: number[], k: number, n: number) => (k >= n && cl[k - n] > 0 ? cl[k] / cl[k - n] - 1 : NaN);

function carry(c: Ctx): SignalOut {
  const o = c.cfg.carry;
  const aud = c.bars(SYM.AUDJPY);
  const mxn = c.bars(SYM.USDMXN);
  const ac = aud.map((b) => b.close);
  const mc = mxn.map((b) => b.close);
  const mi = indexOf(mxn);
  const ch5 = ac.map((_, k) => roc(ac, k, o.dropDays));
  const rv = realizedVol(mc, o.volWindow);
  const rvPct = expandingShareAtOrBelow(rv);
  const m = new Map<string, { a1: number; a5: number; x1: number; armed: boolean; pct: number }>();
  aud.forEach((b, k) => {
    const x = mi.get(b.date);
    if (k <= o.dropDays || x === undefined || x === 0) return;
    let armed = false;
    for (let j = Math.max(0, k - o.armedWithin); j < k; j++) if (ch5[j] <= o.drop) armed = true;
    m.set(b.date, { a1: roc(ac, k, 1), a5: ch5[k], x1: roc(mc, x, 1), armed, pct: rvPct[x] });
  });
  const states = onSpy(c, (d) => {
    const r = m.get(d);
    if (!r || !Number.isFinite(r.a1) || !Number.isFinite(r.x1)) return null;
    if (!r.armed) return 'no';
    const k = Number(r.a1 > 0) + Number(r.x1 < 0);
    return k === 2 ? 'fired' : k === 1 ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => {
      const r = m.get(c.dates[i])!;
      return `AUDJPY ${sPct(r.a1)} (${o.dropDays}-day ${sPct(r.a5)}); USDMXN ${sPct(r.x1)}${Number.isFinite(r.pct) ? `; MXN ${o.volWindow}-day vol at the ${ordinal(r.pct)} percentile` : ''}`;
    },
    record: nextSessionRecord(states, FX_RECORD_NOTE),
  };
}

const FX_RECORD_NOTE = 'Forex daily bars close at 5 PM ET, an hour after SPY, so the record counts each firing from the next SPY close.';

function yen(c: Ctx): SignalOut {
  const o = c.cfg.yen;
  const b = c.bars(SYM.USDJPY);
  const cl = b.map((x) => x.close);
  const m = new Map(b.map((x, k) => [x.date, { v: cl[k], ch: roc(cl, k, o.days) }]));
  const states = onSpy(c, (d) => {
    const r = m.get(d);
    if (!r || !Number.isFinite(r.ch)) return null;
    return r.ch <= o.fire ? 'fired' : r.ch <= o.near ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => { const r = m.get(c.dates[i])!; return `USDJPY ${r.v.toFixed(2)}, ${sPct(r.ch)} over ${o.days} days`; },
    record: nextSessionRecord(states, FX_RECORD_NOTE),
  };
}

// ── 11. Gold stops being sold ──

function gold(c: Ctx): SignalOut {
  const n = c.cfg.gold.lookback;
  const g = c.bars(SYM.GLD);
  const gc = g.map((x) => x.close);
  const gi = indexOf(g);
  const sc = c.spy.map((x) => x.close);
  const parts = c.dates.map((d, i) => {
    const k = gi.get(d);
    if (k === undefined || k <= n || i <= n) return null;
    return { g1: roc(gc, k, 1), s1: roc(sc, i, 1), g5: gc[k - 1] / gc[k - 1 - n] - 1, s5: sc[i - 1] / sc[i - 1 - n] - 1 };
  });
  const states = parts.map((p) => {
    if (!p) return null;
    const pre = p.g5 < 0 && p.s5 < 0;
    if (!pre) return 'no';
    return p.g1 > 0 && p.s1 < 0 ? 'fired' : 'armed';
  });
  return {
    states,
    describe: (i) => {
      const p = parts[i]!;
      return `GLD ${sPct(p.g1)} vs SPY ${sPct(p.s1)}; the ${n} sessions before: GLD ${sPct(p.g5)}, SPY ${sPct(p.s5)}`;
    },
  };
}

// ── 12. Gap-down gets bought ──

function gapDown(c: Ctx): SignalOut {
  const g = c.cfg.gapDown.gap;
  const states = c.spy.map((b, i) => {
    if (i === 0) return null;
    const gap = b.open / c.spy[i - 1].close - 1;
    if (gap > g) return 'no';
    if (b.close > b.open) return 'fired';
    return b.close >= (b.high + b.low) / 2 ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => {
      const b = c.spy[i];
      const gap = b.open / c.spy[i - 1].close - 1;
      const oc = b.close / b.open - 1;
      const where = `closed ${(Math.abs(oc) * 100).toFixed(1)}% ${oc >= 0 ? 'above' : 'below'} its open`;
      return gap <= g
        ? `SPY opened ${(-gap * 100).toFixed(1)}% under the prior close and ${where}`
        : `SPY opened ${sPct(gap)} vs the prior close; ${where}`;
    },
  };
}

// ── 13. Inverse-ETF volume spike ──

function inverse(c: Ctx): SignalOut {
  const o = c.cfg.inverse;
  const ratios = (syms: string[]) => syms.map((sym) => {
    const b = c.bars(sym);
    const v = b.map((x) => x.volume);
    const m = new Map<string, number>();
    b.forEach((x, k) => { const a = prevAvg(v, k, o.volAvg); if (a > 0) m.set(x.date, x.volume / a); });
    return { sym, m };
  });
  const main = ratios(o.symbols);
  const ctx = ratios(o.context);
  const states = onSpy(c, (d) => {
    const xs = main.map((r) => r.m.get(d)).filter((x): x is number => x !== undefined);
    if (!xs.length) return null;
    const hi = Math.max(...xs);
    return hi >= o.fire ? 'fired' : hi >= o.near ? 'near' : 'no';
  });
  const list = (rs: typeof main, d: string) => rs.filter((r) => r.m.has(d)).map((r) => `${r.sym} ${pct0(r.m.get(d)!)}`).join(', ');
  return {
    states,
    describe: (i) => {
      const d = c.dates[i];
      const extra = list(ctx, d);
      return `${list(main, d)} of average volume${extra ? `; ${extra}` : ''}`;
    },
  };
}

// ── 14. High-beta de-gross stops ──

function degross(c: Ctx): SignalOut {
  const o = c.cfg.degross;
  const j = joinPair(c.bars(SYM.SPHB), c.bars(SYM.SPLV));
  const r = j.x.map((x, k) => x / j.y[k]);
  const off = r.map((v, k) => (k >= o.highWindow - 1 ? v / maxIn(r, k - o.highWindow + 1, k) - 1 : NaN));
  const m = new Map<string, State>();
  const info = new Map<string, { r1: number; off: number }>();
  j.dates.forEach((d, k) => {
    if (k < Math.max(o.upDays, 1) || !Number.isFinite(off[k])) return;
    info.set(d, { r1: r[k] / r[k - 1] - 1, off: off[k] });
    // Consecutive up closes ending today, and whether the ratio was deep (≥ offHigh under its high) the session before they began.
    let ups = 0;
    for (let q = k; q > 0 && r[q] > r[q - 1]; q--) ups++;
    const deep = (back: number) => k - back >= 0 && off[k - back] <= o.offHigh;
    if (ups >= o.upDays && deep(o.upDays)) m.set(d, 'fired');
    else if (ups >= 1 && deep(1)) m.set(d, 'near');
    else if (off[k] <= o.offHigh) m.set(d, 'armed');
    else m.set(d, 'no');
  });
  return {
    states: onSpy(c, (d) => m.get(d) ?? null),
    describe: (i) => { const x = info.get(c.dates[i])!; return `SPHB/SPLV ${sPct(x.r1)} today, ${pct0(-x.off)} below its ${o.highWindow}-day high`; },
  };
}

// ── 15. Sentiment washed out (AAII; counted from the first session after the survey's reported date) ──

/** Index of the first SPY session strictly after `date`, or −1. */
function firstAfter(dates: string[], date: string): number {
  let lo = 0, hi = dates.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (dates[m] <= date) lo = m + 1; else hi = m; }
  return lo < dates.length ? lo : -1;
}

function sentiment(c: Ctx): SignalOut {
  const o = c.cfg.sentiment;
  const weeks = [...c.inp.aaii].sort((a, b) => a.date.localeCompare(b.date));
  const at = new Array<AaiiWeek | null>(c.dates.length).fill(null);
  const first = new Set<number>();
  weeks.forEach((w, k) => {
    const s = firstAfter(c.dates, w.date);
    if (s < 0) return;
    const e = k + 1 < weeks.length ? firstAfter(c.dates, weeks[k + 1].date) : c.dates.length;
    for (let i = s; i < (e < 0 ? c.dates.length : e); i++) at[i] = w;
    first.add(s);
  });
  const states = at.map((w, i) => {
    if (!w) return null;
    if (first.has(i) && w.bearish >= o.bearsFire) return 'fired';
    return w.bearish >= o.bearsNear ? 'near' : 'no';
  });
  return {
    states,
    describe: (i) => { const w = at[i]!; return `AAII bears ${(w.bearish * 100).toFixed(1)}%, bulls ${(w.bullish * 100).toFixed(1)}% (${mmdd(w.date)})`; },
    note: 'AAII only (NAAIM\'s public data stopped 2026-08-19). Logged weekly from AAII\'s results page, which shows the last 22 weeks, so the record grows from 2026-06.',
  };
}

// ── 16. Zweig breadth thrust ──

function zweig(c: Ctx): SignalOut {
  const o = c.cfg.zweig;
  const j = joinCounts(c.bars(SYM.ADV), c.bars(SYM.DECL));
  const x = j.x.map((a, k) => a / (a + j.y[k]));
  const e = emaSeeded(x, o.ema);
  const m = new Map<string, { s: State; e: number; left: number | null; since: number | null }>();
  let lastLow = -Infinity;
  j.dates.forEach((d, k) => {
    if (!Number.isFinite(e[k])) return;
    if (e[k] < o.low) lastLow = k;
    const inWindow = k - lastLow <= o.within;
    let s: State;
    if (e[k] > o.high && k > 0 && e[k - 1] <= o.high && inWindow) s = 'fired';
    else if (e[k] < o.low) s = 'armed';
    else if (inWindow && e[k] <= o.high) s = e[k] >= o.near ? 'near' : 'armed';
    else s = 'no';
    m.set(d, { s, e: e[k], left: inWindow && e[k] >= o.low ? o.within - (k - lastLow) : null, since: Number.isFinite(lastLow) ? k - lastLow : null });
  });
  return {
    states: onSpy(c, (d) => m.get(d)?.s ?? null),
    describe: (i) => {
      const r = m.get(c.dates[i])!;
      const v = `${o.ema}-day EMA ${r.e.toFixed(3)}`;
      if (r.s === 'fired') return `${v}, from under ${o.low} ${r.since} sessions earlier: a breadth thrust`;
      if (r.e < o.low) return `${v}, under ${o.low}: a thrust needs ${o.high} within ${o.within} sessions`;
      if (r.left !== null && r.left >= 0 && r.e <= o.high) return `${v}: ${r.left} session${r.left === 1 ? '' : 's'} left to reach ${o.high}`;
      return v;
    },
  };
}

// ── 18. Retest holds / 19. Follow-through day ──

/**
 * Per session, the index of the selloff low in force (−1 when none): the lowest
 * close of `lookback` sessions at least `drawdown` under their highest. It
 * lapses once it is `lookback` sessions old or SPY closes at a new
 * `lookback`-session high (the selloff is undone), so a calm market reads "no
 * selloff low" instead of naming one from months back.
 */
export function selloffLows(spy: DailyBar[], lookback: number, drawdown: number): number[] {
  const cl = spy.map((b) => b.close);
  const out = new Array<number>(spy.length).fill(-1);
  let ref = -1;
  for (let i = 0; i < spy.length; i++) {
    if (i >= lookback - 1) {
      const lo = minIn(cl, i - lookback + 1, i);
      const hi = maxIn(cl, i - lookback + 1, i);
      if (cl[i] === lo && cl[i] <= (1 - drawdown) * hi) ref = i;
      // A new high = over every other close in the window (a flat close tying it once the old peak rolls out isn't one).
      else if (ref >= 0 && (i - ref >= lookback || cl[i] > maxIn(cl, i - lookback + 1, i - 1))) ref = -1;
    }
    out[i] = ref;
  }
  return out;
}

function retest(c: Ctx, lows: number[]): SignalOut {
  const o = c.cfg.retest;
  const { lookback, drawdown } = c.cfg.lows;
  const s = c.spy;
  const lines: string[] = [];
  let doneFor = -1;
  let doneAt = -1;
  const states = s.map((b, i): State | null => {
    if (i < lookback - 1) return null;
    const L = lows[i];
    if (L < 0) { lines[i] = `no selloff low (SPY within ${pct0(drawdown)} of its ${lookback}-day closing high)`; return 'no'; }
    const low = s[L].close;
    const tag = `${dayTag(s[L].date, b.date)} low ${low.toFixed(2)}`;
    if (i === L) { lines[i] = `new closing low, ${low.toFixed(2)}`; return 'no'; }
    if (doneFor === L) { lines[i] = `retest held ${dayTag(s[doneAt].date, b.date)} above the ${tag}`; return 'no'; }
    const d = i - L;
    if (d > o.within) { lines[i] = `no retest within ${o.within} sessions of the ${tag}`; return 'no'; }
    let top = -Infinity;
    for (let j = L + 1; j < i; j++) top = Math.max(top, s[j].close);
    const bounced = top >= low * (1 + o.bounce);
    const tested = b.low <= low * (1 + o.zone) && b.close > low;
    if (bounced && tested && b.volume < s[L].volume) {
      doneFor = L; doneAt = i;
      lines[i] = `pulled back to ${b.low.toFixed(2)} and held the ${tag} on ${pct0(b.volume / s[L].volume)} of its volume`;
      return 'fired';
    }
    if (bounced && tested) { lines[i] = `testing the ${tag}, but on ${pct0(b.volume / s[L].volume)} of its volume`; return 'near'; }
    lines[i] = bounced
      ? `${tag}; bounced ${sPct(top / low - 1)}, waiting for a pullback (day ${d} of ${o.within})`
      : `${tag}; no ${pct0(o.bounce)} bounce yet (day ${d} of ${o.within})`;
    return 'armed';
  });
  return { states, describe: (i) => lines[i] };
}

function followThrough(c: Ctx, lows: number[]): SignalOut {
  const o = c.cfg.ftd;
  const { lookback, drawdown } = c.cfg.lows;
  const s = c.spy;
  const lines: string[] = [];
  let attemptFor = -1;
  let start = -1;
  let doneFor = -1;
  let doneAt = -1;
  const states = s.map((b, i): State | null => {
    if (i < lookback - 1) return null;
    const L = lows[i];
    if (L < 0) { lines[i] = `no selloff low (SPY within ${pct0(drawdown)} of its ${lookback}-day closing high)`; return 'no'; }
    const tag = `${dayTag(s[L].date, b.date)} low ${s[L].close.toFixed(2)}`;
    if (attemptFor !== L) { attemptFor = L; start = -1; }
    if (i === L) { lines[i] = `no rally attempt yet (new closing low, ${s[L].close.toFixed(2)})`; return 'no'; }
    if (doneFor === L) { lines[i] = `follow-through day ${dayTag(s[doneAt].date, b.date)} off the ${tag}`; return 'no'; }
    if (start < 0 && b.close > s[i - 1].close) start = i;
    if (start < 0) { lines[i] = `no rally attempt yet (${tag})`; return 'no'; }
    const day = i - start + 1;
    if (day > o.maxDay) { lines[i] = `rally attempt off the ${tag} ran ${o.maxDay} sessions without a follow-through day`; return 'no'; }
    const up = b.close / s[i - 1].close - 1;
    const more = b.volume > s[i - 1].volume;
    if (day >= o.minDay && up >= o.gain && more) {
      doneFor = L; doneAt = i;
      lines[i] = `day ${day} of the rally attempt: SPY ${sPct(up)} on more volume`;
      return 'fired';
    }
    if (day >= o.minDay && up >= o.gain) { lines[i] = `day ${day} of the rally attempt: SPY ${sPct(up)}, but on less volume`; return 'near'; }
    lines[i] = `day ${day} of a rally attempt off the ${tag}`;
    return 'armed';
  });
  return { states, describe: (i) => lines[i] };
}

// ── 20. Vol normalizes ──

function volNormal(c: Ctx): SignalOut {
  const o = c.cfg.volNormal;
  const ratio = new Map(ratioSeries(c.bars(SYM.VIX), c.bars(SYM.VIX3M)).map((p) => [p.date, p.value]));
  const rv = realizedVol(c.spy.map((b) => b.close), o.rvWindow);
  const vix = new Map(c.bars(SYM.VIX).map((b) => [b.date, b.close]));
  const rs = c.dates.map((d) => ratio.get(d) ?? NaN);
  const ok = c.dates.map((_, i) => ({ r: rs[i] < o.ratio, v: rv[i] < o.rv }));
  const states = c.dates.map((_, i): State | null => {
    if (!Number.isFinite(rs[i]) || !Number.isFinite(rv[i]) || i < o.stressLookback) return null;
    // "The first close both hold" needs the session before: without it, no reading rather than a made-up crossing.
    if (!Number.isFinite(rs[i - 1]) || !Number.isFinite(rv[i - 1])) return null;
    let stress = false;
    for (let j = i - o.stressLookback; j < i; j++) if (rs[j] >= o.stressRatio || rv[j] >= o.stressRv) stress = true;
    if (!stress) return 'no';
    const both = ok[i].r && ok[i].v;
    if (both && !(ok[i - 1].r && ok[i - 1].v)) return 'fired';
    if (both) return 'no';
    return ok[i].r || ok[i].v ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => `VIX ${(vix.get(c.dates[i]) ?? NaN).toFixed(1)}, VIX/VIX3M ${rs[i].toFixed(2)}; SPY ${o.rvWindow}-day realized vol ${pct0(rv[i])}`,
  };
}

// ── 21. Credit tightens (HY OAS; the record on HYG/IEF, matched on the overlap) ──

export interface ProxyFit {
  threshold: number;
  /** Share of the OAS-hit days the proxy flags too (with matched counts, also the share of proxy days that are OAS days). */
  catches: number;
  /** What `catches` would be by chance: the OAS rule's hit rate. */
  chanceCatch: number;
  /** Share of all overlap days the two agree on, and that share by chance, p² + (1 − p)². */
  agreement: number;
  chanceAgreement: number;
  hits: number;
  days: number;
}

/**
 * The HYG/IEF rise off its 20-session low that fires as often as "OAS ≥ 25 bp
 * under its 20-observation high" did on the days both exist (quantile match),
 * and how well the two then line up. Agreement over all days is mostly days
 * neither fires, so the catch rate (OAS days the proxy also flags) is the
 * number to read, beside its chance level. Null when the overlap never fires.
 */
export function calibrateProxy(oasHit: (boolean | null)[], rise: number[]): ProxyFit | null {
  const idx = oasHit.map((h, i) => (h !== null && Number.isFinite(rise[i]) ? i : -1)).filter((i) => i >= 0);
  const hits = idx.filter((i) => oasHit[i]).length;
  if (!idx.length || !hits) return null;
  const sorted = idx.map((i) => rise[i]).sort((a, b) => b - a);
  const threshold = sorted[hits - 1];
  const agree = idx.filter((i) => (rise[i] >= threshold) === oasHit[i]).length;
  const both = idx.filter((i) => oasHit[i] && rise[i] >= threshold).length;
  const p = hits / idx.length;
  return { threshold, catches: both / hits, chanceCatch: p, agreement: agree / idx.length, chanceAgreement: p * p + (1 - p) * (1 - p), hits, days: idx.length };
}

function credit(c: Ctx): SignalOut {
  const o = c.cfg.credit;
  const oas = [...c.inp.oas].sort((a, b) => a.date.localeCompare(b.date));
  // Each observation counts from the first session after its date (FRED publishes the next day).
  const obsAt = new Array<number>(c.dates.length).fill(-1);
  oas.forEach((p, k) => {
    const s = firstAfter(c.dates, p.date);
    if (s < 0) return;
    for (let i = s; i < c.dates.length; i++) obsAt[i] = k;
  });
  const hy = c.bars(SYM.HYG);
  const hyc = hy.map((b) => b.close);
  const hi = indexOf(hy);
  const sc = c.spy.map((b) => b.close);
  const rel = c.dates.map((d, i) => {
    const k = hi.get(d);
    if (k === undefined || k < o.relDays || i < o.relDays) return null;
    return { h: roc(hyc, k, o.relDays), s: roc(sc, i, o.relDays) };
  });
  const oasV = oas.map((p) => p.value);
  const oasA = c.dates.map((_, i) => {
    const k = obsAt[i];
    if (k < o.highWindow - 1) return null;
    const top = maxIn(oasV, k - o.highWindow + 1, k);
    return { v: oas[k].value, top, hit: oas[k].value <= top - o.offHighBp / 100, date: oas[k].date };
  });
  const states = c.dates.map((_, i): State | null => {
    const a = oasA[i];
    const r = rel[i];
    if (!a || !r) return null;
    const b = r.h > r.s;
    if (a.hit && b) return 'fired';
    // Near hangs on the credit leg: OAS far enough off its high without HYG beating SPY, or HYG beating SPY with
    // OAS within nearBp of the threshold. HYG alone beats SPY in most down weeks, so it isn't near by itself.
    const closeToHit = a.top - a.v >= (o.offHighBp - o.nearBp) / 100;
    return a.hit || (b && closeToHit) ? 'near' : 'no';
  });

  // Record on HYG/IEF: its rise off a 20-session low, threshold matched on the overlap with OAS.
  const ief = new Map(c.bars(SYM.IEF).map((b) => [b.date, b.close]));
  const ratio = c.dates.map((d) => { const h = hi.get(d); const f = ief.get(d); return h !== undefined && f ? hyc[h] / f : NaN; });
  const rise = ratio.map((v, i) => {
    if (!Number.isFinite(v) || i < o.highWindow - 1) return NaN;
    let lo = Infinity;
    for (let j = i - o.highWindow + 1; j <= i; j++) { if (!Number.isFinite(ratio[j])) return NaN; lo = Math.min(lo, ratio[j]); }
    return v / lo - 1;
  });
  const cal = calibrateProxy(oasA.map((a) => (a ? a.hit : null)), rise);
  let record: SignalOut['record'] = null;
  if (cal) {
    const flags = c.dates.map((_, i) => Number.isFinite(rise[i]) && rise[i] >= cal.threshold && !!rel[i] && rel[i]!.h > rel[i]!.s);
    const from = rise.findIndex((v, i) => Number.isFinite(v) && rel[i] !== null);
    const first = oasA.findIndex((a) => a !== null);
    record = {
      flags, from: Math.max(0, from),
      note: `HY OAS on FRED starts ${oas[0]?.date ?? '?'}, so the record runs on HYG/IEF ≥ ${sPct(cal.threshold, 2)} off its ${o.highWindow}-day low `
        + `plus HYG beating SPY over ${o.relDays} sessions. That threshold fires as often as OAS ${o.offHighBp} bp off its high did on ${first >= 0 ? c.dates[first] : '?'} – ${c.dates.at(-1)} `
        + `(fitted on that later span) and catches ${pct0(cal.catches)} of its ${cal.hits} days (${pct0(cal.chanceCatch)} by chance; agreement on all ${cal.days} days ${pct0(cal.agreement)} vs ${pct0(cal.chanceAgreement)} by chance).`,
    };
  }
  return {
    states,
    describe: (i) => {
      const a = oasA[i]!;
      const r = rel[i]!;
      const bp = Math.round((a.top - a.v) * 100);
      return `HY OAS ${a.v.toFixed(2)}% (${mmdd(a.date)}), ${bp} bp under its ${o.highWindow}-day high ${a.top.toFixed(2)}%; HYG ${sPct(r.h)} vs SPY ${sPct(r.s)} over ${o.relDays} days`;
    },
    record,
    note: cal ? undefined : `HY OAS on FRED starts ${oas[0]?.date ?? '—'} (ICE allows FRED three years), too short to match the HYG/IEF proxy yet; the record runs on OAS alone.`,
  };
}

// ── 22. Leadership returns ──

function leadership(c: Ctx): SignalOut {
  const o = c.cfg.leadership;
  const m = new Map(c.inp.breadth.filter((b) => b.above200 !== null).map((b) => [b.date, b]));
  let seen = false;
  const states = c.dates.map((d): State | null => {
    const b = m.get(d);
    if (!b) return null;
    const v = b.above200!;
    if (v < o.below) seen = true;
    if (v >= o.above) {
      if (seen) { seen = false; return 'fired'; }
      return 'no';
    }
    if (!seen) return 'no';
    return v >= o.near ? 'near' : 'armed';
  });
  return {
    states,
    describe: (i) => { const b = m.get(c.dates[i])!; return `${pct0(b.above200!)} of tracked stocks above their 200-day (${b.n200.toLocaleString('en-US')} names)`; },
    note: `No NYSE "% above the 200-day" on TradeStation: the tracked universe (today's ~2,000 stocks, survivor-biased), from ${[...m.keys()][0] ?? 'its first 200-day reading'}.`,
  };
}

// ── The checklist ──

export interface SignalMeta {
  id: string;
  /** The screenshot's number; 6b is the second VVIX definition the owner kept. */
  num: string;
  horizon: Horizon;
  label: string;
  source: string;
  /** TradeStation symbols the row reads (a provisional quote on any of them makes the row provisional). */
  inputs(cfg: BottomWatchConfig): string[];
}

export const SIGNALS: SignalMeta[] = [
  { id: 'blowout', num: '1', horizon: 'short', label: 'Blowout volume + reversal', source: 'SPY', inputs: () => [SYM.SPY] },
  { id: 'sectorWashouts', num: '2', horizon: 'short', label: 'Sector washouts', source: '22 ETFs (config)', inputs: (c) => c.sectors.symbols },
  { id: 'down90', num: '3', horizon: 'short', label: '90% down day', source: 'NYSE up/down volume', inputs: () => [SYM.UVOL, SYM.DVOL] },
  { id: 'breadthWashout', num: '4', horizon: 'short', label: 'Breadth washout', source: 'NYSE advances/declines', inputs: () => [SYM.ADV, SYM.DECL] },
  { id: 'vixCurve', num: '5', horizon: 'short', label: 'VIX curve rolls over', source: 'VIX, VIX3M', inputs: () => [SYM.VIX, SYM.VIX3M] },
  { id: 'vvixHigh', num: '6', horizon: 'short', label: 'VVIX new 20-day high', source: 'VVIX', inputs: () => [SYM.VVIX] },
  { id: 'vvixRollover', num: '6b', horizon: 'short', label: 'VVIX rolls over', source: 'VVIX (vol tab detector)', inputs: () => [SYM.VVIX] },
  { id: 'corrFlip', num: '7', horizon: 'short', label: 'Implied correlation flips', source: 'COR1M, COR3M', inputs: () => [SYM.COR1M, SYM.COR3M] },
  { id: 'sectorCorr', num: '8', horizon: 'short', label: 'Everything sold together', source: '9 sector SPDRs', inputs: (c) => c.sectorCorr.symbols },
  { id: 'carry', num: '9', horizon: 'short', label: 'Carry stops unwinding', source: 'AUDJPY, USDMXN', inputs: () => [SYM.AUDJPY, SYM.USDMXN] },
  { id: 'yen', num: '10', horizon: 'short', label: 'Yen spike (carry climax)', source: 'USDJPY', inputs: () => [SYM.USDJPY] },
  { id: 'gold', num: '11', horizon: 'short', label: 'Gold stops being sold', source: 'GLD, SPY', inputs: () => [SYM.GLD, SYM.SPY] },
  { id: 'gapDown', num: '12', horizon: 'short', label: 'Gap-down gets bought', source: 'SPY', inputs: () => [SYM.SPY] },
  { id: 'inverse', num: '13', horizon: 'short', label: 'Inverse-ETF volume spike', source: 'SH, SPDN, SQQQ', inputs: (c) => [...c.inverse.symbols, ...c.inverse.context] },
  { id: 'degross', num: '14', horizon: 'short', label: 'High-beta de-gross stops', source: 'SPHB/SPLV', inputs: () => [SYM.SPHB, SYM.SPLV] },
  { id: 'sentiment', num: '15', horizon: 'short', label: 'Sentiment washed out', source: 'AAII (weekly)', inputs: () => [] },
  { id: 'zweig', num: '16', horizon: 'long', label: 'Zweig breadth thrust', source: 'NYSE advances/declines', inputs: () => [SYM.ADV, SYM.DECL] },
  { id: 'up90', num: '17', horizon: 'long', label: '90% up day', source: 'NYSE up/down volume', inputs: () => [SYM.UVOL, SYM.DVOL] },
  { id: 'retest', num: '18', horizon: 'long', label: 'Retest holds', source: 'SPY', inputs: () => [SYM.SPY] },
  { id: 'ftd', num: '19', horizon: 'long', label: 'Follow-through day', source: 'SPY', inputs: () => [SYM.SPY] },
  { id: 'volNormal', num: '20', horizon: 'long', label: 'Vol normalizes', source: 'VIX, VIX3M, SPY', inputs: () => [SYM.VIX, SYM.VIX3M, SYM.SPY] },
  { id: 'credit', num: '21', horizon: 'long', label: 'Credit tightens', source: 'FRED HY OAS, HYG', inputs: () => [SYM.HYG, SYM.SPY] },
  { id: 'leadership', num: '22', horizon: 'long', label: 'Leadership returns', source: 'tracked universe', inputs: () => [] },
];

/** Every TradeStation symbol the checklist reads. */
export function allSymbols(cfg: BottomWatchConfig): string[] {
  const s = new Set<string>([SYM.IEF]);
  for (const m of SIGNALS) for (const x of m.inputs(cfg)) s.add(x);
  return [...s];
}

export function computeSignals(inp: Inputs, cfg: BottomWatchConfig): { dates: string[]; out: Record<string, SignalOut> } {
  const c: Ctx = {
    cfg, dates: inp.spy.map((b) => b.date), spy: inp.spy, inp,
    bars: (sym) => (sym === SYM.SPY ? inp.spy : inp.bars[sym] ?? []),
  };
  const up = upVolumeShare(c);
  const lows = selloffLows(inp.spy, cfg.lows.lookback, cfg.lows.drawdown);
  const out: Record<string, SignalOut> = {
    blowout: blowout(c),
    sectorWashouts: sectorWashouts(c),
    down90: down90(c, up),
    breadthWashout: breadthWashout(c),
    vixCurve: vixCurve(c),
    vvixHigh: vvixHigh(c),
    vvixRollover: vvixRollover(c),
    corrFlip: corrFlip(c),
    sectorCorr: sectorCorr(c),
    carry: carry(c),
    yen: yen(c),
    gold: gold(c),
    gapDown: gapDown(c),
    inverse: inverse(c),
    degross: degross(c),
    sentiment: sentiment(c),
    zweig: zweig(c),
    up90: up90(c, up),
    retest: retest(c, lows),
    ftd: followThrough(c, lows),
    volNormal: volNormal(c),
    credit: credit(c),
    leadership: leadership(c),
  };
  return { dates: c.dates, out };
}

// ── Status ──

export interface Status {
  kind: State | 'na';
  /** For fired: the session it fired. */
  date: string | null;
}

/**
 * The row's status: FIRED with its date if it fired in the last `window`
 * sessions of the calendar, else the latest state. `index` is the session the
 * "at the close" line describes (the latest with a reading, earlier when an
 * input lags).
 */
export function statusOf(states: (State | null)[], dates: string[], window: number): { status: Status; index: number } {
  let index = -1;
  for (let i = states.length - 1; i >= 0; i--) if (states[i] !== null) { index = i; break; }
  if (index < 0) return { status: { kind: 'na', date: null }, index };
  for (let j = states.length - 1; j >= Math.max(0, states.length - window); j--) {
    if (states[j] === 'fired') return { status: { kind: 'fired', date: dates[j] }, index };
  }
  return { status: { kind: states[index] as State, date: null }, index };
}

// ── Record ──

export interface HStats { n: number; median: number; up: number; dip: number }
export interface HorizonRecord { h: number; ep: HStats; base: HStats }
export type Verdict = 'none' | 'too-few' | 'no-better' | 'better' | 'worse';
export interface SignalRecord {
  from: string;
  to: string;
  episodes: number;
  /** Episodes too recent for the longest horizon. */
  pending: number;
  /**
   * Completed episodes whose longest-horizon windows don't overlap (each more
   * than that many sessions after the last one counted): the n the verdict's
   * z and its minimum use, since overlapping windows share their returns.
   */
  independent: number;
  horizons: HorizonRecord[];
  verdict: Verdict;
  z: number | null;
  text: string;
  recent: { date: string; r: (number | null)[]; dip: number | null }[];
  note: string | null;
}

/** SPY's close h sessions on and lowest low within them, per session (NaN where h sessions aren't in yet). */
export interface Forward { h: number; ret: number[]; dip: number[] }

export function forwardOf(spy: DailyBar[], h: number): Forward {
  const n = spy.length;
  const ret = new Array<number>(n).fill(NaN);
  const dip = new Array<number>(n).fill(NaN);
  for (let i = 0; i + h < n; i++) {
    const c0 = spy[i].close;
    let lo = Infinity;
    for (let j = i + 1; j <= i + h; j++) lo = Math.min(lo, spy[j].low);
    ret[i] = spy[i + h].close / c0 - 1;
    dip[i] = lo / c0 - 1;
  }
  return { h, ret, dip };
}

function stats(idx: number[], f: Forward): HStats {
  const r = idx.map((i) => f.ret[i]).filter(Number.isFinite);
  const d = idx.map((i) => f.dip[i]).filter(Number.isFinite);
  return { n: r.length, median: r.length ? median(r) : NaN, up: r.length ? r.filter((x) => x > 0).length / r.length : NaN, dip: d.length ? median(d) : NaN };
}

/** Binomial z of k ups in n against a baseline share p. */
export function upZ(k: number, n: number, p: number): number {
  return n > 0 && p > 0 && p < 1 ? (k - n * p) / Math.sqrt(n * p * (1 - p)) : NaN;
}

export function recordOf(flags: boolean[], from: number, dates: string[], fwd: Forward[], cfg: BottomWatchConfig, note: string | null = null): SignalRecord | null {
  const n = dates.length;
  if (from < 0 || from >= n) return null;
  const starts = episodeStarts(flags, cfg.episodeGap, from);
  const longest = fwd[fwd.length - 1];
  const horizons = fwd.map((f) => {
    const base: number[] = [];
    for (let i = from; i + f.h < n; i++) base.push(i);
    return { h: f.h, ep: stats(starts.filter((i) => i + f.h < n), f), base: stats(base, f) };
  });
  const last = horizons[horizons.length - 1];
  const done = starts.filter((i) => i + longest.h < n);
  // Episodes only need episodeGap quiet sessions between them, so neighbours' longest windows can overlap and
  // share returns; the test counts a thinned set whose windows don't (the table's medians still use every episode).
  const indep: number[] = [];
  for (const i of done) if (!indep.length || i - indep[indep.length - 1] > longest.h) indep.push(i);
  const k = indep.filter((i) => longest.ret[i] > 0).length;
  const z = indep.length ? upZ(k, indep.length, last.base.up) : null;
  const thinned = indep.length < done.length ? ` of ${done.length}` : '';
  let verdict: Verdict;
  let text: string;
  if (!starts.length) { verdict = 'none'; text = `never fired since ${dates[from].slice(0, 4)}`; }
  else if (indep.length < cfg.minEpisodes) {
    verdict = 'too-few';
    text = `too few to judge (${indep.length}${thinned} episode${done.length === 1 ? '' : 's'}${thinned ? ' with separate windows' : ''})`;
  }
  else if (z !== null && z >= cfg.edgeZ && last.ep.median > last.base.median) { verdict = 'better'; text = `better than any day (z ${z.toFixed(1)})`; }
  else if (z !== null && z <= -cfg.edgeZ && last.ep.median < last.base.median) { verdict = 'worse'; text = `worse than any day (z ${z.toFixed(1)})`; }
  else { verdict = 'no-better'; text = `no better than any day${z !== null && Number.isFinite(z) ? ` (z ${z.toFixed(1)})` : ''}`; }
  return {
    from: dates[from],
    to: dates[Math.max(from, n - 1 - longest.h)],
    episodes: starts.length,
    pending: starts.length - done.length,
    independent: indep.length,
    horizons,
    verdict, z: z !== null && Number.isFinite(z) ? z : null, text,
    recent: starts.slice(-8).reverse().map((i) => ({
      date: dates[i],
      r: fwd.map((f) => (Number.isFinite(f.ret[i]) ? f.ret[i] : null)),
      dip: Number.isFinite(longest.dip[i]) ? longest.dip[i] : null,
    })),
    note,
  };
}

/** The record for one signal: its own flags, or the override it carries (the credit proxy). */
export function signalRecord(o: SignalOut, dates: string[], fwd: Forward[], cfg: BottomWatchConfig): SignalRecord | null {
  if (o.record) return recordOf(o.record.flags, o.record.from, dates, fwd, cfg, o.record.note);
  const from = o.states.findIndex((s) => s !== null);
  return recordOf(o.states.map((s) => s === 'fired'), from, dates, fwd, cfg, o.note ?? null);
}
