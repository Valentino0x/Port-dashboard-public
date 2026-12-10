/**
 * Which five names make the list — pure, so the rules are testable.
 *
 * Five Idea Engine setups for the session, best score first, kept only when
 * they carry a clear direction and a trade plan that can still be worked from
 * the close (planProblem: a limit still waiting on the far side of the market,
 * a stop entry still beyond it, the close not at the stop, the entry within
 * MAX_ENTRY_ADRS daily ranges), trade enough to matter, aren't pinned (a deal
 * stock moves a fraction of a percent a day), don't report earnings before the
 * plan can play out, and weren't on one of the last few lists. A list needs at
 * least MIN_PICKS names or it isn't built.
 *
 * Until 2026-11-18 the list was three setups + two JACK digest movers; the
 * owner dropped the movers as not actionable (no plan to trade). Older lists
 * keep their movers (Pick.kind 'mover'), which rendering still handles.
 */
import { TradeLevels } from '../ideas/types';
import { PickKind, SetupFacts } from './types';

export const TOTAL_SLOTS = 5;
export const MIN_PICKS = 3;
/** An entry further than this many average daily ranges from the close isn't one for the next session. */
export const MAX_ENTRY_ADRS = 2;
/** 20-session average dollar volume floor, $M. */
export const MIN_DOLLAR_VOL_M = 20;
/** Average daily range floor, % — below it the stock is pinned (pending deal). */
export const MIN_ADR_PCT = 1.5;
export const MIN_PRICE = 5;
/** A report within this many calendar days of the list's session (≈ 5 sessions) disqualifies a setup. */
export const EARNINGS_DAYS = 7;
/** A name on any of the last this-many lists sits out. */
export const REPEAT_LISTS = 5;
/** How many passed-over candidates to explain on the review screen. */
const SKIP_REPORT_MAX = 15;

export interface SetupCandidate {
  hitId: number;
  symbol: string;
  setupKey: string;
  setupName: string;
  score: number;
  stats: Record<string, string | number | boolean | null>;
  levels: TradeLevels | null;
  levelsConfirm: TradeLevels | null;
}

export interface Liquidity {
  close: number;
  avgDollarVolM: number;
  adrPct: number;
}

export interface SelectEnv {
  liquidity(symbol: string): Liquidity | null;
  /** Calendar days from the list's session to the next report; null when unknown. */
  daysToEarnings(symbol: string): number | null;
  /** Symbols on the last REPEAT_LISTS lists. */
  recent: Set<string>;
  /** Never listed (benchmarks, index products). */
  excluded: Set<string>;
}

export interface ChosenSetup {
  candidate: SetupCandidate;
  facts: SetupFacts;
}

export interface Selection {
  setups: ChosenSetup[];
  skipped: { symbol: string; kind: PickKind; reason: string }[];
}

export function setupTimeframe(key: string): SetupFacts['timeframe'] {
  if (key.includes('monthly')) return 'monthly';
  if (key.includes('weekly')) return 'weekly';
  return 'daily';
}

const complete = (l: TradeLevels | null | undefined): l is TradeLevels & { entry: number; stop: number; target: number } =>
  !!l && l.entry !== null && l.stop !== null && l.target !== null;

type PlanKind = SetupFacts['planKind'];
type Direction = SetupFacts['direction'];

/** The order that opens the plan: the band plan rests a limit at the band edge; the others are stop entries. */
export function orderType(direction: Direction, planKind: PlanKind): 'Buy limit' | 'Buy stop' | 'Sell limit' | 'Sell stop' {
  const limit = planKind === 'band';
  if (direction === 'long') return limit ? 'Buy limit' : 'Buy stop';
  return limit ? 'Sell limit' : 'Sell stop';
}

/**
 * Why a plan can't be worked from the close, or null when it can. A buy limit
 * must sit below the close (a sell limit above): once price has gone through
 * it, the pullback it was waiting for already happened. A buy stop must sit
 * above the close (a sell stop below). The close must be on the right side of
 * the stop, and the entry within MAX_ENTRY_ADRS average daily ranges.
 */
export function planProblem(direction: Direction, planKind: PlanKind, plan: SetupFacts['plan'], close: number, adrPct: number | null): string | null {
  const up = direction === 'long' ? 1 : -1;
  const lv = (v: number) => (v >= 1000 ? v.toFixed(0) : v.toFixed(2));
  if ((close - plan.stop) * up <= 0) return `closed at or through the stop (${lv(plan.stop)}; close ${lv(close)})`;
  if (orderType(direction, planKind).endsWith('limit')) {
    if ((close - plan.entry) * up <= 0) return `price already went through the ${orderType(direction, planKind).toLowerCase()} (${lv(plan.entry)}; close ${lv(close)})`;
  } else if ((plan.entry - close) * up <= 0) {
    return `price already past the ${orderType(direction, planKind).toLowerCase()} (${lv(plan.entry)}; close ${lv(close)})`;
  }
  if (adrPct !== null && adrPct > 0) {
    const adrs = (Math.abs(plan.entry / close - 1) * 100) / adrPct;
    if (adrs > MAX_ENTRY_ADRS) return `entry ${lv(plan.entry)} is ${adrs.toFixed(1)} daily ranges from the close (${lv(close)})`;
  }
  return null;
}

