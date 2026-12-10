/**
 * One 10 EMA trade, from its fill to its exit, over the setup timeframe's
 * bars (pure). It generalizes src/shadow/simulator.ts and keeps its
 * conservative rules: a resting limit fills at its level, never better,
 * except at a gapped open (the print the order executes at); a stop fills at
 * the stop, or at the open when the open gaps through it; a gap through both
 * the limit and the stop books a scratch at the open.
 *
 * Exit (SPEC.exit):
 *  - close-through: the first bar j with C(j) < E(j−1) for a long (> for a
 *    short); X1 counts the entry bar's own close, X2 starts at the bar after.
 *    The line is E(j−1), known before bar j opens, so on D/W/M/Q the exit is a
 *    market-on-close at C(j); on 15m/60m/240m it is the next bar's open.
 *  - hard-stop: resting at limit − k·ATR14(t−1) for a long, rounded to the
 *    tick grid away from the entry (a long's stop down, a short's up). 1R =
 *    the limit's distance to that stop a unit (k·ATR14 plus under a tick), so
 *    the stop is −1R from the limit (less on a gapped-in fill) and a stop-out
 *    never loses more than the owner's max loss.
 *  - eod (intraday, flat variant): out at the close of the bar that holds
 *    15:55 ET; the session's last bar when it closes earlier. There are no
 *    bars finer than 15 minutes, so 15:55 is the 16:00 print of the 15:45 bar
 *    (15:30–16:00 on 60m, 13:30–16:00 on 240m).
 *  - end-of-data: still open at the last bar, marked at its close.
 *
 * Inside a bar: a long's limit sits between the bar's open and its stop, so on
 * a falling path the fill always comes before the stop: a bar that fills and
 * reaches the stop stopped the trade (no ordering guess), and a stop always
 * beats that bar's close-through. What a single bar can't say is where inside
 * it the price gapped (a weekly bar whose Wednesday opens through the stop
 * fills the stop at Wednesday's open, not at the stop) and whether its
 * favourable extreme came before or after the fill or the stop. finer(j),
 * when given, supplies bar j's lower-timeframe bars (15m for D, D for W/M/Q)
 * and the trade is walked through them, but only when they reconcile with
 * bar j (finerAgrees: the first opens and the last closes where bar j does,
 * their highest high and lowest low reach bar j's, each within a tick, and
 * they cover its period); otherwise bar j itself is used. Without them the conservative
 * default: a bar that reaches the stop stopped the trade at the stop, and its
 * favourable extreme doesn't count toward MFE (only its open, before the stop,
 * and on the fill bar only the close, after the fill, unless it opened through
 * the limit).
 *
 * Costs (SPEC.costs, all parameters) per unit, subtracted from rGross:
 *  - stocks: exits at a close 2 bps (a D/W/M/Q close-through, the intraday
 *    15:55 flat, which is a market-on-close-style exit, and a D+ end-of-data
 *    mark), other market exits on intraday bars 5 bps (the next open, an
 *    intraday end-of-data mark), stops 5 bps beyond the stop or gapped open;
 *    $0.005 a share each side (live mode) or 0.5 bp of notional each side
 *    (research mode, Instrument.commission 'bps'). Limit entries have no
 *    slippage. The research mode's tick is 1 bp of the limit (tickBps).
 *  - futures: 1 tick on every exit (market, stop or mark); $2.50 a contract
 *    each side.
 *
 * Prices compare in ticks with a 1e-6 slack (detector.ts ticksThrough), so
 * float noise never decides a fill or a stop. Only completed bars are walked:
 * a bar flagged partial and everything after it are ignored.
 *
 * Sizing: shares (contracts) = floor(maxLoss$ / (1R × pointValue)), with
 * maxLoss$ the owner's per-timeframe table (SPEC.maxLossUsd) unless given.
 * Results are in R, so a size of 0 (a tiny max loss against a wide ATR) still
 * has its R; only pnl$ is 0.
 */
import { etWallToUtcMs } from '../../util/et-wall';
import { completedCount, liveFill, TICK_EPS, ticksThrough } from './detector';
import { roundToGrid, tickAt } from './ema';
import { isIntraday, PRIMARY, sideSign, SPEC, Timeframe, Variant } from './spec';
import type { Side, TenEmaBar } from './types';

