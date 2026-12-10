import { Fragment } from 'react';
import type { FactorRow } from '../../types';
import { fmtSigma } from './FactorRegimeCard';

interface Props {
  factors: FactorRow[];
  asOf: string | null;
}

/** Bars span ±Z_CAP; anything beyond pins to the edge. */
const Z_CAP = 3;

function ZBar({ z }: { z: number }) {
  const half = (Math.min(Math.abs(z), Z_CAP) / Z_CAP) * 50;
  return (
    <div className="relative h-2 bg-gray-800/60 rounded-sm">
      <div className="absolute inset-y-0 left-1/2 w-px bg-gray-600" />
      <div
        className={`absolute inset-y-0 ${z >= 0 ? 'bg-emerald-500/60 rounded-r-sm' : 'bg-red-500/60 rounded-l-sm'}`}
        style={z >= 0 ? { left: '50%', width: `${half}%` } : { right: '50%', width: `${half}%` }}
      />
    </div>
  );
}

function note(f: FactorRow, asOf: string | null): string {
  if (f.missing.length === f.tickers.length) return 'no bars yet';
  if (f.z20 === null) return `${f.obs}/252 obs`;
  if (asOf && f.asOf && f.asOf < asOf) return `stale · ${f.asOf}`;
  if (f.missing.length) return `no bars: ${f.missing.join(', ')}`;
  return '';
}

/** Rows grouped under their category, categories in first-seen order. */
function byCategory(factors: FactorRow[]): [string, FactorRow[]][] {
  const groups = new Map<string, FactorRow[]>();
  for (const f of factors) groups.set(f.category, [...(groups.get(f.category) ?? []), f]);
  return [...groups];
}

export default function FactorTable({ factors, asOf }: Props) {
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
        Factor Monitor · z20 = 20-day basket return vs its 1-year distribution
      </div>
      <table className="w-full text-[11px] font-mono">
        <thead>
          <tr className="text-gray-500 border-b border-gray-800">
            <th className="text-left px-2 py-1.5">Basket</th>
            <th className="text-left px-2 py-1.5">Tickers</th>
            <th className="text-right px-2 py-1.5">20D</th>
            <th className="text-right px-2 py-1.5">z20</th>
            <th className="px-2 py-1.5 w-40 min-w-[120px]">−3σ · 0 · +3σ</th>
            <th className="text-left px-2 py-1.5"></th>
          </tr>
        </thead>
        <tbody>
          {byCategory(factors).map(([category, rows]) => (
            <Fragment key={category}>
              <tr>
                <td colSpan={6} className="px-2 pt-3 pb-1 text-[10px] uppercase tracking-[0.2em] text-gray-500 border-b border-gray-800">
                  {category}
                </td>
              </tr>
              {rows.map((f) => (
                <tr key={f.name} className="border-b border-gray-800/50 hover:bg-gray-800/30">
                  <td className="px-2 py-1 text-gray-200 whitespace-nowrap">{f.name}</td>
                  <td className="px-2 py-1 text-gray-500 max-w-[260px] truncate" title={f.tickers.join(', ')}>
                    {f.tickers.join(' ')}
                  </td>
                  <td className="px-2 py-1 text-right text-gray-300">
                    {f.r20 === null ? '—' : `${f.r20 >= 0 ? '+' : ''}${(f.r20 * 100).toFixed(1)}%`}
                  </td>
                  <td className="px-2 py-1 text-right text-gray-200">{f.z20 === null ? '—' : fmtSigma(f.z20)}</td>
                  <td className="px-2 py-1" title={f.z20 === null ? undefined : `${f.name}: ${fmtSigma(f.z20)} over ${f.obs} sessions`}>
                    {f.z20 !== null && <ZBar z={f.z20} />}
                  </td>
                  <td className="px-2 py-1 text-amber-500/80 whitespace-nowrap">{note(f, asOf)}</td>
                </tr>
              ))}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
