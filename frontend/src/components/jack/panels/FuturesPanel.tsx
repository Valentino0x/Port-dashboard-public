/**
 * Futures: JACK's CME, CBOT and COMEX continuous contracts with the sizing
 * math the 11-11 review asks for (one contract's notional and ATR in dollars,
 * contracts per 1× net worth), the 50/200 trend, and what you hold (contracts,
 * notional as a multiple of NW). Click a row to chart it in the link group.
 *
 * Context columns (/api/jack/futures-context — no tested edge): Trend = the
 * signs of the 1/3/12-month changes (back-adjusted series, so changes, not %
 * of a shifted level), Flip = ATRs to the nearest of them changing sign, and
 * CFTC positioning — net % of open interest as a percentile of the last 156
 * reports, and its week-over-week change. The sizing columns always show
 * (a narrow panel scrolls sideways, as before); narrow panels drop only the
 * context columns — COT Δw/w first, then flip, then COT pct (trend stays).
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { jackApi, type FutureRow, type FuturesView } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtCompact, fmtPct, fmtPrice } from '../format';
import type { PanelProps } from './types';
import type { CotView, FuturesContextRow, FuturesContextView, TrendReading } from './futuresContextTypes';

const TREND_CLS: Record<string, string> = { up: 'text-emerald-400', down: 'text-red-400', mixed: 'text-amber-300' };

/** The context columns a narrow panel may drop; every sizing column (and trend) always shows. */
type Col = 'flip' | 'cot' | 'cotChg';
/** Panel width (px) from which each context column shows: the sizing table plus trend needs ≈ 760. */
const MIN_WIDTH: Record<Col, number> = { cot: 840, flip: 900, cotChg: 980 };
/** sym, name, last, 1D, 1W, 1M, ATR, ATR $/ct, notional, ct/1×NW, 50/200, trend, held. */
const FIXED_COLS = 13;

function useWidth<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

const signed = (v: number, dp = 1) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(dp)}`;
const grp = (v: number) => Math.round(v).toLocaleString();
const ARROW: Record<number, { ch: string; cls: string }> = { 1: { ch: '↑', cls: 'text-emerald-400' }, [-1]: { ch: '↓', cls: 'text-red-400' }, 0: { ch: '·', cls: 'text-zinc-500' } };
const LEG_LABELS = ['1M', '3M', '12M'];

function trendTitle(c: FuturesContextRow): string {
  const t = c.trend;
  if (!t) return 'not enough daily bars for a trend reading';
  const lines = [
    `Trend — context, no tested edge. Settled bars through ${t.date}: close ${fmtPrice(t.close)}, ATR14 ${fmtPrice(t.atr)}.`,
    ...t.legs.map((l) => `${l.label.padEnd(3)} (${l.n} sessions): ${signed(l.change, 2)} pts = ${signed(l.flipAtr)} ATR · s ${signed(l.s, 2)} · flips ${l.sign >= 0 ? 'below' : 'above'} ${fmtPrice(l.from)} (tomorrow's close vs ${fmtPrice(l.nextFlipLevel)})${l.rolls ? ` · ≈${l.rolls} roll${l.rolls > 1 ? 's' : ''} in window` : ''}`),
    t.sum === null ? 'No combined score: the 12-month window lacks bars.' : `Score ${signed(t.sum, 0)} of ±3 (mean of the three signs ${signed(t.score ?? 0, 2)}).`,
    's = change ÷ (ATR14 × √N).',
  ];
  if (c.roll) lines.push('', c.roll.note);
  return lines.join('\n');
}

function TrendCell({ c }: { c: FuturesContextRow | undefined }) {
  const t: TrendReading | null = c?.trend ?? null;
  if (!c || !t) return <td className="pr-2 py-[2px] text-zinc-700">{DASH}</td>;
  const sumCls = t.sum === null ? 'text-zinc-500' : t.sum > 0 ? 'text-emerald-400' : t.sum < 0 ? 'text-red-400' : 'text-zinc-300';
  return (
    <td className="pr-2 py-[2px] whitespace-nowrap tabular-nums" title={trendTitle(c)}>
      <span className={`inline-block w-[2ch] text-right ${sumCls}`}>{t.sum === null ? DASH : signed(t.sum, 0)}</span>
      <span className="ml-1">
        {LEG_LABELS.map((lab) => {
          const leg = t.legs.find((l) => l.label === lab);
          const a = leg ? ARROW[leg.sign] : { ch: '·', cls: 'text-zinc-700' };
          return <span key={lab} className={a.cls}>{a.ch}</span>;
        })}
      </span>
    </td>
  );
}

