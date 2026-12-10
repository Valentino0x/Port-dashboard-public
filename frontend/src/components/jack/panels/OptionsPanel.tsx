/**
 * Options: the linked symbol's IV term structure, 25-delta skew, the move priced
 * into its next report against what past reports did, and the chain for one
 * expiry (src/jack/options.ts). Click an expiry, in the curve or the table, to see
 * its chain. IVs are computed here from mid prices, not taken from the broker.
 * Research only: nothing in this panel places an order.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { jackApi, type OptionChainRow, type OptionExpiry, type OptionSide, type OptionsEarnings, type OptionsView } from '../api';
import { usePoll } from '../hooks';
import { DASH, fmtCompact, fmtPrice, mmdd, signedVol } from '../format';
import type { PanelProps } from './types';

type Mode = 'both' | 'term' | 'chain';

const btn = (on: boolean) =>
  `h-[22px] px-1.5 text-[11px] rounded-sm border ${on ? 'border-zinc-500 text-zinc-100 bg-zinc-800' : 'border-zinc-800 text-zinc-400 hover:text-zinc-100'}`;

/** Annualized decimal → vol points. */
const volPts = (v: number | null | undefined, dp = 1) => (v === null || v === undefined ? DASH : (v * 100).toFixed(dp));
const quote = (v: number) => (v > 0 ? v.toFixed(2) : DASH);
const count = (v: number) => (v > 0 ? fmtCompact(v) : DASH);

const REPORT_TIME = { bmo: 'before the open', amc: 'after the close' } as const;

function EarningsLine({ e }: { e: OptionsEarnings }) {
  const when = `${mmdd(e.date)} ${e.time ? REPORT_TIME[e.time] : 'time not supplied'}`;
  const days = e.days === 0 ? 'today' : `${e.days}d`;
  const help = [
    'Priced: the variance the expiry after the report holds beyond what the expiry before it would imply over the same time, as a mean absolute move.',
    'Past: the mean absolute reaction-day move of past reports, so the two compare directly.',
    'Straddle: the report plus every ordinary day until that expiry, so it reads higher.',
    e.before && e.after ? `Expiries used: ${e.before} and ${e.after}.` : '',
  ].filter(Boolean).join('\n');
  return (
    <div title={help}>
      <span className="text-violet-300">ER {when}</span> <span className="text-zinc-600">({days})</span>
      {e.impliedMove !== null ? (
        <>
          {' '}priced <span className="text-zinc-100">±{e.impliedMove.toFixed(1)}%</span>
          {e.pastMove !== null && (
            <>
              {' '}vs past <span className="text-zinc-200">±{e.pastMove.toFixed(1)}%</span>
              {e.ratio !== null && <span className="text-zinc-300"> ({e.ratio.toFixed(1)}×)</span>}
              <span className="text-zinc-600"> last {e.pastN}</span>
            </>
          )}
        </>
      ) : (
        <span className="text-zinc-500"> · {!e.before || !e.after ? 'report move needs an expiry on each side of it' : 'no extra premium visible for the report'}</span>
      )}
      {e.straddleMove !== null && e.after && <span className="text-zinc-500"> · straddle to {mmdd(e.after)} ±{e.straddleMove.toFixed(1)}%</span>}
    </div>
  );
}

function RankLine({ rank }: { rank: OptionsView['rank'] }) {
  if (rank.rank === null) {
    return (
      <div className="text-zinc-500" title="Schwab keeps no IV history, so JACK records one reading per name each afternoon. Rank needs 60 of them.">
        IV rank: {rank.n === 0 ? 'no readings yet, recorded each afternoon' : `${rank.n} of 60 sessions recorded since ${rank.from}`}
      </div>
    );
  }
  return (
    <div title="Rank: where today's 30-day IV sits between the window's low and high. Percentile: the share of readings below today.">
      IV rank <span className="text-zinc-100">{rank.rank.toFixed(0)}</span>
      <span className="text-zinc-500"> · pctile </span><span className="text-zinc-200">{rank.percentile?.toFixed(0) ?? DASH}</span>
      <span className="text-zinc-500"> · range {volPts(rank.low, 0)}–{volPts(rank.high, 0)} over {rank.n} sessions</span>
    </div>
  );
}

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

