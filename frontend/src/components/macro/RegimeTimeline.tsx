import { useMemo } from 'react';
import {
  ComposedChart, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip,
  ResponsiveContainer, ReferenceLine,
} from 'recharts';
import type { RegimeTimelinePoint, RegimeLabel } from '../../types';

interface Props {
  timeline: RegimeTimelinePoint[];
}

const REGIME_COLORS: Record<RegimeLabel, string> = {
  'S↑ R↑ D↑': '#22c55e',
  'S↑ R↑ D↓': '#86efac',
  'S↑ R↓ D↑': '#a3e635',
  'S↑ R↓ D↓': '#bef264',
  'S↓ R↑ D↑': '#ef4444',
  'S↓ R↑ D↓': '#f87171',
  'S↓ R↓ D↑': '#f97316',
  'S↓ R↓ D↓': '#fb923c',
};

export default function RegimeTimeline({ timeline }: Props) {
  const data = useMemo(() => {
    // Downsample if too many points for rendering
    const step = Math.max(1, Math.floor(timeline.length / 300));
    return timeline.filter((_, i) => i % step === 0 || i === timeline.length - 1).map((p) => ({
      date: p.date,
      spxZ: p.spxZ,
      tnxZ: p.tnxZ,
      dxyZ: p.dxyZ,
      linkage: p.linkage,
      regime: p.regime,
      regimeColor: REGIME_COLORS[p.regime],
    }));
  }, [timeline]);

  if (data.length === 0) return null;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">
        Regime Timeline — Z-Scores & Linkage
      </div>

      {/* Regime color bar */}
      <div className="flex h-3 rounded overflow-hidden mb-3 border border-gray-800">
        {data.map((p, i) => (
          <div
            key={i}
            className="flex-1"
            style={{ backgroundColor: p.regimeColor }}
            title={`${p.date}: ${p.regime}`}
          />
        ))}
      </div>

      <ResponsiveContainer width="100%" height={220}>
        <ComposedChart data={data} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
          <XAxis
            dataKey="date"
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            interval="preserveStartEnd"
          />
          <YAxis
            yAxisId="z"
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            width={35}
          />
          <YAxis
            yAxisId="link"
            orientation="right"
            domain={[0, 1]}
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            width={35}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111827',
              border: '1px solid #374151',
              borderRadius: '4px',
              fontFamily: 'monospace',
              fontSize: '11px',
            }}
            formatter={(value, name) => [Number(value).toFixed(3), name]}
          />
          <ReferenceLine yAxisId="z" y={0} stroke="#4b5563" />
          <Area
            yAxisId="link"
            type="monotone"
            dataKey="linkage"
            fill="#374151"
            fillOpacity={0.3}
            stroke="none"
          />
          <Line yAxisId="z" type="monotone" dataKey="spxZ" stroke="#22c55e" strokeWidth={1.5} dot={false} name="SPX Z" />
          <Line yAxisId="z" type="monotone" dataKey="tnxZ" stroke="#f59e0b" strokeWidth={1.5} dot={false} name="10Y Z" />
          <Line yAxisId="z" type="monotone" dataKey="dxyZ" stroke="#3b82f6" strokeWidth={1.5} dot={false} name="DXY Z" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}
