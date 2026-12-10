/**
 * Options flow: lines posted by the X accounts the Tweet feed follows. For
 * the linked symbol, each line with how it played out — the underlying's
 * move in the flow's direction vs SPY after 1 / 5 / 20 sessions, and the
 * contract's own return — under the name's track record. "all" mode lists
 * the newest lines on every ticker; click a row to publish its ticker.
 * Probable hedges (index/sector-ETF put buys, giant premiums) are hidden
 * unless asked for and never count in the summary. Times are ET.
 */
import { useMemo } from 'react';
import { createPortal } from 'react-dom';
import { jackApi, type FlowLine, type FlowSummary } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtCompact, fmtPct } from '../format';
import type { PanelProps } from './types';

const etTime = (iso: string) => {
  const d = new Date(iso);
  const day = d.toLocaleDateString('en-US', { timeZone: 'America/New_York', month: '2-digit', day: '2-digit' });
  const t = d.toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit' });
  return `${day} ${t}`;
};

const expiry = (l: FlowLine) => (l.expiry ? `${l.expiry.slice(5, 7)}/${l.expiry.slice(8, 10)}${l.expiry.slice(0, 4) !== String(new Date().getFullYear()) ? `/${l.expiry.slice(2, 4)}` : ''}` : l.expiryText);

const btn = (on: boolean) =>
  `h-[22px] px-1.5 text-[11px] rounded-sm border ${on ? 'border-zinc-500 text-zinc-100 bg-zinc-800' : 'border-zinc-800 text-zinc-400 hover:text-zinc-100'}`;

function Summary({ s }: { s: FlowSummary }) {
  const r = s.record;
  const net = (v: number) => <span className={chgColor(v)}>{v > 0 ? '+' : ''}{fmtCompact(v, '$')}</span>;
  return (
    <div className="px-2 py-1 border-b border-zinc-800 font-mono text-[11px] leading-[15px] text-zinc-400">
      <div>
        <span className="text-zinc-100 font-semibold">{s.ticker}</span>
        {' '}{s.total} line{s.total === 1 ? '' : 's'}{s.first ? ` since ${s.first.slice(0, 10)}` : ''}
        {s.hedges > 0 && <span className="text-zinc-600"> · {s.hedges} hedge{s.hedges === 1 ? '' : 's'}</span>}
      </div>
      <div>
        48h <span className="text-zinc-200">{s.d2.n}</span> net {net(s.d2.net)}
        <span className="mx-1.5 text-zinc-700">|</span>
        7d <span className="text-zinc-200">{s.d7.n}</span> ({s.d7.bullish}▲ {s.d7.bearish}▼) net {net(s.d7.net)}
      </div>
      <div title="Of this name's past non-hedge flow lines with 5 sessions of history: how often the underlying beat SPY in the flow's direction, the mean margin, and the contracts' mean 5-session return">
        record{' '}
        {r.n ? (
          <>
            5d beat SPY <span className="text-zinc-200">{Math.round((r.beatRate ?? 0) * 100)}%</span>
            {' '}· mean <span className={chgColor(r.meanExcess5d)}>{fmtPct(r.meanExcess5d)}</span>
            {r.nOpt > 0 && <> · option 5d <span className={chgColor(r.meanOpt5d)}>{fmtPct(r.meanOpt5d, 0)}</span></>}
            <span className="text-zinc-600"> (n={r.n})</span>
          </>
        ) : <span className="text-zinc-600">none with 5 sessions of history yet</span>}
      </div>
    </div>
  );
}

