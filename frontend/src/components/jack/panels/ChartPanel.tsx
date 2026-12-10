/**
 * Native chart (TradingView lightweight-charts), 15m / 1H / 4H / 1D / 1W / 1M:
 * candles with EMA 10, SMA 21/50/200,
 * AlphaTrend and ATR bands, plus volume, RSI and RS-vs-SPY panes,
 * JACK events, earnings reactions (E) and posted options flow as markers,
 * horizontal-level / trend-line drawings saved per
 * symbol, and price alerts (the alert tool: click a level). Studies come precomputed from /api/jack/chart so they match the
 * screener's math exactly.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  CandlestickSeries, ColorType, createChart, createSeriesMarkers, CrosshairMode, HistogramSeries, LineSeries,
  LineStyle, PriceScaleMode, type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi,
  type MouseEventParams, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import { jackApi, jackPost, type ChartPayload, type IntradayLevels, type PriceAlert } from '../api';
import { priceAlertsChanged, usePoll, usePriceAlerts } from '../hooks';
import { chgColor, dirColor, fmtCompact, fmtPct, fmtPrice, sevColor } from '../format';
import type { PanelProps } from './types';

type Tf = '1' | '5' | '15' | '60' | '240' | 'D' | 'W' | 'M';

const TFS: { tf: Tf; label: string }[] = [
  { tf: '1', label: '1m' }, { tf: '5', label: '5m' },
  { tf: '15', label: '15m' }, { tf: '60', label: '1H' }, { tf: '240', label: '4H' },
  { tf: 'D', label: '1D' }, { tf: 'W', label: '1W' }, { tf: 'M', label: '1M' },
];
const isIntraday = (tf: Tf) => tf === '1' || tf === '5' || tf === '15' || tf === '60' || tf === '240';
const isExtended = (tf: Tf) => tf === '1' || tf === '5';

/** Day-trading reference levels drawn as labelled price lines on intraday charts. */
const LEVEL_STYLE: { key: keyof IntradayLevels; title: string; color: string }[] = [
  { key: 'prevHigh', title: 'PDH', color: 'rgba(52,211,153,0.75)' },
  { key: 'prevLow', title: 'PDL', color: 'rgba(248,113,113,0.75)' },
  { key: 'prevClose', title: 'PDC', color: 'rgba(161,161,170,0.8)' },
  { key: 'pmHigh', title: 'PMH', color: 'rgba(56,189,248,0.8)' },
  { key: 'pmLow', title: 'PML', color: 'rgba(56,189,248,0.8)' },
  { key: 'orHigh', title: 'ORH', color: 'rgba(251,191,36,0.85)' },
  { key: 'orLow', title: 'ORL', color: 'rgba(251,191,36,0.85)' },
];

interface StudyDef { id: string; label: string; keys: string[]; color: string; width: 1 | 2 | 3; style?: LineStyle }

/** Main-pane overlays (toggleable). */
const STUDIES: StudyDef[] = [
  { id: 'ema10', label: 'EMA 10', keys: ['ema10'], color: '#22c55e', width: 2 },
  { id: 'sma21', label: 'SMA 21', keys: ['sma21'], color: '#2dd4bf', width: 2 },
  { id: 'sma50', label: 'SMA 50', keys: ['sma50'], color: '#facc15', width: 2 },
  { id: 'sma200', label: 'SMA 200', keys: ['sma200'], color: '#ef4444', width: 2 },
  { id: 'alphaTrend', label: 'AlphaTrend', keys: ['alphaTrend'], color: '#f4f4f5', width: 3 },
  { id: 'atrBands', label: 'ATR bands (EMA 21)', keys: ['atrUp1', 'atrDn1', 'atrUp2', 'atrDn2', 'atrUp3', 'atrDn3'], color: 'rgba(239,68,68,0.55)', width: 1 },
  { id: 'bb', label: 'Bollinger 20,2', keys: ['bbUp', 'bbDn'], color: 'rgba(148,163,184,0.7)', width: 1, style: LineStyle.Dashed },
  { id: 'vwap', label: 'VWAP (intraday)', keys: ['vwap'], color: '#f472b6', width: 2 },
];
const DEFAULT_STUDIES = ['ema10', 'sma21', 'sma50', 'sma200', 'alphaTrend', 'atrBands', 'vwap'];
/** Moving averages before the EMA 10 / SMA 21 / 50 / 200 set — saved panels still carry these ids. */
const LEGACY_STUDIES: Record<string, string[]> = { ema21: ['ema10', 'sma21'], ema8: ['ema10'], sma20: ['sma21'] };
const migrateStudies = (saved: string[]) => (saved.some((id) => id in LEGACY_STUDIES)
  ? [...new Set(saved.flatMap((id) => LEGACY_STUDIES[id] ?? [id]))]
  : saved);
