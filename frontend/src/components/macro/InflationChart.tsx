import { useMemo } from 'react';
import {
  ComposedChart, Line, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine, Legend,
} from 'recharts';
import type { InflationSeries } from '../../types';

interface Props {
  headline: InflationSeries;
  core: InflationSeries;
  view: 'headline' | 'core';
  range: number; // months to show
}

export default function InflationChart({ headline, core, view, range }: Props) {
  const series = view === 'headline' ? headline : core;
  const data = useMemo(() => {
    const slice = series.history.slice(-range);
    return slice.map((p) => ({
      date: p.date.slice(0, 7),
      yoy: p.yoy,
      mom: p.mom,
      ann1m: p.ann1m,
      ann2m: p.ann2m,
      ann3m: p.ann3m,
    }));
  }, [series, range]);

  if (data.length === 0) return null;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        {series.name} — YoY % + Annualized Projections
      </div>
      <ResponsiveContainer width="100%" height={280}>
        <ComposedChart data={data} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
          <XAxis
            dataKey="date"
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            interval="preserveStartEnd"
          />
          <YAxis
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            tickFormatter={(v: number) => `${v.toFixed(1)}%`}
            width={50}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111827',
              border: '1px solid #374151',
              borderRadius: '4px',
              fontFamily: 'monospace',
              fontSize: '11px',
            }}
            formatter={(value, name) => [`${Number(value).toFixed(3)}%`, name]}
          />
          <Legend
            wrapperStyle={{ fontSize: '10px', fontFamily: 'monospace' }}
          />
          <ReferenceLine y={2} stroke="#6b7280" strokeDasharray="6 3" />
          <Line type="monotone" dataKey="yoy" name="YoY" stroke="#f59e0b" strokeWidth={2} dot={false} />
          <Line type="monotone" dataKey="ann1m" name="1M Ann." stroke="#ef4444" strokeWidth={1} strokeDasharray="4 2" dot={false} />
          <Line type="monotone" dataKey="ann2m" name="2M Ann." stroke="#a855f7" strokeWidth={1} strokeDasharray="4 2" dot={false} />
          <Line type="monotone" dataKey="ann3m" name="3M Ann." stroke="#3b82f6" strokeWidth={1} strokeDasharray="4 2" dot={false} />
          <Bar dataKey="mom" name="MoM" fill="#374151" opacity={0.5} />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