export type PlanChoice =
  | { planKind: PlanKind; plan: SetupFacts['plan']; problem: null }
  | { planKind: null; plan: null; problem: string };

/**
 * The plan to publish: daily tags are stop entries off the tag bar;
 * weekly/monthly tags use the band-edge limit, else the confirmation stop
 * entry off the daily retest bar — the first that can still be worked from
 * the close (`at`; omitted = don't check).
 */
export function choosePlan(
  setupKey: string,
  direction: Direction,
  levels: TradeLevels | null,
  levelsConfirm: TradeLevels | null,
  at: { close: number; adrPct: number | null } | null,
): PlanChoice {
  const tf = setupTimeframe(setupKey);
  const pack = (l: TradeLevels & { entry: number; stop: number; target: number }) =>
    ({ entry: l.entry, stop: l.stop, target: l.target, riskReward: l.riskReward });
  const options: { planKind: PlanKind; plan: SetupFacts['plan'] }[] = [];
  if (complete(levels)) options.push({ planKind: tf === 'daily' ? 'stop-entry' : 'band', plan: pack(levels) });
  if (tf !== 'daily' && complete(levelsConfirm)) options.push({ planKind: 'confirm', plan: pack(levelsConfirm) });
  if (!options.length) return { planKind: null, plan: null, problem: 'no trade plan tonight' };
  const problems: string[] = [];
  for (const o of options) {
    const why = at ? planProblem(direction, o.planKind, o.plan, at.close, at.adrPct) : null;
    if (!why) return { ...o, problem: null };
    problems.push(options.length > 1 ? `${o.planKind === 'confirm' ? 'confirm entry' : 'band limit'}: ${why}` : why);
  }
  return { planKind: null, plan: null, problem: problems.join('; ') };
}

/** Scanner stats worth quoting, as given (strings and numbers only). */
function setupContext(stats: SetupCandidate['stats']): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(stats)) {
    if (k === 'side' || k === 'direction' || k === 'close') continue;
    if (/^(20d|60d) return|ADR|volume vs|avg \$ volume|off 52w/.test(k)) continue; // in BarStats already
    if (typeof v === 'number' || (typeof v === 'string' && v.length <= 40)) out[k] = v;
  }
  return out;
}

function liquidityReason(liq: Liquidity | null): string | null {
  if (!liq) return 'no recent bars';
  if (liq.close < MIN_PRICE) return `under $${MIN_PRICE}`;
  if (liq.avgDollarVolM < MIN_DOLLAR_VOL_M) return `thin: $${liq.avgDollarVolM.toFixed(1)}M/day`;
  if (liq.adrPct < MIN_ADR_PCT) return `pinned: ${liq.adrPct.toFixed(2)}% daily range`;
  return null;
}

export function selectPicks(setups: SetupCandidate[], env: SelectEnv): Selection {
  const skipped: Selection['skipped'] = [];
  const skip = (symbol: string, kind: PickKind, reason: string) => {
    if (skipped.length < SKIP_REPORT_MAX) skipped.push({ symbol, kind, reason });
  };
  const seenSetup = new Set<string>();

  const okSetups: ChosenSetup[] = [];
  for (const c of [...setups].sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol))) {
    if (okSetups.length >= TOTAL_SLOTS) break;
    if (c.setupKey.includes('watch')) continue; // mid-streak floats: context, not setups
    if (seenSetup.has(c.symbol)) continue;
    if (env.excluded.has(c.symbol)) continue;
    const direction = c.stats['direction'];
    if (c.stats['direction ambiguous']) { skip(c.symbol, 'setup', 'direction ambiguous'); continue; }
    if (direction !== 'long' && direction !== 'short') { skip(c.symbol, 'setup', 'no direction'); continue; }
    if (env.recent.has(c.symbol)) { skip(c.symbol, 'setup', 'on a recent list'); continue; }
    const liquidity = env.liquidity(c.symbol);
    const liq = liquidityReason(liquidity);
    if (liq) { skip(c.symbol, 'setup', liq); continue; }
    const plan = choosePlan(c.setupKey, direction, c.levels, c.levelsConfirm, { close: liquidity!.close, adrPct: liquidity!.adrPct });
    if (plan.problem !== null) { skip(c.symbol, 'setup', plan.problem); continue; }
    const er = env.daysToEarnings(c.symbol);
    if (er !== null && er <= EARNINGS_DAYS) { skip(c.symbol, 'setup', `reports in ${er} days`); continue; }
    seenSetup.add(c.symbol);
    okSetups.push({
      candidate: c,
      facts: {
        setupKey: c.setupKey,
        setupName: c.setupName,
        timeframe: setupTimeframe(c.setupKey),
        direction,
        score: c.score,
        planKind: plan.planKind,
        plan: plan.plan,
        context: setupContext(c.stats),
        hitId: c.hitId,
      },
    });
  }
  return { setups: okSetups, skipped };
}
