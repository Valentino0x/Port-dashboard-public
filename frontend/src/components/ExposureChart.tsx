import { PieChart, Pie, Cell, Tooltip, ResponsiveContainer } from 'recharts';
import type { PieLabelRenderProps } from 'recharts';
import type { AllocationBreakdown } from '../types';
import { CHART_COLORS } from '../utils/colors';
import { formatCurrency, formatCompact } from '../utils/format';

interface Props {
  allocation: AllocationBreakdown;
}

const SEGMENTS = [
  { key: 'equities' as const, label: 'Equities', color: CHART_COLORS.equities },
  { key: 'options' as const, label: 'Options', color: CHART_COLORS.options },
  { key: 'futures' as const, label: 'Futures', color: CHART_COLORS.futures },
  { key: 'crypto' as const, label: 'Crypto', color: CHART_COLORS.crypto },
  { key: 'cash' as const, label: 'Cash', color: CHART_COLORS.cash },
];

interface SliceData {
  name: string;
  value: number;
  // Not `percent`: Recharts spreads each datum over the label props, so a
  // `percent` field (already ×100) would replace its 0–1 share (→ "5694.2%").
  pct: number;
  color: string;
}

const RADIAN = Math.PI / 180;

function renderLabel(props: PieLabelRenderProps) {
  const cx = Number(props.cx ?? 0);
  const cy = Number(props.cy ?? 0);
  const midAngle = props.midAngle ?? 0;
  const innerRadius = Number(props.innerRadius ?? 0);
  const outerRadius = Number(props.outerRadius ?? 0);
  // Share of the allocation total — the figure the cards and tooltip show —
  // rather than Recharts' share of the slices' sum, which can differ.
  const pct = Number((props as PieLabelRenderProps & Partial<SliceData>).pct ?? 0);

  if (pct < 3) return null;
  const radius = innerRadius + (outerRadius - innerRadius) * 0.5;
  const x = cx + radius * Math.cos(-midAngle * RADIAN);
  const y = cy + radius * Math.sin(-midAngle * RADIAN);
  return (
    <text x={x} y={y} fill="#e5e7eb" fontSize={12} fontWeight={600} textAnchor="middle" dominantBaseline="central">
      {pct.toFixed(1)}%
    </text>
  );
}

function CustomTooltip({ active, payload }: { active?: boolean; payload?: { payload: SliceData }[] }) {
  if (!active || !payload?.length) return null;
  const d = payload[0].payload;
  return (
    <div className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm shadow-lg">
      <div className="flex items-center gap-2 mb-1">
        <span className="inline-block w-2.5 h-2.5 rounded-full" style={{ backgroundColor: d.color }} />
        <span className="text-gray-200 font-medium">{d.name}</span>
      </div>
      <div className="text-gray-400">
        {formatCurrency(d.value)} · {d.pct.toFixed(1)}%
      </div>
    </div>
  );
}

export default function ExposureChart({ allocation }: Props) {
  const data: SliceData[] = SEGMENTS.map((s) => ({
    name: s.label,
    value: allocation[s.key].value,
    pct: allocation[s.key].percent,
    color: s.color,
  }));

  const total = allocation.total.value;

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Portfolio Exposure</div>
      <div className="flex items-center justify-center">
        <div className="relative" style={{ width: 260, height: 260 }}>
          <ResponsiveContainer width="100%" height="100%">
            <PieChart>
              <Pie
                data={data}
                dataKey="value"
                cx="50%"
                cy="50%"
                innerRadius={70}
                outerRadius={115}
                paddingAngle={2}
                label={renderLabel}
                labelLine={false}
                strokeWidth={0}
                // Snapshots arrive every ~2s and each one restarts the 1.5s
                // animation, during which Recharts hides labels.
                isAnimationActive={false}
              >
                {data.map((d) => (
                  <Cell key={d.name} fill={d.color} />
                ))}
              </Pie>
              <Tooltip content={<CustomTooltip />} />
            </PieChart>
          </ResponsiveContainer>
          {/* Center label */}
          <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
            <span className="text-gray-500 text-[10px] uppercase tracking-wider">Total</span>
            <span className="text-gray-100 text-lg font-semibold">{formatCompact(total)}</span>
          </div>
        </div>
        {/* Legend */}
        <div className="ml-6 space-y-2">
          {data.map((d) => (
            <div key={d.name} className="flex items-center gap-2 text-sm">
              <span className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: d.color }} />
              <span className="text-gray-400 w-16">{d.name}</span>
              <span className="text-gray-200 font-medium">{formatCompact(d.value)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
