/**
 * The study's controls, pre-registered in SPEC.study.controls (spec.ts), both
 * simulated with the strategy's own simulate() and the primary's mechanics:
 *
 *  C1  the same detector with minStreak 1: its fills whose streak is 1–5 (no
 *      6-bar run), the same side, eligible, the HTF 3-bar gate, ordinal 1 under
 *      that detector. It isolates what the 6-bar streak adds. run.ts collects
 *      them beside the primary (c1Trades).
 *
 *  C2  matched random entries for every family trade (ordinal 1, eligible):
 *      bars t of other symbols in the same pool and the same session cell
 *      (c2CellKey: pool, timeframe, side, session or period, the intraday hour
 *      bucket), in match tiers by the daily ATR14% decile at the decision
 *      session (1 the same decile, 2 an adjacent one, 3 any: tierOf; the
 *      matched control is the best tier's first draw), the close at t−1 on the
 *      trade side of E(t−1) with the EMA moving the trade's way, a limit at the
 *      primary's distance from C(t−1) in ATR14(t−1) units. Sampling is
 *      order-free: every (primary, candidate) pair gets a seeded 53-bit
 *      priority (c2Priority) and each primary keeps the c2Draws lowest
 *      priorities among candidates whose limit FILLED (C2Need.offer
 *      simulates only a candidate whose priority could still enter). The
 *      result is a uniform draw among filled candidates that doesn't depend
 *      on the order symbols are read or on a resume; the lowest is the matched
 *      control. The brief's "two-pass reservoir": pass 1 records each family
 *      trade's cell, pass 2 streams every symbol again and offers its bars.
 */
import { detect } from '../../strategies/ten-ema/detector';
import { simulate, type Instrument, type SimResult } from '../../strategies/ten-ema/simulate';
import { SPEC, type Timeframe } from '../../strategies/ten-ema/spec';
import type { Side, TenEmaBar, TenEmaEvent } from '../../strategies/ten-ema/types';

// ── Hashing ──

