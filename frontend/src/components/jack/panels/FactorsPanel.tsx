/**
 * Factor baskets: which styles are working — momentum, low vol vs high beta,
 * size, short-term reversal — and how your themes are doing vs SPY. Each row
 * is long minus short: the gap between the two baskets' returns ("abs" shows
 * the long basket alone). Select a row for its chart, both legs and the
 * names leading them; click a name to follow it. Every leg is also a
 * screener list (Themes / Factor baskets), so you can filter from there.
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ColorType, createChart, CrosshairMode, LineSeries, LineStyle,
  type IChartApi, type ISeriesApi, type MouseEventParams, type Time, type UTCTimestamp,
} from 'lightweight-charts';
import { jackApi, jackPost, type Basket, type BasketLeg, type FactorReturns, type FactorWindow, type FactorsData, type Reference, type Theme } from '../api';
import { refreshJack, usePoll } from '../hooks';
import { chgColor, DASH } from '../format';
import type { PanelProps } from './types';

const WINDOWS: { key: FactorWindow; label: string }[] = [
  { key: 'w1', label: '1W' }, { key: 'm1', label: '1M' }, { key: 'm3', label: '3M' }, { key: 'y1', label: '1Y' },
];

/** Fraction → signed percent. */
const pct = (v: number | null | undefined, dp = 1) =>
  (v === null || v === undefined || !Number.isFinite(v) ? DASH : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(dp)}%`);

const btn = (on: boolean) =>
  `h-[20px] px-1.5 text-[11px] rounded-sm border ${on ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`;
const input = 'bg-black border border-zinc-700 text-zinc-100 text-[11.5px] px-1.5 rounded-sm focus:outline-none focus:border-zinc-500';

/** Today (live) when the session has quotes, else the last completed session. */
function FirstCell({ today, d1 }: { today: number | null; d1: number | null }) {
  const v = today ?? d1;
  return (
    <td className={`pr-2 py-[2px] text-right whitespace-nowrap ${chgColor(v)}`} title={today !== null ? 'today, live' : 'last session'}>
      {pct(v)}{today !== null && <span className="text-emerald-500 ml-0.5">•</span>}
    </td>
  );
}

function BasketRow({ b, mode, selected, onSelect }: { b: Basket; mode: 'gap' | 'abs'; selected: boolean; onSelect: () => void }) {
  const r: FactorReturns = mode === 'gap' ? b.spread.returns : b.long.returns;
  const today = mode === 'gap' ? b.spread.today : b.long.today;
  return (
    <tr onMouseDown={onSelect} className={`cursor-pointer ${selected ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`} title={b.description}>
      <td className="pl-1.5 pr-2 py-[2px] text-zinc-100 whitespace-nowrap overflow-hidden text-ellipsis max-w-[170px]">{b.label}</td>
      <FirstCell today={today} d1={r.d1} />
      {WINDOWS.map((w) => <td key={w.key} className={`pr-2 py-[2px] text-right whitespace-nowrap ${chgColor(r[w.key])}`}>{pct(r[w.key])}</td>)}
    </tr>
  );
}

const LONG_COLOR = '#34d399', SHORT_COLOR = '#f87171';
const NO_REFS: Reference[] = [];
/** Benchmarks charted against every basket. */
const REF_COLOR: Record<string, string> = { QQQ: '#60a5fa', SMH: '#c084fc' };
const toTime = (d: string) => (Date.parse(`${d}T00:00:00Z`) / 1000) as UTCTimestamp;
/** Cumulative % (already in percent units) → signed text. */
const pts = (v: number | undefined) => (v === undefined ? DASH : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(1)}%`);

function BasketChart({ b, refs }: { b: Basket; refs: Reference[] }) {
  const box = useRef<HTMLDivElement>(null);
  const api = useRef<{ chart: IChartApi; long: ISeriesApi<'Line'>; short: ISeriesApi<'Line'>; refs: Map<string, ISeriesApi<'Line'>> } | null>(null);
  const fittedFor = useRef('');
  const [hover, setHover] = useState<number | null>(null);
  const dates = useRef<string[]>([]);
  dates.current = b.series.dates;

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const chart = createChart(el, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: '#000000' }, textColor: '#a1a1aa', fontSize: 10, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
      grid: { vertLines: { color: '#0f0f12' }, horzLines: { color: '#0f0f12' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: '#27272a', scaleMargins: { top: 0.22, bottom: 0.06 } },
      timeScale: { borderColor: '#27272a' },
    });
    const priceFormat = { type: 'custom' as const, minMove: 0.01, formatter: (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%` };
    const line = (color: string, lineWidth: 1 | 2, title: string) =>
      chart.addSeries(LineSeries, { color, lineWidth, title, priceFormat, priceLineVisible: false, crosshairMarkerVisible: false });
    const refLines = new Map(Object.entries(REF_COLOR).map(([sym, color]) => [sym, line(color, 1, sym)]));
    const long = line(LONG_COLOR, 2, 'long');
    long.createPriceLine({ price: 0, color: '#3f3f46', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: '' });
    api.current = { chart, long, short: line(SHORT_COLOR, 1, 'short'), refs: refLines };
    fittedFor.current = '';
    const onMove = (p: MouseEventParams<Time>) => {
      if (p.time === undefined) { setHover(null); return; }
      const d = new Date((p.time as number) * 1000).toISOString().slice(0, 10);
      const i = dates.current.indexOf(d);
      setHover(i >= 0 ? i : null);
    };
    chart.subscribeCrosshairMove(onMove);
    return () => { chart.unsubscribeCrosshairMove(onMove); api.current = null; chart.remove(); };
  }, []);

  useEffect(() => {
    const a = api.current;
    if (!a) return;
    const data = (vals: number[]) => b.series.dates.map((d, i) => ({ time: toTime(d), value: vals[i] }));
    a.long.setData(data(b.series.long));
    // Themes are charted against the benchmarks alone; factors also show their short leg.
    a.short.setData(b.kind === 'factor' ? data(b.series.short) : []);
    for (const [sym, s] of a.refs) {
      const r = refs.find((x) => x.symbol === sym);
      s.setData(r && r.series.length === b.series.dates.length ? data(r.series) : []);
    }
    a.long.applyOptions({ title: b.kind === 'theme' ? b.label : 'long' });
    if (fittedFor.current !== b.key) { a.chart.timeScale().fitContent(); fittedFor.current = b.key; setHover(null); }
  }, [b, refs]);

  // Legend: the hovered session, else the latest.
  const n = b.series.dates.length;
  const i = hover !== null && hover < n ? hover : n - 1;
  const rows: { color: string; label: string; value: number | undefined; bold?: boolean }[] = [
    { color: LONG_COLOR, label: b.long.label, value: b.series.long[i], bold: true },
    ...(b.kind === 'factor' ? [{ color: SHORT_COLOR, label: b.short.label, value: b.series.short[i] }] : []),
    ...refs.map((r) => ({ color: REF_COLOR[r.symbol] ?? '#a1a1aa', label: r.symbol, value: r.series[i] })),
  ];
  return (
    <>
      <div ref={box} className="absolute inset-0" />
      {n > 0 && (
        <div className="absolute top-1 left-1.5 z-10 pointer-events-none font-mono text-[10.5px] leading-[14px] bg-black/70 px-1 rounded-sm">
          <div className="text-zinc-500">{b.series.dates[i]} · since {b.series.dates[0]}</div>
          {rows.map((r) => (
            <div key={r.label} className="flex gap-1.5 whitespace-nowrap">
              <span style={{ color: r.color }}>━</span>
              <span className={r.bold ? 'text-zinc-100' : 'text-zinc-400'}>{r.label}</span>
              <span className={`ml-auto pl-2 ${chgColor(r.value)}`}>{pts(r.value)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function LegsTable({ b, refs }: { b: Basket; refs: Reference[] }) {
  const rows: { label: string; color: string; returns: FactorReturns; today: number | null }[] = [
    { label: b.long.label, color: LONG_COLOR, returns: b.long.returns, today: b.long.today },
    ...(b.kind === 'factor' ? [{ label: b.short.label, color: SHORT_COLOR, returns: b.short.returns, today: b.short.today }] : []),
    ...refs.map((r) => ({ label: r.symbol, color: REF_COLOR[r.symbol] ?? '#a1a1aa', returns: r.returns, today: r.today })),
  ];
  return (
    <table className="w-full border-collapse">
      <tbody>
        {rows.map((r) => (
          <tr key={r.label}>
            <td className="pl-1.5 pr-2 py-[1px] whitespace-nowrap text-zinc-300"><span style={{ color: r.color }}>━</span> {r.label}</td>
            <FirstCell today={r.today} d1={r.returns.d1} />
            {WINDOWS.map((w) => <td key={w.key} className={`pr-2 py-[1px] text-right whitespace-nowrap ${chgColor(r.returns[w.key])}`}>{pct(r.returns[w.key])}</td>)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Members({ leg, title, symbol, publish }: { leg: BasketLeg; title: string; symbol: string | null; publish: (s: string) => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? leg.members : leg.members.slice(0, 15);
  return (
    <div className="min-w-0 flex-1">
      <div className="px-1.5 pt-1 pb-0.5 text-[10px] tracking-[0.12em] text-zinc-500">{title} · {leg.count} · by 1M</div>
      <table className="w-full border-collapse">
        <tbody>
          {shown.map((m) => (
            <tr key={m.symbol} onMouseDown={() => publish(m.symbol)} className={`cursor-pointer ${m.symbol === symbol ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}>
              <td className="pl-1.5 pr-1 py-[1px] text-zinc-100 font-semibold">{m.symbol}</td>
              <td className={`pr-1.5 py-[1px] text-right ${chgColor(m.today)}`} title="today">{m.today === null ? '' : pct(m.today)}</td>
              <td className={`pr-1.5 py-[1px] text-right ${chgColor(m.m1)}`} title="1 month">{pct(m.m1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {leg.members.length > 15 && (
        <button className="px-1.5 py-0.5 text-[10.5px] text-sky-300 hover:text-sky-200" onClick={() => setAll((v) => !v)}>{all ? 'show fewer' : `show all ${leg.members.length}`}</button>
      )}
    </div>
  );
}

function ThemeEditor({ theme, onDone }: { theme: Theme | null; onDone: (changed: boolean) => void }) {
  const [name, setName] = useState(theme?.name ?? '');
  const [symbols, setSymbols] = useState(theme?.symbols.join(' ') ?? '');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      const body = { name, symbols };
      const r = theme
        ? await jackApi<{ added: string[]; failed: string[] }>(`/themes/${theme.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        : await jackPost<{ added: string[]; failed: string[] }>('/themes', body);
      if (r.failed.length) { setMsg(`saved — no price history for ${r.failed.join(' ')}`); setBusy(false); return; }
      onDone(true);
    } catch (err) { setMsg((err as Error).message); }
    setBusy(false);
  };
  return (
    <div className="px-1.5 py-1.5 border-b border-zinc-800 space-y-1 font-sans">
      <div className="flex gap-1 items-center">
        <input className={`${input} h-[22px] w-[160px]`} placeholder="theme name" value={name} onChange={(e) => setName(e.target.value)} />
        <button disabled={busy} onClick={() => { void save(); }} className="h-[22px] px-2 rounded-sm border border-emerald-700 text-emerald-300 hover:bg-emerald-900/30 text-[11px]">{busy ? 'saving…' : 'save'}</button>
        <button onClick={() => onDone(false)} className="h-[22px] px-2 rounded-sm border border-zinc-700 text-zinc-400 hover:text-zinc-100 text-[11px]">cancel</button>
        {msg && <span className="text-[11px] text-amber-300">{msg}</span>}
      </div>
      <textarea
        className={`${input} w-full h-[52px] py-1 font-mono`}
        placeholder="tickers, separated by spaces or commas — names JACK doesn't track yet are added (with price history)"
        value={symbols}
        onChange={(e) => setSymbols(e.target.value.toUpperCase())}
        spellCheck={false}
      />
    </div>
  );
}

export default function FactorsPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const mode = (node.state.mode as 'gap' | 'abs') ?? 'gap';
  const selKey = node.state.sel as string | undefined;
  const f = usePoll<FactorsData>('factors', () => jackApi<FactorsData>('/factors'), 60_000);
  const [editing, setEditing] = useState<Theme | 'new' | null>(null);
  const themes = usePoll<Theme[]>(editing ? 'themes' : null, () => jackApi<Theme[]>('/themes'), 0);

  const baskets = f.data?.baskets ?? [];
  const refs = f.data?.references ?? NO_REFS;
  const sel = baskets.find((b) => b.key === selKey) ?? baskets[0] ?? null;
  const factorRows = baskets.filter((b) => b.kind === 'factor');
  const themeRows = baskets.filter((b) => b.kind === 'theme');

  const done = (changed: boolean) => {
    setEditing(null);
    if (changed) { f.refresh(); refreshJack(); }
  };
  const editSelected = () => {
    if (!sel?.themeId) return;
    const t = themes.data?.find((x) => x.id === sel.themeId);
    setEditing(t ?? { id: sel.themeId, name: sel.label, symbols: sel.long.members.map((m) => m.symbol) });
  };
  const deleteSelected = async () => {
    if (!sel?.themeId || !confirm(`Delete theme "${sel.label}"?`)) return;
    await jackApi(`/themes/${sel.themeId}`, { method: 'DELETE' });
    setState({ sel: null });
    f.refresh(); refreshJack();
  };

  const controls = (
    <>
      <button className={btn(mode === 'gap')} onClick={() => setState({ mode: 'gap' })} title="Long minus short (themes: minus SPY)">vs</button>
      <button className={btn(mode === 'abs')} onClick={() => setState({ mode: 'abs' })} title="The long basket on its own">abs</button>
      <button className={btn(editing === 'new')} onClick={() => setEditing(editing === 'new' ? null : 'new')}>+ theme</button>
    </>
  );

  const head = (label: string) => (
    <tr className="text-[10px] text-zinc-500">
      <th className="pl-1.5 pt-1.5 text-left font-normal tracking-[0.12em]">{label}</th>
      <th className="pr-2 pt-1.5 text-right font-normal">1D</th>
      {WINDOWS.map((w) => <th key={w.key} className="pr-2 pt-1.5 text-right font-normal">{w.label}</th>)}
    </tr>
  );

  return (
    <div className="h-full min-h-0 flex flex-col font-mono text-[11.5px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {editing === 'new' && <ThemeEditor theme={null} onDone={done} />}
      {editing && editing !== 'new' && <ThemeEditor key={editing.id} theme={themes.data?.find((x) => x.id === editing.id) ?? editing} onDone={done} />}
      {f.error && !f.data && <div className="p-2 text-red-300">{f.error}</div>}
      {!f.data && !f.error && <div className="p-2 text-zinc-600">computing baskets…</div>}
      {f.data && baskets.length === 0 && <div className="p-2 text-zinc-500">no price history yet — the pipeline hasn't loaded bars</div>}
      {baskets.length > 0 && (
        <>
          <div className="shrink-0 overflow-auto max-h-[45%] border-b border-zinc-800">
            <table className="w-full border-collapse">
              <thead>{head(mode === 'gap' ? 'FACTORS · LONG − SHORT' : 'FACTORS · LONG BASKET')}</thead>
              <tbody>{factorRows.map((b) => <BasketRow key={b.key} b={b} mode={mode} selected={b.key === sel?.key} onSelect={() => setState({ sel: b.key })} />)}</tbody>
              {themeRows.length > 0 && <thead>{head(mode === 'gap' ? 'THEMES · VS SPY' : 'THEMES')}</thead>}
              <tbody>{themeRows.map((b) => <BasketRow key={b.key} b={b} mode={mode} selected={b.key === sel?.key} onSelect={() => setState({ sel: b.key })} />)}</tbody>
            </table>
            <div className="px-1.5 py-1 text-[10px] text-zinc-600">
              as of {f.data?.asOf ?? DASH} close · <span className="text-emerald-500">•</span> = live today · each leg is a screener list
            </div>
          </div>
          {sel && (
            <div className="flex-1 min-h-0 overflow-auto">
              <div className="px-1.5 pt-1 flex items-baseline gap-2">
                <span className="text-zinc-100 font-semibold font-sans">{sel.label}</span>
                <span className="text-[10.5px] text-zinc-500">{sel.formedOn ? `formed ${sel.formedOn} · rebuilt ${sel.rebalance}` : sel.rebalance}</span>
                {sel.kind === 'theme' && (
                  <span className="ml-auto flex gap-2 text-[11px]">
                    <button className="text-zinc-400 hover:text-zinc-100" onClick={editSelected}>edit</button>
                    <button className="text-red-400/80 hover:text-red-300" onClick={() => { void deleteSelected(); }}>delete</button>
                  </span>
                )}
              </div>
              <div className="px-1.5 pb-1 text-[10.5px] text-zinc-500 font-sans leading-[14px]">{sel.description}</div>
              <div className="relative h-[170px] mx-1">
                <BasketChart b={sel} refs={refs} />
              </div>
              <div className="pt-1"><LegsTable b={sel} refs={refs} /></div>
              <div className="flex gap-1 border-t border-zinc-900 mt-1">
                <Members leg={sel.long} title={sel.kind === 'theme' ? 'MEMBERS' : 'LONG'} symbol={symbol} publish={publish} />
                {sel.kind === 'factor' && <Members leg={sel.short} title="SHORT" symbol={symbol} publish={publish} />}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