function FlipCell({ c }: { c: FuturesContextRow | undefined }) {
  const t = c?.trend;
  const n = t?.nearest;
  if (!t || !n) return <td className="pr-2 py-[2px] text-right text-zinc-700">{DASH}</td>;
  const abs = Math.abs(n.flipAtr);
  const title = `Nearest flip: the ${n.label} change turns ${n.flipAtr >= 0 ? 'negative if price falls' : 'positive if price rises'} ${abs.toFixed(1)} ATR (${fmtPrice(abs * t.atr)} points), the window held fixed.\n`
    + t.legs.map((l) => `${l.label}: ${signed(l.flipAtr)} ATR`).join(' · ');
  return (
    <td className="pr-2 py-[2px] text-right whitespace-nowrap tabular-nums" title={title}>
      <span className={abs < 1 ? 'text-amber-300' : 'text-zinc-300'}>{abs.toFixed(1)}</span>
      <span className="text-zinc-600 text-[10px] ml-0.5">{n.label}</span>
    </td>
  );
}

const weekday = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });

function cotTitle(cot: CotView): string {
  const lines = [
    `CFTC ${cot.dataset}: ${cot.name} (${cot.code})${cot.via ? ` — the ${cot.via} report` : ''}.`,
    `Positions as of ${weekday(cot.reportDate)} ${cot.reportDate}${cot.behind ? `; the ${cot.expected} report isn't out yet` : ''}. Open interest ${grp(cot.openInterest)}.`,
    ...cot.groups.map((g) => `${g.label} (${g.name}): net ${g.net >= 0 ? '+' : '−'}${grp(Math.abs(g.net))} = ${signed(g.netPctOi)}% of OI · ${g.pct === null ? `percentile needs more history (${g.weeks} reports)` : `percentile ${g.pct.toFixed(0)} of the last ${g.weeks} reports`}${g.chgWw === null ? '' : ` · ${signed(g.chgWw)} pts w/w (${g.netChg === null ? '' : `${g.netChg >= 0 ? '+' : '−'}${grp(Math.abs(g.netChg))} contracts`})`}`),
    'Percentile: share of the previous reports in the 156-report (≈ 3-year) window below this one, ties half.',
    ...(cot.caveat ? [`† ${cot.caveat}`] : []),
    'Context only: COT positioning has shown little forecasting power in published tests.',
  ];
  return lines.join('\n');
}

const pctCls = (p: number | null) => (p === null ? 'text-zinc-500' : p >= 90 || p <= 10 ? 'text-amber-300' : 'text-zinc-300');

function CotCell({ c }: { c: FuturesContextRow | undefined }) {
  const cot = c?.cot;
  if (!cot) return <td className="pr-2 py-[2px] text-zinc-700">{DASH}</td>;
  return (
    <td className={`pr-2 py-[2px] whitespace-nowrap tabular-nums ${cot.behind ? 'opacity-70' : ''}`} title={cotTitle(cot)}>
      {cot.groups.map((g, i) => (
        <span key={g.group} className={i ? 'ml-1.5' : ''}>
          <span className="text-zinc-600 text-[10px]">{g.label}</span>
          <span className={`ml-0.5 ${pctCls(g.pct)}`}>{g.pct === null ? DASH : g.pct.toFixed(0)}</span>
        </span>
      ))}
      {cot.caveat && <span className="text-zinc-600 ml-0.5">†</span>}
    </td>
  );
}

function CotChgCell({ c }: { c: FuturesContextRow | undefined }) {
  const cot = c?.cot;
  if (!cot) return <td className="pr-2 py-[2px] text-right text-zinc-700">{DASH}</td>;
  return (
    <td className="pr-2 py-[2px] text-right whitespace-nowrap tabular-nums" title={`Change in net % of open interest from the ${cot.prevDate ?? 'previous'} report, percentage points (${cot.groups.map((g) => g.label).join(' / ')}).`}>
      {cot.groups.map((g, i) => (
        <span key={g.group}>
          {i ? <span className="text-zinc-700">/</span> : null}
          <span className={chgColor(g.chgWw)}>{g.chgWw === null ? DASH : signed(g.chgWw)}</span>
        </span>
      ))}
    </td>
  );
}

