import type { FactorMonitorData } from '../../types';
import FactorRegimeCard from './FactorRegimeCard';
import FactorTable from './FactorTable';

interface Props {
  data: FactorMonitorData | null;
  loading: boolean;
  error: string | null;
  onReload: () => void;
}

export default function FactorMonitorPanel({ data, loading, error, onReload }: Props) {
  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading factor data (first load fetches a year of bars)...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  return (
    <div className="space-y-3">
      {data.loadingBars && (
        <div className="bg-gray-900/80 border border-gray-800 rounded px-3 py-2 text-[11px] font-mono text-gray-400">
          Loading daily bars for new tickers: {data.loadingBars.done}/{data.loadingBars.total}. Baskets fill in when it finishes.
        </div>
      )}
      {(error || data.problems.length > 0) && (
        <div className="bg-amber-950/30 border border-amber-900/60 rounded px-3 py-2 text-[11px] font-mono text-amber-300/90 space-y-0.5">
          {error && <div>Refresh failed, showing the last reading: {error}</div>}
          {data.problems.map((p) => <div key={p}>{p}</div>)}
        </div>
      )}
      <FactorRegimeCard data={data} onSaved={onReload} />
      <FactorTable factors={data.factors} asOf={data.asOf} />
    </div>
  );
}
