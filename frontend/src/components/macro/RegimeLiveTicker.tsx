import type { RegimeData } from '../../types';

interface Props {
  data: RegimeData;
}

function QuoteBadge({ label, price, change, changePct }: {
  label: string;
  price: number;
  change: number;
  changePct: number;
}) {
  const color = change >= 0 ? 'text-emerald-400' : 'text-red-400';
  const sign = change >= 0 ? '+' : '';
  return (
    <div className="flex items-center gap-2 bg-gray-900/80 border border-gray-800 rounded px-3 py-2">
      <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{label}</span>
      <span className="text-sm font-mono font-bold text-gray-200">{price.toFixed(2)}</span>
      <span className={`text-[11px] font-mono ${color}`}>
        {sign}{change.toFixed(2)} ({sign}{changePct.toFixed(2)}%)
      </span>
    </div>
  );
}

export default function RegimeLiveTicker({ data }: Props) {
  const linkageColor = data.linkage > 0.5 ? 'text-red-400' : data.linkage > 0.3 ? 'text-amber-400' : 'text-emerald-400';

  return (
    <div className="flex flex-wrap items-center gap-2">
      <QuoteBadge label="SPX" {...data.liveQuotes.spx} />
      <QuoteBadge label="10Y" {...data.liveQuotes.tnx} />
      <QuoteBadge label="DXY" {...data.liveQuotes.dxy} />
      <div className="flex items-center gap-2 bg-gray-900/80 border border-gray-800 rounded px-3 py-2">
        <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Regime</span>
        <span className="text-sm font-mono font-bold text-amber-400">{data.currentRegime}</span>
      </div>
      <div className="flex items-center gap-2 bg-gray-900/80 border border-gray-800 rounded px-3 py-2">
        <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Linkage</span>
        <span className={`text-sm font-mono font-bold ${linkageColor}`}>{data.linkage.toFixed(2)}</span>
      </div>
    </div>
  );
}
