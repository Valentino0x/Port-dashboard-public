/**
 * A trade chart panel (src/playbook/chart.ts's payload) turned into what
 * lightweight-charts takes: candles, volume, study lines, fill markers and
 * price lines. Pure (no React, no DOM, no lightweight-charts import), so
 * tests/playbook-ui.test.ts can check it; TradeChart.tsx draws the result.
 */
import type { ChartLine, ChartPanel } from './tradeTypes';

/**
 * Bar time → chart time (JACK's ChartPanel toTs): daily bars at UTC
 * midnight; intraday bars carry ET wall-clock times, plotted as if UTC so the
 * axis reads in ET.
 */
export const toChartTime = (d: string): number => Date.parse(d.length > 10 ? `${d}:00Z` : `${d}T00:00:00Z`) / 1000;

export interface CandlePoint { time: number; open: number; high: number; low: number; close: number }
/** A bar with no usable prices: kept as whitespace so bar indexes (focus) stay aligned. */
export interface GapPoint { time: number }
export type LineStyleName = 'solid' | 'dotted' | 'dashed';

/** At the fill's price when it is on this chart's scale, else above/below the bar. */
export type ModelMarker = { time: number; shape: 'arrowUp' | 'arrowDown'; color: string; text: string; size: number }
  & ({ position: 'atPriceTop' | 'atPriceBottom'; price: number } | { position: 'aboveBar' | 'belowBar' });

export interface ModelLine { kind: ChartLine['kind']; price: number; color: string; style: LineStyleName; title: string }
export type StudyKey = 'vwap' | 'sma20' | 'sma50' | 'sma200';
export interface ModelStudy { key: StudyKey; label: string; color: string; points: { time: number; value: number }[] }

export interface ChartModel {
  intraday: boolean;
  bars: (CandlePoint | GapPoint)[];
  volume: { time: number; value: number; color: string }[];
  /** Any bar traded volume. Index series ($VIX.X, $SPX.X) report 0 on every bar: no volume pane then. */
  hasVolume: boolean;
  studies: ModelStudy[];
  markers: ModelMarker[];
  lines: ModelLine[];
  /** Logical range to show first, else null (fit everything). */
  focus: { from: number; to: number } | null;
  precision: number;
  /** The panel's unplaced fills plus any marker whose time has no bar here. */
  outside: number;
  /** Something the chart can't take (times out of order); drawn as a message instead. */
  problem: string | null;
}

/** Studies in drawing order; JACK's colours (VWAP pink, SMA 50 yellow, SMA 200 red) and teal for SMA 20. */
export const STUDY_STYLE: { key: StudyKey; label: string; color: string }[] = [
  { key: 'vwap', label: 'VWAP', color: '#f472b6' },
  { key: 'sma20', label: 'SMA 20', color: '#2dd4bf' },
  { key: 'sma50', label: 'SMA 50', color: '#facc15' },
  { key: 'sma200', label: 'SMA 200', color: '#ef4444' },
];

/** Buys blue, sells orange: JACK's fill markers. */
export const BUY_COLOR = '#38bdf8';
export const SELL_COLOR = '#fb923c';

