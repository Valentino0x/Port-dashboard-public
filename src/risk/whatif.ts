/**
 * What-if risk graph (pure): the book's P&L as QQQ or gold moves −15%…+10% in
 * 1% steps, at day 0 / +1 / +5 / +20 sessions and implied vol shifted
 * −10 / −5 / 0 / +5 / +10 points. whatif-live.ts gathers the inputs.
 *
 * Moves:
 *   QQQ axis   stocks, ETFs and options by their underlying's beta vs QQQ;
 *              /NQ /MNQ (and $NDX options) 1; other equity-index futures by
 *              their own beta; every other future 0.
 *   gold axis  /GC /MGC (and options on them) 1; gold ETFs and gold miners
 *              by their beta vs /GC; everything else 0.
 *   A missing beta reads 1 on the QQQ axis and for a gold-linked name, and
 *   is flagged. A move never takes a price below zero (β·m ≥ −100%).
 *
 * Stocks and futures move linearly: exposure (var-math positionExposure) ×
 * β × m. Options are repriced (option-model.ts: Black-76, the IV chain, the
 * mark check, intrinsic at expiry), T shrinking with the horizon to the
 * expiry's 4 PM ET. P&L = qty × multiplier × (value(S', T_h, σ + Δσ) −
 * value(S, T_0, σ)), floored at −mark per unit, so the day-0 / no-move /
 * no-shift point is exactly 0 and a long never loses more than it's worth.
 * Short options carry their negative quantity, so the signs follow. An option
 * the model can't price moves linearly by delta (no decay, no vega), flagged —
 * except a VIX option, which is left out rather than moved by a spot-based
 * delta. A VIX option with its expiry's forward moves that forward by spot
 * VIX's beta (undamped, flagged).
 *
 * Underlying prices carry their source; an option priced off a last close
 * older than today (no live quote) is flagged, and so is a hedge price.
 */
import type { PortfolioGreeks, UnifiedPosition } from '../brokers/types';
import { optionValue, repricedChange, resolveOption, YEAR_MS, type IvSource, type OptionModel } from './option-model';
import { EQUITY_INDEX_ROOTS, futuresRootOf, optionDelta, optionMultiplier, positionExposure, positionKey } from './var-math';

export { optionValue, pickIv, type IvSource, type OptionModel } from './option-model';

// ── Constants ────────────────────────────────────────────────────────────────

export const MOVES: number[] = Array.from({ length: 26 }, (_, i) => i - 15); // −15 … +10 (percent)
export const HORIZONS = [0, 1, 5, 20] as const;
export const IV_SHIFTS = [-10, -5, 0, 5, 10] as const;

export type Axis = 'qqq' | 'gold';

/** Futures roots that move one-for-one on each axis. */
const QQQ_UNIT_ROOTS = new Set(['/NQ', '/MNQ']);
const QQQ_UNIT_KEYS = new Set(['QQQ', '$NDX.X']);
const GOLD_UNIT_ROOTS = new Set(['/GC', '/MGC']);

/** Gold ETFs and gold miners: the names that move on the gold axis by beta. */
export const GOLD_LINKED = new Set([
  'GLD', 'IAU', 'GLDM', 'SGOL', 'AAAU', 'BAR', 'OUNZ', 'IAUM', 'UGL', 'DGP', 'PHYS',
  'GDX', 'GDXJ', 'RING', 'SGDM', 'SGDJ', 'GOAU', 'NUGT', 'JNUG',
  'NEM', 'AEM', 'B', 'GOLD', 'KGC', 'AU', 'GFI', 'WPM', 'FNV', 'RGLD', 'AGI', 'EGO', 'IAG', 'HMY',
  'NGD', 'BTG', 'OR', 'SSRM', 'EQX', 'DRD', 'CDE', 'IAUX', 'ORLA', 'SA', 'PPTA', 'TFPM', 'OGC',
]);

