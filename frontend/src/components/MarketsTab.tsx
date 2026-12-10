import { useMarketCurves } from '../hooks/useMarketCurves';
import TermStructureChart from './TermStructureChart';

export default function MarketsTab() {
  const { data, loading, error } = useMarketCurves(true);

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100">
      <div className="px-6 py-4 border-b border-gray-800 flex items-center gap-3">
        <h1 className="text-xl font-bold tracking-wide">MARKETS</h1>
        {data && (
          <span className="text-xs text-gray-500">
            Updated {new Date(data.timestamp).toLocaleTimeString()}
          </span>
        )}
      </div>

      {error && (
        <div className="mx-6 mt-4 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">
          {error}
        </div>
      )}

      {loading && !data && (
        <div className="flex items-center justify-center py-20 text-gray-500">
          Loading market data...
        </div>
      )}

      {data && (
        <>
          <TermStructureChart
            title="Crude Oil Term Structure"
            data={data.crudeOil}
            yAxisLabel="Price ($)"
            color="#f59e0b"
            valueFormatter={(v) => `$${v.toFixed(2)}`}
          />
          <TermStructureChart
            title="VIX Term Structure"
            data={data.vix}
            yAxisLabel="VIX Level"
            color="#ef4444"
            valueFormatter={(v) => v.toFixed(2)}
          />
          <TermStructureChart
            title="SOFR Implied Rate Curve"
            data={data.sofr}
            yAxisLabel="Rate (%)"
            color="#3b82f6"
            valueFormatter={(v) => `${v.toFixed(3)}%`}
          />
          <TermStructureChart
            title="Treasury Yield Curve"
            data={data.treasury}
            yAxisLabel="Yield (%)"
            color="#10b981"
            valueFormatter={(v) => `${v.toFixed(2)}%`}
          />
        </>
      )}
    </div>
  );
}
