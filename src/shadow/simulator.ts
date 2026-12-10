/**
 * Pure bracket-simulation rules for the Shadow Trade Engine. No I/O — every
 * function maps (plan, observation) → transition so the rules are testable
 * and the same logic serves both live quotes and daily-bar reconciliation.
 *
 * Entry semantics differ by setup (see src/ideas/setups/ten-ema.ts):
 *   · 'stop' entries (daily tag) trade THROUGH the level in the trade
 *     direction — a long fills when price rises to the entry.
 *   · 'limit' entries (weekly/monthly tag) rest AT the band edge — a long
 *     fills when price falls to the entry.
 *
 * Fills are conservative by construction so the expectancy stats never
 * flatter the system:
 *   · stop entries and stop exits fill at the observed print (gap-through
 *     slippage is kept, never improved to the level);
 *   · limit entries and target exits fill at the level, never better —
 *     except a gap OPEN through a limit, which fills at the open (that is
 *     the print a resting order actually executes at; live, that is the
 *     session's opening print for a bracket that was resting before it);
 *   · when one print/bar satisfies both stop and target, the stop wins;
 *   · a gap through entry AND an exit level on the same observation books a
 *     scratch at the gapped print (the bracket enters and flattens at once).
 *     Limit-and-stop included: the limit filled at the print, not at its
 *     level, so no loss is booked from a level that never traded.
 */
import { DailyBar, TradeLevels } from '../ideas/types';

export interface BracketPlan {
  side: 'long' | 'short';
  entryKind: 'stop' | 'limit';
  entry: number;
  stop: number;
  target: number;
}

export type ArmedTransition =
  | { kind: 'none' }
  | { kind: 'fill'; fillPrice: number }
  | { kind: 'fill-exit'; fillPrice: number; exitPrice: number; reason: 'stop' | 'target' };

export type OpenTransition =
  | { kind: 'none' }
  | { kind: 'exit'; exitPrice: number; reason: 'stop' | 'target' };

/** Does one traded print trigger the entry order? */
export function quoteTriggersEntry(plan: BracketPlan, last: number): boolean {
  if (plan.entryKind === 'stop') {
    return plan.side === 'long' ? last >= plan.entry : last <= plan.entry;
  }
  return plan.side === 'long' ? last <= plan.entry : last >= plan.entry;
}

/**
 * Armed bracket vs one live print. `opening` marks the session's opening print
 * applied to a bracket that was resting before the open: a gap through a
 * resting limit executes at that print, the same rule as applyBarToArmed.
 * (A weekly/monthly long can be armed with its limit already above the close.
 * Direction follows the streak, so the tag can close below the band.)
 */
export function applyQuoteToArmed(plan: BracketPlan, last: number, opening = false): ArmedTransition {
  if (!quoteTriggersEntry(plan, last)) return { kind: 'none' };
  // Same-print exits. For sane brackets only one side is reachable:
  //   limit long fills on a falling print → stop side; stop long fills on a
  //   rising print → target side (mirrors for shorts). One print through the
  //   entry AND an exit level is a gap, and EVERY leg trades at that print —
  //   a resting limit included: it executes at the gapped print, not at its
  //   level. Booking the limit at the level and the stop at the print would
  //   invent a multi-R loss the order never took. Scratch at the print.
  const exit = applyQuoteToOpen(plan, last);
  if (exit.kind === 'exit') {
    return { kind: 'fill-exit', fillPrice: last, exitPrice: last, reason: exit.reason };
  }
  // Stop entries chase the print; limit entries never fill better than the
  // level, except at a gapped open (the print the resting order executes at).
  let fillPrice = plan.entry;
  if (plan.entryKind === 'stop') fillPrice = last;
  else if (opening) fillPrice = plan.side === 'long' ? Math.min(plan.entry, last) : Math.max(plan.entry, last);
  return { kind: 'fill', fillPrice };
}

/** Open position vs one live print. Stop is checked first. */
export function applyQuoteToOpen(plan: BracketPlan, last: number): OpenTransition {
  if (plan.side === 'long') {
    if (last <= plan.stop) return { kind: 'exit', exitPrice: last, reason: 'stop' };
    if (last >= plan.target) return { kind: 'exit', exitPrice: plan.target, reason: 'target' };
  } else {
    if (last >= plan.stop) return { kind: 'exit', exitPrice: last, reason: 'stop' };
    if (last <= plan.target) return { kind: 'exit', exitPrice: plan.target, reason: 'target' };
  }
  return { kind: 'none' };
}

/**
 * Armed bracket vs one completed daily bar (reconciliation for sessions the
 * engine did not watch live). Intra-bar ordering is unknowable, so exits on
 * the fill bar resolve conservatively (stop before target, levels not prints).
 */
