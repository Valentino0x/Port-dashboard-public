/**
 * Idea Engine — nightly setup scans over a user-managed ticker universe,
 * producing investment-memo drafts (Substack longform + X thread) per hit.
 *
 * Pipeline: universe → daily bars (TradeStation) → SetupScanner[] → ranked
 * SetupHits → technical memo (cheap, every night) → optional full workup
 * (web-search catalysts + ai-hedge-fund agents) on demand for the best ideas.
 */

export interface DailyBar {
  date: string; // YYYY-MM-DD
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** Price levels for the trade-plan section of a memo. All in dollars. */
export interface TradeLevels {
  entry: number | null;
  stop: number | null;
  target: number | null;
  /** (target − entry) / (entry − stop); null when any leg is missing. */
  riskReward: number | null;
}

/** One setup match produced by a SetupScanner for the latest bar. */
export interface SetupHit {
  ticker: string;
  setupKey: string;
  setupName: string;
  /** 0–100: higher = cleaner setup. Drives ranking and nightly top-N memo generation. */
  score: number;
  /**
   * Display-ready stats fed to both the dashboard table and the memo writer.
   * Keys are human labels ("20d return %"), values already rounded.
   */
  stats: Record<string, string | number | boolean | null>;
  levels: TradeLevels;
  /**
   * Alternative confirmation-entry plan (HTF tags only): stop-entry above the
   * daily retest bar instead of a resting limit at the band edge. Null when
   * the latest daily bar hasn't retested the band zone. The shadow engine
   * arms this as a parallel '-confirm' bracket to A/B the two entry styles.
   */
  levelsConfirm?: TradeLevels | null;
}

/**
 * A pluggable scanner. `bars` are ascending by date and the last bar is the
 * scan day. Return null when the setup is not present.
 */
export interface SetupScanner {
  key: string;
  name: string;
  description: string;
  /** Symbols with fewer bars than this are skipped for this setup. */
  minBars: number;
  scan(ticker: string, bars: DailyBar[]): SetupHit | null;
}

/** Progress snapshot exposed to the dashboard while a scan runs. */
export interface ScanProgress {
  running: boolean;
  scanId: number | null;
  phase: 'idle' | 'bars' | 'scanning' | 'memos' | 'done' | 'error';
  done: number;
  total: number;
  detail: string;
}