function Row({ r, ctx, show, selected, publish }: { r: FutureRow; ctx: FuturesContextRow | undefined; show: (c: Col) => boolean; selected: boolean; publish: (s: string) => void }) {
  const h = r.held;
  return (
    <tr onMouseDown={() => publish(r.symbol)} className={`cursor-pointer ${selected ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
      title={`${r.name}${r.contract ? ` · ${r.contract}` : ''} · $${r.pointValue.toLocaleString()} per point${r.barDate ? ` · bars through ${r.barDate}` : ''}${r.error ? ` · ${r.error}` : ''}`}>
      <td className="pl-1.5 pr-1 py-[2px] whitespace-nowrap">
        <span className="text-zinc-100 font-semibold">{r.symbol}</span>
        {h && <span className="text-amber-300 ml-0.5" title="you hold this">●</span>}
      </td>
      <td className="pr-2 py-[2px] text-zinc-500 truncate max-w-[110px] font-sans">{r.name}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-200 tabular-nums">{fmtPrice(r.last)}</td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.chgPct)}`}>{fmtPct(r.chgPct, 2)}</td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.chg1w)}`}>{fmtPct(r.chg1w, 1)}</td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.chg1m)}`}>{fmtPct(r.chg1m, 1)}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-400 tabular-nums" title={r.atr !== null ? `ATR14 ${r.atr.toFixed(2)} points` : undefined}>{r.atrPct === null ? DASH : `${r.atrPct.toFixed(1)}%`}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-300 tabular-nums" title="one contract's daily ATR in dollars">{fmtCompact(r.atrDollars, '$')}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-300 tabular-nums" title="one contract's notional">{fmtCompact(r.notional, '$')}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-400 tabular-nums" title="contracts whose notional equals 1× your net worth (the 11-11 guide's ceiling per instrument)">{r.contractsPerNw === null ? DASH : r.contractsPerNw >= 10 ? r.contractsPerNw.toFixed(0) : r.contractsPerNw.toFixed(1)}</td>
      <td className={`pr-2 py-[2px] ${TREND_CLS[r.trend ?? ''] ?? 'text-zinc-600'}`}>{r.trend ?? DASH}</td>
      <TrendCell c={ctx} />
      {show('flip') && <FlipCell c={ctx} />}
      {show('cot') && <CotCell c={ctx} />}
      {show('cotChg') && <CotChgCell c={ctx} />}
      <td className="pr-1.5 py-[2px] text-right tabular-nums whitespace-nowrap" title={h ? `${h.legs.join(', ')} · ${h.accounts.join(', ')}` : undefined}>
        {h ? (
          <>
            <span className="text-zinc-200">{h.contracts > 0 ? '+' : ''}{h.contracts}</span>
            <span className={`ml-1 ${h.nwMultiple !== null && h.nwMultiple > 1 ? 'text-red-400' : 'text-zinc-500'}`}>{h.nwMultiple === null ? '' : `${h.nwMultiple.toFixed(2)}×`}</span>
            <span className={`ml-1 ${chgColor(h.openPnl)}`}>{fmtCompact(h.openPnl, '$')}</span>
          </>
        ) : <span className="text-zinc-700">{DASH}</span>}
      </td>
    </tr>
  );
}

function cotStatusText(v: FuturesContextView): string | null {
  const s = v.cot;
  if (s.running) return s.newest ? 'COT refreshing…' : 'COT loading CFTC history…';
  if (s.lastError) return `COT fetch failed: ${s.lastError}`;
  if (!s.newest) return 'COT not loaded yet';
  return `COT ${s.newest}${s.behind ? ` (${s.expected} due)` : ''}`;
}

