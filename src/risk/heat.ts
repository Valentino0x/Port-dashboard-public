/**
 * Portfolio heat — turns the position list into decisions:
 *   per position: stop (broker resting order, else the trader's plan), risk if
 *   stopped, R-multiple now, days held, exposure % NAV, and any limit breach;
 *   portfolio: total open risk vs NAV, unstopped exposure, single-name
 *   concentration, and the list of breaches against the configured limits.
 *
 * Long options with no stop are treated as premium-capped (risk = market
 * value) rather than "unstopped"; short options and everything else without a
 * stop are flagged — except a short option that is one leg of a vertical
 * (a long option in the same account, underlying, expiry and right covers its
 * quantity) or a call covered by shares. A vertical's risk is what the spread
 * can still lose: a debit spread its current value, on the long leg; a credit
 * spread width × qty × 100 less its current value, on the short leg. Before
 * this a 360/390 call spread read as a naked long call worth the full premium
 * plus an unstopped short call.
 */
import type { DashboardSnapshot, UnifiedPosition } from '../brokers/types';
import { getWorkingOrders, getWorkingOrdersAsOf, type WorkingOrder } from '../brokers/working-orders';
import { getAllPlans, getFirstSeen, type PositionPlan } from '../db/position-plans';
import { getAllSettings, type Settings } from '../db/settings';
import { getFuturesMultiplier, canonicalFuturesRoot } from '../config/constants';
import { etToday } from '../util/market-hours';
import { econHeatLines, type EconHeatLine } from '../calendar/heat-lines';

/** The calendar's heat lines; never lets a calendar problem break the heat view. */
function safeEconLines(positions: UnifiedPosition[]): EconHeatLine[] {
  try {
    return econHeatLines(positions);
  } catch (err) {
    console.warn('[heat] econ lines failed:', String(err));
    return [];
  }
}

/** Positions below this market value are ignored for unstopped/limit checks (dust). */
const DUST_USD = 500;

export type StopSource = 'broker' | 'plan' | 'premium' | 'spread' | 'covered' | null;
export type BreachKind = 'position-risk' | 'no-stop' | 'single-name' | 'open-risk' | 'unstopped-count';

export interface PositionHeat {
  id: string;                 // matches UnifiedPosition.id
  accountId: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: UnifiedPosition['assetType'];
  side: 'long' | 'short';
  quantity: number;
  currentPrice: number;
  averageCost: number;
  multiplier: number;
  exposure: number;           // |market value| or futures notional
  exposurePct: number;        // % NAV
  stop: number | null;
  stopSource: StopSource;
  stopCoveredQty: number | null;   // broker: contracts/shares covered by resting stops
  target: number | null;
  targetSource: 'broker' | 'plan' | null;
  riskIfStopped: number | null;    // signed: negative = stop locks in a gain
  riskPct: number | null;          // max(0, risk) % NAV
  initialRisk: number | null;      // (entry − stop) × qty × mult
  rNow: number | null;             // openPnL / initialRisk
  rToTarget: number | null;        // (target − price) / (entry − stop)
  daysHeld: number | null;
  daysHeldApprox: boolean;         // first seen on the day tracking began
  openPnL: number;
  dayPnL: number;
  plan: PositionPlan | null;
  breaches: BreachKind[];
}

export interface Breach {
  kind: BreachKind;
  label: string;
  value: number;
  limit: number;
  unit: '%' | 'n' | '$';
  symbol?: string;
  positionId?: string;
}

export interface HeatData {
  asOf: string;
  nav: number;
  limits: Settings;
  totals: {
    openRisk: number;           // Σ max(0, riskIfStopped) incl. premium-capped longs
    openRiskPct: number;
    stoppedRisk: number;        // Σ risk on positions with a real stop (broker/plan)
    premiumRisk: number;        // Σ premium-capped long options
    unstoppedCount: number;
    unstoppedExposure: number;
    unstoppedExposurePct: number;
    positionsTracked: number;
    brokerStops: number;
    planStops: number;
  };
  singleName: { underlying: string; exposure: number; pct: number; positions: number; breach: boolean }[];
  positions: PositionHeat[];
  breaches: Breach[];
  workingOrdersAsOf: string | null;
  /**
   * Held /NQ /MNQ /ES /MES /GC /MGC /SI /SIL with a major US release before
   * the next session's close: "major release tomorrow: CPI 8:30 AM — typical
   * range $X on your size" (src/calendar/heat-lines.ts). Empty when none.
   */
  econ: EconHeatLine[];
}

