import { useState } from 'react';

interface Props {
  symbols: string[];
  matrix: (number | null)[][];
}

/** Interpolate between blue (-1), neutral (0), and red (+1). */
function corrColor(value: number | null): string {
  if (value == null) return '#1f2937'; // null: gray-800
  if (value >= 0.999) return '#374151'; // diagonal: gray-700
  const abs = Math.min(Math.abs(value), 1);
  if (value > 0) {
    // High correlation → red
    const r = Math.round(130 + abs * 125);
    const gb = Math.round(60 - abs * 35);
    return `rgb(${r}, ${gb}, ${gb})`;
  }
  // Negative correlation → blue
  const rb = Math.round(60 - abs * 35);
  const b = Math.round(130 + abs * 125);
  return `rgb(${rb}, ${rb + 20}, ${b})`;
}

function corrTextColor(value: number | null): string {
  if (value == null) return '#6b7280'; // gray-500
  if (value >= 0.999) return '#9ca3af'; // gray-400
  const abs = Math.abs(value);
  return abs > 0.3 ? '#ffffff' : '#e5e7eb';
}

export default function CorrelationHeatmap({ symbols, matrix }: Props) {
  const [hovered, setHovered] = useState<{ row: number; col: number } | null>(null);
  const n = symbols.length;
  const cellSize = n > 12 ? 40 : n > 8 ? 48 : 56;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-4">
        Pairwise Correlation Matrix (90-day)
      </div>

      {/* Tooltip */}
      {hovered && (() => {
        const v = matrix[hovered.row][hovered.col];
        return (
          <div className="text-[11px] font-mono text-gray-300 mb-2">
            {symbols[hovered.row]} vs {symbols[hovered.col]}:{' '}
            {v == null ? (
              <span className="text-gray-500">—</span>
            ) : (
              <span className={v < 0 ? 'text-blue-400' : 'text-red-400'}>
                {v.toFixed(3)}
              </span>
            )}
          </div>
        );
      })()}

      <div className="overflow-x-auto">
        <div className="inline-block">
          {/* Column headers */}
          <div className="flex" style={{ paddingLeft: cellSize + 8 }}>
            {symbols.map((sym, i) => (
              <div
                key={i}
                className="text-[10px] font-mono text-gray-400 font-semibold text-center overflow-hidden"
                style={{ width: cellSize, minWidth: cellSize }}
                title={sym}
              >
                <div className="truncate" style={{ transform: n > 10 ? 'rotate(-45deg)' : undefined, transformOrigin: 'center', whiteSpace: 'nowrap' }}>
                  {sym}
                </div>
              </div>
            ))}
          </div>

          {/* Matrix rows */}
          {matrix.map((row, i) => (
            <div key={i} className="flex items-center">
              {/* Row label */}
              <div
                className="text-[10px] font-mono text-gray-400 font-semibold text-right pr-2 truncate"
                style={{ width: cellSize + 8, minWidth: cellSize + 8 }}
                title={symbols[i]}
              >
                {symbols[i]}
              </div>

              {/* Cells */}
              {row.map((value, j) => (
                <div
                  key={j}
                  className="border border-gray-800/50 flex items-center justify-center cursor-default transition-opacity"
                  style={{
                    width: cellSize,
                    height: cellSize,
                    minWidth: cellSize,
                    backgroundColor: corrColor(value),
                    opacity: hovered && (hovered.row !== i && hovered.col !== j && hovered.row !== j && hovered.col !== i) ? 0.4 : 1,
                  }}
                  onMouseEnter={() => setHovered({ row: i, col: j })}
                  onMouseLeave={() => setHovered(null)}
                >
                  <span
                    className="text-[11px] font-mono font-bold"
                    style={{ color: corrTextColor(value) }}
                  >
                    {i === j ? '' : value == null ? '—' : value.toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* Legend */}
      <div className="flex items-center gap-2 mt-4">
        <span className="text-[9px] font-mono text-gray-500">-1.0</span>
        <div className="flex h-3 flex-1 max-w-[200px] rounded overflow-hidden">
          {Array.from({ length: 20 }, (_, i) => {
            const val = -1 + (i / 19) * 2;
            return <div key={i} className="flex-1" style={{ backgroundColor: corrColor(val) }} />;
          })}
        </div>
        <span className="text-[9px] font-mono text-gray-500">+1.0</span>
      </div>
    </div>
  );
}