export default function FuturesPanel({ symbol, publish }: PanelProps) {
  const d = usePoll<FuturesView>('futures', () => jackApi<FuturesView>('/futures'), 15_000);
  // Trend moves once a session and COT once a week; poll faster only while the COT history first loads.
  const [ctxFast, setCtxFast] = useState(true);
  const ctx = usePoll<FuturesContextView>('futures-context', () => jackApi<FuturesContextView>('/futures-context'), ctxFast ? 30_000 : 300_000);
  const cotReady = !!ctx.data?.cot.newest && !ctx.data.cot.running;
  useEffect(() => { if (ctx.data) setCtxFast(!cotReady); }, [ctx.data, cotReady]);
  const [ref, width] = useWidth<HTMLDivElement>();
  const show = (c: Col) => width === 0 || width >= MIN_WIDTH[c];
  const colCount = FIXED_COLS + (Object.keys(MIN_WIDTH) as Col[]).filter(show).length;
  const byRoot = new Map((ctx.data?.rows ?? []).map((r) => [r.symbol, r]));

  const v = d.data;
  const groups = v ? [...new Set(v.rows.map((r) => r.group))] : [];
  const c = v?.commodities;
  const cv = ctx.data;
  const status = cv ? cotStatusText(cv) : null;
  return (
    <div ref={ref} className="h-full min-h-0 flex flex-col font-mono text-[11.5px] leading-[16px]">
      {v && (
        <div className="shrink-0 px-1.5 py-1 text-[10.5px] text-zinc-500 border-b border-zinc-900">
          <div>
            <span className={v.open ? 'text-emerald-400' : 'text-amber-300'}>{v.open ? 'open' : 'closed'}</span>
            {v.session ? ` · session ${v.session}` : ''}
            {c && <> · commodities held <span className={c.limit !== null && (c.pct ?? 0) > c.limit ? 'text-red-400' : 'text-zinc-300'}>{fmtCompact(c.notional, '$')} = {c.pct === null ? DASH : `${c.pct.toFixed(1)}%`}</span>{c.limit !== null ? ` of ${c.limit}%` : ''}</>}
          </div>
          <div className="text-zinc-600 truncate" title={`${cv?.note ?? 'context: no tested edge'}\nTrend: signs of the 1/3/12-month changes on the back-adjusted continuous series, in ATRs. COT: CFTC futures-only reports — managed money for metals; leveraged funds and asset managers for NQ/ES/ZN (micros read the E-mini's / big contract's report). † = much of the position in that market is basis, hedging or equitization, not a directional bet (hover the cell).`}>
            {cv?.note ?? 'context: no tested edge'}
            {status && <span className={cv?.cot.lastError ? 'text-red-400/80' : ''}> · {status}</span>}
            {ctx.error && !cv && <span className="text-red-400/80"> · context unavailable: {ctx.error}</span>}
          </div>
        </div>
      )}
      <div className="flex-1 min-h-0 overflow-auto">
        {d.error && !v && <div className="p-2 text-red-300">{d.error}</div>}
        {!v && !d.error && <div className="p-2 text-zinc-600">loading… (the first load fetches 3 years of daily bars)</div>}
        {v && (
          <table className="w-full border-collapse">
            <thead className="text-[10px] text-zinc-600">
              <tr>
                <th className="pl-1.5 text-left font-normal">sym</th>
                <th className="pr-2 text-left font-normal" />
                <th className="pr-2 text-right font-normal">last</th><th className="pr-2 text-right font-normal">1D</th>
                <th className="pr-2 text-right font-normal">1W</th>
                <th className="pr-2 text-right font-normal">1M</th>
                <th className="pr-2 text-right font-normal">ATR</th>
                <th className="pr-2 text-right font-normal">ATR $/ct</th>
                <th className="pr-2 text-right font-normal">notional</th>
                <th className="pr-2 text-right font-normal" title="contracts for 1× NW">ct/1×NW</th>
                <th className="pr-2 text-left font-normal">50/200</th>
                <th className="pr-2 text-left font-normal" title="sum of the signs of the 1-, 3- and 12-month changes (−3…+3), arrows in that order — context, no tested edge">trend</th>
                {show('flip') && <th className="pr-2 text-right font-normal" title="ATRs to the nearest of the three changing sign">flip</th>}
                {show('cot') && <th className="pr-2 text-left font-normal" title="CFTC net % of open interest, percentile of the last 156 reports (MM managed money · LF leveraged funds · AM asset managers)">COT pct</th>}
                {show('cotChg') && <th className="pr-2 text-right font-normal" title="week-over-week change in net % of open interest, points">COT Δw/w</th>}
                <th className="pr-1.5 text-right font-normal">held</th>
              </tr>
            </thead>
            {groups.map((g) => (
              <tbody key={g}>
                <tr><td colSpan={colCount} className="pl-1.5 pt-1.5 text-[10px] uppercase tracking-wide text-zinc-600">{g}</td></tr>
                {v.rows.filter((r) => r.group === g).map((r) => <Row key={r.symbol} r={r} ctx={byRoot.get(r.symbol)} show={show} selected={r.symbol === symbol} publish={publish} />)}
              </tbody>
            ))}
          </table>
        )}
      </div>
      {v && <div className="shrink-0 px-1.5 py-0.5 border-t border-zinc-900 text-[10px] text-zinc-600 truncate">continuous contracts · not entitled: {v.notEntitled.join(', ')}</div>}
    </div>
  );
}
