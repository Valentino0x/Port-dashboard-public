import {
  LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, ReferenceLine,
} from 'recharts';
import type { ImpliedPathPoint } from '../../types';

interface Props {
  path: ImpliedPathPoint[];
  currentFFR: number;
}

export default function ImpliedPathChart({ path, currentFFR }: Props) {
  if (path.length === 0) return null;

  const rates = path.map((p) => p.impliedRate);
  const minRate = Math.floor(Math.min(...rates, currentFFR) * 4) / 4;
  const maxRate = Math.ceil(Math.max(...rates, currentFFR) * 4) / 4;

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Fed Funds Implied Path
      </div>
      <ResponsiveContainer width="100%" height={260}>
        <LineChart data={path} margin={{ top: 5, right: 20, bottom: 5, left: 10 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1f2937" />
          <XAxis
            dataKey="label"
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            interval="preserveStartEnd"
          />
          <YAxis
            domain={[minRate, maxRate]}
            tick={{ fontSize: 10, fill: '#6b7280', fontFamily: 'monospace' }}
            tickFormatter={(v: number) => v.toFixed(2)}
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
            formatter={(value) => [`${Number(value).toFixed(4)}%`, 'Implied Rate']}
          />
          <ReferenceLine
            y={currentFFR}
            stroke="#6b7280"
            strokeDasharray="6 3"
            label={{ value: `FFR ${currentFFR.toFixed(2)}%`, fill: '#6b7280', fontSize: 10, position: 'right' }}
          />
          <Line
            type="stepAfter"
            dataKey="impliedRate"
            stroke="#f59e0b"
            strokeWidth={2}
            dot={(props) => {
              const { cx, cy, payload } = props as { cx?: number; cy?: number; payload?: ImpliedPathPoint };
              if (!payload?.isMeeting || cx == null || cy == null) return <circle key={cx} cx={0} cy={0} r={0} fill="none" />;
              return <circle key={cx} cx={cx} cy={cy} r={4} fill="#f59e0b" stroke="#111827" strokeWidth={2} />;
            }}
            activeDot={{ r: 5, fill: '#f59e0b' }}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