export function isGoldLinked(key: string): boolean {
  return GOLD_UNIT_ROOTS.has(key) || GOLD_LINKED.has(key.toUpperCase());
}

// ── Inputs / outputs ─────────────────────────────────────────────────────────

/** Where an underlying or hedge price came from. */
export type PriceSource = 'quote' | 'held' | 'close';

export interface PriceInfo {
  source: PriceSource;
  /** The last close's date for 'close'. */
  asOf: string | null;
  /** A last close older than today's session: the price may be a day or more behind. */
  stale: boolean;
}

export interface HedgePrice extends PriceInfo {
  price: number | null;
}

export interface WhatIfInputs {
  /** Live positions (crypto is dropped here). */
  positions: UnifiedPosition[];
  now: Date;
  /** Underlying price per positionKey (needed for options). */
  prices: Map<string, number>;
  /** Where each of `prices` came from; a key missing here counts as live. */
  priceInfo?: Map<string, PriceInfo>;
  /** Beta vs QQQ / vs /GC per positionKey (or futures root). */
  betasQqq: Map<string, number>;
  betasGold: Map<string, number>;
  /** Latest 30-day ATM IV (decimal) per underlying, the third IV source. */
  iv30: Map<string, number>;
  /** VIX forwards by expiry date (YYYY-MM-DD), for VIX options. */
  vixForwards?: Map<string, number>;
  /** Continuously compounded rate for F = S·e^{rT} and discounting. */
  r: number;
  /** Where r came from, for the UI. */
  rSource?: string;
  /** Epoch ms of each horizon: [now, close of session +1, +5, +20]. */
  horizonMs: number[];
  /** Epoch ms of an option's expiry (its date at 4 PM ET). */
  expiryMs: (ymd: string) => number;
  /** Prices for the client-side hedge lines (a bare number = live). */
  hedgePrices?: { MNQ?: number | HedgePrice | null; MGC?: number | HedgePrice | null };
  snapshotGreeks?: PortfolioGreeks | null;
}

export interface WhatIfPosition {
  id: string;
  symbol: string;
  accountTag: string;
  assetType: UnifiedPosition['assetType'];
  key: string;
  quantity: number;
  beta: { qqq: number; gold: number };
  betaAssumed: { qqq: boolean; gold: boolean };
  /** Options only. */
  iv: number | null;
  ivSource: IvSource | null;
  underlyingPx: number | null;
  /** Options only: where underlyingPx came from. */
  underlyingSource: PriceInfo | null;
  modelValue: number | null;
  mark: number | null;
  /** Day 0, IV unchanged: P&L at −10% on each axis. */
  pnlMinus10: { qqq: number; gold: number };
  flags: string[];
}

export interface WhatIfAxisResult {
  axis: Axis;
  label: string;
  /** Percent moves, −15 … +10. */
  moves: number[];
  /** grid[ivIndex][horizonIndex][moveIndex] = P&L in $. */
  grid: number[][][];
  /** $ P&L per +1% at day 0, IV unchanged (central difference). */
  dollarsPerPct: number;
}

export interface HedgeSpec {
  key: 'MNQ' | 'MGC';
  label: string;
  multiplier: number;
  price: number | null;
  /** Where the price came from; null when there is none. */
  priceSource: PriceSource | null;
  priceAsOf: string | null;
  /** The price is a last close older than today. */
  stale: boolean;
  beta: { qqq: number; gold: number };
}

export interface WhatIfResult {
  asOf: string;
  horizons: number[];
  horizonDates: string[];
  ivShifts: number[];
  r: number;
  rSource: string;
  axes: { qqq: WhatIfAxisResult; gold: WhatIfAxisResult };
  positions: WhatIfPosition[];
  flagged: { symbol: string; accountTag: string; reason: string }[];
  /** Option underlyings priced off an old last close (no live quote). */
  staleUnderlyings: { key: string; asOf: string | null }[];
  greeks: {
    snapshot: PortfolioGreeks | null;
    /** From the model: delta in shares-equivalent (stocks qty + options Δ×qty×mult), gamma per $1, theta $/day, vega $/vol pt. */
    model: { delta: number; gamma: number; theta: number; vega: number; optionCount: number };
  };
  hedges: HedgeSpec[];
}