/** FNV-1a, 32 bits. */
export function fnv1a32(s: string, basis = 0x811c9dc5): number {
  let h = basis >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** murmur3's finalizer. */
export function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export type Hash2 = readonly [number, number];

/** Two independent 32-bit hashes of a string. */
export const hash2 = (s: string): Hash2 => [fnv1a32(s), fnv1a32(s, 0x9e3779b9)];

/** The primary's half of the priority: its key with the seed. */
export const primaryHash = (key: string, seed: string = SPEC.study.controls.c2Seed): Hash2 => hash2(`${seed}\u0000${key}`);

/** A candidate's half: its symbol and its bar time. */
export const candidateHash = (symbol: string, time: string): Hash2 => hash2(`${symbol}\u0000${time}`);

/** A uniform number in [0, 1), 53 bits, from both halves (c2Priority). */
export function c2Priority(p: Hash2, c: Hash2): number {
  const h1 = fmix32((p[0] ^ Math.imul(c[1], 0x85ebca6b)) >>> 0);
  const h2 = fmix32((p[1] ^ Math.imul(c[0], 0xc2b2ae35) ^ 0x27d4eb2f) >>> 0);
  return (h1 * 2 ** 21 + (h2 >>> 11)) / 2 ** 53;
}

// ── Cells ──

/** The bar's time as stored (intraday: the ISO instant of its start). */
export const barTimeStr = (b: TenEmaBar): string => (typeof b.time === 'number' ? new Date(b.time).toISOString() : String(b.time));

/** The session part of a C2 cell: D the date, W/M/Q the period id, intraday the session and the hour bucket of the bar start. */
export function sessionKeyOf(b: TenEmaBar, intraday: boolean): string {
  if (!intraday) return String(b.time);
  const bucket = Math.floor((b.slot ?? 0) / SPEC.study.controls.timeBucketMinutes);
  return `${b.session}|h${bucket}`;
}

/** The C2 session cell: pool, timeframe, side and session (or the session and hour bucket intraday). The tiers compare deciles inside it. */
export const c2CellKey = (pool: string, tf: Timeframe, side: Side, sessionKey: string): string => `${pool}|${tf}|${side}|${sessionKey}`;

/** The trend condition a candidate must meet at bar t (reads bars t−1 and t−2 only). */
export function c2TrendOk(bars: TenEmaBar[], ema: number[], t: number, side: Side): boolean {
  if (t < 2) return false;
  const c = bars[t - 1].close;
  return side === 'long' ? c > ema[t - 1] && ema[t - 1] > ema[t - 2] : c < ema[t - 1] && ema[t - 1] < ema[t - 2];
}

/** The primary's limit distance from C(t−1) in ATR14(t−1), positive. */
export const c2Distance = (side: Side, prevClose: number, limitExact: number, atr14: number): number =>
  (side === 'long' ? prevClose - limitExact : limitExact - prevClose) / atr14;

/** A candidate's exact limit at the primary's distance. */
export const c2LimitExact = (side: Side, prevClose: number, dist: number, atr14: number): number =>
  side === 'long' ? prevClose - dist * atr14 : prevClose + dist * atr14;

// ── The per-primary draws ──

export interface ControlOutcome {
  symbol: string;
  entryTime: string;
  limit: number;
  rNet: number;
  rGross: number;
  mfeR: number;
  maeR: number;
  bars: number;
  exitReason: string;
  /** The limit against the control's own E(t−1), in its ATR, + = on the far side of its EMA from the trade (above it for a long). */
  emaDist: number | null;
  /** The session the control exited on (the walk-forward counts a trade as known only once it and its control have exited). */
  exitDate: string | null;
}

export const outcomeOf = (symbol: string, entryTime: string, limit: number, r: SimResult, emaDist: number | null = null, exitDate: string | null = null): ControlOutcome => ({
  symbol, entryTime, limit, rNet: r.rNet, rGross: r.rGross, mfeR: r.mfeR, maeR: r.maeR, bars: r.bars, exitReason: r.exitReason, emaDist, exitDate,
});

/** The match tiers: 1 the same ATR decile, 2 an adjacent decile, 3 any decile (always the same session or hour, side and trend). */
export type MatchTier = 1 | 2 | 3;
export const MATCH_TIERS: readonly MatchTier[] = [1, 2, 3];

/** A candidate's tier for a family trade of decile `own` (futures have none: always 1). */
export function tierOf(own: number | null, candidate: number | null, pool: string): MatchTier {
  if (pool === 'future') return 1;
  if (own === null || candidate === null) return 3;
  const d = Math.abs(own - candidate);
  return d === 0 ? 1 : d === 1 ? 2 : 3;
}

/** One family trade's draws: per tier, the c2Draws lowest-priority candidates whose limit filled. */
export class C2Need {
  readonly tiers: Record<MatchTier, { priority: number; out: ControlOutcome }[]> = { 1: [], 2: [], 3: [] };
  dirty = false;
  readonly hp: Hash2;
  constructor(
    readonly id: number,
    readonly tbl: 'trades' | 'futures',
    readonly pool: string,
    readonly tf: Timeframe,
    readonly side: Side,
    readonly cell: string,
    readonly dist: number,
    readonly key: string,
    readonly symbol: string,
    /** The trade's ATR14% decile at its decision session (null: unknown). */
    readonly decile: number | null = null,
    readonly draws: number = SPEC.study.controls.c2Draws,
  ) {
    this.hp = primaryHash(key);
  }

  /** Tier 1's draws (the original matching). */
  get slots(): { priority: number; out: ControlOutcome }[] {
    return this.tiers[1];
  }

  /** The priority a candidate must beat to enter a tier. */
  threshold(tier: MatchTier = 1): number {
    const t = this.tiers[tier];
    return t.length < this.draws ? Infinity : t[this.draws - 1].priority;
  }

  /** The matched control: the first draw of the best tier that has one. */
  matched(): { tier: MatchTier; out: ControlOutcome } | null {
    for (const tier of MATCH_TIERS) if (this.tiers[tier].length) return { tier, out: this.tiers[tier][0].out };
    return null;
  }

  /** Offer a candidate: simulate it only when it could enter its tier; keep it when its limit filled. */
  offer(priority: number, sim: () => ControlOutcome | null, tier: MatchTier = 1): { simulated: boolean; filled: boolean } {
    if (!(priority < this.threshold(tier))) return { simulated: false, filled: false };
    const out = sim();
    if (!out) return { simulated: true, filled: false };
    this.insert(priority, out, tier);
    return { simulated: true, filled: true };
  }

  insert(priority: number, out: ControlOutcome, tier: MatchTier = 1): void {
    const slots = this.tiers[tier];
    let i = slots.length;
    while (i > 0 && slots[i - 1].priority > priority) i--;
    slots.splice(i, 0, { priority, out });
    if (slots.length > this.draws) slots.length = this.draws;
    this.dirty = true;
  }
}

// ── C1 ──

export interface C1Trade { event: TenEmaEvent; result: SimResult }

/**
 * C1's trades on one series: the detector with minStreak 1, each fill
 * simulated with the primary mechanics (one trade at a time, like runSeries),
 * kept when its streak is 1–5. The HTF gate, eligibility and ordinal 1 are
 * flags the caller stores (the stats apply them). The detector reads the
 * instrument exactly as runSeries does (its tick and, in the research price
 * mode, its tick in bp), so C1's limits are the family trades' limits.
 */
export function c1Trades(bars: TenEmaBar[], opts: { timeframe: Timeframe; instrument: Instrument; finer?: (j: number) => TenEmaBar[] | null | undefined }): { trades: C1Trade[]; ema: number[]; atr: number[] } {
  const trades: C1Trade[] = [];
  const det = detect(bars, {
    tick: opts.instrument.tick,
    tickBps: opts.instrument.tickBps,
    minStreak: 1,
    openUntil: (ev, ctx) => {
      const r = simulate({ bars, ema: ctx.ema, fill: ev, timeframe: opts.timeframe, instrument: opts.instrument, finer: opts.finer, completed: ctx.ema.length });
      if (!r) return null;
      if (ev.streak < SPEC.primaryRule.minStreak) trades.push({ event: ev, result: r });
      return r.exitBar;
    },
  });
  return { trades, ema: det.ema, atr: det.atr };
}
