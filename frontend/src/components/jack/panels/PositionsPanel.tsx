/**
 * Positions across every account, from the live portfolio snapshot. Click a
 * row to publish its symbol (options publish their underlying). The ER column
 * is the underlying's next earnings report — red on the last session before it.
 */
import { useMemo } from 'react';
import { createPortal } from 'react-dom';
import { useJackSnapshot } from '../snapshot';
import { jackApi, type NextEarnings } from '../api';
import { usePoll } from '../hooks';
import { chgColor, fmtCompact, fmtPct, fmtPrice } from '../format';
import type { PanelProps } from './types';

const todayEt = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

function erCell(n: NextEarnings | null | undefined): { text: string; cls: string; title: string } {
  if (!n) return { text: '', cls: '', title: 'no upcoming report on the calendar' };
  const last = n.lastSession === todayEt();
  const when = n.time === 'amc' ? 'after the close' : n.time === 'bmo' ? 'before the open' : '(time not supplied)';
  return {
    text: `${n.days}d${n.time === 'amc' ? 'A' : n.time === 'bmo' ? 'B' : ''}`,
    cls: last ? 'text-red-300 font-semibold' : n.days <= 7 ? 'text-amber-300' : n.days <= 14 ? 'text-zinc-300' : 'text-zinc-600',
    title: `reports ${n.date} ${when}${last ? ' — today is the last session before it' : ''}`,
  };
}

export default function PositionsPanel({ node, symbol, publish, setState, toolbarEl }: PanelProps) {
  const snapshot = useJackSnapshot();
  const showAll = (node.state.showAll as boolean) ?? false;

  const rows = useMemo(() => {
    const ps = snapshot?.positions ?? [];
    return ps
      .filter((p) => showAll || Math.abs(p.marketValue) >= 500)
      .map((p) => ({ ...p, linkSym: (p.assetType === 'option' ? p.underlyingSymbol : null) ?? p.symbol }))
      .sort((a, b) => Math.abs(b.marketValue) - Math.abs(a.marketValue));
  }, [snapshot, showAll]);

  const erSyms = useMemo(() => [...new Set(rows.map((p) => p.linkSym.toUpperCase()))].sort().join(','), [rows]);
  const er = usePoll<Record<string, NextEarnings | null>>(erSyms ? `er:${erSyms}` : null, () => jackApi(`/earnings?symbols=${encodeURIComponent(erSyms)}`), 600_000);

  const totals = useMemo(() => rows.reduce((t, p) => ({ day: t.day + p.dayPnL, open: t.open + p.openPnL }), { day: 0, open: 0 }), [rows]);
  const nav = snapshot?.allocation.total.value ?? 0;

  const controls = (
    <label className="flex items-center gap-1 text-[11px] text-zinc-300 cursor-pointer select-none whitespace-nowrap" title="Include positions under $500">
      <input type="checkbox" checked={showAll} onChange={() => setState({ showAll: !showAll })} /> small
    </label>
  );

  return (
    <div className="h-full min-h-0 overflow-auto font-mono text-[11.5px] leading-[17px]">
      {toolbarEl && createPortal(controls, toolbarEl)}
      {!snapshot && <div className="p-2 text-zinc-500">waiting for the portfolio snapshot…</div>}
      {snapshot && (
        <table className="w-full border-collapse">
          <thead className="sticky top-0 bg-black z-10">
            <tr className="text-zinc-400 text-[10.5px]">
              <th className="pl-1.5 text-left font-normal border-b border-zinc-800">Symbol</th>
              <th className="px-1 text-left font-normal border-b border-zinc-800">Acct</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800" title="Days to the underlying's next earnings report (A = after the close, B = before the open); red = today is the last session before it">ER</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">Qty</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">Last</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">Value</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">%NAV</th>
              <th className="px-1 text-right font-normal border-b border-zinc-800">Day</th>
              <th className="pr-1.5 pl-1 text-right font-normal border-b border-zinc-800">Open</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr
                key={p.id}
                onMouseDown={() => publish(p.linkSym)}
                className={`cursor-pointer ${p.linkSym === symbol ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
                title={p.description}
              >
                <td className="pl-1.5 pr-1 text-zinc-100 font-semibold whitespace-nowrap max-w-[150px] truncate">
                  {p.assetType === 'option' ? <span className="text-violet-300">{p.symbol}</span> : p.symbol}
                </td>
                <td className="px-1 text-zinc-500 whitespace-nowrap">{p.accountTag}</td>
                {(() => { const c = erCell(er.data?.[p.linkSym.toUpperCase()]); return <td className={`px-1 text-right tabular-nums whitespace-nowrap ${c.cls}`} title={c.title}>{c.text}</td>; })()}
                <td className="px-1 text-right text-zinc-300 tabular-nums">{p.quantity}</td>
                <td className="px-1 text-right text-zinc-200 tabular-nums">{fmtPrice(p.currentPrice)}</td>
                <td className="px-1 text-right text-zinc-300 tabular-nums">{fmtCompact(p.marketValue, '$')}</td>
                <td className="px-1 text-right text-zinc-500 tabular-nums">{nav ? ((p.marketValue / nav) * 100).toFixed(1) : '—'}</td>
                <td className={`px-1 text-right tabular-nums ${chgColor(p.dayPnL)}`} title={fmtPct(p.dayPnLPercent, 2)}>{fmtCompact(p.dayPnL, '$')}</td>
                <td className={`pr-1.5 pl-1 text-right tabular-nums ${chgColor(p.openPnL)}`} title={fmtPct(p.openPnLPercent, 1)}>{fmtCompact(p.openPnL, '$')}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t border-zinc-700 text-[11px]">
              <td colSpan={7} className="pl-1.5 py-0.5 text-zinc-400">{rows.length} positions</td>
              <td className={`px-1 text-right tabular-nums ${chgColor(totals.day)}`}>{fmtCompact(totals.day, '$')}</td>
              <td className={`pr-1.5 pl-1 text-right tabular-nums ${chgColor(totals.open)}`}>{fmtCompact(totals.open, '$')}</td>
            </tr>
          </tfoot>
        </table>
      )}
    </div>
  );
}
