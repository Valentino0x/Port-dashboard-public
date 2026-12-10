/**
 * Exposure, stress scenarios and historical-simulation VaR for the Risk tab:
 * pure functions over positions and date-aligned daily closes (var.ts fetches
 * the closes; tests/risk-var.test.ts feeds synthetic ones).
 *
 * Exposure = the signed dollars that move 1:1 with the position's underlying:
 *   stock   |price| × qty (Schwab reports a short's price negative, from its
 *           negative market value; the sign belongs to the quantity)
 *   future  |price| × qty × contract multiplier (the notional)
 *   option  delta × qty × multiplier × UNDERLYING price — the dollar delta, as
 *           engine/greeks.ts computes it. Until 2026-11-20 this used the
 *           option's own premium in place of the underlying price, which made
 *           a typical call's exposure ~40× too small in the VaR and in both SPX
 *           stress rows (whose inline copies also read a missing delta as 0).
 *           Multiplier = the position's contractMultiplier, else the futures
 *           multiplier for an option on futures, else 100. A missing delta, or
 *           one outside ±1 (Schwab's chain sends −999 for greeks it couldn't
 *           compute), reads ±0.5 by call/put and is counted
 *           (`assumedDeltaCount`); a missing underlying price falls back to
 *           the strike, also counted (`assumedPriceCount`). Index options are
 *           keyed on the cash index ($SPX.X …) whatever root the broker used.
 *
 * VaR = percentile of the day's dollar P&L Σ_i exposure_i × return_i,t over
 * the aligned history (simple returns: a linear exposure's dollar P&L is
 * exposure × (P_t / P_t−1 − 1)). Options enter at their dollar delta.
 *
 * Stress rows move each underlying by the scenario's %: stocks, futures and
 * their linear exposure; options fully repriced at day 0 (option-model.ts —
 * Black-76 and the same IV chain as the what-if graph, no time decay), never
 * losing more than the premium (nor, short, gaining more than it). Until
 * 2026-11-20 options moved by delta + ½·gamma·dS², which let a 0DTE QQQ call's
 * gamma turn SPX −10% into a +$68k gain. An option the model can't price
 * (no IV, expiry or price) moves by delta alone, still floored at the premium,
 * and is counted (`linearOptionCount`); a VIX option without its expiry's
 * forward sits the rows out. The vol row reprices at σ + 10 points when it
 * can, else uses the broker's vega.
 *
 * The percent fields are dollars over `portfolioValue` (gross market value,
 * options at premium, futures at notional), as before 2026-11-20.
 */
import type { UnifiedPosition } from '../brokers/types';
import {
  FUTURES_MULTIPLIERS,
  canonicalFuturesRoot,
  getFuturesMultiplier,
  getFuturesRootSymbol,
  tsFuturesPriceToCme,
} from '../config/constants';
import { betaOf } from '../discipline/rules';
import { optionValue, repricedChange, resolveOption, type OptionModel } from './option-model';

// ── Shapes ──

export interface StressScenario {
  name: string;
  description: string;
  estimatedPnL: number;
  estimatedPnLPercent: number;
  affectedPositions: number;
  /** Options in this scenario whose delta was missing (±0.5 used). */
  assumedDeltaCount: number;
  /** SPX rows: positions whose underlying had too little history for a beta (1 used). */
  assumedBetaCount?: number;
  /** Options in this scenario the model couldn't price: moved by delta alone. */
  linearOptionCount?: number;
}

/** Inputs for repricing options in the stress rows (all optional: without them options move by delta). */
export interface StressPricingOptions {
  /** Continuously compounded rate; default 4%. */
  r?: number;
  /** 30-day ATM IV (decimal) per underlying key. */
  iv30?: Map<string, number>;
  /** Epoch ms of an expiry date's settlement; default 4 PM ET. */
  expiryMs?: (ymd: string) => number;
  /** VIX forwards by expiry (YYYY-MM-DD). */
  vixForwards?: Map<string, number>;
}

