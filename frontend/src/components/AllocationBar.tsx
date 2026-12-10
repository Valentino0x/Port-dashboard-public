import type { AllocationBreakdown, ExposureBreakdown } from '../types';
import { formatCurrency, formatSignedCurrency } from '../utils/format';
import { pnlColor, CHART_COLORS } from '../utils/colors';

interface Props {
  allocation: AllocationBreakdown;
  exposure?: ExposureBreakdown;
}

const segments = [
  { key: 'equities' as const, label: 'EQUITIES', color: CHART_COLORS.equities },
  { key: 'options' as const, label: 'OPTIONS', color: CHART_COLORS.options },
  { key: 'futures' as const, label: 'FUTURES', color: CHART_COLORS.futures },
  { key: 'crypto' as const, label: 'CRYPTO', color: CHART_COLORS.crypto },
  { key: 'cash' as const, label: 'CASH', color: CHART_COLORS.cash },
] as const;

export default function AllocationBar({ allocation, exposure }: Props) {
  const totalPctSum = segments.reduce((s, seg) => s + Math.max(0, allocation[seg.key].percent), 0) || 100;

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="text-xs text-gray-500 uppercase tracking-wider">Positioning &amp; Allocation</div>
        {exposure && (
          <div className="flex flex-wrap items-center gap-4 text-xs font-mono text-gray-400">
            <span>
              Gross Long <strong className="text-emerald-400">{formatCurrency(exposure.grossLong)}</strong>{' '}
              <span className="text-gray-500">({((exposure.grossLong / (allocation.total.value || 1)) * 100).toFixed(1)}%)</span>
            </span>
            <span>
              Gross Short <strong className="text-red-400">{formatCurrency(exposure.grossShort)}</strong>{' '}
              <span className="text-gray-500">({((exposure.grossShort / (allocation.total.value || 1)) * 100).toFixed(1)}%)</span>
            </span>
            <span>
              Net Long <strong className="text-gray-100">{formatSignedCurrency(exposure.netLong)}</strong>{' '}
              <span className="text-gray-500">({((exposure.netLong / (allocation.total.value || 1)) * 100).toFixed(1)}%)</span>
            </span>
          </div>
        )}
      </div>

      {/* Bar visualization (normalized across all 5 asset classes including Futures) */}
      <div className="flex h-2 rounded-full overflow-hidden mb-4 gap-0.5 bg-gray-900">
        {segments.map((seg) => {
          const data = allocation[seg.key];
          const w = (Math.max(0, data.percent) / totalPctSum) * 100;
          if (w <= 0) return null;
          return (
            <div
              key={seg.key}
              style={{ width: `${w}%`, backgroundColor: seg.color }}
              className="rounded-full transition-all duration-500"
              title={`${seg.label}: ${formatCurrency(data.value)} (${data.percent.toFixed(1)}%)`}
            />
          );
        })}
      </div>

      {/* Segment details — preserves both $ and % plus Day P&L on every tile */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {segments.map((seg) => {
          const data = allocation[seg.key];
          return (
            <div key={seg.key} className="bg-gray-900 border border-gray-800 rounded-lg p-3">
              <div className="flex items-center justify-between mb-1">
                <span className="text-xs font-medium" style={{ color: seg.color }}>
                  {seg.label}
                </span>
                <span className="text-xs font-mono text-gray-400">{data.percent.toFixed(1)}%</span>
              </div>
              <div className="text-lg font-semibold font-mono">{formatCurrency(data.value)}</div>
              <div className={`text-xs font-mono mt-1 ${pnlColor(data.dayPnL)}`}>
                {formatSignedCurrency(data.dayPnL)}
              </div>
            </div>
          );
        })}
        {/* Total */}
        <div className="bg-gray-900 rounded-lg p-3 border border-gray-700">
          <div className="flex items-center justify-between mb-1">
            <span className="text-xs font-medium text-gray-300">TOTAL</span>
            <span className="text-xs font-mono text-gray-400">100%</span>
          </div>
          <div className="text-lg font-semibold font-mono">{formatCurrency(allocation.total.value)}</div>
          <div className={`text-xs font-mono mt-1 ${pnlColor(allocation.total.dayPnL)}`}>
            {formatSignedCurrency(allocation.total.dayPnL)}
          </div>
        </div>
      </div>
    </div>
  );
}
