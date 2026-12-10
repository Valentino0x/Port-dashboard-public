/**
 * Live movers across the tracked universe (liquid names only): gainers,
 * losers, gaps, unusual volume, and names pressing their high / low of day.
 * Pre-market, the premarket move is the gap and range-based lists stay
 * empty. Built from JACK's polled quotes — no extra API calls. Held names
 * are marked ●; click a row to follow it.
 */
import { createPortal } from 'react-dom';
import { jackApi, type Mover, type Movers } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtPct, fmtPrice } from '../format';
import type { PanelProps } from './types';

type Tab = 'gainers' | 'losers' | 'gaps' | 'rvol' | 'highs' | 'lows';
const TABS: { id: Tab; label: string; title: string }[] = [
  { id: 'gainers', label: '▲', title: 'Top gainers vs prior close' },
  { id: 'losers', label: '▼', title: 'Top losers vs prior close' },
  { id: 'gaps', label: 'gap', title: 'Largest gaps (open vs prior close; premarket: the premarket move)' },
  { id: 'rvol', label: 'rvol', title: 'Unusual volume, time-adjusted (RVOL ≥ 1.5)' },
  { id: 'highs', label: 'HOD', title: 'Up on the day and at the high of day' },
  { id: 'lows', label: 'LOD', title: 'Down on the day and at the low of day' },
];
const PHASE: Record<Movers['phase'], string> = { pre: 'pre-market', rth: 'regular session', post: 'after hours', closed: 'closed — last session' };

function RangeBar({ pos }: { pos: number | null }) {
  if (pos === null) return <span className="text-zinc-700">{DASH}</span>;
  return (
    <div className="relative w-[44px] h-[6px] bg-zinc-800 inline-block align-middle" title={`${Math.round(pos * 100)}% of the day's range`}>
      <div className="absolute top-[-1px] w-[3px] h-[8px] bg-zinc-200" style={{ left: `calc(${pos * 100}% - 1px)` }} />
    </div>
  );
}

function Row({ m, selected, publish }: { m: Mover; selected: boolean; publish: (s: string) => void }) {
  return (
    <tr onMouseDown={() => publish(m.symbol)} className={`cursor-pointer ${selected ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`} title={m.name ?? undefined}>
      <td className="pl-1.5 pr-1 py-[2px] whitespace-nowrap">
        <span className="text-zinc-100 font-semibold">{m.symbol}</span>
        {m.held && <span className="text-amber-300 ml-0.5" title="you hold this">●</span>}
      </td>
      <td className="pr-2 py-[2px] text-right text-zinc-300">{fmtPrice(m.last)}</td>
      <td className={`pr-2 py-[2px] text-right ${chgColor(m.chgPct)}`}>{fmtPct(m.chgPct, 1)}</td>
      <td className={`pr-2 py-[2px] text-right ${chgColor(m.gapPct)}`} title="gap">{fmtPct(m.gapPct, 1)}</td>
      <td className={`pr-2 py-[2px] text-right ${chgColor(m.fromOpenPct)}`} title="from the open">{fmtPct(m.fromOpenPct, 1)}</td>
      <td className={`pr-2 py-[2px] text-right ${(m.rvol ?? 0) >= 2 ? 'text-amber-300' : 'text-zinc-500'}`}>{m.rvol === null ? DASH : m.rvol.toFixed(1)}</td>
      <td className="pr-1.5 py-[2px]"><RangeBar pos={m.rangePos} /></td>
    </tr>
  );
}

export default function MoversPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const tab = (node.state.tab as Tab) ?? 'gainers';
  const d = usePoll<Movers>('movers', () => jackApi<Movers>('/movers'), 30_000);

  const controls = (
    <>
      {TABS.map((t) => (
        <button
          key={t.id}
          onClick={() => setState({ tab: t.id })}
          title={t.title}
          className={`h-[20px] px-1.5 text-[11px] rounded-sm border ${tab === t.id ? 'border-zinc-500 bg-zinc-800 text-zinc-100' : 'border-zinc-800 text-zinc-500 hover:text-zinc-200'}`}
        >{t.label}</button>
      ))}
    </>
  );

  const data = d.data;
  const rows = data ? data[tab] : [];
  return (
    <div className="h-full min-h-0 overflow-auto font-mono text-[11.5px] leading-[16px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {d.error && !data && <div className="p-2 text-red-300">{d.error}</div>}
      {!data && !d.error && <div className="p-2 text-zinc-600">loading…</div>}
      {data && (
        <>
          <div className="px-1.5 py-1 text-[10.5px] text-zinc-500 border-b border-zinc-900">
            <span className={data.phase === 'rth' ? 'text-emerald-400' : 'text-amber-300'}>{PHASE[data.phase]}</span>
            {' · '}{data.priced} liquid names priced today of {data.universe}
          </div>
          {rows.length === 0
            ? <div className="p-2 text-zinc-600">{tab === 'rvol' && data.phase === 'pre' ? 'RVOL starts at the open' : (tab === 'highs' || tab === 'lows') && data.phase === 'pre' ? 'day range starts at the open' : 'nothing here right now'}</div>
            : (
              <table className="w-full border-collapse">
                <thead className="text-[10px] text-zinc-600">
                  <tr><th className="pl-1.5 text-left font-normal">sym</th><th className="pr-2 text-right font-normal">last</th><th className="pr-2 text-right font-normal">chg</th><th className="pr-2 text-right font-normal">gap</th><th className="pr-2 text-right font-normal">vs open</th><th className="pr-2 text-right font-normal">rvol</th><th className="pr-1.5 text-left font-normal">range</th></tr>
                </thead>
                <tbody>{rows.map((m) => <Row key={m.symbol} m={m} selected={m.symbol === symbol} publish={publish} />)}</tbody>
              </table>
            )}
        </>
      )}
    </div>
  );
}
