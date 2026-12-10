/**
 * The day's discipline state the morning checklist and the dashboard show:
 * the giveback rule (Playbook Phase 3, amendment A5) and the trades opened
 * today (A7). FROZEN by the Phase 3 contract; frontend/src/types.ts and
 * frontend/src/components/brief/checklist/types.ts mirror it. Nothing here
 * can stop an order: these are alerts.
 */
export interface GivebackState {
  /** settings.givebackPct: stop after giving back this % of the day's peak realized P&L; null = the rule is off. */
  pct: number | null;
  /** settings.givebackMinPeak: the rule arms once the realized peak reaches this, USD. */
  minPeak: number;
  /** Today's peak realized P&L (closed trades only, never open marks; since 2026-11-27): the highest "lower of two consecutive confirmed readings"; null before the first pair. */
  peak: number | null;
  peakAt: string | null;
  /** The last confirmed realized P&L reading (recorded only with every account reporting, 9:30 AM–8 PM ET). */
  last: number | null;
  lastAt: string | null;
  /** peak − last when peak > 0 (never below 0), else null. */
  givenBack: number | null;
  /** givenBack / peak as a percentage (30 = 30%), else null. */
  givenBackPct: number | null;
  /** pct is set and peak ≥ minPeak. */
  armed: boolean;
  /** When today's giveback alert fired (alerts dedupe key 'giveback:<ET date>'), else null. */
  hitAt: string | null;
  /** Set while the rule can't record: an account isn't reporting during 9:30 AM–8 PM ET ('SC-M not reporting: giveback readings paused'); else null. */
  paused: string | null;
}

export interface TradeOpened {
  accountTag: string;
  symbol: string;
  side: 'buy' | 'sell';
  /** UTC ISO of the opening fill; null for a fill stored with a bare date. */
  time: string | null;
}

export interface TradesToday {
  /** Trades opened today: discipline's first entries (flat → open), the legs of one broker order counted once; futures by Globex session. */
  count: number;
  /** settings.maxTradesPerDay; null = no limit. */
  max: number | null;
  /** count > max. */
  over: boolean;
  trades: TradeOpened[];
}

export interface DisciplineDayState {
  /** ET date. */
  date: string;
  tradingDay: boolean;
  giveback: GivebackState;
  trades: TradesToday;
  /** The daily stop (dailyLossCap) and today's realized P&L, its reading (the monitor's within 3 minutes, else from closed_trades). */
  stop: { cap: number | null; pnl: number | null; hitAt: string | null };
  asOf: string;
}
