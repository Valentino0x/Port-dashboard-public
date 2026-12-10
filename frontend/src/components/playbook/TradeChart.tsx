/**
 * A trade's chart (TradingView lightweight-charts), from the payload of
 * GET /api/playbook/trades/:key/chart: candles and volume, VWAP or SMA
 * 20/50/200, every fill as an arrow (at its price when it's on this chart's
 * scale, else above/below the bar), stop / target / average lines and the
 * day levels. Copied from JACK's chart panel (jack/panels/ChartPanel.tsx),
 * not its panel frame. Research only.
 *
 * The desktop app stays open all day, so every chart is removed on unmount,
 * sizes itself to its box (autoSize), and the cards' mini charts exist only
 * while their card is on screen, drawn from cached bars only.
 */
import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CandlestickSeries, ColorType, createChart, createSeriesMarkers, CrosshairMode, HistogramSeries, LineSeries,
  LineStyle, type IChartApi, type IPriceLine, type ISeriesApi, type ISeriesMarkersPluginApi,
  type MouseEventParams, type SeriesMarker, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import type { ChartPanelId, TradeChartPayload } from './tradeTypes';
import { fmtPrice } from './tradeTypes';
import {
  STUDY_STYLE, buildChartModel, initialPanel, miniPanelId, unchartedReason, type LineStyleName, type StudyKey,
} from './chartModel';
import { getTradeChart } from './api';

export const PANEL_ORDER: readonly ChartPanelId[] = ['m1', 'm5', 'daily', 'weekly'];
const PANEL_LABEL: Record<ChartPanelId, string> = { m1: '1m', m5: '5m', daily: 'daily', weekly: 'weekly' };
const LINE_STYLE: Record<LineStyleName, LineStyle> = { solid: LineStyle.Solid, dotted: LineStyle.Dotted, dashed: LineStyle.Dashed };
const SOURCE_NOTE: Partial<Record<string, string>> = {
  live: "live: this session hasn't settled, so its bars aren't stored yet",
  missing: 'no bars for this view',
};

interface Props {
  payload: TradeChartPayload;
  panel?: ChartPanelId;
  height?: number;
  /** A card's thumbnail: ~140 px, no crosshair, no scroll or zoom, no volume pane, no switcher. */
  mini?: boolean;
}

interface Api {
  chart: IChartApi;
  candles: ISeriesApi<'Candlestick'>;
  volume: ISeriesApi<'Histogram'> | null;
  studies: Map<StudyKey, ISeriesApi<'Line'>>;
  markers: ISeriesMarkersPluginApi<Time>;
  lines: IPriceLine[];
}

const ts = (t: number) => t as UTCTimestamp;

/**
 * The volume pane, there only while the panel on show has volume: an index
 * ($VIX.X, $SPX.X) reports 0 on every bar, which drew an empty pane with a
 * '0.05 / 0' scale. Removing its only series removes the pane (not preserved).
 */
function setVolumePane(a: Api, on: boolean): void {
  if (on && !a.volume) {
    a.volume = a.chart.addSeries(HistogramSeries, { priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false }, 1);
    a.chart.priceScale('right', 1).applyOptions({ scaleMargins: { top: 0.12, bottom: 0 } });
    const panes = a.chart.panes();
    panes[0]?.setStretchFactor(4);
    panes[1]?.setStretchFactor(1);
  } else if (!on && a.volume) {
    a.chart.removeSeries(a.volume);
    a.volume = null;
  }
}
const btn = (on: boolean) =>
  `h-[24px] px-2 text-xs font-mono rounded-sm border ${on ? 'border-zinc-500 text-zinc-100 bg-zinc-800' : 'border-zinc-800 text-zinc-400 hover:text-zinc-100'}`;