/** A priced option: the model, its value now and years to expiry. */
export interface OptionPricing {
  model: OptionModel;
  base: number;
  T0: number;
}

export interface VarResult {
  portfolioValue: number;
  historicalVaR: {
    confidence95: number;
    confidence99: number;
    confidence95Pct: number;
    confidence99Pct: number;
  };
  parametricVaR: {
    confidence95: number;
    confidence99: number;
    confidence95Pct: number;
    confidence99Pct: number;
    dailyVolatility: number;
  };
  stressScenarios: StressScenario[];
  returnDistribution: { bucket: number; count: number }[];
  asOf: string;
  /** Σ |exposure| — stock value, futures notional, option dollar delta. */
  grossExposure: number;
  /** Σ signed exposure. */
  netExposure: number;
  /** |Exposure| on underlyings with no price history: left out of the VaR. */
  uncoveredExposure: number;
  /** Options whose delta was missing (±0.5 used). */
  assumedDeltaCount: number;
  /** Options whose underlying price was unknown (strike used). */
  assumedPriceCount: number;
  /** Days of P&L in the historical sample. */
  observations: number;
}

export interface Exposure {
  /** The price series the position moves with (see positionKey). */
  key: string;
  /** Signed dollars that move 1:1 with the underlying. */
  dollars: number;
  /** Underlying price per unit the dollars were built on (an option's underlying; else the position's |price|). */
  px: number;
  /** Option delta was missing; ±0.5 was used. */
  assumedDelta: boolean;
  /** Option underlying price was unknown; the strike stood in (0 without one). */
  assumedPrice: boolean;
}

export interface DailyBar {
  date: string;
  close: number;
}

export interface AlignedHistory {
  /** Dates on which every symbol with data has a close, oldest first. */
  dates: string[];
  /** Closes per symbol on those dates; empty for a symbol with no bars. */
  closes: Map<string, number[]>;
  /**
   * Each symbol's own bars, unaligned. Betas read these when present: the
   * aligned dates are the intersection over every holding, so one recent
   * listing would cut every series short of betaOf's minimum.
   */
  bars?: Map<string, DailyBar[]>;
}

export interface StressContext extends StressPricingOptions {
  /** Underlying price per positionKey (options only need it). */
  prices: Map<string, number>;
  /** Beta vs SPY per positionKey; a key that's missing reads 1. */
  betas: Map<string, number>;
  /** Pricing instant (ms) for options; default now. */
  nowMs?: number;
}

// ── Constants ──

/** The SPX scenarios' benchmark series. */
export const BENCH = 'SPY';

/** Futures roots that move in the SPX rows, each by its beta vs SPY. */
export const EQUITY_INDEX_ROOTS = new Set(['/ES', '/MES', '/NQ', '/MNQ', '/RTY', '/M2K', '/YM', '/MYM']);

/** The S&P itself: beta 1 by definition, whatever the bars say. */
const SP500_ROOTS = new Set(['/ES', '/MES']);
const SP500_KEYS = new Set([BENCH, '$SPX.X', '$XSP.X']);

/** Duration approximation for the rates row. */
export const RATE_DURATIONS: Record<string, number> = { '/ZN': 7, '/ZB': 17, '/ZT': 2 };

export const COMMODITY_ROOTS = new Set([
  '/GC', '/MGC', '/SI', '/SIL', '/CL', '/MCL', '/NG', '/HG', '/PL', '/PA', '/ZW', '/ZC', '/ZS', '/ZL',
]);

/**
 * Option roots on cash indexes → the TradeStation symbol of the index.
 * TradeStation can report an SPXW position's underlying as the bare root
 * ("SPXW") or "$SPXW.X", Schwab as "$SPX"; none of those has daily bars.
 * Mini/micro indexes on another scale (XND, MRUT) are left out on purpose.
 */
