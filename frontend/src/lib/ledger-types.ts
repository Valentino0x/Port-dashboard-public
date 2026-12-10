/**
 * Shapes of the rule ledger (/api/discipline/ledger, src/discipline/ledger.ts)
 * and the exit review (/api/trades/exit-review and the edge report's `exits`,
 * src/db/exit-review.ts), plus their fetchers. Kept apart from types.ts.
 */
import type { DisciplineScore, EdgeReport } from '../types';

export interface LedgerItem {
  date: string;
  symbol: string;
  accountTag: string;
  detail: string;
  flaggedPnl: number;
  /** Flagged lots that closed after the year (a December add sold in January): not in the year's figures. */
  laterPnl?: number;
  tripPnl: number;
  tripKeys: string[];
  tripOpen: string | null;
  tripClose: string | null;
  open: boolean;
  alertKeys: string[];
  covered: boolean;
  alerted: boolean | null;
}

export interface LedgerRule {
  key: string;
  rule: string;
  label: string;
  note: string;
  flagged: number;
  open: number;
  trips: number;
  flaggedPnl: number;
  /** Flagged lots that closed after the year, kept out of every other figure. */
  laterPnl?: number;
  tripPnl: number;
  /** The year without the flagged lots themselves. */
  yearWithoutLots: number;
  /** The year without the whole trips: hindsight (see caveat). */
  yearWithout: number;
  caveat: string | null;
  worst: LedgerItem[];
  alerts: {
    since: string;
    flagged: number;
    alerted: number;
    notCovered: number;
    first: string | null;
    live: { from: string | null; flagged: number; alerted: number };
  };
  items?: LedgerItem[];
}

export interface RuleLedger {
  asOf: string;
  year: number;
  from: string;
  today: string;
  alertsFrom: string;
  yearPnl: number;
  yearTrips: number;
  yearLots: number;
  lotsWithoutFill: number;
  sameDayByAccount: { accountTag: string; trips: number; pnl: number }[];
  eveningFutures: { trips: number; pnl: number; items: { symbol: string; accountTag: string; open: string; close: string; pnl: number }[] };
  rules: LedgerRule[];
}

export type AfterStatus = 'ran' | 'above' | 'below' | 'fell' | 'unranked' | 'pending' | 'no-bars';

export interface AfterExit {
  sessions: number;
  date: string | null;
  move: number | null;
  peers: { n: number; median: number | null; pctile: number | null; decile: number | null } | null;
  status: AfterStatus;
}

export interface ExitReading {
  key: string;
  symbol: string;
  barSymbol: string | null;
  assetType: string;
  accountTag: string;
  side: 'long' | 'short';
  bias: 'bullish' | 'bearish';
  entrySession: string;
  exitSession: string;
  carried: boolean;
  status: 'ok' | 'same-session' | 'no-bars' | 'price-mismatch';
  sessionsHeld: number | null;
  avgEntry: number;
  notional: number;
  realized: number;
  split: { k: number; ratio: number } | null;
  shift: number | null;
  mfePct: number | null;
  maePct: number | null;
  mfeDollars: number | null;
  maeDollars: number | null;
  dollarsApprox: boolean;
  iv: number | null;
  /** Open profit surrendered: MFE $ − max(realized, 0) when the trip was up, else 0. */
  giveback: number | null;
  mfeLessRealized: number | null;
  after5: AfterExit;
  after20: AfterExit;
}

export interface ExitDollars {
  trips: number;
  mfeDollars: number;
  realized: number;
  giveback: number;
  mfeLessRealized: number;
  upThenRed: number;
  upThenRedPnl: number;
  neverUp: number;
  neverUpPnl: number;
}

export interface ExitSummary extends ExitDollars {
  trips: number;
  carried: number;
  reviewed: number;
  noBars: number;
  mismatch: number;
  splitFlagged: number;
  withDollars: number;
  /** Fills and bars: stocks, futures, options with no session between fills. */
  exact: ExitDollars;
  /** Options repriced with Black-76 between sessions. */
  approx: ExitDollars;
  after20: { measured: number; ranked: number; ran: number; ranShare: number | null; fell: number; pending: number };
  after5: { measured: number; ranked: number; ran: number; ranShare: number | null; pending: number };
}

export interface EdgeExits {
  summary: ExitSummary;
  worstGivebacks: ExitReading[];
  soldThenRan: ExitReading[];
}

/** The edge report as the server sends it now: the exit review over the slice, and an Exit dimension group. */
export type EdgeReportWithExits = Omit<EdgeReport, 'dims'> & {
  dims: (Omit<EdgeReport['dims'][number], 'group'> & { group: EdgeReport['dims'][number]['group'] | 'Exit' })[];
  exits?: EdgeExits;
};

/** The scoreboard's futures adds (futuresAdds), on top of the stock and option fields. */
export type ScoreWithFutures = DisciplineScore & { futuresAddsAbove?: number; futuresAddsBelow?: number };

export async function fetchRuleLedger(): Promise<RuleLedger> {
  const res = await fetch('/api/discipline/ledger');
  if (!res.ok) throw new Error(`ledger ${res.status}`);
  return res.json() as Promise<RuleLedger>;
}