function ChartView({ payload, panel, height, mini = false }: Props) {
  const [chosen, setChosen] = useState<ChartPanelId | undefined>(panel);
  // Derived, so a refreshed payload (cached → fetched) keeps the choice when it still exists.
  const sel = initialPanel(payload, PANEL_ORDER, chosen) as ChartPanelId | null;
  const cp = sel ? payload.panels[sel] ?? null : null;
  const model = useMemo(() => (cp ? buildChartModel(cp, mini ? { labels: false, lines: 'trade' } : {}) : null), [cp, mini]);
  const boxRef = useRef<HTMLDivElement>(null);
  const api = useRef<Api | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drawError, setDrawError] = useState<string | null>(null);
  const h = height ?? (mini ? 140 : 420);
  // The bars on show. Only a change here moves the view: the same bars fetched
  // again (new stop / target lines after a review save) keep the reader's zoom.
  const viewKey = cp ? `${cp.id}|${cp.series.time.length}|${cp.series.time[0] ?? ''}|${cp.series.time[cp.series.time.length - 1] ?? ''}` : '';
  const shownView = useRef('');

  // One chart per mount, removed on unmount.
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
        panes: { separatorColor: '#27272a', separatorHoverColor: 'rgba(161,161,170,0.25)', enableResize: !mini },
        // The ~140 px thumbnails lose candles under the logo; the full charts keep it (the library's licence asks for the attribution).
        attributionLogo: !mini,
      },
      grid: { vertLines: { color: '#0f0f12' }, horzLines: { color: '#0f0f12' } },
      crosshair: { mode: mini ? CrosshairMode.Hidden : CrosshairMode.Normal },
      handleScroll: !mini,
      handleScale: !mini,
      rightPriceScale: { borderColor: '#27272a', visible: !mini },
      timeScale: { borderColor: '#27272a', rightOffset: mini ? 2 : 6, barSpacing: 5, visible: !mini },
    });
    const candles = c.addSeries(CandlestickSeries, {
      upColor: '#10b981', downColor: '#ef4444', borderUpColor: '#10b981', borderDownColor: '#ef4444',
      wickUpColor: '#10b981', wickDownColor: '#ef4444', priceLineVisible: false, lastValueVisible: !mini,
    });
    const studies = new Map<StudyKey, ISeriesApi<'Line'>>();
    for (const st of STUDY_STYLE) {
      studies.set(st.key, c.addSeries(LineSeries, {
        color: st.color, lineWidth: mini ? 1 : 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false,
      }));
    }
    // Default margins (20% top / 10% bottom) waste a fifth of the price pane.
    c.priceScale('right', 0).applyOptions({ scaleMargins: { top: 0.06, bottom: 0.04 } });
    const markers = createSeriesMarkers(candles, []);
    // The volume pane is added with the first panel that has volume (setVolumePane).
    api.current = { chart: c, candles, volume: null, studies, markers, lines: [] };
    // A new chart has no view yet: the next push sets its focus.
    shownView.current = '';

    const onMove = (p: MouseEventParams<Time>) => {
      setHover(p.time !== undefined && p.logical !== undefined ? Number(p.logical) : null);
    };
    if (!mini) c.subscribeCrosshairMove(onMove);
    return () => {
      if (!mini) c.unsubscribeCrosshairMove(onMove);
      api.current = null;
      c.remove();
    };
  }, [mini]);

  // Push the panel into the series.
  useEffect(() => {
    const a = api.current;
    if (!a) return;
    setDrawError(null);
    try {
      for (const l of a.lines) a.candles.removePriceLine(l);
      a.lines = [];
      if (!model || model.problem) {
        shownView.current = '';
        a.candles.setData([]);
        setVolumePane(a, false);
        for (const s of a.studies.values()) s.setData([]);
        a.markers.setMarkers([]);
        return;
      }
      a.candles.applyOptions({ priceFormat: { type: 'price', precision: model.precision, minMove: 1 / 10 ** model.precision } });
      a.candles.setData(model.bars.map((b) => ({ ...b, time: ts(b.time) })));
      setVolumePane(a, !mini && model.hasVolume);
      a.volume?.setData(model.volume.map((v) => ({ ...v, time: ts(v.time) })));
      for (const [key, s] of a.studies) {
        const st = model.studies.find((x) => x.key === key);
        s.setData(st ? st.points.map((p) => ({ time: ts(p.time), value: p.value })) : []);
      }
      const ms: SeriesMarker<Time>[] = model.markers.map((m) => ({ ...m, time: ts(m.time) }));
      a.markers.setMarkers(ms);
      a.lines = model.lines.map((l) => a.candles.createPriceLine({
        price: l.price, color: l.color, lineWidth: 1, lineStyle: LINE_STYLE[l.style], axisLabelVisible: !mini, title: l.title,
      }));
      a.chart.applyOptions({ timeScale: { timeVisible: model.intraday, secondsVisible: false } });
      if (shownView.current !== viewKey) {
        shownView.current = viewKey;
        if (model.focus) a.chart.timeScale().setVisibleLogicalRange(model.focus);
        else a.chart.timeScale().fitContent();
      }
    } catch (e) {
      // A payload the chart refuses must not take the tab down with it.
      shownView.current = '';
      setDrawError((e as Error).message);
    }
  }, [model, mini, viewKey]);

  const present = PANEL_ORDER.filter((id) => payload.panels[id]);
  const bars = cp?.series.time.length ?? 0;

  // Legend: the hovered bar's prices and the fills on it.
  const legend = useMemo(() => {
    if (mini || !cp || hover == null || hover < 0 || hover >= cp.series.time.length) return null;
    const t = cp.series.time[hover];
    return {
      time: t.replace('T', ' '),
      o: cp.series.open[hover], h: cp.series.high[hover], l: cp.series.low[hover], c: cp.series.close[hover],
      fills: cp.markers.filter((m) => m.time === t).map((m) => m.text),
    };
  }, [cp, hover, mini]);

  let overlay: string | null = null;
  if (!payload.chart_symbol) overlay = unchartedReason(payload.notes);
  else if (!cp) overlay = 'no chart panels';
  else if (drawError) overlay = `chart could not be drawn: ${drawError}`;
  else if (model?.problem) overlay = `chart could not be drawn: ${model.problem}`;
  else if (!bars) overlay = SOURCE_NOTE.missing ?? null;

  return (
    <div className="min-w-0">
      {!mini && present.length > 0 && (
        <div className="flex items-center gap-1.5 mb-1.5 flex-wrap">
          {present.map((id) => {
            const p = payload.panels[id]!;
            const empty = p.series.time.length === 0;
            return (
              <button
                key={id}
                type="button"
                onClick={(e) => {
                  // A mouse click lets go of focus (detail 0 = a key press, which keeps it): in the inbox, Enter then opens the trade, not this view again.
                  if (e.detail > 0) e.currentTarget.blur();
                  setChosen(id);
                }}
                className={`${btn(sel === id)} ${empty ? 'opacity-50' : ''}`}
                title={empty ? 'no bars for this view' : undefined}
              >
                {PANEL_LABEL[id]}
              </button>
            );
          })}
          {payload.chart_symbol && <span className="ml-2 text-xs font-mono text-zinc-400">{payload.chart_symbol}</span>}
          {payload.price_basis === 'underlying' && <span className="text-xs font-mono text-zinc-500">· the underlying</span>}
          {cp && cp.source !== 'missing' && SOURCE_NOTE[cp.source] && <span className="text-xs font-mono text-amber-300/80">· {SOURCE_NOTE[cp.source]}</span>}
        </div>
      )}
      <div className="relative bg-black rounded-sm overflow-hidden" style={{ height: h }}>
        <div ref={boxRef} className="absolute inset-0" />
        {legend && (
          <div className="absolute top-1 left-2 z-10 pointer-events-none font-mono text-[11px] leading-[15px] text-zinc-300">
            <span className="text-zinc-100">{legend.time}</span>
            <span className="ml-2">O <span className="text-zinc-100">{fmtPrice(legend.o)}</span></span>
            <span className="ml-2">H <span className="text-zinc-100">{fmtPrice(legend.h)}</span></span>
            <span className="ml-2">L <span className="text-zinc-100">{fmtPrice(legend.l)}</span></span>
            <span className="ml-2">C <span className="text-zinc-100">{fmtPrice(legend.c)}</span></span>
            {legend.fills.map((f, i) => <div key={i} className="text-sky-200">{f}</div>)}
          </div>
        )}
        {overlay && (
          <div className={`absolute inset-0 z-10 flex items-center justify-center text-center px-3 ${mini ? 'text-xs' : 'text-sm'} font-mono text-zinc-500`}>
            {overlay}
          </div>
        )}
      </div>
      {!mini && (model?.outside ?? 0) > 0 && (
        <div className="mt-1.5 text-xs font-mono text-amber-300/80">
          {model!.outside} fill{model!.outside === 1 ? '' : 's'} outside this view
        </div>
      )}
      {!mini && payload.notes.length > 0 && (
        <ul className="mt-1.5 space-y-0.5 text-xs font-mono text-zinc-400">
          {payload.notes.map((n, i) => <li key={i}>{n}</li>)}
        </ul>
      )}
    </div>
  );
}

