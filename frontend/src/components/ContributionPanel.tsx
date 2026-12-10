import { useEffect, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, Cell } from 'recharts';
import type { ContributionStats, HeatData } from '../types';
import { fetchContribution } from '../hooks/useActionable';
import { formatSignedCurrency, formatCompact } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  heat?: HeatData | null;
}

/**
 * Where the P&L actually comes from. Concentration cuts both ways: the top
 * five names made more than the whole year, and the ten worst lots took
 * back nearly half of it. Live single-name exposure sits beside the
 * realized contribution so "am I sized like the winners or the losers" is
 * answerable at a glance.
 */
export default function ContributionPanel({ heat }: Props) {
  const [data, setData] = useState<ContributionStats | null>(null);

  useEffect(() => {
    const load = () => fetchContribution().then(setData).catch(() => {});
    load();
    const t = setInterval(load, 300_000);
    return () => clearInterval(t);
  }, []);

  if (!data) return null;

  const weekdayData = data.byWeekday.map((w) => ({ name: w.weekday, value: Math.round(w.pnl), lots: w.lots, wr: w.winRate }));
  const exposure = new Map((heat?.singleName ?? []).map((n) => [n.underlying, n]));
  const limit = heat?.limits.maxSingleNamePct ?? 15;

  const NameTable = ({ rows, title }: { rows: ContributionStats['winners']; title: string }) => (
    <div className="bg-gray-900/50 rounded-lg overflow-hidden">
      <div className="px-3 py-2 text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{title}</div>
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className="text-left px-3 py-1 font-normal">Name</th>
            <th className="text-right px-3 py-1 font-normal">P&L</th>
            <th className="text-right px-3 py-1 font-normal">Lots</th>
            <th className="text-right px-3 py-1 font-normal">Win</th>
            <th className="text-right px-3 py-1 font-normal" title="Running share of total realized P&L">Cum %</th>
            <th className="text-right px-3 py-1 font-normal" title="Live exposure as % of NAV">Now</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const live = exposure.get(r.underlying);
            return (
              <tr key={r.underlying} className="border-b border-gray-800/60">
                <td className="px-3 py-1 text-gray-200">{r.underlying}</td>
                <td className={`px-3 py-1 text-right font-semibold ${pnlColor(r.pnl)}`}>{formatSignedCurrency(r.pnl)}</td>
                <td className="px-3 py-1 text-right text-gray-500">{r.lots}</td>
                <td className="px-3 py-1 text-right text-gray-400">{r.winRate.toFixed(0)}%</td>
                <td className="px-3 py-1 text-right text-gray-400">{r.cumulativeShare.toFixed(0)}%</td>
                <td className={`px-3 py-1 text-right ${live ? (live.pct > limit ? 'text-red-400' : 'text-sky-300') : 'text-gray-700'}`}>
                  {live ? `${live.pct.toFixed(1)}%` : '—'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex items-baseline justify-between mb-3">
        <div className="text-xs text-gray-500 uppercase tracking-wider">P&L Contribution · {data.year} realized</div>
        <div className="text-[10px] text-gray-600 font-mono">by underlying · options and futures rolled up to their root</div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">Top 5 names</div>
          <div className={`text-xl font-bold font-mono ${data.top5Share > 100 ? 'text-amber-300' : 'text-gray-100'}`}>{data.top5Share.toFixed(0)}%</div>
          <div className="text-[11px] text-gray-500">of total realized {formatSignedCurrency(data.total)}</div>
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">10 worst lots</div>
          <div className={`text-xl font-bold font-mono ${data.worst10LotsShare > 30 ? 'text-red-300' : 'text-gray-100'}`}>-{data.worst10LotsShare.toFixed(0)}%</div>
          <div className="text-[11px] text-gray-500">of total, given back by ten fills</div>
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">Names traded</div>
          <div className="text-xl font-bold font-mono text-gray-100">{data.namesTraded}</div>
          <div className="text-[11px] text-gray-500">{data.namesProfitable} profitable ({data.namesTraded ? Math.round((data.namesProfitable / data.namesTraded) * 100) : 0}%)</div>
        </div>
        <div className="bg-gray-900 border border-gray-800 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">By account</div>
          <div className="flex flex-wrap gap-1.5 mt-1">
            {data.byAccount.map((a) => (
              <span key={a.accountTag} className="flex items-center gap-1">
                <AccountTag tag={a.accountTag} />
                <span className={`text-xs font-mono ${pnlColor(a.pnl)}`}>{formatCompact(a.pnl)}</span>
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <NameTable rows={data.winners} title="Made the year" />
        <NameTable rows={data.losers} title="Cost the year" />
        <div className="bg-gray-900/50 rounded-lg p-2">
          <div className="px-1 py-1 text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">By entry weekday</div>
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={weekdayData}>
              <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#374151' }} />
              <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} tickFormatter={(v) => formatCompact(v)} width={60} />
              <Tooltip
                contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
                formatter={(v, _n, item) => {
                  const p = item?.payload as { lots: number; wr: number } | undefined;
                  return [`${formatSignedCurrency(Number(v ?? 0))} · ${p?.lots ?? 0} lots · ${(p?.wr ?? 0).toFixed(0)}% win`, 'P&L'];
                }}
              />
              <ReferenceLine y={0} stroke="#4b5563" />
              <Bar dataKey="value" radius={[2, 2, 0, 0]}>
                {weekdayData.map((d, i) => <Cell key={i} fill={d.value >= 0 ? '#10b981' : '#ef4444'} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          <div className="px-1 text-[10px] text-gray-600 font-mono">
            {(() => {
              const worst = [...data.byWeekday].sort((a, b) => a.pnl - b.pnl)[0];
              const best = [...data.byWeekday].sort((a, b) => b.pnl - a.pnl)[0];
              return worst && best ? `best ${best.weekday} ${formatSignedCurrency(best.pnl)} · worst ${worst.weekday} ${formatSignedCurrency(worst.pnl)}` : '';
            })()}
          </div>
        </div>
      </div>
    </div>
  );
}
