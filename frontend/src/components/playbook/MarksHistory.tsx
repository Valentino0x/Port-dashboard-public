/**
 * C8: a trade's marks at each post-close run while it was open: the
 * dashboard's price then, the unrealized P&L, its change since the previous
 * run's mark, and the provisional R. Kept by the nightly job per session;
 * nothing shows for a trade never open at a run.
 */
import { useEffect, useState } from 'react';
import type { TradeMarksResponse } from './runTypes';
import { fmtPrice } from './tradeTypes';
import { getTradeMarks } from './api';
import { dowDate } from './loopText';
import { CARD, SMALL_LABEL, fmtPnl, fmtR } from './ui';
import { pnlColor } from '../../utils/colors';

export default function MarksHistory({ tradeKey }: { tradeKey: string }) {
  const [marks, setMarks] = useState<TradeMarksResponse['marks'] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setMarks(null);
    setError(null);
    getTradeMarks(tradeKey)
      .then((r) => { if (!cancelled) setMarks(r.marks ?? []); })
      .catch((e) => { if (!cancelled) setError((e as Error).message); });
    return () => { cancelled = true; };
  }, [tradeKey]);

  if (error) return <div className="text-xs font-mono text-gray-500">Marks at the nightly runs not loaded: {error}</div>;
  if (!marks || marks.length === 0) return null;

  return (
    <section className={`${CARD} overflow-hidden`}>
      <div className="px-5 pt-4 pb-2 flex items-baseline gap-3 flex-wrap">
        <h3 className="text-base font-mono uppercase tracking-[0.2em] text-gray-100">Marks at each close</h3>
        <span className="text-sm text-gray-400">the dashboard's price at each 5:20 PM ET nightly run while it was open</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead className="border-y border-gray-800 bg-gray-900/80">
            <tr className={SMALL_LABEL}>
              <th className="px-5 py-2 font-normal">Session</th>
              <th className="px-3 py-2 font-normal text-right">Held</th>
              <th className="px-3 py-2 font-normal text-right">Mark</th>
              <th className="px-3 py-2 font-normal text-right">Unrealized</th>
              <th className="px-3 py-2 font-normal text-right">Change</th>
              <th className="px-3 py-2 font-normal text-right">R</th>
              <th className="px-5 py-2 font-normal">Note</th>
            </tr>
          </thead>
          <tbody>
            {marks.map((m) => (
              <tr key={m.session} className="border-b border-gray-800/70 last:border-0">
                <td className="px-5 py-2 font-mono text-sm text-gray-300 whitespace-nowrap">{dowDate(m.session)}</td>
                <td className="px-3 py-2 font-mono text-sm text-gray-400 text-right">{m.sessions_held} session{m.sessions_held === 1 ? '' : 's'}</td>
                <td className="px-3 py-2 font-mono text-sm text-gray-200 text-right">{m.mark_price != null ? fmtPrice(m.mark_price) : '—'}</td>
                <td className={`px-3 py-2 font-mono text-sm text-right ${m.unrealized != null ? pnlColor(m.unrealized) : 'text-gray-500'}`}>{fmtPnl(m.unrealized)}</td>
                <td className={`px-3 py-2 font-mono text-sm text-right ${m.change != null ? pnlColor(m.change) : 'text-gray-500'}`}>{fmtPnl(m.change)}</td>
                <td className={`px-3 py-2 font-mono text-sm text-right ${m.r != null ? pnlColor(m.r) : 'text-gray-500'}`}>{fmtR(m.r)}</td>
                <td className="px-5 py-2 text-sm text-gray-500">{m.note ?? ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
