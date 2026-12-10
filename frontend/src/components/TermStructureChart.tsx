import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { CurvePoint } from '../types';

interface Props {
  title: string;
  data: CurvePoint[];
  yAxisLabel: string;
  color: string;
  valueFormatter: (value: number) => string;
}

export default function TermStructureChart({ title, data, yAxisLabel, color, valueFormatter }: Props) {
  if (data.length === 0) {
    return (
      <div className="px-6 py-4 border-b border-gray-800">
        <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">{title}</div>
        <div className="text-gray-600 text-sm text-center py-8">No data available</div>
      </div>
    );
  }

  const isContango = data.length > 1 && data[data.length - 1].value > data[0].value;
  const isCrudeOil = data[0]?.symbol?.startsWith('CL');

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex items-center gap-3 mb-3">
        <div className="text-xs text-gray-500 uppercase tracking-wider">{title}</div>
        {isCrudeOil && (
          <span className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
            isContango ? 'bg-amber-500/20 text-amber-400' : 'bg-blue-500/20 text-blue-400'
          }`}>
            {isContango ? 'Contango' : 'Backwardation'}
          </span>
        )}
      </div>
      <ResponsiveContainer width="100%" height={220}>
        <LineChart data={data}>
          <XAxis
            dataKey="label"
            tick={{ fontSize: 11, fill: '#6b7280' }}
            tickLine={false}
            axisLine={{ stroke: '#374151' }}
          />
          <YAxis
            tick={{ fontSize: 11, fill: '#6b7280' }}
            tickLine={false}
            axisLine={false}
            tickFormatter={valueFormatter}
            width={80}
            domain={['auto', 'auto']}
          />
          <Tooltip
            contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
            labelStyle={{ color: '#9ca3af' }}
            formatter={(value) => [valueFormatter(Number(value ?? 0)), yAxisLabel]}
          />
          <Line
            type="monotone"
            dataKey="value"
            stroke={color}
            strokeWidth={2}
            dot={{ r: 3, fill: color }}
            activeDot={{ r: 5 }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
