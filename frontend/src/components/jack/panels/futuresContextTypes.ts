/**
 * /api/jack/futures-context — mirrors src/jack/futures-context.ts and
 * src/jack/cot.ts (trend legs per listed future, CFTC positioning where a
 * report is mapped). Context only: no tested edge.
 */

export interface TrendLeg {
  n: number;
  /** 1M / 3M / 12M. */
  label: string;
  from: number;
  fromDate: string;
  /** C_t − C_{t−N}, points (back-adjusted series: a held, rolled contract's move). */
  change: number;
  /** change / (ATR14 × √N). */
  s: number;
  sign: -1 | 0 | 1;
  /** change / ATR14: ATRs price must move for the leg to change sign (window held fixed). */
  flipAtr: number;
  /** Tomorrow's close beyond this flips the leg once the window rolls on. */
  nextFlipLevel: number;
  rolls: number;
}

export interface TrendReading {
  date: string;
  close: number;
  atr: number;
  legs: TrendLeg[];
  score: number | null;
  /** −3…+3. */
  sum: number | null;
  nearest: { label: string; flipAtr: number } | null;
}

export interface RollInfo {
  perYear: number;
  cycle: string;
  latest: string | null;
  note: string;
}

export interface CotGroupReading {
  group: 'mm' | 'lev' | 'am';
  /** MM / LF / AM. */
  label: string;
  name: string;
  long: number;
  short: number;
  net: number;
  netPctOi: number;
  /** Percentile among the previous reports in the 156-report window; null with too little history. */
  pct: number | null;
  weeks: number;
  /** Net % of OI change from the previous report, percentage points. */
  chgWw: number | null;
  netChg: number | null;
}

export interface CotView {
  root: string;
  via: string | null;
  code: string;
  name: string;
  report: 'disagg' | 'tff';
  dataset: string;
  market: string;
  reportDate: string;
  prevDate: string | null;
  openInterest: number;
  groups: CotGroupReading[];
  /** The Tuesday report that should be out; behind = reportDate is older than its week. */
  expected: string;
  behind: boolean;
  /** What the groups' positions mostly are here, when not a directional bet (index and Treasury futures). */
  caveat: string | null;
}

export interface CotStatus {
  running: boolean;
  newest: string | null;
  expected: string;
  /** The newest stored report is older than the expected one's week (a holiday can date it Monday). */
  behind: boolean;
  lastAttempt: string | null;
  lastOk: string | null;
  lastError: string | null;
  lastTrigger: string | null;
  lastRows: number;
}

export interface FuturesContextRow {
  symbol: string;
  name: string;
  group: string;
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