// ── Betas ────────────────────────────────────────────────────────────────────

/** A position's beta on an axis (see the header) and whether it was assumed. */
export function axisBeta(
  pos: UnifiedPosition,
  axis: Axis,
  betasQqq: Map<string, number>,
  betasGold: Map<string, number>,
): { beta: number; assumed: boolean } {
  const root = futuresRootOf(pos);
  const key = positionKey(pos);
  if (axis === 'qqq') {
    if (root) {
      if (QQQ_UNIT_ROOTS.has(root)) return { beta: 1, assumed: false };
      if (!EQUITY_INDEX_ROOTS.has(root)) return { beta: 0, assumed: false };
      const b = betasQqq.get(root);
      return b != null ? { beta: b, assumed: false } : { beta: 1, assumed: true };
    }
    if (QQQ_UNIT_KEYS.has(key)) return { beta: 1, assumed: false };
    const b = betasQqq.get(key);
    return b != null ? { beta: b, assumed: false } : { beta: 1, assumed: true };
  }
  const k = root ?? key;
  if (GOLD_UNIT_ROOTS.has(k)) return { beta: 1, assumed: false };
  if (!isGoldLinked(k)) return { beta: 0, assumed: false };
  const b = betasGold.get(k);
  return b != null ? { beta: b, assumed: false } : { beta: 1, assumed: true };
}

// ── Core ─────────────────────────────────────────────────────────────────────

interface Leg {
  pos: UnifiedPosition;
  key: string;
  beta: { qqq: number; gold: number };
  /** Linear legs: signed $ exposure. Options priced linearly by delta use their dollar delta. */
  dollars: number;
  model: OptionModel | null;
  /** qty × multiplier (options). */
  qtyMult: number;
  expiry: number;
  base: number;
  /** Options: |mark| per unit, the floor on a repriced or linear option's change. */
  mark: number;
}

/** P&L of one leg for a move fraction `m` on an axis, horizon time `hMs`, vol shift `dv` (decimal). */
function legPnl(leg: Leg, axis: Axis, m: number, hMs: number, dv: number): number {
  const move = Math.max(leg.beta[axis] * m, -1);
  if (!leg.model) {
    // Linear (stocks, futures, options by delta). An option's linear loss stops at its mark.
    if (leg.qtyMult !== 0 && leg.mark > 0) {
      const perUnit = (leg.dollars * move) / leg.qtyMult;
      return leg.qtyMult * Math.max(perUnit, -leg.mark);
    }
    return leg.dollars * move;
  }
  const S1 = leg.model.S * (1 + move);
  const T1 = Math.max(0, (leg.expiry - hMs) / YEAR_MS);
  return leg.qtyMult * repricedChange(leg.model, leg.base, leg.mark, S1, T1, leg.model.sigma + dv);
}

function hedgePrice(v: number | HedgePrice | null | undefined): HedgePrice {
  if (v == null) return { price: null, source: 'close', asOf: null, stale: false };
  if (typeof v === 'number') return { price: v, source: 'quote', asOf: null, stale: false };
  return v;
}