class ChartBoundary extends Component<{ resetKey: unknown; mini: boolean; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[playbook] trade chart crashed:', error);
  }

  componentDidUpdate(prev: { resetKey: unknown }) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className={`${this.props.mini ? 'text-xs p-2' : 'text-sm p-3'} font-mono text-amber-300/80 border border-gray-800 rounded`}>
        Chart could not be shown: {this.state.error.message}
      </div>
    );
  }
}

export default function TradeChart(props: Props) {
  return (
    <ChartBoundary resetKey={props.payload} mini={!!props.mini}>
      <ChartView key={props.payload.trade_key} {...props} />
    </ChartBoundary>
  );
}

// ── Mini-chart cache ─────────────────────────────────────────────────────────

// Cached-only payloads trimmed to the one panel a card draws, so a long inbox
// holds a few hundred bars per card, not three panels of minute bars.
const MINI_MAX = 60;
const miniCache = new Map<string, Promise<TradeChartPayload>>();

function trimForMini(p: TradeChartPayload): TradeChartPayload {
  const id = miniPanelId(p, PANEL_ORDER) as ChartPanelId | null;
  return { ...p, panels: id ? { [id]: p.panels[id] } : {}, default_panel: id ?? p.default_panel };
}

function putMini(key: string, p: Promise<TradeChartPayload>) {
  miniCache.delete(key);
  miniCache.set(key, p);
  while (miniCache.size > MINI_MAX) {
    const oldest = miniCache.keys().next().value;
    if (oldest === undefined) break;
    miniCache.delete(oldest);
  }
}

