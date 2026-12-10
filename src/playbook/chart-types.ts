/**
 * Playbook Phase 2: a trade's chart payload (src/playbook/chart.ts). FROZEN by
 * the Phase 2 contract; frontend/src/components/playbook/tradeTypes.ts mirrors it.
 */
import type { FillAction } from './trade-types';

export type ChartPanelId = 'm1' | 'm5' | 'daily' | 'weekly';

export interface ChartSeries {
  /** Bar START times: ET wall clock 'YYYY-MM-DDTHH:MM' on m1/m5; 'YYYY-MM-DD' on daily; weekly = the week's last session. */
  time: string[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

export interface ChartMarker {
  /** A bar time of this panel. */
  time: string;
  leg_key: string;
  side: 'buy' | 'sell';
  effect: 'open' | 'close';
  action: FillAction;
  /** Summed when fills are merged into one marker. */
  quantity: number;
  /**
   * The fill price (an option's premium), quantity-weighted when merged; null for an exercise row.
   * On a stock chart whose bars are adjusted for a later split it is scaled onto the bars (where it is
   * drawn), and `text` keeps the traded price; a note says so (src/playbook/chart.ts fillScales).
   */
  price: number | null;
  /** True when `price` is on this chart's scale (draw at the price); false: above/below the bar. */
  on_scale: boolean;
  /** Fills merged into this marker (always 1 on m1). */
  count: number;
  /** The ready label, e.g. 'B 200 @145.20', 'STC 5 C180 @3.10', 'S ×3'. */
  text: string;
}

export interface ChartLine {
  price: number;
  kind: 'stop' | 'target' | 'entry' | 'exit' | 'pdh' | 'pdl' | 'pdc' | 'pmh' | 'pml';
  /** The axis title: 'stop', 'target', 'avg in', 'avg out', 'PDH', 'PDL', 'PDC', 'PMH', 'PML'. */
  label: string;
  /** An underlying level drawn on an option trade's chart (Phase 3 SIP levels). Always false in Phase 2. */
  underlying_level: boolean;
}

export interface ChartPanel {
  id: ChartPanelId;
  series: ChartSeries;
  /** Aligned with series.time; null where not computable. */
  studies: Partial<Record<'vwap' | 'sma20' | 'sma50' | 'sma200', (number | null)[]>>;
  markers: ChartMarker[];
  /** Fills of the trade with no bar on this panel (outside its time range or session). */
  unplaced: number;
  lines: ChartLine[];
  /** The index range to show first (inclusive), or null for all. */
  focus: { from: number; to: number } | null;
  source: 'cache' | 'fetched' | 'live' | 'idea_bars' | 'missing';
}

export interface TradeChartPayload {
  trade_key: string;
  /** What is drawn ('NVDA', '/NQZ26', '$SPX.X'); null = nothing to chart (futures options, NYMEX futures). */
  chart_symbol: string | null;
  /** 'underlying' for options: markers sit above/below bars, and premium stops/targets are not drawn. */
  price_basis: 'same' | 'underlying';
  timeframe: 'intraday' | 'swing';
  /** Intraday: m1, m5, daily. Swing: daily, weekly. */
  panels: Partial<Record<ChartPanelId, ChartPanel>>;
  /** Intraday: 'm5'; swing: 'daily'. */
  default_panel: ChartPanelId;
  /** Legend lines, shown as given (the TradeStation per-order note, continuous-series and missing-data notes). */
  notes: string[];
  cached_only: boolean;
  /** Every panel has bars. False when cached_only skipped a fetch, or data was missing. */
  complete: boolean;
  generated_at: string;
}

export interface CaptureResult {
  session: string;
  started_at: string;
  finished_at: string | null;
  targets: number;
  fetched: number;
  cached: number;
  failed: { symbol: string; error: string }[];
  /** Why the run did nothing, e.g. 'TradeStation not authorized', 'not a trading day'. */
  skipped: string | null;
}

export interface ChartCacheStatus {
  rows: number;
  bytes: number;
  by_interval: Record<'1m' | '1d', { rows: number; bytes: number }>;
  capturing: boolean;
  last_capture: CaptureResult | null;
}