export const INDEX_UNDERLYINGS: Record<string, string> = {
  SPX: '$SPX.X', SPXW: '$SPX.X', SPXPM: '$SPX.X', XSP: '$XSP.X',
  NDX: '$NDX.X', NDXP: '$NDX.X', RUT: '$RUT.X', RUTW: '$RUT.X',
  VIX: '$VIX.X', VIXW: '$VIX.X', DJX: '$DJX.X', OEX: '$OEX.X', XEO: '$OEX.X',
};

// ── Positions ──

/** The cash-index symbol behind an index-option underlying ($SPX, SPXW, $SPXW.X → $SPX.X); null otherwise. */
export function indexUnderlying(symbol: string): string | null {
  const root = symbol.trim().toUpperCase().replace(/^[$^]/, '').replace(/\.X$/, '');
  return INDEX_UNDERLYINGS[root] ?? null;
}

/** The price series a position moves with: an option's underlying, a future's root, else the symbol. */
export function positionKey(pos: UnifiedPosition): string {
  if (pos.assetType === 'option') {
    const u = pos.underlyingSymbol ?? pos.symbol;
    return indexUnderlying(u) ?? u;
  }
  if (pos.assetType === 'future') return getFuturesRootSymbol(pos.symbol);
  return pos.symbol;
}

/** Unique positionKeys, sorted. */
export function extractUnderlyings(positions: UnifiedPosition[]): string[] {
  return [...new Set(positions.map(positionKey))].sort();
}

/** Futures root of a future or of an option on futures; null for anything else. */
export function futuresRootOf(pos: UnifiedPosition): string | null {
  if (pos.assetType === 'future') return getFuturesRootSymbol(pos.symbol);
  if (pos.assetType === 'option' && pos.underlyingSymbol?.startsWith('/')) {
    return getFuturesRootSymbol(pos.underlyingSymbol);
  }
  return null;
}

/** Contract multiplier of an option: its own if carried, else its futures underlying's, else 100. */
export function optionMultiplier(pos: UnifiedPosition): number {
  if (pos.contractMultiplier != null && pos.contractMultiplier > 0) return pos.contractMultiplier;
  const u = pos.underlyingSymbol;
  if (u?.startsWith('/')) {
    const m = FUTURES_MULTIPLIERS[canonicalFuturesRoot(u)]?.multiplier;
    if (m) return m;
  }
  return 100;
}

/** An option's delta, or ±0.5 by call/put when the chain gave none or a sentinel (|delta| > 1, e.g. −999). */
export function optionDelta(pos: UnifiedPosition): { delta: number; assumed: boolean } {
  const d = pos.greeks?.delta;
  if (d != null && Number.isFinite(d) && Math.abs(d) <= 1) return { delta: d, assumed: false };
  return { delta: pos.optionType === 'put' ? -0.5 : 0.5, assumed: true };
}

/** An option's gamma per unit, when the chain gave a real one with a real delta; else 0 (delta only). */
export function optionGamma(pos: UnifiedPosition): number {
  if (optionDelta(pos).assumed) return 0;
  const g = pos.greeks?.gamma;
  return g != null && Number.isFinite(g) && g >= 0 ? g : 0;
}

/** Signed dollar exposure of one position (see the header). */
export function positionExposure(pos: UnifiedPosition, underlyingPx?: number | null): Exposure {
  const key = positionKey(pos);
  if (pos.assetType === 'option') {
    const { delta, assumed } = optionDelta(pos);
    let px = underlyingPx != null && Number.isFinite(underlyingPx) && underlyingPx > 0 ? underlyingPx : null;
    const assumedPrice = px == null;
    if (px == null) px = pos.strikePrice != null && pos.strikePrice > 0 ? pos.strikePrice : 0;
    return { key, dollars: delta * pos.quantity * optionMultiplier(pos) * px, px, assumedDelta: assumed, assumedPrice };
  }
  const px = Math.abs(pos.currentPrice);
  if (pos.assetType === 'future') {
    const mult = pos.contractMultiplier ?? getFuturesMultiplier(pos.symbol);
    return { key, dollars: px * pos.quantity * mult, px, assumedDelta: false, assumedPrice: false };
  }
  return { key, dollars: px * pos.quantity, px, assumedDelta: false, assumedPrice: false };
}

