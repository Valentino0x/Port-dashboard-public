import { useEffect, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, Cell } from 'recharts';
import type { HoldingPeriodStats } from '../types';
import { fetchHoldingPeriod } from '../hooks/useActionable';
import { formatSignedCurrency, formatCompact, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

/**
 * Intraday vs swing: realized P&L by holding period. This is the single most
 * decision-relevant cut of the closed-trade table — it answers "which of my
 * own behaviors is paying" — so it sits on the Portfolio tab, not buried in
 * History.
 */
export default function HoldingPeriodPanel() {
  const [stats, setStats] = useState<HoldingPeriodStats | null>(null);

  useEffect(() => {
    const load = () => fetchHoldingPeriod().then(setStats).catch(() => {});
    load();
    const t = setInterval(load, 120_000);
    return () => clearInterval(t);
  }, []);

  if (!stats) return null;

  const intraday = stats.buckets.find((b) => b.bucket === 'intraday');
  const held = stats.buckets.filter((b) => b.bucket !== 'intraday');
  const heldPnl = held.reduce((s, b) => s + b.pnl, 0);
  const heldN = held.reduce((s, b) => s + b.n, 0);
  const monthsIntradayNeg = stats.byMonth.filter((m) => m.intradayN > 0 && m.intraday < 0).length;
  const monthsWithIntraday = stats.byMonth.filter((m) => m.intradayN > 0).length;

  const monthData = stats.byMonth.map((m) => ({
    month: m.month.slice(5),
    Intraday: Math.round(m.intraday),
    Overnight: Math.round(m.overnight),
  }));

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex items-baseline justify-between mb-3">
        <div className="text-xs text-gray-500 uppercase tracking-wider">Intraday vs Swing · {stats.year} realized</div>
        <div className="text-[10px] text-gray-600 font-mono">lot-level · by calendar days held</div>
      </div>

      {/* Headline: the two numbers that matter */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
        <div className={`rounded-lg p-3 border ${(intraday?.pnl ?? 0) < 0 ? 'bg-red-950/30 border-red-900/60' : 'bg-gray-900 border-gray-800'}`}>
          <div className="text-xs text-gray-400 mb-1">Intraday (&lt; 1 day)</div>
          <div className={`text-xl font-bold font-mono ${pnlColor(intraday?.pnl ?? 0)}`}>
            {formatSignedCurrency(intraday?.pnl ?? 0)}
          </div>
          <div className="text-xs text-gray-500 mt-1">
            {formatNumber(intraday?.n ?? 0)} lots · {(intraday?.winRate ?? 0).toFixed(0)}% win · {formatSignedCurrency(intraday?.expectancy ?? 0)}/lot
          </div>
          {monthsWithIntraday > 0 && (
            <div className={`text-xs mt-1 ${monthsIntradayNeg >= monthsWithIntraday * 0.75 ? 'text-red-300' : 'text-gray-500'}`}>
              negative in {monthsIntradayNeg} of {monthsWithIntraday} months
            </div>
          )}
        </div>
        <div className={`rounded-lg p-3 border ${heldPnl > 0 ? 'bg-emerald-950/20 border-emerald-900/50' : 'bg-gray-900 border-gray-800'}`}>
          <div className="text-xs text-gray-400 mb-1">Held overnight or longer</div>
          <div className={`text-xl font-bold font-mono ${pnlColor(heldPnl)}`}>{formatSignedCurrency(heldPnl)}</div>
          <div className="text-xs text-gray-500 mt-1">
            {formatNumber(heldN)} lots · {heldN > 0 ? formatSignedCurrency(heldPnl / heldN) : '—'}/lot
          </div>
        </div>
        <div className="rounded-lg p-3 bg-gray-900 border border-gray-800">
          <div className="text-xs text-gray-400 mb-1">Last 20 sessions</div>
          <div className="flex items-baseline gap-3">
            <div>
              <div className={`text-lg font-bold font-mono ${pnlColor(stats.recent.intraday20)}`}>{formatSignedCurrency(stats.recent.intraday20)}</div>
              <div className="text-[10px] text-gray-500">intraday · {stats.recent.intraday20N} lots</div>
            </div>
            <div>
              <div className={`text-lg font-bold font-mono ${pnlColor(stats.recent.overnight20)}`}>{formatSignedCurrency(stats.recent.overnight20)}</div>
              <div className="text-[10px] text-gray-500">overnight+</div>
            </div>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Bucket table */}
        <div className="bg-gray-900/50 rounded-lg overflow-hidden">
          <table className="w-full text-xs font-mono">
            <thead className="text-gray-500 uppercase tracking-wider">
              <tr className="border-b border-gray-800">
                <th className="text-left px-3 py-2 font-normal">Held</th>
                <th className="text-right px-3 py-2 font-normal">Lots</th>
                <th className="text-right px-3 py-2 font-normal">P&L</th>
                <th className="text-right px-3 py-2 font-normal">Win</th>
                <th className="text-right px-3 py-2 font-normal">Avg W / L</th>
                <th className="text-right px-3 py-2 font-normal">Exp/lot</th>
              </tr>
            </thead>
            <tbody>
              {stats.buckets.map((b) => (
                <tr key={b.bucket} className="border-b border-gray-800/60">
                  <td className="px-3 py-1.5 text-gray-300">{b.label}</td>
                  <td className="px-3 py-1.5 text-right text-gray-400">{formatNumber(b.n)}</td>
                  <td className={`px-3 py-1.5 text-right font-semibold ${pnlColor(b.pnl)}`}>{formatSignedCurrency(b.pnl)}</td>
                  <td className="px-3 py-1.5 text-right text-gray-400">{b.n > 0 ? `${b.winRate.toFixed(0)}%` : '—'}</td>
                  <td className="px-3 py-1.5 text-right text-gray-400">
                    <span className="text-emerald-400/80">{formatCompact(b.avgWin)}</span>
                    <span className="text-gray-600"> / </span>
                    <span className="text-red-400/80">{formatCompact(b.avgLoss)}</span>
                  </td>
                  <td className={`px-3 py-1.5 text-right ${pnlColor(b.expectancy)}`}>{b.n > 0 ? formatSignedCurrency(b.expectancy) : '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {/* By account */}
          <div className="px-3 py-2 flex flex-wrap gap-2">
            {stats.byAccount.map((a) => (
              <div key={a.accountTag} className="flex items-center gap-2 bg-gray-900 rounded px-2 py-1">
                <AccountTag tag={a.accountTag} />
                <span className="text-[10px] text-gray-500">intra</span>
                <span className={`text-xs font-mono ${pnlColor(a.intraday.pnl)}`}>{formatCompact(a.intraday.pnl)}</span>
                <span className="text-[10px] text-gray-500">o/n</span>
                <span className={`text-xs font-mono ${pnlColor(a.overnight.pnl)}`}>{formatCompact(a.overnight.pnl)}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Monthly bars */}
        <div className="bg-gray-900/50 rounded-lg p-2">
          <ResponsiveContainer width="100%" height={220}>
            <BarChart data={monthData} barGap={2}>
              <XAxis dataKey="month" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#374151' }} />
              <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} tickFormatter={(v) => formatCompact(v)} width={60} />
              <Tooltip
                contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
                labelStyle={{ color: '#9ca3af' }}
                formatter={(value, name) => [formatSignedCurrency(Number(value ?? 0)), String(name ?? '')]}
              />
              <ReferenceLine y={0} stroke="#4b5563" />
              <Bar dataKey="Intraday" fill="#ef4444" radius={[2, 2, 0, 0]}>
                {monthData.map((d, i) => <Cell key={i} fill={d.Intraday >= 0 ? '#f59e0b' : '#ef4444'} />)}
              </Bar>
              <Bar dataKey="Overnight" fill="#10b981" radius={[2, 2, 0, 0]}>
                {monthData.map((d, i) => <Cell key={i} fill={d.Overnight >= 0 ? '#10b981' : '#991b1b'} />)}
              </Bar>
            </BarChart>
          </ResponsiveContainer>
          <div className="flex gap-4 justify-center text-[10px] text-gray-500 font-mono">
            <span><span className="inline-block w-2 h-2 bg-amber-500 mr-1" />intraday (red when negative)</span>
            <span><span className="inline-block w-2 h-2 bg-emerald-500 mr-1" />overnight+</span>
          </div>
        </div>
      </div>
    </div>
  );
}
