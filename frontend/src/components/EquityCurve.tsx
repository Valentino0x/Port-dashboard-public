import { useEffect, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from 'recharts';
import type { EquityCurvePoint } from '../types';
import { fetchEquityCurve } from '../hooks/usePortfolio';
import { formatCurrency, formatCompact } from '../utils/format';
import { CHART_COLORS } from '../utils/colors';

export default function EquityCurve() {
  const [data, setData] = useState<EquityCurvePoint[]>([]);

  useEffect(() => {
    fetchEquityCurve().then(setData).catch(() => {});
  }, []);

  if (data.length === 0) {
    return (
      <div className="px-6 py-4 border-b border-gray-800">
        <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Equity Curve</div>
        <div className="text-gray-600 text-sm text-center py-8">
          No historical data yet. Snapshots are recorded daily at 4:15 PM ET.
        </div>
      </div>
    );
  }

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Equity Curve</div>
      <ResponsiveContainer width="100%" height={250}>
        <LineChart data={data}>
          <XAxis
            dataKey="date"
            tick={{ fontSize: 11, fill: '#6b7280' }}
            tickLine={false}
            axisLine={{ stroke: '#374151' }}
          />
          <YAxis
            tick={{ fontSize: 11, fill: '#6b7280' }}
            tickLine={false}
            axisLine={false}
            tickFormatter={(v) => formatCompact(v)}
            width={70}
          />
          <Tooltip
            contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
            labelStyle={{ color: '#9ca3af' }}
            formatter={(value) => [formatCurrency(Number(value ?? 0)), 'Value']}
          />
          <Line
            type="monotone"
            dataKey="totalValue"
            stroke={CHART_COLORS.line}
            strokeWidth={2}
            dot={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
