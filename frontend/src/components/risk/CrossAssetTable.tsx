import { useState } from 'react';
import type { CrossAssetCorrelation } from '../../types';

interface Props {
  data: CrossAssetCorrelation;
}

function corrColor(value: number | null): string {
  if (value == null) return 'text-gray-600';
  if (value >= 0.999) return '';
  const abs = Math.abs(value);
  if (value > 0) {
    if (abs >= 0.5) return 'bg-red-900/50 text-red-300 font-bold';
    if (abs >= 0.2) return 'bg-red-900/25 text-red-400 font-semibold';
    return 'text-red-400/80';
  }
  if (abs >= 0.5) return 'bg-blue-900/50 text-blue-300 font-bold';
  if (abs >= 0.2) return 'bg-blue-900/25 text-blue-400 font-semibold';
  return 'text-blue-400/80';
}

export default function CrossAssetTable({ data }: Props) {
  const { assets, matrix } = data;
  const [hovered, setHovered] = useState<{ row: number; col: number } | null>(null);

  const isHighlighted = (i: number, j: number) =>
    !hovered || hovered.row === i || hovered.col === j || hovered.row === j || hovered.col === i;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="flex items-baseline justify-between mb-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
          Cross-Asset Correlation (90-day)
        </div>
        {hovered && hovered.row !== hovered.col && (() => {
          const v = matrix[hovered.row][hovered.col];
          return (
            <div className="text-[11px] font-mono text-gray-300">
              {assets[hovered.row]} vs {assets[hovered.col]}:{' '}
              {v == null ? (
                <span className="text-gray-500">—</span>
              ) : (
                <span className={v < 0 ? 'text-blue-400' : 'text-red-400'}>
                  {v > 0 ? '+' : ''}{v.toFixed(3)}
                </span>
              )}
            </div>
          );
        })()}
      </div>
      <table className="w-full text-[13px] font-mono">
        <thead>
          <tr className="text-gray-400 font-semibold border-b border-gray-800">
            <th className="text-left px-2 py-2"></th>
            {assets.map((a, j) => (
              <th
                key={a}
                className={`text-center px-3 py-2 transition-opacity ${
                  hovered && !isHighlighted(-1, j) ? 'opacity-30' : ''
                }`}
              >
                {a}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {assets.map((rowLabel, i) => (
            <tr key={rowLabel} className="border-b border-gray-800/50">
              <td
                className={`px-2 py-2 text-white font-semibold transition-opacity ${
                  hovered && !isHighlighted(i, -1) ? 'opacity-30' : ''
                }`}
              >
                {rowLabel}
              </td>
              {matrix[i].map((value, j) => (
                <td
                  key={j}
                  className={`px-3 py-2 text-center transition-opacity cursor-default ${
                    i === j ? 'text-gray-600' : corrColor(value)
                  } ${hovered && !isHighlighted(i, j) ? 'opacity-30' : ''}`}
                  onMouseEnter={() => setHovered({ row: i, col: j })}
                  onMouseLeave={() => setHovered(null)}
                >
                  {i === j ? '—' : value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}`}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