/** Delta-adjusted notional: positionExposure's dollars. */
export function positionNotional(pos: UnifiedPosition, underlyingPx?: number | null): number {
  return positionExposure(pos, underlyingPx).dollars;
}

/**
 * P&L of an option when its underlying moves by `pct` (a fraction) from `px`,
 * at day 0. With `priced`, the option is repriced (Black-76 at the moved
 * price, same vol, same time to expiry); without, it moves by delta alone.
 * Either way the change per unit is floored at the whole premium (an option is
 * never worth less than 0), × qty × multiplier: long, the loss stops at the
 * premium paid; short, the gain stops at the premium received.
 */
export function optionMovePnl(pos: UnifiedPosition, px: number, pct: number, priced?: OptionPricing | null): number {
  const premium = Math.abs(pos.currentPrice);
  const floor = Number.isFinite(premium) && premium > 0 ? premium : 0;
  let dV: number;
  if (priced) {
    const S1 = Math.max(priced.model.S * (1 + pct), 0);
    dV = repricedChange(priced.model, priced.base, floor, S1, priced.T0, priced.model.sigma);
  } else {
    dV = optionDelta(pos).delta * px * pct;
    if (floor > 0) dV = Math.max(dV, -floor);
  }
  return dV * pos.quantity * optionMultiplier(pos);
}

/** Price an option for the stress rows (null: not priceable — delta only, or a VIX option left out). */
export function priceForStress(
  pos: UnifiedPosition,
  px: number | null,
  ctx: StressPricingOptions & { nowMs: number },
): { pricing: OptionPricing | null; vixUnpriced: boolean } {
  const key = positionKey(pos);
  const expDate = (pos.expirationDate ?? '').slice(0, 10);
  const res = resolveOption(pos, px, {
    nowMs: ctx.nowMs,
    r: ctx.r ?? 0.04,
    expiryMs: ctx.expiryMs,
    iv30: ctx.iv30?.get(key) ?? null,
    vixForward: ctx.vixForwards?.get(expDate) ?? null,
  });
  if (res.model && res.base != null) return { pricing: { model: res.model, base: res.base, T0: res.T0 }, vixUnpriced: false };
  return { pricing: null, vixUnpriced: res.vix };
}

/** The VaR's denominator: Σ |market value|, futures at |notional| (margin isn't size). */
export function grossValue(positions: UnifiedPosition[]): number {
  return positions.reduce(
    (sum, p) => sum + (p.assetType === 'future' ? Math.abs(positionNotional(p)) : Math.abs(p.marketValue)),
    0,
  );
}

// ── Market data ──

/**
 * Underlying price per option key: a held stock's or future's live price,
 * else the last aligned close (futures closes put on the CME scale).
 */
export function underlyingPrices(positions: UnifiedPosition[], closes: Map<string, number[]>): Map<string, number> {
  const live = new Map<string, number>();
  for (const p of positions) {
    const px = Math.abs(p.currentPrice);
    if (!(px > 0)) continue;
    if (p.assetType === 'equity') live.set(p.symbol.toUpperCase(), px);
    else if (p.assetType === 'future') live.set(p.symbol.toUpperCase(), px);
  }
  const out = new Map<string, number>();
  for (const p of positions) {
    if (p.assetType !== 'option') continue;
    const key = positionKey(p);
    if (out.has(key)) continue;
    let px = live.get(key.toUpperCase()) ?? null;
    if (px == null) {
      const series = closes.get(key) ?? [];
      // TradeStation's barcharts send Close as a string (price-history.ts passes it through): coerce,
      // or every option's underlying price fails the finite check and falls back to its strike.
      const last = series.length ? Number(series[series.length - 1]) : null;
      if (last != null && last > 0) px = key.startsWith('/') ? tsFuturesPriceToCme(key, last) : last;
    }
    if (px != null && Number.isFinite(px) && px > 0) out.set(key, px);
  }
  return out;
}

