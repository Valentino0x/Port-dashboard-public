/**
 * Futures context for the JACK Futures panel: trend state over 1, 3 and 12
 * months, and CFTC positioning (cot.ts). Context, not a signal — no tested
 * edge for the trader; the 11-12 strategy survey kept futures trend as the
 * one sleeve that survived, and published tests give COT little forecasting
 * power. Nothing here alerts.
 *
 * The bars are TradeStation's continuous series (@GC, @NQ …) as stored in
 * idea_bars by futures.ts. They are additively back-adjusted: at each roll
 * every older bar is shifted by the gap between the old and new contract
 * (/ES on 2023-09-12 reads 5,227 against ≈ 4,510 traded). So:
 *   - a CHANGE over a window (C_t − C_{t−N}) is what a held, rolled contract
 *     made — the roll gaps are spliced out;
 *   - a RATIO on an old level isn't: the denominator is a shifted price that
 *     never traded, and an adjusted series can even go negative.
 * The signal is therefore vol-scaled in points: s_N = (C_t − C_{t−N}) /
 * (ATR14_t × √N); its sign is the trend, and (C_t − C_{t−N}) / ATR14 is how
 * many ATRs price must move for the N-session change to change sign
 * (ignoring the window rolling forward — nextFlipLevel gives that: the close
 * N−1 sessions back is what tomorrow's close is compared with).
 *
 * That holds only while the stored bars are all in one frame. A change can't
 * absorb a step left INSIDE the stored series — bars kept from before a roll
 * that TradeStation has since re-shifted — which would add about one roll gap
 * (≈ 0.25–0.35 ATR on GC, ES, NQ) to every window spanning it and could flip
 * a leg on its own. futures.ts therefore (refreshOne, since 2026-11-20;
 * before, a refresh rewrote only the last 15 bars) reloads the whole series
 * when a refresh finds the oldest overlapping stored close changed, fetches
 * the whole series on each root's first refresh in a process (healing a step
 * the tail check can't see, e.g. one an older build left), and after a longer
 * absence fetches enough bars to leave no hole.
 */
import type { DailyBar } from '../ideas/types';
import { tsMarketSymbol } from '../config/constants';
import { atr } from './indicators';
import { FUTURES, type FuturesGroup } from './futures';
import { completedBars } from './series';
import { cotForRoot, cotStatus, type CotStatus, type CotView } from './cot';

export const TREND_WINDOWS = [
  { n: 21, label: '1M' },
  { n: 63, label: '3M' },
  { n: 252, label: '12M' },
] as const;

export const CONTEXT_NOTE = "context: no tested edge (COT forecasting power is weak in published tests; trend is the survey's surviving sleeve)";

export interface TrendLeg {
  n: number;
  label: string;
  /** The close N sessions back (in the series' adjusted frame) and its date. */
  from: number;
  fromDate: string;
  /** C_t − C_{t−N}, in points. */
  change: number;
  /** change / (ATR14 × √N). */
  s: number;
  sign: -1 | 0 | 1;
  /** change / ATR14: ATRs price must move for the change to change sign (window held fixed). */
  flipAtr: number;
  /** The close N−1 sessions back: tomorrow's close beyond it flips the leg once the window rolls on. */
  nextFlipLevel: number;
  /** Estimated contract rolls inside the window. */
  rolls: number;
}

export interface TrendReading {
  date: string;
  close: number;
  atr: number;
  legs: TrendLeg[];
  /** Mean of the three signs (−1…+1); null unless all three windows have bars. */
  score: number | null;
  /** Sum of the three signs (−3…+3). */
  sum: number | null;
  /** The leg closest to flipping. */
  nearest: { label: string; flipAtr: number } | null;
}

const signOf = (x: number): -1 | 0 | 1 => (x > 0 ? 1 : x < 0 ? -1 : 0);

/** Trend legs from settled daily bars (oldest first); rollDates = estimated roll dates, for the per-window count. */
export function trendReading(bars: DailyBar[], rollDates: string[] = []): TrendReading | null {
  const n = bars.length;
  if (n < 15) return null;
  const a = atr(bars, 14)[n - 1];
  if (!Number.isFinite(a) || a <= 0) return null;
  const t = n - 1;
  const close = bars[t].close;
  const legs: TrendLeg[] = [];
  for (const w of TREND_WINDOWS) {
    if (t - w.n < 0) continue;
    const from = bars[t - w.n];
    const change = close - from.close;
    legs.push({
      n: w.n,
      label: w.label,
      from: from.close,
      fromDate: from.date,
      change,
      s: change / (a * Math.sqrt(w.n)),
      sign: signOf(change),
      flipAtr: change / a,
      nextFlipLevel: bars[t - w.n + 1].close,
      rolls: rollDates.filter((d) => d > from.date && d <= bars[t].date).length,
    });
  }
  const full = legs.length === TREND_WINDOWS.length;
  const sum = full ? legs.reduce((s, l) => s + l.sign, 0) : null;
  const near = legs.reduce<TrendLeg | null>((m, l) => (!m || Math.abs(l.flipAtr) < Math.abs(m.flipAtr) ? l : m), null);
  return {
    date: bars[t].date,
    close,
    atr: a,
    legs,
    score: sum === null ? null : sum / TREND_WINDOWS.length,
    sum,
    nearest: near ? { label: near.label, flipAtr: near.flipAtr } : null,
  };
}

