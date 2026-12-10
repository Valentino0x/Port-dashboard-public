import type { StressScenario } from '../../types';

interface Props {
  scenarios: StressScenario[];
}

function formatDollar(value: number | null | undefined): string {
  if (value == null) return '—';
  const sign = value >= 0 ? '+' : '';
  const abs = Math.abs(value);
  if (abs >= 1_000_000) return `${sign}$${(value / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}$${(value / 1_000).toFixed(1)}k`;
  return `${sign}$${value.toFixed(0)}`;
}

export default function StressTable({ scenarios }: Props) {
  if (scenarios.length === 0) return null;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Stress Scenarios
      </div>
      <table className="w-full text-[11px] font-mono">
        <thead>
          <tr className="text-gray-500 border-b border-gray-800">
            <th className="text-left px-2 py-1.5">Scenario</th>
            <th className="text-right px-2 py-1.5">Est. P&L</th>
            <th className="text-right px-2 py-1.5">% Impact</th>
            <th className="text-center px-2 py-1.5">Positions</th>
          </tr>
        </thead>
        <tbody>
          {scenarios.map((s) => {
            const color = s.estimatedPnL < 0 ? 'text-red-400' : s.estimatedPnL > 0 ? 'text-emerald-400' : 'text-gray-500';
            return (
              <tr key={s.name} className="border-b border-gray-800/50 hover:bg-gray-800/30">
                <td className="px-2 py-1.5">
                  <div className="text-gray-300">{s.name}</div>
                  <div className="text-[9px] text-gray-600">{s.description}</div>
                </td>
                <td className={`px-2 py-1.5 text-right ${color}`}>
                  {formatDollar(s.estimatedPnL)}
                </td>
                <td className={`px-2 py-1.5 text-right ${color}`}>
                  {s.estimatedPnLPercent > 0 ? '+' : ''}{s.estimatedPnLPercent.toFixed(2)}%
                </td>
                <td className="px-2 py-1.5 text-center text-gray-500">
                  {s.affectedPositions}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
