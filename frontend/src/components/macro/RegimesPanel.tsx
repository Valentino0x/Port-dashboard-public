import { useState } from 'react';
import type { RegimeData } from '../../types';
import RegimeLiveTicker from './RegimeLiveTicker';
import RegimeTimeline from './RegimeTimeline';
import RegimeFrequencyTable from './RegimeFrequencyTable';

interface Props {
  data: RegimeData | null;
  loading: boolean;
  error: string | null;
  onParamsChange: (lookback: number, vol: number) => void;
}

const LOOKBACK_OPTIONS = [10, 20, 40, 60];
const VOL_OPTIONS = [10, 21, 42, 63];

export default function RegimesPanel({ data, loading, error, onParamsChange }: Props) {
  const [lookback, setLookback] = useState(20);
  const [vol, setVol] = useState(21);

  const handleLookback = (v: number) => {
    setLookback(v);
    onParamsChange(v, vol);
  };
  const handleVol = (v: number) => {
    setVol(v);
    onParamsChange(lookback, v);
  };

  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading regime data...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  return (
    <div className="space-y-3">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Lookback</span>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {LOOKBACK_OPTIONS.map((v) => (
            <button
              key={v}
              onClick={() => handleLookback(v)}
              className={`px-2.5 py-1.5 text-[11px] font-mono transition-colors ${
                lookback === v ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {v}d
            </button>
          ))}
        </div>
        <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 ml-2">Vol Window</span>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {VOL_OPTIONS.map((v) => (
            <button
              key={v}
              onClick={() => handleVol(v)}
              className={`px-2.5 py-1.5 text-[11px] font-mono transition-colors ${
                vol === v ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {v}d
            </button>
          ))}
        </div>
      </div>

      <RegimeLiveTicker data={data} />
      <RegimeTimeline timeline={data.timeline} />
      <RegimeFrequencyTable frequencies={data.frequencies} currentRegime={data.currentRegime} />
    </div>
  );
}