export default function FlowPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const mode = ((node.state.mode as string) ?? 'symbol') === 'all' ? 'all' : 'symbol';
  const showHedges = (node.state.hedges as boolean) ?? false;

  const one = usePoll<{ summary: FlowSummary; lines: FlowLine[] }>(
    mode === 'symbol' && symbol ? `flow:${symbol}` : null,
    () => jackApi(`/flow/${encodeURIComponent(symbol!)}`),
    60_000,
  );
  const all = usePoll<{ lines: FlowLine[] }>(mode === 'all' ? 'flow:all' : null, () => jackApi('/flow?hours=72&limit=300'), 30_000);

  const data = mode === 'all' ? all : one;
  const oneData = one.data && one.data.summary.ticker === symbol ? one.data : null;
  const lines = useMemo(() => {
    const src = mode === 'all' ? all.data?.lines ?? [] : oneData?.lines ?? [];
    return showHedges ? src : src.filter((l) => !l.hedge);
  }, [mode, all.data, oneData, showHedges]);

  const controls = (
    <>
      <button className={btn(mode === 'symbol')} onClick={() => setState({ mode: 'symbol' })} title="Flow on the linked symbol">symbol</button>
      <button className={btn(mode === 'all')} onClick={() => setState({ mode: 'all' })} title="The newest flow on every ticker, last 72 hours">all</button>
      <label className="flex items-center gap-1 text-[11px] text-zinc-300 cursor-pointer select-none whitespace-nowrap" title="Show probable hedges: put buys on index / sector ETFs, or premiums at the hedge bar in config/flow-hedge.json">
        <input type="checkbox" checked={showHedges} onChange={() => setState({ hedges: !showHedges })} /> hedges
      </label>
    </>
  );

  if (mode === 'symbol' && !symbol) {
    return <div className="h-full">{toolbarEl && createPortal(controls, toolbarEl)}<div className="p-3 text-zinc-500 text-sm">pick a symbol</div></div>;
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {mode === 'symbol' && oneData && <Summary s={oneData.summary} />}
      <div className="flex-1 min-h-0 overflow-auto">
        <table className="w-full border-collapse font-mono text-[11px] leading-[16px]">
          <thead className="sticky top-0 bg-black z-10">
            <tr className="text-zinc-500 text-[10px]">
              <th className="pl-1.5 text-left font-normal border-b border-zinc-800">ET</th>
              {mode === 'all' && <th className="px-1 text-left font-normal border-b border-zinc-800">Sym</th>}
              <th className="px-1 text-left font-normal border-b border-zinc-800" title="Bullish ▲ / bearish ▼ read; B = bought, S = sold">Read</th>
              <th className="px-1 text-left font-normal border-b border-zinc-800">Contract</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">Prem</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800" title="Underlying's move in the flow's direction minus SPY's, 1 session after the post's session">1d</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800" title="Same, 5 sessions">5d</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800" title="Same, 20 sessions">20d</th>
              <th className="pr-1.5 pl-1 text-right font-normal border-b border-zinc-800" title="The contract's own return over 5 sessions (buyer's view, flipped for sellers), from its daily bars">opt 5d</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr
                key={l.id}
                onMouseDown={() => { if (mode === 'all') publish(l.ticker); }}
                className={`${mode === 'all' ? 'cursor-pointer' : ''} ${mode === 'all' && l.ticker === symbol ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'} ${l.hedge ? 'opacity-50' : ''}`}
                title={`${l.note ? `${l.note} · ` : ''}@${l.handle}${l.hedge ? ' · probable hedge' : ''}${l.entryPx !== null ? ` · underlying ${l.entryPx} at the post's session close` : ' · outcome not computed yet (nightly)'}`}
              >
                <td className="pl-1.5 pr-1 text-zinc-500 whitespace-nowrap">
                  <a href={l.url} target="_blank" rel="noreferrer" className="hover:text-zinc-200" onMouseDown={(e) => e.stopPropagation()}>{etTime(l.postedAt)}</a>
                </td>
                {mode === 'all' && <td className="px-1 text-zinc-100 font-semibold">{l.ticker}</td>}
                <td className={`px-1 whitespace-nowrap ${l.direction === 'bullish' ? 'text-lime-400' : 'text-pink-400'}`}>{l.direction === 'bullish' ? '▲' : '▼'} {l.side === 'buyer' ? 'B' : 'S'}</td>
                <td className="px-1 text-zinc-300 whitespace-nowrap">{l.qty.toLocaleString('en-US')}× {l.strike}{l.right} {expiry(l)}</td>
                <td className="px-1 text-right text-zinc-300 tabular-nums">{fmtCompact(l.premium, '$')}</td>
                {(['1d', '5d', '20d'] as const).map((h) => (
                  <td key={h} className={`px-1 text-right tabular-nums ${chgColor(l.excess[h])}`}>{l.excess[h] === null ? DASH : fmtPct(l.excess[h])}</td>
                ))}
                <td className={`pr-1.5 pl-1 text-right tabular-nums ${chgColor(l.opt['5d'])}`}>{l.opt['5d'] === null ? DASH : fmtPct(l.opt['5d'], 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {data.error && <div className="p-2 text-[11px] text-red-300">{data.error}</div>}
        {!data.data && !data.error && <div className="p-2 text-[11px] text-zinc-500">loading…</div>}
        {data.data && lines.length === 0 && (
          <div className="p-2 text-[11px] text-zinc-500">
            {mode === 'all' ? 'no flow posted in the last 72 hours' : `no flow posted on ${symbol}${!showHedges && (oneData?.summary.hedges ?? 0) > 0 ? ' (hedges hidden)' : ''}`}
          </div>
        )}
      </div>
    </div>
  );
}
