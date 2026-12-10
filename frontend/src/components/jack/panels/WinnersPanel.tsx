/**
 * Held winners: each open position's move since entry against tracked stocks
 * of the same volatility over the same sessions (the right-tail study's
 * yardstick), with sessions held, R now and adds split into pyramids and
 * averaging down. Facts, not exit rules. Click a row to follow it.
 */
import { jackApi, type WinnerRow, type WinnerStatus, type WinnersView } from '../api';
import { usePoll } from '../hooks';
import { chgColor, DASH, fmtCompact, fmtPct } from '../format';
import type { PanelProps } from './types';

const STATUS: Record<WinnerStatus, { text: string; cls: string; title: string }> = {
  'top-decile': { text: 'top 10%', cls: 'text-emerald-300 font-semibold', title: 'beating 90% or more of same-volatility peers since entry' },
  ahead: { text: 'ahead', cls: 'text-emerald-400', title: 'beating at least half of its peers since entry' },
  behind: { text: 'behind', cls: 'text-red-400', title: 'beating fewer than half of its peers since entry' },
  new: { text: 'new', cls: 'text-zinc-500', title: 'entered today' },
  unranked: { text: '—', cls: 'text-zinc-500', title: 'futures have no stock peers' },
  'no-data': { text: 'no data', cls: 'text-zinc-600', title: 'no entry date or no bars' },
};

function PctBar({ v }: { v: number | null }) {
  if (v === null) return <span className="text-zinc-700">{DASH}</span>;
  return (
    <span className="inline-flex items-center gap-1" title={`beats ${Math.round(v)}% of same-volatility peers since entry`}>
      <span className="relative inline-block w-[40px] h-[6px] bg-zinc-800 align-middle">
        <span className="absolute top-0 bottom-0 left-[90%] w-px bg-zinc-600" />
        <span className={`absolute top-0 bottom-0 left-0 ${v >= 90 ? 'bg-emerald-400' : v >= 50 ? 'bg-emerald-700' : 'bg-red-700'}`} style={{ width: `${v}%` }} />
      </span>
      <span className="text-zinc-400 tabular-nums w-[22px] text-right">{Math.round(v)}</span>
    </span>
  );
}

function Row({ r, selected, publish }: { r: WinnerRow; selected: boolean; publish: (s: string) => void }) {
  const st = STATUS[r.status];
  return (
    <tr onMouseDown={() => publish(r.underlying)} className={`cursor-pointer ${selected ? 'bg-zinc-700/60' : 'hover:bg-zinc-800/50'}`}
      title={`${r.legs.join(', ')} · ${r.accounts.join(', ')}${r.startDate ? ` · from the ${r.startDate} close ${r.startClose?.toFixed(2)}` : ''}${r.entryApprox ? ' · held since before tracking began: the real entry is older' : ''}`}>
      <td className="pl-1.5 pr-1 py-[2px] whitespace-nowrap">
        <span className="text-zinc-100 font-semibold">{r.underlying}</span>
        <span className="text-zinc-600 ml-1 text-[10px]">{r.kind === 'stock' ? '' : r.kind}{r.bias === 'bearish' ? ' ▼' : ''}</span>
      </td>
      <td className={`pr-2 py-[2px] ${st.cls}`} title={st.title}>{st.text}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-400 tabular-nums" title={r.entryDate ? `first seen ${r.entryDate}` : undefined}>{r.sessionsHeld ?? DASH}{r.entryApprox ? '+' : ''}</td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.move)}`}>{fmtPct(r.move, 1)}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-500 tabular-nums" title={`${r.peers.n} peers in ATR decile ${r.peers.decile === null ? '?' : r.peers.decile + 1}`}>{fmtPct(r.peers.median, 1)}</td>
      <td className="pr-2 py-[2px]"><PctBar v={r.peers.pctile} /></td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.openPnl)}`}>{fmtCompact(r.openPnl, '$')}</td>
      <td className="pr-2 py-[2px] text-right text-zinc-500 tabular-nums">{r.exposurePct.toFixed(1)}</td>
      <td className={`pr-2 py-[2px] text-right tabular-nums ${chgColor(r.rNow)}`}>{r.rNow === null ? DASH : r.rNow.toFixed(1)}</td>
      <td className="pr-1.5 py-[2px] text-right tabular-nums whitespace-nowrap" title="adds after the first entry: above your average (pyramid) / below it (averaging down)">
        <span className="text-emerald-400">{r.adds.pyramids || ''}</span>
        {r.adds.pyramids > 0 && r.adds.averagingDown > 0 ? <span className="text-zinc-600">/</span> : null}
        <span className="text-red-400">{r.adds.averagingDown || ''}</span>
        {!r.adds.pyramids && !r.adds.averagingDown ? <span className="text-zinc-700">{DASH}</span> : null}
      </td>
    </tr>
  );
}

export default function WinnersPanel({ symbol, publish }: PanelProps) {
  const d = usePoll<WinnersView>('winners', () => jackApi<WinnersView>('/winners'), 60_000);
  const v = d.data;
  return (
    <div className="h-full min-h-0 flex flex-col font-mono text-[11.5px] leading-[16px]">
      <div className="shrink-0 px-1.5 py-1 text-[10.5px] text-zinc-500 border-b border-zinc-900 font-sans">
        Your +1%-of-NW trips were mostly top-decile movers held 5–6 sessions; adds to winners made +10.5% of NW over 2024–26, averaging down was flat. Facts, not exit rules.
      </div>
      <div className="flex-1 min-h-0 overflow-auto">
        {d.error && !v && <div className="p-2 text-red-300">{d.error}</div>}
        {!v && !d.error && <div className="p-2 text-zinc-600">loading…</div>}
        {v && v.rows.length === 0 && <div className="p-2 text-zinc-600">no open positions</div>}
        {v && v.rows.length > 0 && (
          <table className="w-full border-collapse">
            <thead className="text-[10px] text-zinc-600">
              <tr>
                <th className="pl-1.5 text-left font-normal">sym</th>
                <th className="pr-2 text-left font-normal">vs peers</th>
                <th className="pr-2 text-right font-normal" title="sessions held (+ = since before tracking began)">sess</th>
                <th className="pr-2 text-right font-normal" title="the underlying's move since the close before entry, in your direction">move</th>
                <th className="pr-2 text-right font-normal" title="same-volatility peers' median move over the same sessions">peers</th>
                <th className="pr-2 text-left font-normal">pctile</th>
                <th className="pr-2 text-right font-normal">open P&L</th>
                <th className="pr-2 text-right font-normal">%NW</th>
                <th className="pr-2 text-right font-normal">R</th>
                <th className="pr-1.5 text-right font-normal">adds</th>
              </tr>
            </thead>
            <tbody>{v.rows.map((r) => <Row key={r.underlying} r={r} selected={r.underlying === symbol} publish={publish} />)}</tbody>
          </table>
        )}
      </div>
      {v && <div className="shrink-0 px-1.5 py-0.5 border-t border-zinc-900 text-[10px] text-zinc-600">peers: {v.universe.toLocaleString()} tracked names, same ATR14% decile at the starting close</div>}
    </div>
  );
}