/**
 * OLS beta of each series vs the benchmark's (betaOf aligns the two by date).
 * Each symbol's own bars when `history.bars` has them, else the aligned
 * closes; series without enough data are left out.
 */
export function betasVs(history: AlignedHistory, bench = BENCH, minObs = 40): Map<string, number> {
  const out = new Map<string, number>();
  const { dates, closes } = history;
  const seriesOf = (sym: string): DailyBar[] => {
    const own = history.bars?.get(sym);
    if (own && own.length > 0) return own;
    const c = closes.get(sym) ?? [];
    return c.length === dates.length ? dates.map((date, i) => ({ date, close: c[i] })) : [];
  };
  const benchBars = seriesOf(bench);
  if (benchBars.length === 0) return out;
  const symbols = new Set([...closes.keys(), ...(history.bars?.keys() ?? [])]);
  for (const sym of symbols) {
    if (sym === bench) { out.set(sym, 1); continue; }
    const series = seriesOf(sym);
    if (series.length === 0) continue;
    const beta = betaOf(series, benchBars, minObs);
    if (beta != null && Number.isFinite(beta)) out.set(sym, beta);
  }
  return out;
}

export function simpleReturns(prices: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < prices.length; i++) out.push(prices[i] / prices[i - 1] - 1);
  return out;
}

/**
 * Daily dollar P&L of today's exposures under each historical day's returns:
 * Σ_k exposure_k × return_k,t over keys that have returns, aligned on the
 * most recent day.
 */
export function pnlSeries(exposureByKey: Map<string, number>, returnsByKey: Map<string, number[]>): number[] {
  const keys = [...exposureByKey.keys()].filter((k) => (returnsByKey.get(k)?.length ?? 0) > 0);
  const n = keys.length ? Math.min(...keys.map((k) => returnsByKey.get(k)!.length)) : 0;
  const out: number[] = [];
  for (let t = 0; t < n; t++) {
    let sum = 0;
    for (const k of keys) {
      const r = returnsByKey.get(k)!;
      sum += exposureByKey.get(k)! * r[r.length - n + t];
    }
    out.push(sum);
  }
  return out;
}

/** Linear-interpolated percentile of an ascending array (p in 0–100). */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (p / 100) * (sorted.length - 1);
  const lower = Math.floor(idx);
  const upper = Math.ceil(idx);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (idx - lower);
}

export function buildHistogram(returns: number[], bucketCount = 30): { bucket: number; count: number }[] {
  if (returns.length === 0) return [];
  const min = Math.min(...returns);
  const max = Math.max(...returns);
  const range = max - min || 0.01;
  const width = range / bucketCount;
  const bins = new Array(bucketCount).fill(0);
  for (const r of returns) {
    const idx = Math.min(Math.floor((r - min) / width), bucketCount - 1);
    bins[idx]++;
  }
  return bins.map((count, i) => ({
    bucket: +((min + (i + 0.5) * width) * 100).toFixed(2), // as percentage
    count,
  }));
}

// ── Stress ──