export function applyBarToArmed(plan: BracketPlan, bar: DailyBar): ArmedTransition {
  const triggered = plan.entryKind === 'stop'
    ? (plan.side === 'long' ? bar.high >= plan.entry : bar.low <= plan.entry)
    : (plan.side === 'long' ? bar.low <= plan.entry : bar.high >= plan.entry);
  if (!triggered) return { kind: 'none' };

  let fillPrice: number;
  if (plan.entryKind === 'stop') {
    // A gap open through a stop entry fills at the open, not the level.
    fillPrice = plan.side === 'long' ? Math.max(plan.entry, bar.open) : Math.min(plan.entry, bar.open);
  } else {
    // A resting limit fills at its level — unless the open gaps through it,
    // where it executes at the open like any resting order. Never assume a
    // better-than-limit fill beyond that.
    fillPrice = plan.side === 'long' ? Math.min(plan.entry, bar.open) : Math.max(plan.entry, bar.open);
  }

  // Gap open at/through the target too: the bracket enters and flattens at once.
  const beyondTarget = plan.side === 'long' ? fillPrice >= plan.target : fillPrice <= plan.target;
  if (beyondTarget) return { kind: 'fill-exit', fillPrice, exitPrice: fillPrice, reason: 'target' };
  // Gap open through a limit AND its stop: filled and stopped at the open —
  // a scratch, not a loss measured from a level that never traded.
  const beyondStop = plan.side === 'long' ? fillPrice <= plan.stop : fillPrice >= plan.stop;
  if (beyondStop) return { kind: 'fill-exit', fillPrice, exitPrice: fillPrice, reason: 'stop' };

  const exit = applyBarToOpen(plan, bar, false);
  if (exit.kind === 'exit') {
    // Same-bar target for a LIMIT entry is the one ordering ambiguity that
    // would resolve optimistically: the limit fills on the move AGAINST the
    // trade, so the bar's target-side extreme may predate the fill. Leave
    // the position open instead — later bars settle it honestly. (Stop
    // entries are immune: price must cross the entry before it can extend
    // to the target side, and same-bar stops are conservative by design.)
    if (exit.reason === 'target' && plan.entryKind === 'limit') {
      return { kind: 'fill', fillPrice };
    }
    return { kind: 'fill-exit', fillPrice, exitPrice: exit.exitPrice, reason: exit.reason };
  }
  return { kind: 'fill', fillPrice };
}

/**
 * Open position vs one completed daily bar. `carried` means the position was
 * open before this bar — only then can the bar's open gap through the stop
 * (fill at the open, worse than the stop level).
 */
export function applyBarToOpen(plan: BracketPlan, bar: DailyBar, carried: boolean): OpenTransition {
  const stopHit = plan.side === 'long' ? bar.low <= plan.stop : bar.high >= plan.stop;
  const targetHit = plan.side === 'long' ? bar.high >= plan.target : bar.low <= plan.target;
  if (stopHit) {
    // Stop wins same-bar ambiguity (conservative).
    let exitPrice = plan.stop;
    if (carried) {
      exitPrice = plan.side === 'long' ? Math.min(plan.stop, bar.open) : Math.max(plan.stop, bar.open);
    }
    return { kind: 'exit', exitPrice, reason: 'stop' };
  }
  if (targetHit) return { kind: 'exit', exitPrice: plan.target, reason: 'target' };
  return { kind: 'none' };
}

/**
 * A hit's levels as an armable bracket for `side`: all three legs present,
 * ordered for the side, and the stop not already breached by the scan close.
 * A close at or through the stop means the idea was invalidated before it
 * could be entered, and a marketable limit there would book an instant
 * stop-out at the open. Null otherwise.
 */
export function validBracket(
  levels: TradeLevels | null,
  side: 'long' | 'short',
  close: number | null,
): { entry: number; stop: number; target: number } | null {
  if (!levels || levels.entry === null || levels.stop === null || levels.target === null) return null;
  const { entry, stop, target } = levels;
  if (side === 'long' ? !(stop < entry && entry < target) : !(target < entry && entry < stop)) return null;
  if (close !== null && (side === 'long' ? close <= stop : close >= stop)) return null;
  return { entry, stop, target };
}

/** Shares for a fixed dollar risk, capped by notional. 0 = unsizable, skip. */
export function sizeQuantity(entry: number, stop: number, riskUsd: number, maxNotionalUsd: number): number {
  const riskPerShare = Math.abs(entry - stop);
  if (riskPerShare <= 0 || entry <= 0) return 0;
  return Math.min(Math.floor(riskUsd / riskPerShare), Math.floor(maxNotionalUsd / entry));
}

/** Signed P&L for a closed simulated trade. */
export function tradePnl(side: 'long' | 'short', quantity: number, fillPrice: number, exitPrice: number): number {
  const perShare = side === 'long' ? exitPrice - fillPrice : fillPrice - exitPrice;
  return Math.round(perShare * quantity * 100) / 100;
}

/** R multiple against the planned dollar risk for the actual size. */
export function rMultiple(pnlUsd: number, riskUsd: number): number {
  return riskUsd > 0 ? Math.round((pnlUsd / riskUsd) * 100) / 100 : 0;
}