export function computeWhatIf(inp: WhatIfInputs): WhatIfResult {
  const positions = inp.positions.filter((p) => p.assetType !== 'crypto');
  const nowMs = inp.now.getTime();
  const legs: Leg[] = [];
  const rows: WhatIfPosition[] = [];
  const flagged: WhatIfResult['flagged'] = [];
  const stale = new Map<string, string | null>();
  let mDelta = 0, mGamma = 0, mTheta = 0, mVega = 0, optionCount = 0;

  for (const pos of positions) {
    const key = positionKey(pos);
    const bq = axisBeta(pos, 'qqq', inp.betasQqq, inp.betasGold);
    const bg = axisBeta(pos, 'gold', inp.betasQqq, inp.betasGold);
    const flags: string[] = [];
    if (bq.assumed) flags.push('beta vs QQQ assumed 1 (no bars)');
    if (bg.assumed && bg.beta !== 0) flags.push('beta vs gold assumed 1 (no bars)');
    const beta = { qqq: bq.beta, gold: bg.beta };

    let leg: Leg;
    let iv: number | null = null;
    let ivSource: IvSource | null = null;
    let modelValue: number | null = null;
    let underlyingPx: number | null = null;
    let underlyingSource: PriceInfo | null = null;

    if (pos.assetType === 'option') {
      optionCount++;
      const S = inp.prices.get(key) ?? null;
      underlyingPx = S;
      underlyingSource = S != null ? inp.priceInfo?.get(key) ?? { source: 'quote', asOf: null, stale: false } : null;
      if (underlyingSource?.stale) {
        flags.push(`underlying ${key} from the last close ${underlyingSource.asOf ?? '?'} (no live quote)`);
        stale.set(key, underlyingSource.asOf);
      }
      const mult = optionMultiplier(pos);
      const mark = Math.abs(pos.currentPrice);
      const expDate = (pos.expirationDate ?? '').slice(0, 10);
      const res = resolveOption(pos, S, {
        nowMs, r: inp.r, expiryMs: inp.expiryMs, iv30: inp.iv30.get(key), vixForward: inp.vixForwards?.get(expDate) ?? null,
      });
      flags.push(...res.flags);
      iv = res.iv;
      ivSource = res.ivSource;
      if (res.model && res.base != null) {
        const model = res.model;
        const base = res.base;
        modelValue = base;
        if (res.vix) {
          underlyingPx = model.S;
          flags.push(`VIX forward ${model.S.toFixed(2)} moved by spot VIX's beta (undamped)`);
        }
        leg = { pos, key, beta, dollars: 0, model, qtyMult: pos.quantity * mult, expiry: res.expiry, base, mark };
        // Model Greeks (finite differences), in the snapshot's units.
        const Sm = model.S;
        const T0 = res.T0;
        const h = Math.max(Sm * 0.001, 0.01);
        const up = optionValue(model, Sm + h, T0, model.sigma);
        const dn = optionValue(model, Sm - h, T0, model.sigma);
        mDelta += ((up - dn) / (2 * h)) * pos.quantity * mult;
        mGamma += ((up - 2 * base + dn) / (h * h)) * pos.quantity * mult;
        mTheta += (optionValue(model, Sm, Math.max(0, T0 - 1 / 365), model.sigma) - base) * pos.quantity * mult;
        mVega += (optionValue(model, Sm, T0, model.sigma + 0.01) - base) * pos.quantity * mult;
      } else if (res.vix) {
        // Never by Schwab's spot-based delta: left out (res.flags says why).
        leg = { pos, key, beta: { qqq: 0, gold: 0 }, dollars: 0, model: null, qtyMult: 0, expiry: res.expiry, base: 0, mark };
      } else {
        if (S == null) flags.push('no underlying price: linear by delta at the strike');
        const e = positionExposure(pos, S);
        leg = { pos, key, beta, dollars: e.dollars, model: null, qtyMult: pos.quantity * mult, expiry: res.expiry, base: 0, mark };
        mDelta += optionDelta(pos).delta * pos.quantity * mult;
        flags.push('no IV: moves linearly by delta (no decay, no vega)');
        if (e.assumedDelta) flags.push('delta assumed ±0.5');
      }
    } else {
      const e = positionExposure(pos);
      leg = { pos, key, beta, dollars: e.dollars, model: null, qtyMult: 0, expiry: 0, base: 0, mark: 0 };
      if (pos.assetType === 'equity') mDelta += pos.quantity;
    }
    legs.push(leg);
    rows.push({
      id: pos.id,
      symbol: pos.symbol,
      accountTag: pos.accountTag,
      assetType: pos.assetType,
      key,
      quantity: pos.quantity,
      beta: leg.beta,
      betaAssumed: { qqq: bq.assumed, gold: bg.assumed && bg.beta !== 0 },
      iv,
      ivSource,
      underlyingPx,
      underlyingSource,
      modelValue,
      mark: pos.assetType === 'option' ? Math.abs(pos.currentPrice) : null,
      // + 0 turns a −0 (beta 0 × a fall) into 0.
      pnlMinus10: { qqq: legPnl(leg, 'qqq', -0.1, nowMs, 0) + 0, gold: legPnl(leg, 'gold', -0.1, nowMs, 0) + 0 },
      flags,
    });
    for (const f of flags) flagged.push({ symbol: pos.symbol, accountTag: pos.accountTag, reason: f });
  }

  const horizonMs = HORIZONS.map((_, i) => inp.horizonMs[i] ?? nowMs);
  const axisResult = (axis: Axis, label: string): WhatIfAxisResult => {
    const grid = IV_SHIFTS.map((dv) =>
      horizonMs.map((hMs, hi) =>
        MOVES.map((pct) => {
          let sum = 0;
          for (const leg of legs) sum += legPnl(leg, axis, pct / 100, hi === 0 ? nowMs : hMs, dv / 100);
          return Math.round(sum);
        }),
      ),
    );
    let up = 0, dn = 0;
    for (const leg of legs) { up += legPnl(leg, axis, 0.01, nowMs, 0); dn += legPnl(leg, axis, -0.01, nowMs, 0); }
    return { axis, label, moves: MOVES, grid, dollarsPerPct: Math.round((up - dn) / 2) };
  };

  const hedge = (key: 'MNQ' | 'MGC', label: string, multiplier: number, beta: { qqq: number; gold: number }): HedgeSpec => {
    const hp = hedgePrice(inp.hedgePrices?.[key]);
    return {
      key, label, multiplier, beta,
      price: hp.price,
      priceSource: hp.price != null ? hp.source : null,
      priceAsOf: hp.asOf,
      stale: hp.price != null && hp.stale,
    };
  };

  return {
    asOf: inp.now.toISOString(),
    horizons: [...HORIZONS],
    horizonDates: horizonMs.map((ms) => new Date(ms).toISOString()),
    ivShifts: [...IV_SHIFTS],
    r: inp.r,
    rSource: inp.rSource ?? 'given',
    axes: { qqq: axisResult('qqq', 'QQQ'), gold: axisResult('gold', 'Gold (/GC)') },
    positions: rows,
    flagged,
    staleUnderlyings: [...stale].map(([key, asOf]) => ({ key, asOf })),
    greeks: {
      snapshot: inp.snapshotGreeks ?? null,
      model: { delta: mDelta, gamma: mGamma, theta: mTheta, vega: mVega, optionCount },
    },
    hedges: [
      hedge('MNQ', 'MNQ (Micro Nasdaq, $2/pt)', 2, { qqq: 1, gold: 0 }),
      hedge('MGC', 'MGC (Micro Gold, 10 oz)', 10, { qqq: 0, gold: 1 }),
    ],
  };
}

/** The hedge line: N contracts × multiplier × price × beta × move (fraction). Linear, the same at every horizon. */
export function hedgePnl(contracts: number, spec: Pick<HedgeSpec, 'multiplier' | 'price' | 'beta'>, axis: Axis, movePct: number): number {
  if (!spec.price || !Number.isFinite(contracts)) return 0;
  return contracts * spec.multiplier * spec.price * spec.beta[axis] * (movePct / 100);
}