export interface Instrument {
  kind: 'stock' | 'future';
  tick: number;
  /** The research price mode (SPEC.priceModes): a tick of this many bp of the limit instead of `tick`. */
  tickBps?: number;
  /** 'bps': commission as bps of notional each side (research); else per share (live). Stocks only. */
  commission?: 'per-share' | 'bps';
  /** Dollars per point a unit (stocks 1; futures spec.ts FUTURES_CONTRACTS). */
  pointValue: number;
}

/** Stocks and ETFs in the live price mode: the real $0.01 tick, $0.005 a share (Phase 2 on current prices). */
export const STOCK_INSTRUMENT: Readonly<Instrument> = Object.freeze({ kind: 'stock', tick: SPEC.ticks.stock, pointValue: 1 });

/** Stocks and ETFs in the research price mode: a 1 bp tick and commission in bps of notional (split-adjusted history). */
export const RESEARCH_STOCK_INSTRUMENT: Readonly<Instrument> = Object.freeze({
  kind: 'stock', tick: SPEC.ticks.stock, pointValue: 1, tickBps: SPEC.priceModes.research.stockTickBps, commission: 'bps',
});

export type ExitReason = 'close-through' | 'hard-stop' | 'eod' | 'end-of-data';
export type Execution = 'close' | 'next-open' | 'stop' | 'flat' | 'mark';

export type CostSpec = typeof SPEC.costs;

export interface SimulateInput {
  bars: TenEmaBar[];
  /** The setup timeframe's EMA per bar (the detector's). */
  ema: number[];
  /** The fill: its bar, side, limit and ATR14 at t−1 (a detector 'fill' event fits). */
  fill: { t: number; side: Side; limit: number; atr14: number };
  timeframe: Timeframe;
  variant?: Partial<Variant>;
  instrument?: Instrument;
  maxLossUsd?: number;
  costs?: CostSpec;
  /** Bar j's lower-timeframe bars, oldest first (15m for D, D for W/M/Q); null / empty = not available. */
  finer?: (barIndex: number) => TenEmaBar[] | null | undefined;
  /**
   * completedCount(bars), when the caller already knows it (runSeries: the
   * detector's EMA length). Saves an O(n) scan per trade on long intraday
   * series; the result is the same.
   */
  completed?: number;
}

export interface SimResult {
  side: Side;
  entryBar: number;
  entryTime: string | number;
  entryPx: number;
  /** Filled at an open (of the bar, or of the finer bar it filled in). */
  entryGap: boolean;
  exitBar: number;
  exitTime: string | number;
  /** The execution price before costs. */
  exitPx: number;
  exitReason: ExitReason;
  execution: Execution;
  /** Bars from the entry bar to the exit bar, both counted. */
  bars: number;
  /** The hard stop on the tick grid. */
  stopPx: number;
  /** The limit's distance to the stop in price units (k·ATR14 at t−1, rounded out to the grid): 1R a unit. */
  riskPerUnit: number;
  rGross: number;
  /** Costs in R (slippage + commissions, both sides). */
  costR: number;
  rNet: number;
  /** Best favourable move from the entry while open, in R (≥ 0). */
  mfeR: number;
  /** Worst adverse move from the entry while open, in R (≤ 0). */
  maeR: number;
  shares: number;
  /** Dollars at 1R for that size. */
  rUsd: number;
  'pnl$': number;
  /** At least one bar was walked through finer bars. */
  finerUsed: boolean;
  /** Bars whose finer bars were offered but didn't reconcile, so the bar itself was used. */
  finerRejected: number;
}

/**
 * Do bar `parent`'s finer bars tell its story? They must open where it opens,
 * close where it closes, and reach its high and low, each within one tick, and
 * cover its period: a timed parent (60m / 240m) from its start to its end, a
 * dated one (D, W, M, Q) from its first session to its last. A finer series
 * that stops at noon, or misses the bar's low, is rejected. In the research
 * price mode (`recon`, SPEC.priceModes.research.reconcile) the tolerance is
 * max($0.01, 1 bp of the price) instead of the trade's 1 bp tick: the stored
 * bars are cent-rounded, so a daily close and its last 15-minute close can
 * differ by a cent of rounding, which below $100 is more than 1 bp.
 */
