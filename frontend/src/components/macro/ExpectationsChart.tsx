import { useMemo, useState } from 'react';
import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine,
} from 'recharts';
import type { InflationExpectations } from '../../types';

interface Props {
  expectations: InflationExpectations;
}

type SeriesKey = keyof InflationExpectations;

const SERIES_CONFIG: { key: SeriesKey; label: string; color: string; defaultOn: boolean }[] = [
  { key: 'breakeven5y', label: '5Y Breakeven', color: '#f59e0b', defaultOn: true },
  { key: 'breakeven10y', label: '10Y Breakeven', color: '#3b82f6', defaultOn: true },
  { key: 'forward5y5y', label: '5Y5Y Forward', color: '#a855f7', defaultOn: true },
  { key: 'michigan1y', label: 'Michigan 1Y', color: '#ef4444', defaultOn: false },
  { key: 'clevelandFed1y', label: 'Clev Fed 1Y', color: '#22c55e', defaultOn: false },
  { key: 'clevelandFed10y', label: 'Clev Fed 10Y', color: '#06b6d4', defaultOn: false },
];

const RANGES = [
  { months: 3, label: '3M' },
  { months: 6, label: '6M' },
  { months: 12, label: '1Y' },
  { months: 24, label: '2Y' },
  { months: 60, label: '5Y' },
];

export default function ExpectationsChart({ expectations }: Props) {
  const [visible, setVisible] = useState<Set<SeriesKey>>(
    () => new Set(SERIES_CONFIG.filter((s) => s.defaultOn).map((s) => s.key)),
  );
  const [localRange, setLocalRange] = useState(12);

  const toggle = (key: SeriesKey) => {
    setVisible((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Merge all visible series into a unified date-indexed dataset
  const { data, yMin, yMax } = useMemo(() => {
    const dateMap = new Map<string, Record<string, number>>();
    let min = Infinity;
    let max = -Infinity;

    for (const cfg of SERIES_CONFIG) {
      if (!visible.has(cfg.key)) continue;
      const points = expectations[cfg.key];
      const tradingDays = localRange * 22;
      const sliced = points.slice(-tradingDays);

      // Downsample: target ~200 points per series for smooth rendering
      const step = sliced.length > 200 ? Math.ceil(sliced.length / 200) : 1;

      for (let i = 0; i < sliced.length; i += step) {
        const p = sliced[i];
        const dateKey = p.date.slice(0, 10);
        const entry = dateMap.get(dateKey) ?? {};
        entry[cfg.key] = p.value;
        dateMap.set(dateKey, entry);
        if (p.value < min) min = p.value;
        if (p.value > max) max = p.value;
      }
      // Always include the last point
      if (sliced.length > 0) {
        const last = sliced[sliced.length - 1];
        const dateKey = last.date.slice(0, 10);
        const entry = dateMap.get(dateKey) ?? {};
        entry[cfg.key] = last.value;
        dateMap.set(dateKey, entry);
        if (last.value < min) min = last.value;
        if (last.value > max) max = last.value;
      }
    }

    const sorted = Array.from(dateMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, values]) => ({ date, ...values }));

    // Compute nice Y-axis bounds with padding
    const padding = Math.max((max - min) * 0.15, 0.05);
    const yMin = Math.floor((min - padding) * 20) / 20; // round to nearest 0.05
    const yMax = Math.ceil((max + padding) * 20) / 20;

    return { data: sorted, yMin, yMax };
  }, [expectations, visible, localRange]);

  const hasAny = SERIES_CONFIG.some((s) => expectations[s.key].length > 0);
  if (!hasAny) return null;

  // Format x-axis ticks based on range
  const formatXTick = (date: string) => {
    if (localRange <= 6) {
      // Show "Mar 15" format for shorter ranges
      const d = new Date(date + 'T00:00:00');
      return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    // Show "Mar '25" for longer ranges
    const d = new Date(date + 'T00:00:00');
    return d.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
  };

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="flex items-center justify-between mb-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
          Inflation Expectations & Breakevens
        </div>
        <div className="flex bg-gray-900 border border-gray-800 rounded overflow-hidden">
          {RANGES.map((r) => (
            <button
              key={r.months}
              onClick={() => setLocalRange(r.months)}
              className={`px-2 py-1 text-[10px] font-mono transition-colors ${
                localRange === r.months ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {r.label}
            </button>
          ))}
        </div>
      </div>

      {/* Series toggles */}
      <div className="flex flex-wrap gap-1.5 mb-3">
        {SERIES_CONFIG.map((cfg) => {
          if (expectations[cfg.key].length === 0) return null;
          const on = visible.has(cfg.key);
          return (
            <button
              key={cfg.key}
              onClick={() => toggle(cfg.key)}
              className={`px-2 py-1 text-[10px] font-mono rounded border transition-colors ${
                on
                  ? 'border-gray-600 text-white'
                  : 'border-gray-800 text-gray-600 hover:text-gray-400'
              }`}
              style={on ? { borderColor: cfg.color, color: cfg.color } : undefined}
            >
              {cfg.label}
            </button>
          );
        })}
      </div>

      {data.length > 0 && (
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={data} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
            <XAxis
              dataKey="date"
              tickFormatter={formatXTick}
              tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
              interval="preserveStartEnd"
              minTickGap={50}
            />
            <YAxis
              domain={[yMin, yMax]}
              tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
              tickFormatter={(v: number) => `${v.toFixed(1)}%`}
              width={45}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: '#111827',
                border: '1px solid #374151',
                borderRadius: '4px',
                fontFamily: 'monospace',
                fontSize: '11px',
              }}
              labelFormatter={(label) => {
                const d = new Date(label + 'T00:00:00');
                return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
              }}
              formatter={(value, name) => {
                const cfg = SERIES_CONFIG.find((s) => s.key === name);
                return [`${Number(value).toFixed(2)}%`, cfg?.label ?? name];
              }}
            />
            <ReferenceLine y={2} stroke="#6b7280" strokeDasharray="6 3" label={{ value: '2% target', position: 'right', fill: '#6b7280', fontSize: 9, fontFamily: 'monospace' }} />
            {SERIES_CONFIG.map((cfg) =>
              visible.has(cfg.key) && expectations[cfg.key].length > 0 ? (
                <Line
                  key={cfg.key}
                  type="monotone"
                  dataKey={cfg.key}
                  stroke={cfg.color}
                  strokeWidth={1.5}
                  dot={false}
                  connectNulls
                />
              ) : null,
            )}
          </LineChart>
        </ResponsiveContainer>
      )}

      {/* Latest values */}
      <div className="flex flex-wrap gap-3 mt-3">
        {SERIES_CONFIG.map((cfg) => {
          const pts = expectations[cfg.key];
          if (pts.length === 0) return null;
          const latest = pts[pts.length - 1];
          const color = latest.value > 2 ? 'text-red-400' : latest.value < 2 ? 'text-emerald-400' : 'text-amber-400';
          return (
            <div key={cfg.key} className="text-[10px] font-mono">
              <span className="text-gray-500">{cfg.label}: </span>
              <span className={color}>{latest.value.toFixed(2)}%</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
