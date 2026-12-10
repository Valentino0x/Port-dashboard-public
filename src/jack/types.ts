/**
 * JACK — the research terminal workspace (screener, chart, events, …).
 * Shared types for the backend modules in src/jack/ and the /api/jack routes.
 */

export interface SymbolMeta {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  marketCap: number | null;
  country: string | null;
  ipoYear: number | null;
  kind: 'stock' | 'etf';
}

/** A live quote reduced to what JACK uses. */
export interface LiveQuote {
  symbol: string;
  last: number;
  open: number;
  high: number;
  low: number;
  prevClose: number;
  volume: number;
  /** ET date of the last trade (YYYY-MM-DD), null when unknown. */
  tradeDate: string | null;
  tradeTime: string | null;
  fetchedAt: number;
}

/**
 * One screener row: metadata + metrics computed from daily bars (with a
 * developing bar from the live quote during the session). Percentages are in
 * percent units (6.7 = +6.7%). null = not enough history.
 */
export interface ScreenerRow {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  kind: 'stock' | 'etf';
  mcap: number | null;
  /** Date of the newest bar used (today's date when a developing bar is in). */
  barDate: string | null;
  live: boolean;
  bars: number;
  last: number | null;
  chg1d: number | null;
  chg1w: number | null;
  chg1m: number | null;
  chg3m: number | null;
  chg6m: number | null;
  ytd: number | null;
  rsi14: number | null;
  atrPct: number | null;
  adrPct: number | null;
  rvol: number | null;
  avgVol: number | null;
  dollarVol: number | null;
  distSma20: number | null;
  distSma50: number | null;
  distSma200: number | null;
  distHigh52: number | null;
  distLow52: number | null;
  rs1m: number | null;
  rs3m: number | null;
  rs6m: number | null;
  /** Cross-sectional percentiles (0–100) of rs6m / rs1m / rs3m across the universe. */
  rsRank: number | null;
  rsRank1m: number | null;
  rsRank3m: number | null;
  /** AlphaTrend regime: 1 rising, −1 falling. */
  atRegime: number | null;
  atLine: number | null;
  heat: number;
  /** Latest AI brief score (1–5), when one exists. */
  ai: number | null;
  screens: string[];
  lists: string[];
  /** The trader's own systems flagging this name now: Idea Engine setup keys, doji:/coil: states, shadow:open|armed. */
  setups: string[];
  /** Next earnings report (earnings.ts): date, bmo / amc / null (not supplied), calendar days away. */
  erDate: string | null;
  erTime: 'bmo' | 'amc' | null;
  daysToEr: number | null;
  /** Options flow posted in the last 48 hours / 7 days (flow.ts, hedges excluded): lines and net premium (bullish − bearish, $). */
  flow2d: number;
  flowNet2d: number;
  flow7d: number;
  flowNet7d: number;
}

export interface JackEvent {
  id: number;
  symbol: string;
  date: string;
  type: string;
  severity: number;
  title: string;
  data: Record<string, unknown> | null;
}

/** An event before it is stored (detectors produce these). */
export type NewEvent = Omit<JackEvent, 'id'>;

export interface ScreenDef {
  name: string;
  description: string;
  formula: string;
  rankBy: string | null;
  rankDesc: boolean;
  topN: number | null;
  builtin: boolean;
  enabled: boolean;
}

export interface PipelineProgress {
  running: boolean;
  phase: string;
  done: number;
  total: number;
  detail: string;
  startedAt: string | null;
}