/** Predefined stress scenarios over corrected exposures. */
export function computeStressScenarios(
  positions: UnifiedPosition[],
  portfolioValue: number,
  ctx: StressContext,
): StressScenario[] {
  const nowMs = ctx.nowMs ?? Date.now();
  const legs = positions.map((pos) => {
    const px = ctx.prices.get(positionKey(pos)) ?? null;
    const priced = pos.assetType === 'option' ? priceForStress(pos, px, { ...ctx, nowMs }) : { pricing: null, vixUnpriced: false };
    return { pos, root: futuresRootOf(pos), ...positionExposure(pos, px), ...priced };
  });
  type Leg = (typeof legs)[number];
  const pctOf = (pnl: number) => (portfolioValue ? +((pnl / portfolioValue) * 100).toFixed(2) : 0);

  /** P&L of a leg when its underlying moves by `pct`: linear, options repriced with the premium floor. */
  const legMove = (leg: Leg, pct: number): number | null => {
    if (leg.pos.assetType !== 'option') return leg.dollars * pct;
    if (leg.vixUnpriced) return null;
    return optionMovePnl(leg.pos, leg.px, pct, leg.pricing);
  };

  /** Sum `move(leg)` over legs it applies to (null = not in the scenario). */
  const scenario = (name: string, description: string, move: (leg: Leg) => number | null): StressScenario => {
    let pnl = 0, affected = 0, assumedDelta = 0, linear = 0;
    for (const leg of legs) {
      const d = move(leg);
      if (d == null) continue;
      pnl += d;
      affected++;
      if (leg.pos.assetType === 'option' && !leg.pricing) {
        linear++;
        if (leg.assumedDelta) assumedDelta++;
      }
    }
    return {
      name,
      description,
      estimatedPnL: +pnl.toFixed(0),
      estimatedPnLPercent: pctOf(pnl),
      affectedPositions: affected,
      assumedDeltaCount: assumedDelta,
      linearOptionCount: linear,
    };
  };

  /**
   * SPX x%: stocks, options and equity-index futures (and options on them) by
   * their underlying's beta vs SPY — 1 for the S&P itself, 1 (counted) without
   * enough history. Other futures sit these rows out.
   */
  const spx = (name: string, description: string, shock: number): StressScenario => {
    let assumedBeta = 0;
    const s = scenario(name, description, (leg) => {
      if (leg.root && !EQUITY_INDEX_ROOTS.has(leg.root)) return null;
      let beta = (leg.root ? SP500_ROOTS.has(leg.root) : SP500_KEYS.has(leg.key)) ? 1 : ctx.betas.get(leg.key);
      if (beta == null) { beta = 1; assumedBeta++; }
      return legMove(leg, beta * shock);
    });
    return { ...s, assumedBetaCount: assumedBeta };
  };

  return [
    spx('SPX -5%', 'Broad equity selloff: stocks, options and index futures by beta vs SPY', -0.05),
    spx('SPX -10%', 'Severe correction: stocks, options and index futures by beta vs SPY', -0.10),
    scenario('Rates +50bp', 'Interest rates rise 50 basis points', (leg) => {
      const dur = leg.root ? RATE_DURATIONS[leg.root] : undefined;
      // Price change ≈ −duration × rate change.
      return dur ? legMove(leg, -dur * 0.005) : null;
    }),
    scenario('Vol Spike +10pt', 'Implied volatility increases 10 points', (leg) => {
      if (leg.pos.assetType !== 'option' || leg.vixUnpriced) return null;
      if (leg.pricing) {
        const { model, base, T0 } = leg.pricing;
        return (optionValue(model, model.S, T0, model.sigma + 0.10) - base) * leg.pos.quantity * optionMultiplier(leg.pos);
      }
      const vega = leg.pos.greeks?.vega;
      // vega is per contract-unit per 1pt IV change; a negative one is a sentinel (−999), not a vega.
      return vega != null && Number.isFinite(vega) && vega > 0
        ? vega * leg.pos.quantity * optionMultiplier(leg.pos) * 10
        : null;
    }),
    scenario('Commodities -15%', 'Broad commodity selloff, 15% decline', (leg) =>
      leg.root && COMMODITY_ROOTS.has(leg.root) ? legMove(leg, -0.15) : null),
  ];
}

// ── VaR ──

