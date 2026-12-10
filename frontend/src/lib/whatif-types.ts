/**
 * Types for Risk → What-if (/api/risk/whatif, src/risk/whatif.ts) and
 * Risk → Calendar (/api/calendar/overview, src/calendar/overview.ts), kept
 * here rather than in types.ts. Mirrors the backend shapes.
 */

export type WhatIfAxisKey = 'qqq' | 'gold';
export type IvSource = 'broker' | 'mark' | 'iv30' | 'delta';

export interface WhatIfAxis {
  axis: WhatIfAxisKey;
  label: string;
  /** Percent moves, −15 … +10. */
  moves: number[];
  /** grid[ivIndex][horizonIndex][moveIndex] = P&L in $. */
  grid: number[][][];
  dollarsPerPct: number;
}

export interface WhatIfPositionRow {
  id: string;
  symbol: string;
  accountTag: string;
  assetType: 'equity' | 'option' | 'future' | 'crypto';
  key: string;
  quantity: number;
  beta: { qqq: number; gold: number };
  betaAssumed: { qqq: boolean; gold: boolean };
  iv: number | null;
  ivSource: IvSource | null;
  underlyingPx: number | null;
  /** Options: where underlyingPx came from (stale = a last close older than today's session). */
  underlyingSource?: WhatIfPriceInfo | null;
  modelValue: number | null;
  mark: number | null;
  pnlMinus10: { qqq: number; gold: number };
  flags: string[];
}

export interface WhatIfPriceInfo {
  source: 'quote' | 'held' | 'close';
  asOf: string | null;
  stale: boolean;
}

export interface WhatIfHedge {
  key: 'MNQ' | 'MGC';
  label: string;
  multiplier: number;
  price: number | null;
  priceSource?: 'quote' | 'held' | 'close' | null;
  priceAsOf?: string | null;
  /** The price is a last close older than today's session. */
  stale?: boolean;
  beta: { qqq: number; gold: number };
}

export interface WhatIfData {
  asOf: string;
  horizons: number[];
  horizonDates: string[];
  ivShifts: number[];
  r: number;
  rSource: string;
  axes: { qqq: WhatIfAxis; gold: WhatIfAxis };
  positions: WhatIfPositionRow[];
  flagged: { symbol: string; accountTag: string; reason: string }[];
  /** Option underlyings priced off an old last close (no live quote). */
  staleUnderlyings?: { key: string; asOf: string | null }[];
  greeks: {
    snapshot: { totalDelta: number; totalGamma: number; totalTheta: number; totalVega: number } | null;
    model: { delta: number; gamma: number; theta: number; vega: number; optionCount: number };
  };
  hedges: WhatIfHedge[];
}

/** Hedge leg P&L: N × multiplier × price × beta × move (linear, every horizon). */
export function hedgePnl(contracts: number, h: WhatIfHedge | undefined, axis: WhatIfAxisKey, movePct: number): number {
  if (!h || !h.price || !Number.isFinite(contracts)) return 0;
  return contracts * h.multiplier * h.price * h.beta[axis] * (movePct / 100);
}

// ── Calendar ─────────────────────────────────────────────────────────────────

export interface EconHeatLine {
  release: string;
  label: string;
  event: string;
  date: string;
  time_et: string | null;
  when: string;
  family: string;
  contracts: string[];
  pointValue: number;
  atrUnits: number | null;
  typicalRange: number | null;
  text: string;
}

export interface CalendarReleaseRow {
  date: string;
  time_et: string | null;
  release: string;
  label: string;
  events: { event: string; actual: string | null; consensus: string | null; previous: string | null }[];
  ranges: { family: string; atrUnits: number | null; ratio: number | null; perContract: number | null; onSize: number }[];
}

export interface CalendarContractRow {
  contract: string;
  root: string;
  rule: string;
  fnd: string | null;
  ltd: string;
  roll: string | null;
  accountTag: string;
  quantity: number;
  sessionsToFnd: number | null;
  sessionsToLtd: number;
  sessionsToRoll: number | null;
}

export interface CalendarMechanicsRow {
  date: string;
  kind: 'opex' | 'quad' | 'vix' | 'rebalance' | 'russell' | 'holiday';
  label: string;
  sessionsAway: number;
}

export interface CalendarOverviewData {
  asOf: string;
  today: string;
  sessions: string[];
  releases: CalendarReleaseRow[];
  sizes: Record<string, { pointValue: number; contracts: string[] }>;
  ranges: {
    coveredSessions: number;
    coverageFrom: string | null;
    coverageTo: string | null;
    atrNow: Record<string, { atr: number | null; date: string | null; pointValue: number }>;
  } | null;
  mechanics: CalendarMechanicsRow[];
  contracts: CalendarContractRow[];
  heat: EconHeatLine[];
  econ: {
    running: boolean;
    daysStored: number;
    eventsStored: number;
    backfillRemaining: number | null;
    lastShift: { date: string; shift: number; source: string } | null;
    lastError: string | null;
    shifts: Record<string, number>;
  };
  /** Sessions in the window no stored response covers yet. */
  uncovered?: string[];
}
