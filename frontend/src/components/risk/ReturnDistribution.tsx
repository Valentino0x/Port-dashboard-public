import { BarChart, Bar, XAxis, YAxis, Tooltip, ReferenceLine, ResponsiveContainer } from 'recharts';

interface Props {
  distribution: { bucket: number; count: number }[];
  var95: number | null;
  var99: number | null;
}

export default function ReturnDistribution({ distribution, var95, var99 }: Props) {
  if (distribution.length === 0) return null;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Daily Return Distribution
      </div>
      <ResponsiveContainer width="100%" height={220}>
        <BarChart data={distribution} margin={{ top: 5, right: 10, left: 10, bottom: 5 }}>
          <XAxis
            dataKey="bucket"
            tick={{ fontSize: 9, fill: '#6b7280' }}
            tickFormatter={(v: number) => `${v.toFixed(1)}%`}
            interval="preserveStartEnd"
          />
          <YAxis
            tick={{ fontSize: 9, fill: '#6b7280' }}
            width={30}
          />
          <Tooltip
            contentStyle={{
              backgroundColor: '#111827',
              border: '1px solid #374151',
              borderRadius: 4,
              fontSize: 11,
              fontFamily: 'monospace',
            }}
            formatter={(value) => [Number(value ?? 0), 'Days']}
            labelFormatter={(label: unknown) => `Return: ${Number(label).toFixed(2)}%`}
          />
          {var95 != null && (
            <ReferenceLine
              x={var95}
              stroke="#f59e0b"
              strokeDasharray="4 2"
              label={{ value: '95% VaR', fill: '#f59e0b', fontSize: 9, position: 'top' }}
            />
          )}
          {var99 != null && (
            <ReferenceLine
              x={var99}
              stroke="#ef4444"
              strokeDasharray="4 2"
              label={{ value: '99% VaR', fill: '#ef4444', fontSize: 9, position: 'top' }}
            />
          )}
          <Bar
            dataKey="count"
            fill="#6366f1"
            radius={[2, 2, 0, 0]}
          />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