function multiplierFor(p: UnifiedPosition): number {
  if (p.assetType === 'option') return 100;
  if (p.assetType === 'future') return p.contractMultiplier ?? getFuturesMultiplier(p.symbol);
  return 1;
}

function underlyingFor(p: UnifiedPosition): string {
  if (p.assetType === 'future') {
    try { return canonicalFuturesRoot(p.symbol); } catch { return p.symbol; }
  }
  return p.underlyingSymbol ?? p.symbol;
}

/** Quantity-weighted resting stop / limit for a position, from the opposite-side working orders. */
function brokerLevels(p: UnifiedPosition, orders: WorkingOrder[]): {
  stop: number | null; stopQty: number; limit: number | null;
} {
  const isLong = p.quantity > 0;
  const mine = orders.filter((o) => o.accountId === p.accountId && o.symbol === p.symbol && o.side === (isLong ? 'sell' : 'buy'));
  let stopQty = 0, stopSum = 0, limitQty = 0, limitSum = 0;
  for (const o of mine) {
    if ((o.orderType === 'stop' || o.orderType === 'stop_limit') && o.stopPrice != null) {
      stopQty += o.quantity; stopSum += o.stopPrice * o.quantity;
    } else if (o.orderType === 'limit' && o.limitPrice != null) {
      limitQty += o.quantity; limitSum += o.limitPrice * o.quantity;
    }
  }
  return {
    stop: stopQty > 0 ? stopSum / stopQty : null,
    stopQty,
    limit: limitQty > 0 ? limitSum / limitQty : null,
  };
}

export interface LegCover {
  /** 'spread': risk carried here (or 0 when the partner carries it); 'covered': a call covered by shares. */
  source: 'spread' | 'covered';
  /** What this leg contributes to the spread's remaining risk, USD (≥ 0). */
  risk: number;
  partner: string | null;
}

/**
 * Verticals and covered calls among the option positions. Pairs a short
 * option with long options of the same account, underlying, expiry and right
 * until its quantity is covered; a short only partly covered stays unpaired.
 * Exported for tests.
 */
