import { useState } from 'react';
import type { VarData } from '../../types';
import VarMetricCards, { type VarHorizon } from './VarMetricCards';
import StressTable from './StressTable';
import ReturnDistribution from './ReturnDistribution';

interface Props {
  data: VarData | null;
  loading: boolean;
  error: string | null;
}

const HORIZONS: VarHorizon[] = [1, 5, 10];

export default function VarPanel({ data, loading, error }: Props) {
  const [horizon, setHorizon] = useState<VarHorizon>(1);

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">
        Computing Value at Risk...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">
        {error}
      </div>
    );
  }

  if (!data) {
    return (
      <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">
        No position data available
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Summary bar + horizon selector */}
      <div className="flex items-center justify-between gap-4 flex-wrap text-[11px] font-mono text-gray-500">
        <div className="flex items-center gap-4 flex-wrap">
          <span>NAV: ${data.portfolioValue.toLocaleString()}</span>
          <span>as of {new Date(data.asOf).toLocaleTimeString()}</span>
          {(data.assumedDeltaCount ?? 0) > 0 && (
            <span className="text-amber-400">{data.assumedDeltaCount} option delta{data.assumedDeltaCount === 1 ? '' : 's'} assumed ±0.5</span>
          )}
          {(data.assumedPriceCount ?? 0) > 0 && (
            <span className="text-amber-400">{data.assumedPriceCount} underlying price{data.assumedPriceCount === 1 ? '' : 's'} assumed</span>
          )}
          {(data.uncoveredExposure ?? 0) >= 1 && (
            <span className="text-amber-400">${Math.round(data.uncoveredExposure!).toLocaleString()} exposure without price history (not in VaR)</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[10px] uppercase tracking-wider text-gray-500">Horizon (√t)</span>
          <div className="flex rounded border border-gray-800 bg-gray-900/80 overflow-hidden">
            {HORIZONS.map((h) => (
              <button
                key={h}
                type="button"
                onClick={() => setHorizon(h)}
                className={`px-2.5 py-1 text-[11px] font-mono transition-colors ${
                  horizon === h ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
                }`}
              >
                {h}D
              </button>
            ))}
          </div>
        </div>
      </div>

      <VarMetricCards data={data} horizon={horizon} />
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <ReturnDistribution
          distribution={data.returnDistribution}
          var95={data.historicalVaR.confidence95Pct}
          var99={data.historicalVaR.confidence99Pct}
        />
        <StressTable scenarios={data.stressScenarios} />
      </div>
    </div>
  );
}