/**
 * ATM IV by expiry on a square-root time axis, so the front expiries, where a
 * report shows up, aren't crushed together. The dashed line is realized volatility.
 */
function TermCurve({ term, selected, hv20, onSelect }: { term: OptionExpiry[]; selected: string | null; hv20: number | null; onSelect: (e: string) => void }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<string | null>(null);
  const pts = term.filter((e): e is OptionExpiry & { atmIv: number } => e.atmIv !== null);
  const H = 84, L = 26, R = 6, T = 26, B = 13;

  if (pts.length < 2) return <div ref={ref} />;
  const ys = pts.map((p) => p.atmIv);
  if (hv20 !== null) ys.push(hv20);
  const lo = Math.min(...ys), hi = Math.max(...ys);
  const pad = Math.max((hi - lo) * 0.08, 0.002);
  const yMin = lo - pad, yMax = hi + pad;
  const x0 = Math.sqrt(pts[0].days), x1 = Math.sqrt(pts[pts.length - 1].days);
  const plotW = Math.max(width - L - R, 10);
  const x = (days: number) => L + ((Math.sqrt(days) - x0) / Math.max(x1 - x0, 1e-6)) * plotW;
  const y = (v: number) => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
  const line = pts.map((p) => `${x(p.days).toFixed(1)},${y(p.atmIv).toFixed(1)}`).join(' ');
  const shown = pts.find((p) => p.expiry === (hover ?? selected));
  const firstEr = pts.find((p) => p.holdsEarnings);
  const near30 = pts.reduce((a, b) => (Math.abs(b.days - 30) < Math.abs(a.days - 30) ? b : a));
  const ticks = [pts[0], near30, pts[pts.length - 1]].filter((p, i, all) => all.indexOf(p) === i);
  const halfGap = (i: number) => {
    const here = x(pts[i].days);
    const prev = i > 0 ? x(pts[i - 1].days) : here - 12;
    const next = i < pts.length - 1 ? x(pts[i + 1].days) : here + 12;
    return { from: (prev + here) / 2, to: (here + next) / 2 };
  };

  return (
    <div ref={ref} className="relative border-b border-zinc-900">
      {width > 0 && (
        <svg width={width} height={H} className="block" onMouseLeave={() => setHover(null)} role="img" aria-label={`At-the-money implied volatility across ${pts.length} expiries`}>
          <text x={L - 3} y={y(hi) + 3} textAnchor="end" className="fill-zinc-600 text-[9px]">{volPts(hi, 0)}</text>
          <text x={L - 3} y={y(lo) + 3} textAnchor="end" className="fill-zinc-600 text-[9px]">{volPts(lo, 0)}</text>
          {hv20 !== null && (
            <>
              <line x1={L} x2={width - R} y1={y(hv20)} y2={y(hv20)} className="stroke-zinc-600" strokeDasharray="3 3" />
              <text x={width - R} y={y(hv20) - 2} textAnchor="end" className="fill-zinc-500 text-[9px]">HV20 {volPts(hv20, 0)}</text>
            </>
          )}
          {ticks.map((p) => (
            <text key={p.expiry} x={x(p.days)} y={H - 2} textAnchor={p === pts[0] ? 'start' : p === pts[pts.length - 1] ? 'end' : 'middle'} className="fill-zinc-600 text-[9px]">{Math.round(p.days)}d</text>
          ))}
          <polyline points={line} fill="none" className="stroke-amber-300" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
          {firstEr && (
            <>
              <rect x={x(firstEr.days) - 4} y={y(firstEr.atmIv) - 4} width="8" height="8" transform={`rotate(45 ${x(firstEr.days)} ${y(firstEr.atmIv)})`} className="fill-black stroke-violet-300" strokeWidth="1.5" />
              <text x={x(firstEr.days)} y={y(firstEr.atmIv) - 7} textAnchor="middle" className="fill-violet-300 text-[9px]">ER</text>
            </>
          )}
          {shown && (
            <>
              {hover && <line x1={x(shown.days)} x2={x(shown.days)} y1={T} y2={H - B} className="stroke-zinc-700" />}
              <circle cx={x(shown.days)} cy={y(shown.atmIv)} r="4" className="fill-amber-300 stroke-black" strokeWidth="2" />
            </>
          )}
          {pts.map((p, i) => {
            const g = halfGap(i);
            return (
              <rect
                key={p.expiry}
                x={g.from}
                y={0}
                width={Math.max(g.to - g.from, 1)}
                height={H}
                fill="transparent"
                className="cursor-pointer"
                onMouseEnter={() => setHover(p.expiry)}
                onMouseDown={() => onSelect(p.expiry)}
              />
            );
          })}
        </svg>
      )}
      {shown && (
        <div className="absolute top-0 left-[28px] text-[10px] leading-[13px] text-zinc-300 pointer-events-none">
          {mmdd(shown.expiry)} · {Math.round(shown.days)}d · ATM {volPts(shown.atmIv)}{shown.holdsEarnings ? ' · holds the report' : ''}
        </div>
      )}
    </div>
  );
}