export function emptyVarResult(now = new Date()): VarResult {
  return {
    portfolioValue: 0,
    historicalVaR: { confidence95: 0, confidence99: 0, confidence95Pct: 0, confidence99Pct: 0 },
    parametricVaR: { confidence95: 0, confidence99: 0, confidence95Pct: 0, confidence99Pct: 0, dailyVolatility: 0 },
    stressScenarios: [],
    returnDistribution: [],
    asOf: now.toISOString(),
    grossExposure: 0,
    netExposure: 0,
    uncoveredExposure: 0,
    assumedDeltaCount: 0,
    assumedPriceCount: 0,
    observations: 0,
  };
}

/** Historical + parametric VaR and the stress rows from positions and their aligned closes. */
export function varFromHistory(
  positions: UnifiedPosition[],
  history: AlignedHistory,
  now = new Date(),
  /** Account NAV; the percent fields divide by it when given (gross value prices options at premium). */
  nav?: number | null,
  /** Option repricing inputs for the stress rows (r, 30-day IVs, expiry instants, VIX forwards). */
  pricing: StressPricingOptions = {},
): VarResult {
  const portfolioValue = nav != null && Number.isFinite(nav) && nav > 0 ? nav : grossValue(positions);
  const prices = underlyingPrices(positions, history.closes);
  const betas = betasVs(history);

  const exposureByKey = new Map<string, number>();
  let gross = 0, net = 0, assumedDelta = 0, assumedPrice = 0;
  for (const pos of positions) {
    const e = positionExposure(pos, prices.get(positionKey(pos)));
    exposureByKey.set(e.key, (exposureByKey.get(e.key) ?? 0) + e.dollars);
    gross += Math.abs(e.dollars);
    net += e.dollars;
    if (e.assumedDelta) assumedDelta++;
    if (e.assumedPrice) assumedPrice++;
  }

  const returnsByKey = new Map<string, number[]>();
  for (const [k, series] of history.closes) returnsByKey.set(k, simpleReturns(series));
  let uncovered = 0;
  for (const [k, v] of exposureByKey) if ((returnsByKey.get(k)?.length ?? 0) === 0) uncovered += Math.abs(v);

  const pnl = pnlSeries(exposureByKey, returnsByKey);
  const sorted = [...pnl].sort((a, b) => a - b);
  const var95 = percentile(sorted, 5);
  const var99 = percentile(sorted, 1);

  const mean = pnl.reduce((s, v) => s + v, 0) / (pnl.length || 1);
  const variance = pnl.reduce((s, v) => s + (v - mean) ** 2, 0) / (pnl.length - 1 || 1);
  const sigma = Math.sqrt(variance);
  const paramVar95 = mean - 1.645 * sigma;
  const paramVar99 = mean - 2.326 * sigma;

  const pv = portfolioValue;
  const pctOf = (dollars: number) => (pv ? +((dollars / pv) * 100).toFixed(2) : 0);

  return {
    portfolioValue: +pv.toFixed(0),
    historicalVaR: {
      confidence95: +var95.toFixed(0),
      confidence99: +var99.toFixed(0),
      confidence95Pct: pctOf(var95),
      confidence99Pct: pctOf(var99),
    },
    parametricVaR: {
      confidence95: +paramVar95.toFixed(0),
      confidence99: +paramVar99.toFixed(0),
      confidence95Pct: pctOf(paramVar95),
      confidence99Pct: pctOf(paramVar99),
      dailyVolatility: pv ? +((sigma / pv) * 100).toFixed(3) : 0,
    },
    stressScenarios: computeStressScenarios(positions, pv, { ...pricing, prices, betas, nowMs: now.getTime() }),
    returnDistribution: buildHistogram(pv ? pnl.map((x) => x / pv) : []),
    asOf: now.toISOString(),
    grossExposure: +gross.toFixed(0),
    netExposure: +net.toFixed(0),
    uncoveredExposure: +uncovered.toFixed(0),
    assumedDeltaCount: assumedDelta,
    assumedPriceCount: assumedPrice,
    observations: pnl.length,
  };
}