export function finerAgrees(parent: TenEmaBar, kids: TenEmaBar[], tick: number, recon?: { minUsd: number; bps: number }): boolean {
  if (!kids.length) return false;
  const near = recon
    ? (a: number, b: number) => Math.abs(a - b) <= Math.max(recon.minUsd, (recon.bps * Math.abs(b)) / 1e4) * (1 + TICK_EPS)
    : (a: number, b: number) => Math.abs(a - b) / tick <= 1 + TICK_EPS;
  let hi = -Infinity;
  let lo = Infinity;
  for (const k of kids) { if (k.high > hi) hi = k.high; if (k.low < lo) lo = k.low; }
  const first = kids[0];
  const last = kids[kids.length - 1];
  if (!near(hi, parent.high) || !near(lo, parent.low) || !near(first.open, parent.open) || !near(last.close, parent.close)) return false;
  if (parent.start !== undefined && parent.end !== undefined) {
    return first.start === parent.start && last.end !== undefined && last.end >= parent.end;
  }
  const dateOf = (k: TenEmaBar, end: 'first' | 'last') => k[end] ?? k.session ?? (typeof k.time === 'string' ? k.time : undefined);
  const f = dateOf(first, 'first');
  const l = dateOf(last, 'last');
  return (parent.first === undefined || f === parent.first) && (parent.last === undefined || l === parent.last);
}

/** Cents; never -0. */
const round2 = (x: number) => Math.round(x * 100) / 100 || 0;

/**
 * Is bar j the intraday flat bar: the bar that holds `flatAt` ET (its nominal
 * end at or past it), or the session's last bar when the session closes
 * before it (an NYSE early close)? Needs `session` and `end` on the bars.
 */
export function isFlatBar(bars: TenEmaBar[], j: number, flatAt: string = SPEC.exit.flatAt): boolean {
  const b = bars[j];
  if (!b.session || b.end === undefined) throw new Error('isFlatBar: intraday bars need session and end (multi-tf.ts intradayBars)');
  if (b.end >= etWallToUtcMs(b.session, flatAt)) return true;
  const next = bars[j + 1];
  return next !== undefined && next.session !== b.session;
}