/** Stop red dashed, target green dashed, averages grey dotted; day levels in JACK's LEVEL_STYLE colours. */
const LINE_STYLE: Record<ChartLine['kind'], { color: string; style: LineStyleName }> = {
  stop: { color: '#ef4444', style: 'dashed' },
  target: { color: '#22c55e', style: 'dashed' },
  entry: { color: 'rgba(161,161,170,0.85)', style: 'dotted' },
  exit: { color: 'rgba(161,161,170,0.85)', style: 'dotted' },
  pdh: { color: 'rgba(52,211,153,0.75)', style: 'dotted' },
  pdl: { color: 'rgba(248,113,113,0.75)', style: 'dotted' },
  pdc: { color: 'rgba(161,161,170,0.8)', style: 'dotted' },
  pmh: { color: 'rgba(56,189,248,0.8)', style: 'dotted' },
  pml: { color: 'rgba(56,189,248,0.8)', style: 'dotted' },
};

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Price decimals: 2 at 10 and up, 3 at 1 and up (JACK's rule), and below 1
 * enough for the contract's tick: /6J's 0.0062495 needs 7.
 */
export function pricePrecision(price: number | null): number {
  if (price == null || !Number.isFinite(price) || price === 0) return 2;
  const a = Math.abs(price);
  if (a >= 10) return 2;
  if (a >= 1) return 3;
  return Math.min(8, Math.max(4, Math.ceil(-Math.log10(a)) + 4));
}

export interface ModelOptions {
  /** Marker labels and price-line titles (off on the cards' mini charts). */
  labels?: boolean;
  /** 'trade' keeps only stop / target lines (mini charts); 'all' adds averages and day levels. */
  lines?: 'all' | 'trade';
}

export function buildChartModel(panel: ChartPanel, opts: ModelOptions = {}): ChartModel {
  const labels = opts.labels ?? true;
  const s = panel.series;
  const intraday = panel.id === 'm1' || panel.id === 'm5';
  const times = s.time.map(toChartTime);
  let problem: string | null = null;
  for (let i = 0; i < times.length; i++) {
    if (!Number.isFinite(times[i])) { problem = `bad bar time "${s.time[i]}"`; break; }
    if (i > 0 && times[i] <= times[i - 1]) { problem = `bar times out of order at ${s.time[i]}`; break; }
  }

  const bars: (CandlePoint | GapPoint)[] = times.map((time, i) => {
    const o = s.open[i], h = s.high[i], l = s.low[i], c = s.close[i];
    return finite(o) && finite(h) && finite(l) && finite(c) ? { time, open: o, high: h, low: l, close: c } : { time };
  });
  const volume = times.map((time, i) => ({
    time,
    value: finite(s.volume[i]) ? s.volume[i] : 0,
    color: (s.close[i] ?? 0) >= (s.open[i] ?? 0) ? 'rgba(16,185,129,0.55)' : 'rgba(239,68,68,0.55)',
  }));
  const hasVolume = volume.some((v) => v.value > 0);

  const studies: ModelStudy[] = [];
  for (const st of STUDY_STYLE) {
    const arr = panel.studies[st.key];
    if (!arr) continue;
    const points: { time: number; value: number }[] = [];
    for (let i = 0; i < arr.length && i < times.length; i++) {
      const v = arr[i];
      if (finite(v)) points.push({ time: times[i], value: v });
    }
    if (points.length) studies.push({ ...st, points });
  }

  const barTimes = new Set(times);
  let outside = panel.unplaced;
  const markers: ModelMarker[] = [];
  for (const m of panel.markers) {
    const time = toChartTime(m.time);
    if (!barTimes.has(time)) { outside += m.count; continue; }
    const buy = m.side === 'buy';
    const atPrice = m.on_scale && finite(m.price);
    const base = {
      time,
      shape: buy ? 'arrowUp' as const : 'arrowDown' as const,
      color: buy ? BUY_COLOR : SELL_COLOR,
      text: labels ? (atPrice ? onScaleLabel(m.text) : m.text) : '',
      size: labels ? 1 : 0.8,
    };
    // Buys sit under their price pointing up at it, sells over it pointing down.
    markers.push(atPrice
      ? { ...base, position: buy ? 'atPriceBottom' : 'atPriceTop', price: m.price as number }
      : { ...base, position: buy ? 'belowBar' : 'aboveBar' });
  }
  markers.sort((a, b) => a.time - b.time);

  const lines: ModelLine[] = panel.lines
    .filter((l) => finite(l.price) && (opts.lines !== 'trade' || l.kind === 'stop' || l.kind === 'target'))
    .map((l) => ({ kind: l.kind, price: l.price, ...LINE_STYLE[l.kind], title: labels ? l.label : '' }));

  let focus: ChartModel['focus'] = null;
  if (panel.focus && times.length) {
    const from = Math.max(0, Math.min(panel.focus.from, times.length - 1));
    const to = Math.max(from, Math.min(panel.focus.to, times.length - 1));
    // A little room either side, so the first and last fills aren't on the edge. On the right about a
    // tenth of the view: a trade on the newest bar would otherwise sit under the avg in / avg out tags.
    focus = { from: from - 1, to: to + Math.max(2, Math.ceil((to - from + 1) * 0.1)) };
  }

  let last: number | null = null;
  for (let i = s.close.length - 1; i >= 0; i--) if (finite(s.close[i])) { last = s.close[i]; break; }

  return { intraday, bars, volume, hasVolume, studies, markers, lines, focus, precision: pricePrecision(last), outside, problem };
}

/**
 * The label drawn beside a marker that sits at its fill price: the backend's
 * text less its ' @<price>'. A buy's text prints under its arrow and a sell's
 * over it, so on a small move a losing long's 'B 1 @7111.75' landed on the
 * 7097 line and 'S 1 @7097.00' on the 7111 one. The arrow already marks the
 * price; the avg in / out lines, the legend and the fills table carry it.
 */
export const onScaleLabel = (text: string): string => text.replace(/ @\S+$/, '');

/**
 * Notes that say how a chart is drawn, never why there is none: the contract's
 * exact strings (src/playbook/chart.ts C19_NOTE, UNDERLYING_NOTE; a test keeps
 * them equal). The payload lists them before the reason a trade isn't charted.
 */
export const DRAWING_NOTES: readonly string[] = [
  'TradeStation fills are one marker per order, at the time the order finished filling.',
  'Option fills are drawn on the underlying; the premium stop and target are not drawn.',
];

/** Why a payload with no chart symbol draws nothing: its first note that isn't about drawing, whatever the order. */
export function unchartedReason(notes: readonly string[]): string {
  return notes.find((n) => !DRAWING_NOTES.includes(n)) ?? 'nothing to chart for this trade';
}

/**
 * What a trade's chart payload depends on besides the trade itself: its
 * review's stop and target (the stop / target lines, and an option's
 * "premium stop not drawn" note). A change asks for the chart again.
 */
export function chartRevOf(t: { review: { planned_stop: number | null; planned_target: number | null } | null }): string {
  return `${t.review?.planned_stop ?? ''}|${t.review?.planned_target ?? ''}`;
}

/**
 * The panel a payload opens on: the asked one (a choice stands, bars or not),
 * else its default when that has bars, else the first panel with bars, else
 * the default, else the first there is. An intraday trade whose minute bars
 * are missing (before 2026-02-10, an empty session, TradeStation not
 * authorized) opens on its daily chart, with the note under it (contract §9).
 */
export function initialPanel<P extends { panels: Partial<Record<string, { series: { time: string[] } }>>; default_panel: string }>(
  payload: P, order: readonly string[], asked?: string,
): string | null {
  if (asked && payload.panels[asked]) return asked;
  const has = (id: string) => (payload.panels[id]?.series.time.length ?? 0) > 0;
  if (has(payload.default_panel)) return payload.default_panel;
  const present = order.filter((id) => payload.panels[id]);
  return present.find(has) ?? (payload.panels[payload.default_panel] ? payload.default_panel : present[0] ?? null);
}

/** The cards' mini chart: the default panel when it has bars, else the first panel that does; null = nothing cached. */
export function miniPanelId<P extends { panels: Partial<Record<string, { series: { time: string[] } }>>; default_panel: string }>(
  payload: P, order: readonly string[],
): string | null {
  const has = (id: string) => (payload.panels[id]?.series.time.length ?? 0) > 0;
  if (has(payload.default_panel)) return payload.default_panel;
  return order.find(has) ?? null;
}