const SUBPANES = [
  { id: 'volume', label: 'Volume' },
  { id: 'rsi', label: 'RSI 14' },
  { id: 'rs', label: 'RS vs SPY' },
];
const DEFAULT_PANES = ['volume', 'rsi', 'rs'];
const BAND_ALPHA: Record<string, number> = { atrUp1: 0.35, atrDn1: 0.35, atrUp2: 0.5, atrDn2: 0.5, atrUp3: 0.7, atrDn3: 0.7 };

const VISIBLE_BARS: Record<Tf, number> = { '1': 420, '5': 230, '15': 156, '60': 210, '240': 200, D: 260, W: 160, M: 120 };

// ── Drawings (per symbol, localStorage) ──────────────────────────────────────

/** t1/t2 are bar times: 'YYYY-MM-DD' on daily charts, 'YYYY-MM-DDTHH:MM' (ET) on intraday ones. */
interface Trend { t1: string; p1: number; t2: string; p2: number }
interface Drawings { levels: number[]; trends: Trend[] }
const DRAW_KEY = 'dashboard.jack.drawings.v1';

function loadDrawings(sym: string): Drawings {
  try {
    const all = JSON.parse(localStorage.getItem(DRAW_KEY) ?? '{}') as Record<string, Drawings>;
    const d = all[sym];
    if (d && Array.isArray(d.levels) && Array.isArray(d.trends)) return d;
  } catch { /* ignore */ }
  return { levels: [], trends: [] };
}
function saveDrawings(sym: string, d: Drawings): void {
  try {
    const all = JSON.parse(localStorage.getItem(DRAW_KEY) ?? '{}') as Record<string, Drawings>;
    if (d.levels.length || d.trends.length) all[sym] = d; else delete all[sym];
    localStorage.setItem(DRAW_KEY, JSON.stringify(all));
  } catch { /* ignore */ }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** 'YYYY-MM-DD' → UTC seconds (daily bars on a UTC-midnight axis). */
/**
 * Bar time → chart time. Daily bars sit at UTC midnight; intraday bars carry
 * ET wall-clock times, plotted as if UTC so the axis reads in ET.
 */
const toTs = (d: string) => (Date.parse(d.length > 10 ? `${d}:00Z` : `${d}T00:00:00Z`) / 1000) as UTCTimestamp;
const fromTs = (t: Time, intraday: boolean) => new Date((t as number) * 1000).toISOString().slice(0, intraday ? 16 : 10);
/** SQLite UTC 'YYYY-MM-DD HH:MM:SS' → ET clock time. */
const etTime = (utc: string | null) => (utc
  ? new Date(`${utc.replace(' ', 'T')}Z`).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })
  : '');

function lineData(p: ChartPayload, key: string, colorAt?: (i: number) => string) {
  const arr = p.studies[key];
  if (!arr) return [];
  const out: { time: UTCTimestamp; value: number; color?: string }[] = [];
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v === null) continue;
    out.push(colorAt ? { time: toTs(p.time[i]), value: v, color: colorAt(i) } : { time: toTs(p.time[i]), value: v });
  }
  return out;
}

/** Main pane gets ~3× the height of each sub-pane. */
function resetPaneHeights(c: IChartApi): void {
  const all = c.panes();
  all[0]?.setStretchFactor(3.2);
  for (let i = 1; i < all.length; i++) all[i].setStretchFactor(1);
}

/**
 * The chart's default view: the newest VISIBLE_BARS[tf] bars, every price
 * scale back on autoscale (dragging an axis turns it off), panes at their
 * default heights. Used on load, by the reset button and on double-click.
 */
function applyDefaultView(c: IChartApi, bars: number, tf: Tf): void {
  c.timeScale().setVisibleLogicalRange({ from: Math.max(0, bars - VISIBLE_BARS[tf]), to: bars + 5 });
  c.panes().forEach((_, i) => c.priceScale('right', i).applyOptions({ autoScale: true }));
  resetPaneHeights(c);
}

/** Price decimals for a chart: 2 at $10+, 3 at $1+, else 4 (matches the backend's alert text). */
function pricePrecision(p: ChartPayload): number {
  const last = [...p.close].reverse().find((v) => v !== null) ?? 1;
  return last >= 10 ? 2 : last >= 1 ? 3 : 4;
}

const btn = (on: boolean) =>
  `h-[22px] px-1.5 text-[11px] rounded-sm border ${on ? 'border-zinc-500 text-zinc-100 bg-zinc-800' : 'border-zinc-800 text-zinc-400 hover:text-zinc-100'}`;