export function simulate(input: SimulateInput): SimResult | null {
  const v: Variant = { ...PRIMARY, ...input.variant };
  const { bars, ema, fill, timeframe: tf } = input;
  const inst = input.instrument ?? STOCK_INSTRUMENT;
  const costs = input.costs ?? SPEC.costs;
  const dir = sideSign(fill.side);
  const t = fill.t;
  const n = input.completed ?? completedCount(bars);
  const kAtr = v.stopK * fill.atr14;
  if (!(t >= 1 && t < n) || !(kAtr > 0) || !Number.isFinite(fill.limit)) return null;
  // The trade's tick: the instrument's, or (research mode) 1 bp of the limit.
  const tk = tickAt(inst.tick, inst.tickBps, fill.limit);
  // Research mode: finer bars reconcile with their parent within max($0.01, 1 bp of the price) (cent-rounded bars).
  const recon = inst.tickBps ? SPEC.priceModes.research.reconcile : undefined;
  const first = liveFill(bars[t], fill.limit, fill.side, v.fill, tk);
  if (!first.filled) return null;

  const stop = roundToGrid(fill.limit - dir * kAtr, tk, inst.tickBps, fill.side);
  const R = dir * (fill.limit - stop);
  if (!(R > 0)) return null;
  const intraday = isIntraday(tf);
  const exec = SPEC.exit.execution[tf];

  let entryPx = first.price as number;
  let entryGap = first.gap;
  let fav = 0;
  let adv = 0;
  let finerUsed = false;
  let finerRejected = 0;
  const note = (p: number) => {
    const m = dir * (p - entryPx);
    if (m > fav) fav = m;
    if (m < adv) adv = m;
  };
  const favExt = (b: TenEmaBar) => (dir > 0 ? b.high : b.low);
  const advExt = (b: TenEmaBar) => (dir > 0 ? b.low : b.high);
  const atOrPastStop = (p: number) => ticksThrough(p, stop, fill.side, tk) >= -TICK_EPS;
  const reachesStop = (b: TenEmaBar) => atOrPastStop(advExt(b));

  /**
   * Walk one bar's path (the bar itself, or its finer bars). `entering`: the
   * fill happens on it. Returns the stop's execution price when the stop is
   * hit, null when the trade survives the path, undefined when a finer path
   * never fills (inconsistent with its parent: the caller uses the parent).
   */
  const walk = (path: TenEmaBar[], entering: boolean): number | null | undefined => {
    let open = !entering;
    for (const sb of path) {
      if (!open) {
        const f = liveFill(sb, fill.limit, fill.side, v.fill, tk);
        if (!f.filled) continue;
        open = true;
        entryPx = f.price as number;
        entryGap = f.gap;
        // Opened through the limit and the stop: filled and stopped at the open.
        if (atOrPastStop(entryPx)) return entryPx;
        // The path to the stop passes the limit first: a fill bar reaching the stop is stopped.
        if (reachesStop(sb)) { note(stop); return stop; }
        // The adverse extreme follows the fill; the favourable one may precede it unless the bar opened through the limit.
        note(advExt(sb));
        note(f.gap ? favExt(sb) : sb.close);
        continue;
      }
      if (atOrPastStop(sb.open)) { note(sb.open); return sb.open; }
      if (reachesStop(sb)) { note(sb.open); note(stop); return stop; }
      note(favExt(sb));
      note(advExt(sb));
    }
    return open ? null : undefined;
  };

  let exit: { j: number; px: number; reason: ExitReason; execution: Execution } | null = null;
  for (let j = t; j < n; j++) {
    const b = bars[j];
    const entering = j === t;
    let stopPx: number | null | undefined;
    const sub = input.finer?.(j);
    if (sub && sub.length && !finerAgrees(b, sub, tk, recon)) finerRejected++;
    else if (sub && sub.length) {
      const saved = { entryPx, entryGap, fav, adv };
      stopPx = walk(sub, entering);
      if (stopPx === undefined) ({ entryPx, entryGap, fav, adv } = saved);
      else finerUsed = true;
    }
    if (stopPx === undefined) stopPx = walk([b], entering);
    if (stopPx === undefined) return null; // unreachable: bar t filled above
    if (stopPx !== null) { exit = { j, px: stopPx, reason: 'hard-stop', execution: 'stop' }; break; }

    if (intraday && v.intraday === 'flat' && isFlatBar(bars, j)) {
      note(b.close);
      exit = { j, px: b.close, reason: 'eod', execution: 'flat' };
      break;
    }

    const counts = v.exit === 'X1' ? j >= t : j > t;
    if (counts && (dir > 0 ? b.close < ema[j - 1] : b.close > ema[j - 1])) {
      if (exec === 'close') exit = { j, px: b.close, reason: 'close-through', execution: 'close' };
      else if (j + 1 < n) {
        note(bars[j + 1].open);
        exit = { j: j + 1, px: bars[j + 1].open, reason: 'close-through', execution: 'next-open' };
      } else exit = { j, px: b.close, reason: 'end-of-data', execution: 'mark' };
      break;
    }
  }
  if (!exit) {
    const j = n - 1;
    exit = { j, px: bars[j].close, reason: 'end-of-data', execution: 'mark' };
  }

  // Costs per unit, in price units.
  let slip: number;
  if (inst.kind === 'future') slip = costs.future.exitTicks * inst.tick;
  else {
    const bps = exit.reason === 'hard-stop' ? costs.stock.stopBps
      : !intraday || exit.reason === 'eod' ? costs.stock.closeBps
        : costs.stock.marketBps;
    slip = (Math.abs(exit.px) * bps) / 1e4;
  }
  const commission = inst.kind === 'future' ? (2 * costs.future.perSideUsd) / inst.pointValue
    : inst.commission === 'bps' ? ((Math.abs(entryPx) + Math.abs(exit.px)) * costs.stock.commissionBpsPerSide) / 1e4
      : 2 * costs.stock.perShareUsd;
  const gross = dir * (exit.px - entryPx);
  const costPx = slip + commission;
  const maxLoss = input.maxLossUsd ?? SPEC.maxLossUsd[tf];
  const shares = Math.max(0, Math.floor(maxLoss / (R * inst.pointValue) + 1e-9));
  const rUsd = R * inst.pointValue * shares;
  const rNet = (gross - costPx) / R;
  return {
    side: fill.side,
    entryBar: t,
    entryTime: bars[t].time,
    entryPx,
    entryGap,
    exitBar: exit.j,
    exitTime: bars[exit.j].time,
    exitPx: exit.px,
    exitReason: exit.reason,
    execution: exit.execution,
    bars: exit.j - t + 1,
    stopPx: stop,
    riskPerUnit: R,
    rGross: gross / R,
    costR: costPx / R,
    rNet,
    mfeR: fav / R,
    maeR: adv / R,
    shares,
    rUsd: round2(rUsd),
    'pnl$': round2((gross - costPx) * inst.pointValue * shares),
    finerUsed,
    finerRejected,
  };
}
