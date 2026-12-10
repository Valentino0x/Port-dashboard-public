import type { MeetingProbs } from '../../types';

interface Props {
  meetings: MeetingProbs[];
  currentRangeBps: number;
}

/** "350" → "3.50–3.75" */
function fmtRange(lowerBps: number) {
  return `${(lowerBps / 100).toFixed(2)}–${((lowerBps + 25) / 100).toFixed(2)}`;
}

/** Cell tint: cuts (below current range) emerald, hikes red, hold neutral —
 *  intensity scales with probability, FedWatch-style. Class strings are
 *  literal so Tailwind's source scan generates them. */
const CELL_STYLES = {
  cut: [
    'bg-emerald-900/50 text-emerald-300 font-semibold',
    'bg-emerald-900/30 text-emerald-300/90',
    'bg-emerald-900/15 text-emerald-400/80',
  ],
  hike: [
    'bg-red-900/50 text-red-300 font-semibold',
    'bg-red-900/30 text-red-300/90',
    'bg-red-900/15 text-red-400/80',
  ],
  hold: [
    'bg-sky-900/50 text-sky-300 font-semibold',
    'bg-sky-900/30 text-sky-300/90',
    'bg-sky-900/15 text-sky-400/80',
  ],
} as const;

function cellClass(rel: number, prob: number): string {
  const styles = CELL_STYLES[rel < 0 ? 'cut' : rel > 0 ? 'hike' : 'hold'];
  if (prob >= 60) return styles[0];
  if (prob >= 30) return styles[1];
  if (prob >= 10) return styles[2];
  return 'text-gray-500';
}

export default function FomcMeetingTable({ meetings, currentRangeBps }: Props) {
  if (meetings.length === 0) return null;

  // Union of all target ranges across meetings, ascending — the matrix columns.
  const rangeCols = [...new Set(meetings.flatMap((m) => m.rangeDist.map((r) => r.lowerBps)))]
    .sort((a, b) => a - b);

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="flex items-baseline justify-between mb-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
          FOMC Target-Range Probabilities
        </div>
        <div className="text-[10px] font-mono text-gray-500">
          current range <span className="text-sky-300">{fmtRange(currentRangeBps)}%</span>
        </div>
      </div>
      <table className="w-full text-[11px] font-mono">
        <thead>
          <tr className="text-gray-500 border-b border-gray-800">
            <th className="text-left px-2 py-1.5">Meeting</th>
            <th className="text-center px-2 py-1.5">Post-Mtg</th>
            <th className="text-center px-2 py-1.5">Cum bps</th>
            {rangeCols.map((bps) => (
              <th
                key={bps}
                className={`text-center px-2 py-1.5 whitespace-nowrap ${
                  bps === currentRangeBps ? 'text-sky-300' : ''
                }`}
              >
                {fmtRange(bps)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {meetings.map((m) => {
            const probByRange = new Map(m.rangeDist.map((r) => [r.lowerBps, r.prob]));
            const cumColor = m.cumChange < 0 ? 'text-emerald-400' : m.cumChange > 0 ? 'text-red-400' : 'text-gray-500';
            return (
              <tr key={m.date} className="border-b border-gray-800/50 hover:bg-gray-800/30">
                <td className="px-2 py-1 text-gray-300 whitespace-nowrap">{m.label}</td>
                <td className="px-2 py-1 text-center text-amber-400">{m.postRate.toFixed(2)}%</td>
                <td className={`px-2 py-1 text-center ${cumColor}`}>
                  {m.cumChange > 0 ? '+' : ''}{m.cumChange.toFixed(0)}
                </td>
                {rangeCols.map((bps) => {
                  const prob = probByRange.get(bps);
                  if (prob == null) {
                    return <td key={bps} className="px-2 py-1 text-center text-gray-700">—</td>;
                  }
                  return (
                    <td key={bps} className={`px-2 py-1 text-center ${cellClass(bps - currentRangeBps, prob)}`}>
                      {prob.toFixed(1)}%
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="text-[10px] font-mono text-gray-600 mt-2">
        Fed funds futures (FF strip) · post-meeting rate isolated via day-weighting · moves chained
        across meetings, CME FedWatch methodology · green = cuts, red = hikes
      </div>
    </div>
  );
}
