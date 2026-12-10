import { useMemo } from 'react';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from 'recharts';
import type { CurvesData, CurvePoint } from '../../types';

interface Props {
  data: CurvesData | null;
  loading: boolean;
  error: string | null;
}

const CURVES: {
  key: keyof Pick<CurvesData, 'crudeOil' | 'vix' | 'sofr' | 'treasury' | 'move'>;
  title: string;
  color: string;
  fmt: (v: number) => string;
  yLabel: string;
}[] = [
  { key: 'crudeOil', title: 'Crude Oil (CL)', color: '#f59e0b', fmt: (v) => `$${v.toFixed(2)}`, yLabel: '$/bbl' },
  { key: 'vix', title: 'VIX Futures', color: '#ef4444', fmt: (v) => v.toFixed(2), yLabel: 'Level' },
  { key: 'sofr', title: 'SOFR Implied Rate', color: '#3b82f6', fmt: (v) => `${v.toFixed(3)}%`, yLabel: 'Rate' },
  { key: 'treasury', title: 'Treasury Yield Curve', color: '#10b981', fmt: (v) => `${v.toFixed(2)}%`, yLabel: 'Yield' },
  { key: 'move', title: 'MOVE Index', color: '#a855f7', fmt: (v) => v.toFixed(1), yLabel: 'Level' },
];

export default function CurvesPanel({ data, loading, error }: Props) {
  if (loading && !data) {
    return <div className="text-gray-500 font-mono text-sm p-4">Loading curves...</div>;
  }
  if (error && !data) {
    return <div className="text-red-400 font-mono text-sm p-4">Error: {error}</div>;
  }
  if (!data) return null;

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {CURVES.map((cfg) => {
        const points = data[cfg.key];
        return (
          <CurveCard
            key={cfg.key}
            title={cfg.title}
            points={points}
            color={cfg.color}
            fmt={cfg.fmt}
            yLabel={cfg.yLabel}
          />
        );
      })}
      <CreditSpreadsCard hy={data.creditHY} ig={data.creditIG} />
    </div>
  );
}

function CurveCard({
  title, points, color, fmt, yLabel,
}: {
  title: string;
  points: CurvePoint[];
  color: string;
  fmt: (v: number) => string;
  yLabel: string;
}) {
  if (points.length === 0) {
    return (
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">{title}</div>
        <div className="text-gray-600 text-xs text-center py-6">No data</div>
      </div>
    );
  }

  const front = points[0];
  const back = points[points.length - 1];
  const spread = back.value - front.value;
  const isCL = front.symbol?.startsWith('CL');
  const isVX = front.symbol?.startsWith('VX');
  const showStructure = isCL || isVX;
  const contango = spread > 0;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{title}</div>
        <div className="flex items-center gap-2">
          {showStructure && (
            <span className={`text-[9px] px-1.5 py-0.5 rounded font-mono ${
              contango ? 'bg-amber-500/20 text-amber-400' : 'bg-blue-500/20 text-blue-400'
            }`}>
              {contango ? 'Contango' : 'Backwardation'}
            </span>
          )}
          <span className="text-[10px] font-mono text-gray-500">
            {fmt(front.value)}
          </span>
        </div>
      </div>
      <ResponsiveContainer width="100%" height={180}>
        <LineChart data={points} margin={{ top: 5, right: 10, bottom: 5, left: 5 }}>
          <XAxis
            dataKey="label"
            tick={{ fontSize: 9, fill: '#6b7280', fontFamily: 'monospace' }}
            tickLine={false}
            axisLine={{ stroke: '#374151' }}
            interval="preserveStartEnd"
          />
          <YAxis
            tick={{ fontSize: 9, fill: '#6b7280', fontFamily: 'monospace' }}
            tickLine={false}
            axisLine={false}
            tickFormatter={fmt}
            width={50}
            domain={['auto', 'auto']}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111827',
              border: '1px solid #374151',
              borderRadius: '4px',
              fontFamily: 'monospace',
              fontSize: '11px',
            }}
            formatter={(value) => [fmt(Number(value)), yLabel]}
          />
          <Line
            type="monotone"
            dataKey="value"
            stroke={color}
            strokeWidth={1.5}
            dot={{ r: 2.5, fill: color }}
            activeDot={{ r: 4 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

function CreditSpreadsCard({ hy, ig }: { hy: CurvePoint[]; ig: CurvePoint[] }) {
  const merged = useMemo(() => {
    const map = new Map<string, { label: string; hy: number | null; ig: number | null }>();
    for (const p of hy) map.set(p.label, { label: p.label, hy: p.value, ig: null });
    for (const p of ig) {
      const entry = map.get(p.label);
      if (entry) entry.ig = p.value;
      else map.set(p.label, { label: p.label, hy: null, ig: p.value });
    }
    return Array.from(map.values());
  }, [hy, ig]);

  const latestHY = hy.length > 0 ? hy[hy.length - 1].value : null;
  const latestIG = ig.length > 0 ? ig[ig.length - 1].value : null;

  if (merged.length === 0) {
    return (
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Credit Spreads (OAS)</div>
        <div className="text-gray-600 text-xs text-center py-6">No data</div>
      </div>
    );
  }

  const fmt = (v: number) => `${v.toFixed(2)}%`;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="flex items-center justify-between mb-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Credit Spreads (OAS)</div>
        <div className="flex items-center gap-3">
          {latestHY !== null && (
            <span className="text-[10px] font-mono text-orange-400">HY {fmt(latestHY)}</span>
          )}
          {latestIG !== null && (
            <span className="text-[10px] font-mono text-cyan-400">IG {fmt(latestIG)}</span>
          )}
        </div>
      </div>
      <ResponsiveContainer width="100%" height={180}>
        <LineChart data={merged} margin={{ top: 5, right: 10, bottom: 5, left: 5 }}>
          <XAxis
            dataKey="label"
            tick={{ fontSize: 9, fill: '#6b7280', fontFamily: 'monospace' }}
            tickLine={false}
            axisLine={{ stroke: '#374151' }}
            interval="preserveStartEnd"
          />
          <YAxis
            tick={{ fontSize: 9, fill: '#6b7280', fontFamily: 'monospace' }}
            tickLine={false}
            axisLine={false}
            tickFormatter={fmt}
            width={50}
            domain={['auto', 'auto']}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111827',
              border: '1px solid #374151',
              borderRadius: '4px',
              fontFamily: 'monospace',
              fontSize: '11px',
            }}
            formatter={(value, name) => [
              fmt(Number(value)),
              name === 'hy' ? 'HY OAS' : 'IG OAS',
            ]}
          />
          <Line
            type="monotone"
            dataKey="hy"
            stroke="#f97316"
            strokeWidth={1.5}
            dot={false}
            connectNulls
          />
          <Line
            type="monotone"
            dataKey="ig"
            stroke="#06b6d4"
            strokeWidth={1.5}
            dot={false}
            connectNulls
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
