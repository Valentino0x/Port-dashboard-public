import type { ExposureBreakdown } from '../types';
import { formatCompact, formatSignedCurrency } from '../utils/format';

interface Props {
  exposure: ExposureBreakdown;
}

/** Per-asset-class long/short notional bars + a net-positioning summary. */
export default function PositioningView({ exposure }: Props) {
  const { rows, grossLong, grossShort, netLong } = exposure;
  const maxGross = Math.max(1, ...rows.map((r) => r.long + r.short));

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex items-center justify-between mb-4 flex-wrap gap-2">
        <span className="text-xs text-gray-500 uppercase tracking-wider">Positioning · Long / Short Notional</span>
        <div className="flex gap-6 text-sm font-mono">
          <span className="text-gray-500">Net <span className={netLong >= 0 ? 'text-emerald-400' : 'text-red-400'}>{formatSignedCurrency(netLong)}</span></span>
          <span className="text-gray-500">Long <span className="text-emerald-400">{formatCompact(grossLong)}</span></span>
          <span className="text-gray-500">Short <span className="text-red-400">{formatCompact(grossShort)}</span></span>
        </div>
      </div>

      <div className="space-y-2.5">
        {rows.length === 0 && <div className="text-gray-600 text-sm">No positions.</div>}
        {rows.map((r) => {
          const longW = (r.long / maxGross) * 100;
          const shortW = (r.short / maxGross) * 100;
          return (
            <div key={r.key} className="flex items-center gap-3">
              <div className="w-28 text-sm text-gray-300 shrink-0">{r.label}</div>
              <div className="flex-1 flex h-4 bg-gray-900 rounded overflow-hidden">
                <div className="bg-emerald-500/70" style={{ width: `${longW}%` }} title={`Long ${formatCompact(r.long)}`} />
                <div className="bg-red-500/70" style={{ width: `${shortW}%` }} title={`Short ${formatCompact(r.short)}`} />
              </div>
              <div className="w-52 text-right text-xs font-mono text-gray-500 shrink-0">
                <span className="text-emerald-400">{formatCompact(r.long)}</span>
                {' / '}
                <span className="text-red-400">{formatCompact(r.short)}</span>
                {' · net '}
                <span className={r.net >= 0 ? 'text-emerald-400' : 'text-red-400'}>{formatSignedCurrency(r.net)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
