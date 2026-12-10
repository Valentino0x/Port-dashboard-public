import type { StirData } from '../../types';

interface Props {
  data: StirData;
}

function MetricCard({ label, value, suffix = '%', color = 'text-amber-400' }: {
  label: string;
  value: number;
  suffix?: string;
  color?: string;
}) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
      <div className={`text-xl font-mono font-bold ${color}`}>
        {value.toFixed(2)}{suffix}
      </div>
    </div>
  );
}

function SpreadCard({ label, value }: { label: string; value: number }) {
  const color = value > 0 ? 'text-red-400' : value < 0 ? 'text-emerald-400' : 'text-gray-400';
  const sign = value > 0 ? '+' : '';
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
      <div className={`text-xl font-mono font-bold ${color}`}>
        {sign}{value.toFixed(1)}<span className="text-xs ml-0.5">bp</span>
      </div>
    </div>
  );
}

export default function StirMetricCards({ data }: Props) {
  return (
    <div className="grid grid-cols-2 lg:grid-cols-5 gap-2">
      <MetricCard label="Current FFR" value={data.currentFFR} color="text-gray-300" />
      <MetricCard label="Terminal Rate" value={data.terminalRate} />
      <SpreadCard label="Front → Terminal" value={data.spreads.frontToTerminal} />
      <SpreadCard label="Terminal → +6M" value={data.spreads.terminalTo6M} />
      <SpreadCard label="Terminal → +12M" value={data.spreads.terminalTo12M} />
    </div>
  );
}