function miniPayload(key: string): Promise<TradeChartPayload> {
  const hit = miniCache.get(key);
  if (hit) return hit;
  const p = getTradeChart(key, true).then(trimForMini);
  // A failure is asked again the next time the card shows.
  p.catch(() => { if (miniCache.get(key) === p) miniCache.delete(key); });
  putMini(key, p);
  return p;
}

/** A full chart just fetched also serves the card's thumbnail (its bars are cached now). */
export function rememberChart(p: TradeChartPayload): void {
  putMini(p.trade_key, Promise.resolve(trimForMini(p)));
}

/** A review changed (its stop or target lines): the thumbnail is fetched again. */
export function forgetChart(key: string): void {
  miniCache.delete(key);
}

/**
 * A card's thumbnail: requested only once the card scrolls into view, from
 * cached bars only (never TradeStation), and drawn only while on screen.
 */
export function MiniTradeChart({ tradeKey, height = 140 }: { tradeKey: string; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [got, setGot] = useState<{ payload: TradeChartPayload | null; error: string | null } | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const io = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)), { rootMargin: '200px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible || got) return;
    let cancelled = false;
    miniPayload(tradeKey)
      .then((p) => { if (!cancelled) setGot({ payload: p, error: null }); })
      .catch((e) => { if (!cancelled) setGot({ payload: null, error: (e as Error).message }); });
    return () => { cancelled = true; };
  }, [visible, got, tradeKey]);

  const p = got?.payload ?? null;
  const id = p ? miniPanelId(p, PANEL_ORDER) as ChartPanelId | null : null;
  let body: ReactNode = null;
  if (got?.error) body = <Hint text={`chart not loaded: ${got.error}`} />;
  else if (p && !p.chart_symbol) body = <Hint text={unchartedReason(p.notes)} />;
  else if (p && !id) body = <Hint text="chart loads when opened" />;
  else if (p && id && visible) body = <TradeChart payload={p} panel={id} height={height} mini />;

  return (
    <div ref={ref} className="relative bg-black rounded-sm overflow-hidden" style={{ height }}>
      {body}
    </div>
  );
}

function Hint({ text }: { text: string }) {
  return <div className="absolute inset-0 flex items-center justify-center text-center px-3 text-xs font-mono text-zinc-500">{text}</div>;
}

/**
 * The full chart of a trade, fetched when shown (the first open of an older
 * trade asks TradeStation and can take a few seconds). `delayMs` keeps a
 * held j/k in the inbox from asking for every card it passes. `rev`
 * (chartRevOf: the review's stop and target) fetches it again when it
 * changes, the chart on show staying up until the new one arrives.
 */
export function TradeChartLoader({ tradeKey, rev = '', height = 420, delayMs = 0 }: { tradeKey: string; rev?: string; height?: number; delayMs?: number }) {
  const [got, setGot] = useState<{ key: string; payload: TradeChartPayload | null; error: string | null } | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    const t = setTimeout(() => {
      getTradeChart(tradeKey, false, ctl.signal)
        .then((p) => { rememberChart(p); setGot({ key: tradeKey, payload: p, error: null }); })
        .catch((e) => {
          if (ctl.signal.aborted) return;
          const error = (e as Error).message;
          // A refresh that fails keeps the chart already drawn, with the error under it.
          setGot((g) => (g && g.key === tradeKey && g.payload ? { ...g, error } : { key: tradeKey, payload: null, error }));
        });
    }, delayMs);
    return () => { clearTimeout(t); ctl.abort(); };
  }, [tradeKey, rev, delayMs]);

  const mine = got && got.key === tradeKey ? got : null;
  if (mine?.payload) {
    return (
      <div className="min-w-0">
        <TradeChart payload={mine.payload} height={height} />
        {mine.error && <div className="mt-1.5 text-xs font-mono text-red-300">Chart not refreshed: {mine.error}</div>}
      </div>
    );
  }
  return (
    <div className="relative bg-black rounded-sm border border-gray-900" style={{ height: height + 32 }}>
      <div className="absolute inset-0 flex items-center justify-center text-center px-4 text-sm font-mono">
        {mine?.error
          ? <span className="text-red-300">Chart not loaded: {mine.error}</span>
          : <span className="text-zinc-500">Loading the chart… (the first open fetches bars from TradeStation and can take a few seconds)</span>}
      </div>
    </div>
  );
}