function TermTable({ term, view, onSelect }: { term: OptionExpiry[]; view: OptionsView; onSelect: (e: string) => void }) {
  const th = 'px-1 text-right font-normal border-b border-zinc-800';
  return (
    <table className="w-full border-collapse">
      <thead className="sticky top-0 bg-black z-10">
        <tr className="text-zinc-500 text-[10px]">
          <th className="pl-1.5 pr-1 text-left font-normal border-b border-zinc-800">Expiry</th>
          <th className={th}>Days</th>
          <th className={th} title="At-the-money implied volatility">ATM</th>
          <th className={th} title="25-delta put IV">25Δ P</th>
          <th className={th} title="25-delta call IV">25Δ C</th>
          <th className={th} title="25-delta risk reversal: call IV minus put IV, in vol points. Negative = puts cost more, the usual reading on a stock.">RR</th>
          <th className={th} title="At-the-money straddle at mid, as % of the forward: the move to that expiry it takes to break even">Straddle</th>
          <th className={th} title="Calls and puts traded today, on the strikes fetched">Vol C/P</th>
          <th className={`${th} pr-1.5`} title="Open interest on the strikes fetched">OI C/P</th>
        </tr>
      </thead>
      <tbody>
        {term.map((e) => (
          <tr
            key={e.expiry}
            onMouseDown={() => onSelect(e.expiry)}
            className={`cursor-pointer ${e.expiry === view.expiry ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
            title={`Forward ${fmtPrice(e.forward)}${e.straddle ? ` · straddle $${e.straddle.price.toFixed(2)} at the ${e.straddle.strike}` : ''}`}
          >
            <td className="pl-1.5 pr-1 whitespace-nowrap text-zinc-200">
              {mmdd(e.expiry)}
              {e.monthly && <span className="ml-1 text-[9px] text-zinc-500">M</span>}
              {view.earnings?.after === e.expiry && <span className="ml-1 text-[9px] text-violet-300">ER</span>}
            </td>
            <td className="px-1 text-right text-zinc-500">{Math.round(e.days)}</td>
            <td className="px-1 text-right text-zinc-100">{volPts(e.atmIv)}</td>
            <td className="px-1 text-right text-zinc-400">{volPts(e.put25Iv)}</td>
            <td className="px-1 text-right text-zinc-400">{volPts(e.call25Iv)}</td>
            <td className="px-1 text-right text-zinc-300">{signedVol(e.rr25)}</td>
            <td className="px-1 text-right text-zinc-300">{e.straddle ? `${e.straddle.pct.toFixed(1)}%` : DASH}</td>
            <td className="px-1 text-right text-zinc-500 whitespace-nowrap">{count(e.callVolume)}/{count(e.putVolume)}</td>
            <td className="pl-1 pr-1.5 text-right text-zinc-500 whitespace-nowrap">{count(e.callOi)}/{count(e.putOi)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ChainTable({ rows, forward, resetKey }: { rows: OptionChainRow[]; forward: number | null; resetKey: string }) {
  const box = useRef<HTMLDivElement>(null);
  const centered = useRef<string | null>(null);
  const nearest = forward === null || rows.length === 0 ? null : rows.reduce((a, b) => (Math.abs(b.strike - forward) < Math.abs(a.strike - forward) ? b : a)).strike;

  // Center the money once per symbol and expiry, so a poll never moves the table under the reader.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || rows.length === 0 || centered.current === resetKey) return;
    centered.current = resetKey;
    const atm = el.querySelector<HTMLElement>('[data-atm="1"]');
    if (atm) el.scrollTop = atm.offsetTop - el.clientHeight / 2;
  }, [rows.length, resetKey]);

  const th = 'px-1 text-right font-normal border-b border-zinc-800';
  const cell = (s: OptionSide | null, get: (x: OptionSide) => string, shade: string, cls = 'text-zinc-400') => (
    <td className={`px-1 text-right whitespace-nowrap ${cls} ${shade}`}>{s ? get(s) : DASH}</td>
  );
  const delta = (s: OptionSide) => (s.delta === null ? DASH : s.delta.toFixed(2));
  const iv = (s: OptionSide) => volPts(s.iv);
  return (
    <div ref={box} className="h-full overflow-auto">
      <table className="w-full border-collapse relative">
        <thead className="sticky top-0 bg-black z-10">
          <tr className="text-zinc-500 text-[10px]">
            <th className={th} title="Forward delta from this contract's own IV">Δ</th>
            <th className={th}>IV</th>
            <th className={th}>OI</th>
            <th className={th}>Vol</th>
            <th className={th}>Bid</th>
            <th className={th}>Ask</th>
            <th className="px-1.5 text-center font-normal border-b border-zinc-800 text-zinc-300">Strike</th>
            <th className={th}>Bid</th>
            <th className={th}>Ask</th>
            <th className={th}>Vol</th>
            <th className={th}>OI</th>
            <th className={th}>IV</th>
            <th className={th}>Δ</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const callItm = forward !== null && r.strike < forward;
            const putItm = forward !== null && r.strike > forward;
            const atm = r.strike === nearest;
            const left = callItm ? 'bg-zinc-900/70' : '';
            const right = putItm ? 'bg-zinc-900/70' : '';
            return (
              <tr key={r.strike} data-atm={atm ? '1' : undefined} className="hover:bg-zinc-800/40">
                {cell(r.call, delta, left)}
                {cell(r.call, iv, left)}
                {cell(r.call, (s) => count(s.oi), left, 'text-zinc-500')}
                {cell(r.call, (s) => count(s.volume), left, 'text-zinc-500')}
                {cell(r.call, (s) => quote(s.bid), left, 'text-zinc-200')}
                {cell(r.call, (s) => quote(s.ask), left, 'text-zinc-200')}
                <td className={`px-1.5 text-center font-semibold whitespace-nowrap border-x border-zinc-800 ${atm ? 'text-amber-300 bg-zinc-800/60' : 'text-zinc-100'}`}>{r.strike}</td>
                {cell(r.put, (s) => quote(s.bid), right, 'text-zinc-200')}
                {cell(r.put, (s) => quote(s.ask), right, 'text-zinc-200')}
                {cell(r.put, (s) => count(s.volume), right, 'text-zinc-500')}
                {cell(r.put, (s) => count(s.oi), right, 'text-zinc-500')}
                {cell(r.put, iv, right)}
                {cell(r.put, delta, right)}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function OptionsPanel({ node, symbol, setState, toolbarEl }: PanelProps) {
  const rawMode = node.state.mode as string | undefined;
  const mode: Mode = rawMode === 'term' || rawMode === 'chain' ? rawMode : 'both';
  const wanted = (node.state.expiry as string | undefined) ?? null;
  const q = usePoll<OptionsView>(
    symbol ? `options:${symbol}:${wanted ?? ''}` : null,
    () => jackApi<OptionsView>(`/options/${encodeURIComponent(symbol!)}${wanted ? `?expiry=${wanted}` : ''}`),
    60_000,
  );
  const view = q.data && q.data.symbol === symbol ? q.data : null;
  const select = (expiry: string) => setState({ expiry });

  const controls = (
    <>
      <button className={btn(mode === 'both')} onClick={() => setState({ mode: 'both' })} title="Term structure and chain">both</button>
      <button className={btn(mode === 'term')} onClick={() => setState({ mode: 'term' })} title="Term structure only">term</button>
      <button className={btn(mode === 'chain')} onClick={() => setState({ mode: 'chain' })} title="Chain only">chain</button>
    </>
  );

  const shell = (body: ReactNode) => (
    <div className="flex flex-col h-full min-h-0 font-mono text-[11px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {body}
    </div>
  );

  if (!symbol) return shell(<div className="p-3 text-zinc-500 text-sm">pick a symbol</div>);
  if (!view) return shell(<div className={`p-2 ${q.error ? 'text-zinc-400' : 'text-zinc-600'}`}>{q.error ?? 'loading…'}</div>);
  if (view.term.length === 0) return shell(<div className="p-2 text-zinc-400">{symbol} has options listed, but no expiry has a usable market near the money.</div>);

  const selected = view.term.find((e) => e.expiry === view.expiry) ?? null;
  const ivHv = view.iv30.atmIv !== null && view.hv20 !== null ? view.iv30.atmIv - view.hv20 : null;

  return shell(
    <>
      <div className="px-2 py-1 border-b border-zinc-800 text-zinc-400 shrink-0">
        <div title={`Black-76 at mid on the parity forward, interpolated to 30 days. As of ${new Date(view.computedAt).toLocaleTimeString('en-US', { hour12: false })}${view.delayed ? ', delayed quotes' : ''}.`}>
          <span className="text-zinc-100 font-semibold">{view.symbol}</span>
          {' '}<span className="text-zinc-200">{fmtPrice(view.spot)}</span>
          {view.delayed && <span className="text-amber-300"> delayed</span>}
          <span className="text-zinc-700 mx-1.5">|</span>
          30d IV <span className="text-zinc-100">{volPts(view.iv30.atmIv)}</span>
          {' '}· HV20 <span className="text-zinc-200">{volPts(view.hv20)}</span>
          {' '}· IV−HV <span className="text-zinc-200">{signedVol(ivHv)}</span>
          {' '}· 25Δ RR <span className="text-zinc-200">{signedVol(view.iv30.rr25)}</span>
        </div>
        <RankLine rank={view.rank} />
        {view.earnings && <EarningsLine e={view.earnings} />}
      </div>
      {mode !== 'chain' && (
        <div className={`${mode === 'both' ? 'max-h-[48%]' : 'flex-1'} min-h-0 overflow-auto shrink-0`}>
          <TermCurve term={view.term} selected={view.expiry} hv20={view.hv20} onSelect={select} />
          <TermTable term={view.term} view={view} onSelect={select} />
        </div>
      )}
      {mode !== 'term' && (
        <div className="flex-1 min-h-0 flex flex-col border-t border-zinc-800">
          <div className="px-2 py-0.5 text-[10px] text-zinc-500 flex items-center gap-2 shrink-0">
            {mode === 'chain' ? (
              <select
                value={view.expiry ?? ''}
                onChange={(e) => select(e.target.value)}
                className="bg-black border border-zinc-800 text-zinc-200 text-[11px] h-[20px] px-1 rounded-sm focus:outline-none focus:border-zinc-500"
              >
                {view.term.map((e) => <option key={e.expiry} value={e.expiry}>{mmdd(e.expiry)} ({Math.round(e.days)}d)</option>)}
              </select>
            ) : (
              <span className="text-zinc-300">{view.expiry ? mmdd(view.expiry) : DASH}{selected ? ` · ${Math.round(selected.days)}d` : ''}</span>
            )}
            <span>calls on the left, puts on the right · shaded = in the money · forward {fmtPrice(selected?.forward)}</span>
          </div>
          <div className="flex-1 min-h-0">
            <ChainTable rows={view.chain} forward={selected?.forward ?? null} resetKey={`${view.symbol}|${view.expiry}`} />
          </div>
        </div>
      )}
    </>,
  );
}