export default function ChartPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const tf = ((node.state.tf as Tf) ?? 'D');
  const studies = useMemo(() => migrateStudies((node.state.studies as string[]) ?? DEFAULT_STUDIES), [node.state.studies]);
  const panes = (node.state.panes as string[]) ?? DEFAULT_PANES;
  const log = (node.state.log as boolean) ?? false;
  const showLevels = (node.state.levels as boolean) ?? true;
  const showFills = (node.state.fills as boolean) ?? true;
  const showEr = (node.state.er as boolean) ?? true;
  const showFlow = (node.state.flow as boolean) ?? true;
  const [tool, setTool] = useState<'none' | 'level' | 'trend' | 'alert'>('none');
  const [menu, setMenu] = useState(false);
  const [alertMenu, setAlertMenu] = useState(false);
  const [alertMsg, setAlertMsg] = useState<string | null>(null);
  const priceAlerts = usePriceAlerts(symbol ?? null);
  const symAlerts = (priceAlerts.data ?? []).filter((a) => a.symbol === symbol);
  const activeAlerts = symAlerts.filter((a) => a.status === 'active');
  const [draft, setDraft] = useState(symbol ?? '');
  const [hover, setHover] = useState<number | null>(null);
  const [drawings, setDrawings] = useState<Drawings>(() => (symbol ? loadDrawings(symbol) : { levels: [], trends: [] }));
  const [trendStart, setTrendStart] = useState<{ t: string; p: number } | null>(null);

  useEffect(() => { setDraft(symbol ?? ''); setDrawings(symbol ? loadDrawings(symbol) : { levels: [], trends: [] }); }, [symbol]);

  const chart = usePoll<ChartPayload>(
    symbol ? `chart:${symbol}:${tf}` : null,
    () => jackApi<ChartPayload>(`/chart/${encodeURIComponent(symbol!)}?tf=${tf}`),
    tf === '1' ? 10_000 : isIntraday(tf) ? 20_000 : 60_000,
  );
  const data = chart.data && chart.data.symbol === symbol && chart.data.tf === tf ? chart.data : null;

  const boxRef = useRef<HTMLDivElement>(null);
  const api = useRef<{
    chart: IChartApi;
    candles: ISeriesApi<'Candlestick'>;
    overlays: Map<string, ISeriesApi<'Line'>>;
    volume: ISeriesApi<'Histogram'> | null;
    volMa: ISeriesApi<'Line'> | null;
    rsi: ISeriesApi<'Line'> | null;
    rs: ISeriesApi<'Line'> | null;
    rsMa: ISeriesApi<'Line'> | null;
    markers: ISeriesMarkersPluginApi<Time>;
    levelLines: IPriceLine[];
    /** PDH / PML / ORH … — server-computed, separate from the user's drawings. */
    refLines: IPriceLine[];
    /** Active price alerts for this symbol. */
    alertLines: IPriceLine[];
    trendSeries: ISeriesApi<'Line'>[];
  } | null>(null);
  const fittedFor = useRef<string>('');
  /** What the double-click handler (bound once per chart) needs to reset. */
  const viewRef = useRef<{ bars: number; tf: Tf; drawing: boolean }>({ bars: 0, tf, drawing: false });
  viewRef.current = { bars: data?.time.length ?? 0, tf: data?.tf ?? tf, drawing: tool !== 'none' };
  const paneKey = panes.join(',');

  // Build the chart (rebuilt when the set of sub-panes changes).
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const c = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#000000' },
        textColor: '#a1a1aa',
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        panes: { separatorColor: '#27272a', separatorHoverColor: 'rgba(161,161,170,0.25)', enableResize: true },
      },
      grid: { vertLines: { color: '#0f0f12' }, horzLines: { color: '#0f0f12' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#27272a' },
      timeScale: { borderColor: '#27272a', rightOffset: 6, barSpacing: 5 },
    });
    const candles = c.addSeries(CandlestickSeries, {
      upColor: '#10b981', downColor: '#ef4444', borderUpColor: '#10b981', borderDownColor: '#ef4444',
      wickUpColor: '#10b981', wickDownColor: '#ef4444', priceLineColor: '#71717a',
    });
    const overlays = new Map<string, ISeriesApi<'Line'>>();
    for (const s of STUDIES) {
      for (const k of s.keys) {
        const color = BAND_ALPHA[k] !== undefined ? `rgba(239,68,68,${BAND_ALPHA[k]})` : s.color;
        overlays.set(k, c.addSeries(LineSeries, {
          color, lineWidth: s.width, lineStyle: s.style ?? LineStyle.Solid,
          priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
        }));
      }
    }
    let pane = 1;
    let volume: ISeriesApi<'Histogram'> | null = null, volMa: ISeriesApi<'Line'> | null = null;
    let rsi: ISeriesApi<'Line'> | null = null, rs: ISeriesApi<'Line'> | null = null, rsMa: ISeriesApi<'Line'> | null = null;
    if (panes.includes('volume')) {
      volume = c.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, pane);
      volMa = c.addSeries(LineSeries, { color: '#e7c9a9', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane);
      pane++;
    }
    if (panes.includes('rsi')) {
      rsi = c.addSeries(LineSeries, { color: '#c084fc', lineWidth: 1, priceLineVisible: false }, pane);
      for (const lvl of [70, 30]) rsi.createPriceLine({ price: lvl, color: '#52525b', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' });
      pane++;
    }
    if (panes.includes('rs')) {
      rs = c.addSeries(LineSeries, { color: '#22d3ee', lineWidth: 1, priceLineVisible: false, priceFormat: { type: 'price', precision: 4, minMove: 0.0001 } }, pane);
      rsMa = c.addSeries(LineSeries, { color: 'rgba(34,211,238,0.35)', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane);
      pane++;
    }
    // Default margins (20% top / 10% bottom) waste a fifth of the price pane.
    c.priceScale('right', 0).applyOptions({ scaleMargins: { top: 0.06, bottom: 0.04 } });
    if (volume) c.priceScale('right', 1).applyOptions({ scaleMargins: { top: 0.12, bottom: 0 } });
    resetPaneHeights(c);
    const markers = createSeriesMarkers(candles, []);
    api.current = { chart: c, candles, overlays, volume, volMa, rsi, rs, rsMa, markers, levelLines: [], refLines: [], alertLines: [], trendSeries: [] };
    fittedFor.current = '';

    const onMove = (p: MouseEventParams<Time>) => {
      setHover(p.time !== undefined && p.logical !== undefined ? Number(p.logical) : null);
    };
    c.subscribeCrosshairMove(onMove);
    const onDbl = () => {
      const v = viewRef.current;
      if (v.bars > 0 && !v.drawing) applyDefaultView(c, v.bars, v.tf);
    };
    c.subscribeDblClick(onDbl);
    return () => {
      c.unsubscribeCrosshairMove(onMove);
      c.unsubscribeDblClick(onDbl);
      api.current = null;
      c.remove();
    };
  }, [paneKey]);

  // Push data into the series.
  useEffect(() => {
    const a = api.current;
    if (!a || !data) return;
    const precision = pricePrecision(data);
    a.candles.applyOptions({ priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } });
    const candles = data.time.map((t, i) => ({
      time: toTs(t), open: data.open[i] ?? NaN, high: data.high[i] ?? NaN, low: data.low[i] ?? NaN, close: data.close[i] ?? NaN,
    })).filter((b) => Number.isFinite(b.close));
    a.candles.setData(candles);
    for (const [k, s] of a.overlays) {
      s.setData(k === 'alphaTrend'
        ? lineData(data, k, (i) => (data.atRegime[i] < 0 ? '#fb7185' : '#f4f4f5'))
        : lineData(data, k));
    }
    if (a.volume) {
      a.volume.setData(data.time.map((t, i) => ({
        time: toTs(t), value: data.volume[i],
        color: (data.close[i] ?? 0) >= (data.open[i] ?? 0) ? 'rgba(16,185,129,0.55)' : 'rgba(239,68,68,0.55)',
      })));
      a.volMa?.setData(lineData(data, 'volMa20'));
    }
    a.rsi?.setData(lineData(data, 'rsi14'));
    a.rs?.setData(lineData(data, 'rs'));
    a.rsMa?.setData(lineData(data, 'rsMa'));

    // One marker per bar per direction: the strongest event, count in the text.
    const byKey = new Map<string, { time: string; dir: number; sev: number; n: number }>();
    for (const e of data.events) {
      if (e.severity < 1.5) continue;
      const k = `${e.time}|${e.dir}`;
      const cur = byKey.get(k);
      if (cur) { cur.sev = Math.max(cur.sev, e.severity); cur.n++; } else byKey.set(k, { time: e.time, dir: e.dir, sev: e.severity, n: 1 });
    }
    const ms: SeriesMarker<Time>[] = [...byKey.values()]
      .sort((x, y) => (x.time < y.time ? -1 : x.time > y.time ? 1 : 0))
      .map((m) => ({
        time: toTs(m.time),
        position: m.dir < 0 ? 'aboveBar' : 'belowBar',
        shape: m.dir > 0 ? 'arrowUp' : m.dir < 0 ? 'arrowDown' : 'circle',
        color: m.dir > 0 ? (m.sev >= 2.5 ? '#fbbf24' : '#34d399') : m.dir < 0 ? '#f87171' : '#7dd3fc',
        text: m.sev >= 2.5 ? m.sev.toFixed(1) : '',
        size: m.sev >= 2.5 ? 1.2 : 0.8,
      }));

    // Your fills: one marker per bar per direction, quantity summed.
    const fillAgg = new Map<string, { time: string; action: 'buy' | 'sell'; qty: number; n: number; price: number }>();
    for (const f of showFills ? data.fills ?? [] : []) {
      const k = `${f.time}|${f.action}`;
      const cur = fillAgg.get(k);
      if (cur) { cur.qty += f.quantity; cur.n++; } else fillAgg.set(k, { time: f.time, action: f.action, qty: f.quantity, n: 1, price: f.price });
    }
    const fillMs: SeriesMarker<Time>[] = [...fillAgg.values()].map((f) => ({
      time: toTs(f.time),
      position: f.action === 'buy' ? 'belowBar' : 'aboveBar',
      shape: f.action === 'buy' ? 'arrowUp' : 'arrowDown',
      color: f.action === 'buy' ? '#38bdf8' : '#fb923c',
      text: `${f.action === 'buy' ? 'B' : 'S'} ${f.n > 1 ? `×${f.n}` : `${f.qty.toLocaleString('en-US')} @${fmtPrice(f.price)}`}`,
      size: 1,
    }));
    // Earnings: an "E" on the session that reacted to each report.
    const erMs: SeriesMarker<Time>[] = (showEr ? data.earnings ?? [] : []).map((e) => ({
      time: toTs(e.time), position: 'aboveBar', shape: 'square', color: '#c4b5fd', text: 'E', size: 0.9,
    }));

    // Options flow: one dot per bar per read, premium summed; probable hedges grey.
    const flowAgg = new Map<string, { time: string; dir: 'bullish' | 'bearish'; hedge: boolean; prem: number; n: number }>();
    for (const f of showFlow ? data.flows ?? [] : []) {
      const k = `${f.time}|${f.direction}|${f.hedge}`;
      const cur = flowAgg.get(k);
      if (cur) { cur.prem += f.premium ?? 0; cur.n++; } else flowAgg.set(k, { time: f.time, dir: f.direction, hedge: f.hedge, prem: f.premium ?? 0, n: 1 });
    }
    const flowMs: SeriesMarker<Time>[] = [...flowAgg.values()].map((f) => ({
      time: toTs(f.time),
      position: f.dir === 'bullish' ? 'belowBar' : 'aboveBar',
      shape: 'circle',
      color: f.hedge ? '#71717a' : f.dir === 'bullish' ? '#a3e635' : '#f472b6',
      text: f.hedge ? 'H' : f.prem > 0 ? fmtCompact(f.prem, '$') : `×${f.n}`,
      size: 0.8,
    }));
    a.markers.setMarkers([...ms, ...fillMs, ...erMs, ...flowMs].sort((x, y) => Number(x.time) - Number(y.time)));

    const fitKey = `${data.symbol}:${data.tf}:${paneKey}`;
    if (fittedFor.current !== fitKey) {
      a.chart.applyOptions({ timeScale: { timeVisible: isIntraday(data.tf), secondsVisible: false } });
      applyDefaultView(a.chart, candles.length, data.tf);
      fittedFor.current = fitKey;
    }
  }, [data, paneKey, showFills, showEr, showFlow]);

  // Study visibility + log scale.
  useEffect(() => {
    const a = api.current;
    if (!a) return;
    for (const s of STUDIES) for (const k of s.keys) a.overlays.get(k)?.applyOptions({ visible: studies.includes(s.id) });
    a.chart.priceScale('right').applyOptions({ mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal });
  }, [studies, log, paneKey, data]);

  // Reference levels (intraday): prior day, premarket, opening range.
  useEffect(() => {
    const a = api.current;
    if (!a) return;
    for (const l of a.refLines) a.candles.removePriceLine(l);
    a.refLines = [];
    const lv = data?.levels;
    if (!lv || !showLevels) return;
    for (const s of LEVEL_STYLE) {
      const price = lv[s.key];
      if (typeof price !== 'number') continue;
      a.refLines.push(a.candles.createPriceLine({
        price, color: s.color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: s.title,
      }));
    }
  }, [data, showLevels, paneKey]);

  // Price alerts: one dashed line per active level, arrow = the way price has to go.
  const alertKey = activeAlerts.map((x) => `${x.id}:${x.price}`).join(',');
  useEffect(() => {
    const a = api.current;
    if (!a) return;
    for (const l of a.alertLines) a.candles.removePriceLine(l);
    a.alertLines = activeAlerts.map((x) => a.candles.createPriceLine({
      price: x.price, color: '#fb923c', lineWidth: 1, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true,
      title: `alert ${x.direction === 'above' ? '▲' : '▼'}`,
    }));
  }, [alertKey, paneKey, data]); // eslint-disable-line react-hooks/exhaustive-deps

  // Drawings.
  useEffect(() => {
    const a = api.current;
    if (!a || !data) return;
    for (const l of a.levelLines) a.candles.removePriceLine(l);
    for (const s of a.trendSeries) a.chart.removeSeries(s);
    a.levelLines = drawings.levels.map((p) => a.candles.createPriceLine({
      price: p, color: '#fbbf24', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: '',
    }));
    const intraday = isIntraday(data.tf);
    a.trendSeries = drawings.trends.filter((t) => (t.t1.length > 10) === intraday).map((t) => {
      const s = a.chart.addSeries(LineSeries, { color: '#fbbf24', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      const pts = [{ time: toTs(t.t1), value: t.p1 }, { time: toTs(t.t2), value: t.p2 }].sort((x, y) => x.time - y.time);
      if (pts[0].time !== pts[1].time) s.setData(pts);
      return s;
    });
  }, [drawings, data, paneKey]);

  // Click-to-draw.
  useEffect(() => {
    const a = api.current;
    if (!a || tool === 'none' || !symbol) return;
    const onClick = (p: MouseEventParams<Time>) => {
      if (!p.point || p.time === undefined || (p.paneIndex ?? 0) !== 0) return;
      const price = a.candles.coordinateToPrice(p.point.y);
      if (price === null) return;
      const t = fromTs(p.time, isIntraday(tf));
      if (tool === 'alert') {
        const level = data ? Number(Number(price).toFixed(pricePrecision(data))) : Number(price);
        setTool('none');
        setAlertMsg(null);
        jackPost<PriceAlert>('/price-alerts', { symbol, price: level })
          .then((x) => { setAlertMsg(`alert set: ${x.direction === 'above' ? 'up to' : 'down to'} ${fmtPrice(x.price)}`); priceAlertsChanged(); })
          .catch((err: Error) => setAlertMsg(err.message));
      } else if (tool === 'level') {
        const next = { ...drawings, levels: [...drawings.levels, Number(price)] };
        setDrawings(next); saveDrawings(symbol, next); setTool('none');
      } else if (!trendStart) {
        setTrendStart({ t, p: Number(price) });
      } else {
        const next = { ...drawings, trends: [...drawings.trends, { t1: trendStart.t, p1: trendStart.p, t2: t, p2: Number(price) }] };
        setTrendStart(null);
        setDrawings(next); saveDrawings(symbol, next); setTool('none');
      }
    };
    a.chart.subscribeClick(onClick);
    return () => a.chart.unsubscribeClick(onClick);
  }, [tool, drawings, symbol, paneKey, data, trendStart, tf]);

  // Legend: hovered bar, else the newest.
  const legend = useMemo(() => {
    if (!data || data.time.length === 0) return null;
    const i = hover !== null && hover >= 0 && hover < data.time.length ? hover : data.time.length - 1;
    const prev = i > 0 ? data.close[i - 1] : null;
    const c = data.close[i];
    const chg = c !== null && prev ? (c / prev - 1) * 100 : null;
    const v = (k: string) => data.studies[k]?.[i] ?? null;
    const evs = data.events.filter((e) => e.time === data.time[i]).sort((x, y) => y.severity - x.severity).slice(0, 3);
    const ers = (data.earnings ?? []).filter((e) => e.time === data.time[i]);
    const barFlows = (data.flows ?? []).filter((f) => f.time === data.time[i]);
    const flows = [...barFlows].sort((x, y) => (y.premium ?? 0) - (x.premium ?? 0)).slice(0, 3);
    return { i, date: data.time[i], o: data.open[i], h: data.high[i], l: data.low[i], c, chg, v, evs, ers, flows, flowCount: barFlows.length };
  }, [data, hover]);

  const toggle = (arr: string[], id: string) => (arr.includes(id) ? arr.filter((x) => x !== id) : [...arr, id]);
  const removeAlert = (id: number) => {
    jackApi(`/price-alerts/${id}`, { method: 'DELETE' }).then(priceAlertsChanged).catch((err: Error) => setAlertMsg(err.message));
  };
  useEffect(() => {
    if (!alertMsg) return;
    const t = window.setTimeout(() => setAlertMsg(null), 5_000);
    return () => window.clearTimeout(t);
  }, [alertMsg]);
  const submit = (e: FormEvent) => { e.preventDefault(); if (draft.trim()) publish(draft); };

  const controls = (
    <>
      <form onSubmit={submit}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value.toUpperCase())}
          onFocus={(e) => e.target.select()}
          spellCheck={false}
          className="w-[64px] h-[22px] bg-black border border-zinc-700 text-zinc-100 font-mono font-semibold text-[11px] px-1 rounded-sm focus:outline-none focus:border-amber-400/70"
          title="Type a symbol and press Enter"
        />
      </form>
      {TFS.map(({ tf: t, label }) => (
        <button
          key={t}
          className={btn(tf === t)}
          onClick={() => setState({ tf: t })}
          title={isExtended(t) ? 'Pre- and post-market included, times in ET' : isIntraday(t) ? 'Regular-session bars from TradeStation, times in ET' : undefined}
        >{label}</button>
      ))}
      <button
        className={btn(false)}
        onClick={() => { const a = api.current; if (a && data) applyDefaultView(a.chart, data.time.length, data.tf); }}
        title="Reset zoom, scroll and price scaling (or double-click the chart)"
      >⟲ reset</button>
      <div className="relative">
        <button className={btn(menu)} onClick={() => setMenu((m) => !m)}>studies</button>
        {menu && (
          <div className="absolute z-30 top-[24px] left-0 w-[170px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11px]" onMouseLeave={() => setMenu(false)}>
            {STUDIES.map((s) => (
              <label key={s.id} className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300">
                <input type="checkbox" checked={studies.includes(s.id)} onChange={() => setState({ studies: toggle(studies, s.id) })} />
                <span className="inline-block w-3 h-[2px]" style={{ background: s.color }} />{s.label}
              </label>
            ))}
            <div className="border-t border-zinc-800 my-1" />
            {SUBPANES.map((s) => (
              <label key={s.id} className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300">
                <input type="checkbox" checked={panes.includes(s.id)} onChange={() => setState({ panes: toggle(panes, s.id) })} />{s.label} pane
              </label>
            ))}
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300">
              <input type="checkbox" checked={log} onChange={() => setState({ log: !log })} />log scale
            </label>
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300" title="Intraday: prior-day high/low/close, premarket high/low (1m/5m), 15-min opening range">
              <input type="checkbox" checked={showLevels} onChange={() => setState({ levels: !showLevels })} />day levels (PDH/PMH/ORH…)
            </label>
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300" title="Your own equity fills in this symbol: B = buy (long entry / short cover), S = sell">
              <input type="checkbox" checked={showFills} onChange={() => setState({ fills: !showFills })} />your fills
            </label>
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300" title="E on the session that reacted to each earnings report (Nasdaq calendar)">
              <input type="checkbox" checked={showEr} onChange={() => setState({ er: !showEr })} />earnings
            </label>
            <label className="flex items-center gap-2 px-2 py-0.5 hover:bg-zinc-800 cursor-pointer text-zinc-300" title="Options flow posted by followed X accounts: lime = bullish, pink = bearish, grey H = probable hedge; premium summed per bar">
              <input type="checkbox" checked={showFlow} onChange={() => setState({ flow: !showFlow })} />options flow
            </label>
          </div>
        )}
      </div>
      <button className={btn(tool === 'level')} onClick={() => setTool(tool === 'level' ? 'none' : 'level')} title="Click the chart to place a horizontal level">level</button>
      <button className={btn(tool === 'trend')} onClick={() => { setTrendStart(null); setTool(tool === 'trend' ? 'none' : 'trend'); }} title="Click two points to draw a trend line">trend</button>
      <button
        className={btn(tool === 'alert')}
        onClick={() => { setAlertMsg(null); setTool(tool === 'alert' ? 'none' : 'alert'); }}
        title="Click the chart to set a price alert at that level. It fires once, when price trades there (premarket and regular session), whether or not JACK is open."
      >alert</button>
      {symAlerts.length > 0 && (
        <div className="relative">
          <button className={btn(alertMenu)} onClick={() => setAlertMenu((m) => !m)} title="This symbol's price alerts">
            alerts <span className="text-orange-300">{activeAlerts.length}</span>
          </button>
          {alertMenu && (
            <div className="absolute z-30 top-[24px] left-0 w-[220px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11px] font-mono" onMouseLeave={() => setAlertMenu(false)}>
              {symAlerts.map((x) => (
                <div key={x.id} className={`flex items-center gap-2 px-2 py-0.5 ${x.status === 'active' ? 'text-zinc-200' : 'text-zinc-500'}`}>
                  <span className={x.status === 'active' ? 'text-orange-300' : ''}>{x.direction === 'above' ? '▲' : '▼'}</span>
                  <span>{fmtPrice(x.price)}</span>
                  <span className="text-zinc-500">
                    {x.status === 'active'
                      ? (x.last ? `${fmtPct((x.price / x.last - 1) * 100, 1)} away` : '')
                      : `hit ${etTime(x.triggeredAt)}`}
                  </span>
                  <button className="ml-auto text-zinc-500 hover:text-red-300" onClick={() => removeAlert(x.id)} title="Delete this alert">×</button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      <button
        className={btn(false)}
        onClick={() => { if (!symbol) return; const empty = { levels: [], trends: [] }; setDrawings(empty); saveDrawings(symbol, empty); }}
        title="Remove this symbol's levels and trend lines"
      >clear lines</button>
    </>
  );

  return (
    <div className={`relative h-full min-h-0 ${tool !== 'none' ? 'cursor-crosshair' : ''}`}>
      {toolbarEl && createPortal(controls, toolbarEl)}
      <div ref={boxRef} className="absolute inset-0" />
      {legend && (
        <div className="absolute top-1 left-2 z-20 pointer-events-none font-mono text-[11px] leading-[15px] max-w-[85%]">
          <div className="text-zinc-300">
            <span className="text-zinc-100">{legend.date.replace('T', ' ')}</span>
            <span className="ml-2">O <span className="text-zinc-100">{fmtPrice(legend.o)}</span></span>
            <span className="ml-2">H <span className="text-zinc-100">{fmtPrice(legend.h)}</span></span>
            <span className="ml-2">L <span className="text-zinc-100">{fmtPrice(legend.l)}</span></span>
            <span className="ml-2">C <span className="text-zinc-100">{fmtPrice(legend.c)}</span></span>
            <span className={`ml-2 ${chgColor(legend.chg)}`}>{fmtPct(legend.chg, 2)}</span>
            {data?.live && legend.i === data.time.length - 1 && <span className="ml-2 text-emerald-500">live</span>}
            {showEr && data?.nextEarnings && data.nextEarnings.days <= 30 && (
              <span className={`ml-3 ${data.nextEarnings.days <= 3 ? 'text-amber-300' : 'text-violet-300'}`}>ER {data.nextEarnings.label} · {data.nextEarnings.days === 0 ? 'today' : `${data.nextEarnings.days}d`}</span>
            )}
          </div>
          <div>
            {STUDIES.filter((s) => studies.includes(s.id) && s.keys.length === 1).map((s) => (
              <span key={s.id} className="mr-2" style={{ color: s.color }}>{s.label} {fmtPrice(legend.v(s.keys[0]))}</span>
            ))}
          </div>
          {showEr && legend.ers.map((e) => (
            <div key={e.date} className="truncate">
              <span className="text-violet-300">E</span>
              <span className="text-zinc-300 ml-1">{e.label}</span>
              <span className={`ml-2 ${chgColor(e.gapPct)}`}>gap {fmtPct(e.gapPct)}</span>
              <span className={`ml-2 ${chgColor(e.movePct)}`}>day {fmtPct(e.movePct)}</span>
              {e.surprisePct !== null && <span className={`ml-2 ${chgColor(e.surprisePct)}`}>EPS surprise {fmtPct(e.surprisePct, 0)}</span>}
              {e.inferred && <span className="ml-2 text-zinc-500">(session inferred)</span>}
            </div>
          ))}
          {showFlow && legend.flows.map((f, k) => (
            <div key={`f${k}`} className="truncate">
              <span className={f.hedge ? 'text-zinc-500' : f.direction === 'bullish' ? 'text-lime-400' : 'text-pink-400'}>{f.direction === 'bullish' ? '●▲' : '●▼'}</span>
              <span className="text-zinc-300 ml-1">{f.text}</span>
              <span className="text-zinc-500 ml-1">{f.side}{f.hedge ? ' · hedge?' : ''} · @{f.handle}</span>
            </div>
          ))}
          {showFlow && legend.flowCount > legend.flows.length && <div className="text-zinc-500">+{legend.flowCount - legend.flows.length} more flow lines on this bar</div>}
          {legend.evs.map((e, k) => (
            <div key={k} className="truncate">
              <span className={dirColor(e.dir)}>{e.dir > 0 ? '▲' : e.dir < 0 ? '▼' : '●'}</span>
              <span className={`${sevColor(e.severity)} ml-0.5`}>{e.severity.toFixed(1)}</span>
              <span className="text-emerald-300/90 ml-1">{e.type}</span>
              <span className="text-zinc-300 ml-1">{e.title}</span>
            </div>
          ))}
        </div>
      )}
      {tool !== 'none' && (
        <div className="absolute bottom-2 left-2 z-20 text-[11px] font-mono text-amber-300 bg-black/80 px-1.5 py-0.5 rounded-sm">
          {tool === 'level' ? 'click to place a level' : tool === 'alert' ? 'click a price to set an alert there' : trendStart ? 'click the second point' : 'click the first point'} · click the tool again to cancel
        </div>
      )}
      {tool === 'none' && alertMsg && (
        <div className="absolute bottom-2 left-2 z-20 text-[11px] font-mono text-orange-300 bg-black/80 px-1.5 py-0.5 rounded-sm">{alertMsg}</div>
      )}
      {!symbol && <div className="absolute inset-0 flex items-center justify-center text-zinc-500 text-sm">pick a symbol</div>}
      {symbol && chart.error && !data && <div className="absolute inset-0 flex items-center justify-center text-red-300 text-sm">{chart.error}</div>}
      {symbol && !data && !chart.error && <div className="absolute inset-0 flex items-center justify-center text-zinc-600 text-sm">loading {symbol}…</div>}
    </div>
  );
}