export function legCoverage(positions: UnifiedPosition[]): Map<string, LegCover> {
  const out = new Map<string, LegCover>();
  const opts = positions.filter((p) => p.assetType === 'option' && p.optionType && p.expirationDate && p.strikePrice != null);
  const groups = new Map<string, UnifiedPosition[]>();
  for (const p of opts) {
    const k = `${p.accountId}|${underlyingFor(p)}|${p.expirationDate}|${p.optionType}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(p);
  }
  for (const g of groups.values()) {
    const longs = g.filter((p) => p.quantity > 0).map((p) => ({ p, left: p.quantity }));
    for (const short of g.filter((p) => p.quantity < 0)) {
      let need = -short.quantity;
      const used: { p: UnifiedPosition; q: number }[] = [];
      // Nearest strike first: the tightest spread is the one the trader meant.
      for (const l of [...longs].sort((a, b) => Math.abs(a.p.strikePrice! - short.strikePrice!) - Math.abs(b.p.strikePrice! - short.strikePrice!))) {
        if (need <= 0) break;
        const q = Math.min(need, l.left);
        if (q <= 0) continue;
        used.push({ p: l.p, q });
        l.left -= q;
        need -= q;
      }
      if (need > 1e-9) { // not fully covered: undo, leave it flagged
        for (const u of used) longs.find((l) => l.p === u.p)!.left += u.q;
        continue;
      }
      for (const { p: long, q } of used) {
        const value = (long.currentPrice - short.currentPrice) * q * 100; // + debit spread, − credit spread
        const width = Math.abs(long.strikePrice! - short.strikePrice!) * q * 100;
        const isDebit = short.optionType === 'call' ? long.strikePrice! < short.strikePrice! : long.strikePrice! > short.strikePrice!;
        const risk = isDebit ? Math.max(0, value) : Math.max(0, width + value);
        const carry = isDebit ? long : short;
        const other = isDebit ? short : long;
        const prevCarry = out.get(carry.id);
        out.set(carry.id, { source: 'spread', risk: (prevCarry?.risk ?? 0) + risk, partner: other.symbol });
        if (!out.has(other.id)) out.set(other.id, { source: 'spread', risk: 0, partner: carry.symbol });
      }
    }
  }
  // Calls covered by shares in the same account (the shares carry the risk).
  for (const p of opts) {
    if (p.quantity >= 0 || p.optionType !== 'call' || out.has(p.id)) continue;
    const shares = positions.filter((s) => s.assetType === 'equity' && s.accountId === p.accountId && s.symbol === underlyingFor(p))
      .reduce((n, s) => n + s.quantity, 0);
    if (shares >= -p.quantity * 100) out.set(p.id, { source: 'covered', risk: 0, partner: underlyingFor(p) });
  }
  return out;
}

export async function computeHeat(snapshot: DashboardSnapshot): Promise<HeatData> {
  const nav = snapshot.allocation.total.value || 1;
  const limits = getAllSettings();
  const orders = await getWorkingOrders();
  const plans = getAllPlans();
  const firstSeen = getFirstSeen();
  const today = etToday();
  const trackingStart = [...firstSeen.values()].reduce<string | null>(
    (min, v) => (min == null || v.firstSeen < min ? v.firstSeen : min), null);

  const positions: PositionHeat[] = [];
  const breaches: Breach[] = [];
  const cover = legCoverage(snapshot.positions);

  for (const p of snapshot.positions) {
    if (p.assetType === 'crypto') continue;
    const key = `${p.accountId}-${p.symbol}`;
    const mult = multiplierFor(p);
    const isLong = p.quantity > 0;
    const absQty = Math.abs(p.quantity);
    const exposure = p.assetType === 'future' ? Math.abs(p.notionalValue ?? p.marketValue) : Math.abs(p.marketValue);
    const plan = plans.get(key) ?? null;
    const broker = brokerLevels(p, orders);

    let stop: number | null = null;
    let stopSource: StopSource = null;
    if (broker.stop != null) { stop = broker.stop; stopSource = 'broker'; }
    else if (plan?.stopPrice != null) { stop = plan.stopPrice; stopSource = 'plan'; }

    let target: number | null = null;
    let targetSource: 'broker' | 'plan' | null = null;
    if (broker.limit != null) { target = broker.limit; targetSource = 'broker'; }
    else if (plan?.targetPrice != null) { target = plan.targetPrice; targetSource = 'plan'; }

    let riskIfStopped: number | null = null;
    let initialRisk: number | null = null;
    if (stop != null) {
      const perUnit = isLong ? p.currentPrice - stop : stop - p.currentPrice;
      riskIfStopped = perUnit * absQty * mult;
      const initPerUnit = isLong ? p.averageCost - stop : stop - p.averageCost;
      initialRisk = initPerUnit > 0 ? initPerUnit * absQty * mult : null;
    } else if (cover.has(p.id)) {
      const c = cover.get(p.id)!;
      riskIfStopped = c.risk;
      stopSource = c.source;
    } else if (p.assetType === 'option' && isLong) {
      riskIfStopped = Math.abs(p.marketValue);
      stopSource = 'premium';
    }

    const rNow = initialRisk != null && initialRisk > 0 ? p.openPnL / initialRisk : null;
    const rToTarget = (target != null && stop != null && initialRisk != null && initialRisk > 0)
      ? ((isLong ? target - p.currentPrice : p.currentPrice - target) * absQty * mult) / initialRisk
      : null;

    const seen = firstSeen.get(key);
    const daysHeld = seen ? Math.max(0, Math.round((Date.parse(today) - Date.parse(seen.firstSeen)) / 86_400_000)) : null;
    const daysHeldApprox = seen != null && trackingStart != null && seen.firstSeen === trackingStart;

    const riskPct = riskIfStopped != null ? (Math.max(0, riskIfStopped) / nav) * 100 : null;
    const posBreaches: BreachKind[] = [];
    const isDust = exposure < DUST_USD;
    if (!isDust && riskPct != null && riskPct > limits.maxPositionRiskPct) {
      posBreaches.push('position-risk');
      breaches.push({
        kind: 'position-risk', label: `${p.symbol} risk-if-stopped ${riskPct.toFixed(2)}% NAV`,
        value: riskPct, limit: limits.maxPositionRiskPct, unit: '%', symbol: p.symbol, positionId: p.id,
      });
    }
    if (!isDust && stop == null && stopSource !== 'premium' && stopSource !== 'spread' && stopSource !== 'covered') posBreaches.push('no-stop');

    positions.push({
      id: p.id, accountId: p.accountId, accountTag: p.accountTag, symbol: p.symbol,
      underlying: underlyingFor(p), assetType: p.assetType, side: isLong ? 'long' : 'short',
      quantity: p.quantity, currentPrice: p.currentPrice, averageCost: p.averageCost, multiplier: mult,
      exposure, exposurePct: (exposure / nav) * 100,
      stop, stopSource, stopCoveredQty: stopSource === 'broker' ? broker.stopQty : null,
      target, targetSource,
      riskIfStopped, riskPct, initialRisk, rNow, rToTarget,
      daysHeld, daysHeldApprox, openPnL: p.openPnL, dayPnL: p.dayPnL, plan, breaches: posBreaches,
    });
  }

  // Totals
  const tracked = positions.filter((h) => h.exposure >= DUST_USD);
  const stoppedRisk = tracked.filter((h) => h.stopSource === 'broker' || h.stopSource === 'plan')
    .reduce((s, h) => s + Math.max(0, h.riskIfStopped ?? 0), 0);
  // Spread legs: a leg can be under the dust line while its partner isn't, so count them all.
  const premiumRisk = tracked.filter((h) => h.stopSource === 'premium').reduce((s, h) => s + (h.riskIfStopped ?? 0), 0)
    + positions.filter((h) => h.stopSource === 'spread').reduce((s, h) => s + (h.riskIfStopped ?? 0), 0);
  const unstopped = tracked.filter((h) => h.breaches.includes('no-stop'));
  const unstoppedExposure = unstopped.reduce((s, h) => s + h.exposure, 0);
  const openRisk = stoppedRisk + premiumRisk;
  const openRiskPct = (openRisk / nav) * 100;

  if (openRiskPct > limits.maxOpenRiskPct) {
    breaches.push({ kind: 'open-risk', label: `Open risk ${openRiskPct.toFixed(2)}% NAV`, value: openRiskPct, limit: limits.maxOpenRiskPct, unit: '%' });
  }
  if (unstopped.length > limits.maxUnstoppedPositions) {
    breaches.push({ kind: 'unstopped-count', label: `${unstopped.length} positions without a stop`, value: unstopped.length, limit: limits.maxUnstoppedPositions, unit: 'n' });
  }

  // Single-name concentration (by underlying; futures by root)
  const byName = new Map<string, { exposure: number; positions: number }>();
  for (const h of positions) {
    const cur = byName.get(h.underlying) ?? { exposure: 0, positions: 0 };
    cur.exposure += h.exposure; cur.positions += 1;
    byName.set(h.underlying, cur);
  }
  const singleName = [...byName.entries()]
    .map(([underlying, v]) => ({ underlying, exposure: v.exposure, pct: (v.exposure / nav) * 100, positions: v.positions, breach: false }))
    .sort((a, b) => b.exposure - a.exposure);
  for (const n of singleName) {
    if (n.pct > limits.maxSingleNamePct) {
      n.breach = true;
      breaches.push({ kind: 'single-name', label: `${n.underlying} ${n.pct.toFixed(1)}% NAV`, value: n.pct, limit: limits.maxSingleNamePct, unit: '%', symbol: n.underlying });
    }
  }

  return {
    asOf: new Date().toISOString(),
    nav,
    limits,
    totals: {
      openRisk, openRiskPct, stoppedRisk, premiumRisk,
      unstoppedCount: unstopped.length, unstoppedExposure, unstoppedExposurePct: (unstoppedExposure / nav) * 100,
      positionsTracked: tracked.length,
      brokerStops: positions.filter((h) => h.stopSource === 'broker').length,
      planStops: positions.filter((h) => h.stopSource === 'plan').length,
    },
    singleName: singleName.slice(0, 15),
    positions,
    breaches,
    workingOrdersAsOf: getWorkingOrdersAsOf(),
    econ: safeEconLines(snapshot.positions),
  };
}