// ── Rolls (estimated) ────────────────────────────────────────────────────────

interface RollRule {
  /** Contract months the continuous series steps through. */
  months: number[];
  /** Approximate roll day: in the contract month (cash-settled index, FX) or the month before (physical delivery: before first notice). */
  day: number;
  monthBefore: boolean;
  why: string;
}

const QUARTERLY = [3, 6, 9, 12];
const INDEX: RollRule = { months: QUARTERLY, day: 12, monthBefore: false, why: 'quarterly, about 8 days before the 3rd-Friday expiry' };
const FX: RollRule = { months: QUARTERLY, day: 9, monthBefore: false, why: 'quarterly, the week before the IMM expiry' };
const RATES: RollRule = { months: QUARTERLY, day: 25, monthBefore: true, why: 'quarterly, before first notice at the end of the month before' };
const METALS_GC: RollRule = { months: [2, 4, 6, 8, 10, 12], day: 25, monthBefore: true, why: 'G J M Q V Z, before first notice' };
const METALS_5: RollRule = { months: [3, 5, 7, 9, 12], day: 25, monthBefore: true, why: 'H K N U Z, before first notice' };
const SOY: RollRule = { months: [1, 3, 5, 7, 8, 9, 11], day: 25, monthBefore: true, why: 'F H K N Q U X, before first notice' };

const ROLL_RULES: Record<string, RollRule> = {
  '/ES': INDEX, '/MES': INDEX, '/NQ': INDEX, '/MNQ': INDEX, '/RTY': INDEX,
  '/6J': FX, '/6E': FX,
  '/ZN': RATES, '/ZB': RATES,
  '/GC': METALS_GC, '/MGC': METALS_GC,
  '/SI': METALS_5, '/SIL': METALS_5, '/HG': METALS_5,
  '/ZC': METALS_5, '/ZW': METALS_5, '/ZS': SOY,
};

/** Estimated roll dates in (from, to] for a root, from its contract cycle; [] when unknown. */
export function estimatedRolls(root: string, from: string, to: string): string[] {
  const rule = ROLL_RULES[root.toUpperCase()];
  if (!rule) return [];
  const out: string[] = [];
  const y0 = Number(from.slice(0, 4));
  const y1 = Number(to.slice(0, 4)) + 1;
  for (let y = y0; y <= y1; y++) {
    for (const m of rule.months) {
      let yy = y;
      let mm = m;
      if (rule.monthBefore) { mm -= 1; if (mm === 0) { mm = 12; yy -= 1; } }
      const d = `${yy}-${String(mm).padStart(2, '0')}-${String(rule.day).padStart(2, '0')}`;
      if (d > from && d <= to) out.push(d);
    }
  }
  return out.sort();
}

export interface RollInfo {
  perYear: number;
  cycle: string;
  /** Latest estimated roll on or before the last bar. */
  latest: string | null;
  note: string;
}

export function rollInfo(root: string, lastDate: string | null): RollInfo | null {
  const rule = ROLL_RULES[root.toUpperCase()];
  if (!rule) return null;
  const latest = lastDate ? estimatedRolls(root, `${Number(lastDate.slice(0, 4)) - 1}${lastDate.slice(4)}`, lastDate).pop() ?? null : null;
  const ts = tsMarketSymbol(root);
  return {
    perYear: rule.months.length,
    cycle: rule.why,
    latest,
    note: `${ts} is a continuous contract, additively back-adjusted: at each roll (≈ ${rule.months.length} a year: ${rule.why}) every older bar is shifted by the gap between contracts, so a change over a window is what a held, rolled contract made, and levels before the latest roll${latest ? ` (≈ ${latest})` : ''} never traded. The trend uses changes in ATRs, never % of a shifted level. When a roll re-shifts the series JACK reloads all of it, and it fetches the whole series once each time the backend starts, so the stored bars stay in one frame (a refresh that rewrote only the newest bars would leave a step of one roll gap). Roll dates here are estimates.`,
  };
}

// ── The panel's view ─────────────────────────────────────────────────────────

export interface FuturesContextRow {
  symbol: string;
  name: string;
  group: FuturesGroup;
  trend: TrendReading | null;
  roll: RollInfo | null;
  cot: CotView | null;
}

export interface FuturesContextView {
  asOf: string;
  note: string;
  rows: FuturesContextRow[];
  cot: CotStatus;
}

/** Trend from the stored settled bars and COT from cot_weekly, for every listed future (no broker calls). */
export function futuresContext(now = new Date()): FuturesContextView {
  const rows: FuturesContextRow[] = [];
  for (const spec of FUTURES) {
    const bars = completedBars(spec.symbol);
    const last = bars.length ? bars[bars.length - 1].date : null;
    const rolls = bars.length ? estimatedRolls(spec.symbol, bars[0].date, bars[bars.length - 1].date) : [];
    let cot: CotView | null = null;
    try { cot = cotForRoot(spec.symbol, now); } catch (err) { console.warn(`[futures-context] COT for ${spec.symbol}:`, String(err)); }
    rows.push({
      symbol: spec.symbol,
      name: spec.name,
      group: spec.group,
      trend: bars.length > TREND_WINDOWS[0].n ? trendReading(bars, rolls) : null,
      roll: rollInfo(spec.symbol, last),
      cot,
    });
  }
  return { asOf: now.toISOString(), note: CONTEXT_NOTE, rows, cot: cotStatus(now) };
}
