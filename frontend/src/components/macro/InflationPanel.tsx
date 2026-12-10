import { useState } from 'react';
import type { InflationResponse } from '../../types';
import InflationChart from './InflationChart';
import ExpectationsChart from './ExpectationsChart';

interface Props {
  data: InflationResponse | null;
  loading: boolean;
  error: string | null;
}

type Measure = 'cpi' | 'pce' | 'ppi';
type View = 'headline' | 'core';

const MEASURES: { id: Measure; label: string }[] = [
  { id: 'cpi', label: 'CPI' },
  { id: 'pce', label: 'PCE' },
  { id: 'ppi', label: 'PPI' },
];

const RANGES = [
  { months: 24, label: '2Y' },
  { months: 36, label: '3Y' },
  { months: 48, label: '4Y' },
  { months: 60, label: '5Y' },
];

const MEASURE_MAP = {
  cpi: { headline: 'cpi', core: 'coreCpi' },
  pce: { headline: 'pce', core: 'corePce' },
  ppi: { headline: 'ppi', core: 'corePpi' },
} as const;

export default function InflationPanel({ data, loading, error }: Props) {
  const [measure, setMeasure] = useState<Measure>('cpi');
  const [view, setView] = useState<View>('headline');
  const [range, setRange] = useState(36);

  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading inflation data...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  const keys = MEASURE_MAP[measure];
  const headline = data[keys.headline];
  const core = data[keys.core];

  // Check if we have any actual data
  const hasData = headline.history.length > 0 || core.history.length > 0;

  // Latest readings summary
  const latestH = headline.latest;
  const latestC = core.latest;

  return (
    <div className="space-y-3">
      {!hasData && (
        <div className="bg-gray-900/80 border border-gray-800 rounded p-6 text-center">
          <div className="text-gray-500 font-mono text-sm mb-2">No inflation data available</div>
          <div className="text-gray-600 font-mono text-xs">
            Add FRED_API_KEY to .env and restart the backend to enable FRED data.
            <br />
            Get a free key at{' '}
            <span className="text-blue-400">https://fred.stlouisfed.org/docs/api/api_key.html</span>
          </div>
        </div>
      )}
      {/* Controls row */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {MEASURES.map((m) => (
            <button
              key={m.id}
              onClick={() => setMeasure(m.id)}
              className={`px-3 py-1.5 text-[11px] font-mono uppercase tracking-wider transition-colors ${
                measure === m.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {(['headline', 'core'] as const).map((v) => (
            <button
              key={v}
              onClick={() => setView(v)}
              className={`px-3 py-1.5 text-[11px] font-mono uppercase tracking-wider transition-colors ${
                view === v ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {v}
            </button>
          ))}
        </div>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {RANGES.map((r) => (
            <button
              key={r.months}
              onClick={() => setRange(r.months)}
              className={`px-2.5 py-1.5 text-[11px] font-mono transition-colors ${
                range === r.months ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {/* Latest readings cards */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <LatestCard label={`${headline.name} YoY`} value={latestH?.yoy} />
        <LatestCard label={`${core.name} YoY`} value={latestC?.yoy} />
        <LatestCard label={`${headline.name} MoM`} value={latestH?.mom} small mom />
        <LatestCard label={`${core.name} MoM`} value={latestC?.mom} small mom />
      </div>

      {/* Chart */}
      <InflationChart headline={headline} core={core} view={view} range={range} />

      {/* Expectations / Breakevens */}
      {data.expectations && (
        <ExpectationsChart expectations={data.expectations} />
      )}
    </div>
  );
}

function LatestCard({ label, value, small, mom }: { label: string; value?: number | null; small?: boolean; mom?: boolean }) {
  if (value == null) return null;
  // YoY compares against the 2.0% Fed target; MoM compares against ~0.17%/mo (~2% annualized).
  const color = mom
    ? value > 0.2 ? 'text-red-400' : value < 0.15 ? 'text-emerald-400' : 'text-amber-400'
    : value > 2 ? 'text-red-400' : value < 2 ? 'text-emerald-400' : 'text-amber-400';
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
      <div className={`${small ? 'text-lg' : 'text-xl'} font-mono font-bold ${color}`}>
        {value.toFixed(2)}%
      </div>
    </div>
  );
}
