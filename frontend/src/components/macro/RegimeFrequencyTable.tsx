import type { RegimeFrequency, RegimeLabel } from '../../types';

interface Props {
  frequencies: RegimeFrequency[];
  currentRegime: RegimeLabel;
}

export default function RegimeFrequencyTable({ frequencies, currentRegime }: Props) {
  if (frequencies.length === 0) return null;

  const maxCount = Math.max(...frequencies.map((f) => f.count));

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Regime Frequency Table
      </div>
      <table className="w-full text-[11px] font-mono">
        <thead>
          <tr className="text-gray-500 border-b border-gray-800">
            <th className="text-left px-2 py-1.5">Regime</th>
            <th className="text-center px-2 py-1.5">Count</th>
            <th className="text-left px-2 py-1.5 w-24">Freq</th>
            <th className="text-center px-2 py-1.5">Avg Days</th>
            <th className="text-center px-2 py-1.5">SPX/day</th>
            <th className="text-center px-2 py-1.5">10Y/day</th>
            <th className="text-center px-2 py-1.5">DXY/day</th>
          </tr>
        </thead>
        <tbody>
          {frequencies.map((f) => {
            const isCurrent = f.regime === currentRegime;
            const rowBg = isCurrent ? 'bg-amber-900/20' : '';
            return (
              <tr key={f.regime} className={`border-b border-gray-800/50 hover:bg-gray-800/30 ${rowBg}`}>
                <td className="px-2 py-1 text-gray-300 whitespace-nowrap">
                  {isCurrent && <span className="text-amber-400 mr-1">▸</span>}
                  {f.regime}
                </td>
                <td className="px-2 py-1 text-center text-gray-400">{f.count}</td>
                <td className="px-2 py-1">
                  <div className="flex items-center gap-1">
                    <div className="h-2 bg-blue-500/40 rounded-sm" style={{ width: `${maxCount > 0 ? (f.count / maxCount) * 100 : 0}%` }} />
                  </div>
                </td>
                <td className="px-2 py-1 text-center text-gray-400">{f.avgDuration.toFixed(1)}</td>
                <ReturnCell value={f.medianSpxReturn} />
                <ReturnCell value={f.medianTnxReturn} />
                <ReturnCell value={f.medianDxyReturn} />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ReturnCell({ value }: { value: number }) {
  const color = value > 0 ? 'text-emerald-400' : value < 0 ? 'text-red-400' : 'text-gray-500';
  const sign = value > 0 ? '+' : '';
  return <td className={`px-2 py-1 text-center ${color}`}>{sign}{value.toFixed(3)}%</td>;
}
