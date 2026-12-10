import type { VolForwardStats, VolRegimeData } from '../../types';
import { share, signedPct } from './volFormat';

interface Props {
  scorecard: VolRegimeData['scorecard'];
}

function StatCells({ stats }: { stats: VolForwardStats }) {
  return (
    <>
      {stats.horizons.map((h) => (
        <td key={h.days} className="px-2 py-1 text-right whitespace-nowrap">
          {h.n === 0 ? <span className="text-gray-600">—</span> : (
            <>
              <span className="text-gray-200">{signedPct(h.mean, 2)}</span>
              <span className="text-gray-500"> · {share(h.positive)} up</span>
            </>
          )}
        </td>
      ))}
      <td className="px-2 py-1 text-right text-gray-300">{signedPct(stats.meanWorst, 2)}</td>
      <td className="px-2 py-1 text-right text-gray-300">{share(stats.lowerLow)}</td>
    </>
  );
}

export default function VolScorecard({ scorecard }: Props) {
  const { rows, baseline, from, to } = scorecard;
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Scorecard · SPX after each signal{from && to ? `, ${from} → ${to}` : ''}
      </div>
      <table className="w-full text-[11px] font-mono">
        <thead>
          <tr className="text-gray-500 border-b border-gray-800">
            <th className="text-left px-2 py-1.5">Signal</th>
            <th className="text-right px-2 py-1.5">Events</th>
            <th className="text-right px-2 py-1.5">5d</th>
            <th className="text-right px-2 py-1.5">10d</th>
            <th className="text-right px-2 py-1.5">20d</th>
            <th className="text-right px-2 py-1.5" title="Average of the lowest SPX close in the 20 sessions after, vs the event close">Worst close, 20d</th>
            <th className="text-right px-2 py-1.5" title="Share of events where SPX later closed at least 3% under the event close within 20 sessions">≥3% lower, 20d</th>
            <th className="text-left px-2 py-1.5">Latest</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className="border-b border-gray-800/50 hover:bg-gray-800/30 align-top">
              <td className="px-2 py-1">
                <div className="text-gray-200">{r.label}</div>
                <div className="text-[10px] text-gray-600">{r.description}</div>
              </td>
              <td className="px-2 py-1 text-right text-gray-300 whitespace-nowrap">
                {r.stats.events}
                {r.stats.pending > 0 && <span className="text-gray-600"> ({r.stats.pending} pending)</span>}
              </td>
              <StatCells stats={r.stats} />
              <td className="px-2 py-1 text-gray-500 max-w-[220px] truncate" title={r.recent.join(', ')}>
                {r.recent.slice(0, 3).join(', ') || '—'}
              </td>
            </tr>
          ))}
          <tr className="border-t border-gray-700">
            <td className="px-2 py-1">
              <div className="text-gray-400">All sessions (baseline)</div>
              <div className="text-[10px] text-gray-600">Every SPX session in the same window</div>
            </td>
            <td className="px-2 py-1 text-right text-gray-400">{baseline.events}</td>
            <StatCells stats={baseline} />
            <td className="px-2 py-1" />
          </tr>
        </tbody>
      </table>
      <div className="text-[10px] font-mono text-gray-600 mt-2 space-y-0.5">
        <div>
          The last two columns test the claim directly: if a signal means further downside is less likely, its worst close
          should be shallower, and its ≥3% share lower, than the baseline&apos;s.
        </div>
        <div>
          Events overlap (the curve and VVIX signals often fire within days of each other), and fewer than ~20 is anecdote,
          not evidence. The skew row fills in as the monitor records sessions.
        </div>
      </div>
    </div>
  );
}
