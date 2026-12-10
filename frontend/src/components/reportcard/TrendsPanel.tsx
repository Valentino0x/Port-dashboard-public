import { useEffect, useState } from 'react';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, Cell } from 'recharts';
import type { RcTrends, RcTrendBucket } from '../../types';
import { fetchTrends } from './api';
import { formatSignedCurrency, formatCompact } from '../../utils/format';
import { pnlColor } from '../../utils/colors';

/**
 * Does the journal predict the P&L? Every entry is joined to the day's NAV
 * P&L (marks + realized) and realized-from-trades, then sliced by discipline
 * score, habit tag, setup grade, edge and regime. Small-n buckets are shown
 * but flagged; the point is to find the habit that costs money.
 */
function BucketTable({ title, rows, minN = 1 }: { title: string; rows: RcTrendBucket[]; minN?: number }) {
  if (rows.length === 0) return null;
  return (
    <div>
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">{title}</div>
      <table className="w-full text-xs font-mono">
        <thead className="text-gray-500 uppercase">
          <tr className="border-b border-gray-800">
            <th className="text-left px-2 py-1 font-normal">Bucket</th>
            <th className="text-right px-2 py-1 font-normal">Days</th>
            <th className="text-right px-2 py-1 font-normal">Avg NAV P&L</th>
            <th className="text-right px-2 py-1 font-normal">Avg realized</th>
            <th className="text-right px-2 py-1 font-normal">Win days</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} className={`border-b border-gray-800/60 ${r.n < minN ? 'text-gray-600' : 'text-gray-300'}`}>
              <td className="px-2 py-1">{r.key}{r.n < 3 && <span className="text-gray-600 ml-1">(small n)</span>}</td>
              <td className="px-2 py-1 text-right">{r.n}</td>
              <td className={`px-2 py-1 text-right ${r.avgNav != null ? pnlColor(r.avgNav) : 'text-gray-600'}`}>{r.avgNav != null ? formatSignedCurrency(r.avgNav) : '—'}</td>
              <td className={`px-2 py-1 text-right ${pnlColor(r.avgRealized)}`}>{formatSignedCurrency(r.avgRealized)}</td>
              <td className="px-2 py-1 text-right text-gray-400">{r.n > 0 ? `${Math.round((r.winDays / r.n) * 100)}%` : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function TrendsPanel() {
  const [data, setData] = useState<RcTrends | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchTrends().then((d) => setData(d)).catch((e) => setError(String(e)));
  }, []);

  if (error) return <div className="text-sm text-red-400">{error}</div>;
  if (!data) return <div className="text-sm text-gray-500">Loading…</div>;
  if (data.points.length === 0) {
    return <div className="text-sm text-gray-500">No journal entries yet. Fill in a few days and the patterns will show up here.</div>;
  }

  const discData = data.byDiscipline.map((b) => ({ name: b.key, value: Math.round(b.avgNav ?? 0), n: b.n }));
  const corr = data.correlation;

  return (
    <div className="space-y-6">
      {/* Headline */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="bg-gray-900/60 border border-gray-800 rounded p-3">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Discipline ↔ NAV P&L</div>
          <div className={`text-2xl font-mono font-bold ${corr.disciplineVsNav == null ? 'text-gray-600' : corr.disciplineVsNav > 0.2 ? 'text-emerald-400' : corr.disciplineVsNav < -0.2 ? 'text-red-400' : 'text-gray-200'}`}>
            {corr.disciplineVsNav == null ? '—' : `r = ${corr.disciplineVsNav.toFixed(2)}`}
          </div>
          <div className="text-[11px] text-gray-500">{corr.n} journaled days with a snapshot{corr.n < 10 ? ' · need ~10+ to trust' : ''}</div>
        </div>
        <div className="bg-gray-900/60 border border-gray-800 rounded p-3">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Discipline ↔ realized</div>
          <div className={`text-2xl font-mono font-bold ${corr.disciplineVsRealized == null ? 'text-gray-600' : 'text-gray-200'}`}>
            {corr.disciplineVsRealized == null ? '—' : `r = ${corr.disciplineVsRealized.toFixed(2)}`}
          </div>
          <div className="text-[11px] text-gray-500">closed-trade P&L on the journaled day</div>
        </div>
        <div className="bg-gray-900/60 border border-gray-800 rounded p-3">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Journal coverage</div>
          <div className="text-2xl font-mono font-bold text-gray-200">
            {data.journalCoverage.journaled}<span className="text-gray-500 text-base"> / {data.journalCoverage.tradingDays} trading days</span>
          </div>
          {data.journalCoverage.missingDates.length > 0 && (
            <div className="text-[11px] text-amber-400/80 truncate" title={data.journalCoverage.missingDates.join(', ')}>
              missing: {data.journalCoverage.missingDates.slice(-5).join(', ')}{data.journalCoverage.missingDates.length > 5 ? '…' : ''}
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Discipline bucket chart */}
        <div>
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Avg NAV day P&L by discipline score</div>
          <div className="bg-gray-900/50 rounded p-2">
            <ResponsiveContainer width="100%" height={180}>
              <BarChart data={discData}>
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={{ stroke: '#374151' }} />
                <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} tickFormatter={(v) => formatCompact(v)} width={60} />
                <Tooltip
                  contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
                  formatter={(v, _n, item) => [`${formatSignedCurrency(Number(v ?? 0))} · ${(item?.payload as { n: number })?.n ?? 0} days`, 'avg']}
                />
                <ReferenceLine y={0} stroke="#4b5563" />
                <Bar dataKey="value" radius={[2, 2, 0, 0]}>
                  {discData.map((d, i) => <Cell key={i} fill={d.value >= 0 ? '#10b981' : '#ef4444'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          {/* Per-dimension high vs low */}
          <table className="w-full text-xs font-mono mt-3">
            <thead className="text-gray-500 uppercase">
              <tr className="border-b border-gray-800">
                <th className="text-left px-2 py-1 font-normal">Dimension</th>
                <th className="text-right px-2 py-1 font-normal">Scored ≥4</th>
                <th className="text-right px-2 py-1 font-normal">Scored ≤2</th>
                <th className="text-right px-2 py-1 font-normal">Gap</th>
              </tr>
            </thead>
            <tbody>
              {data.byDimension.map((d) => {
                const gap = d.high.avgNav != null && d.low.avgNav != null ? d.high.avgNav - d.low.avgNav : null;
                return (
                  <tr key={d.dimension} className="border-b border-gray-800/60 text-gray-300">
                    <td className="px-2 py-1 capitalize">{d.dimension}</td>
                    <td className={`px-2 py-1 text-right ${d.high.avgNav != null ? pnlColor(d.high.avgNav) : 'text-gray-600'}`}>
                      {d.high.avgNav != null ? formatSignedCurrency(d.high.avgNav) : '—'} <span className="text-gray-600">({d.high.n})</span>
                    </td>
                    <td className={`px-2 py-1 text-right ${d.low.avgNav != null ? pnlColor(d.low.avgNav) : 'text-gray-600'}`}>
                      {d.low.avgNav != null ? formatSignedCurrency(d.low.avgNav) : '—'} <span className="text-gray-600">({d.low.n})</span>
                    </td>
                    <td className={`px-2 py-1 text-right ${gap != null ? pnlColor(gap) : 'text-gray-600'}`}>{gap != null ? formatSignedCurrency(gap) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="space-y-5">
          <BucketTable title="By habit tag" rows={data.byTag} minN={3} />
          <BucketTable title="By setup grade" rows={data.byGrade} />
          <BucketTable title="In edge?" rows={data.byEdge} />
          <BucketTable title="By regime" rows={data.byRegime} />
        </div>
      </div>

      {/* Entry series */}
      <div>
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Entries</div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs font-mono">
            <thead className="text-gray-500 uppercase">
              <tr className="border-b border-gray-800">
                <th className="text-left px-2 py-1 font-normal">Date</th>
                <th className="text-right px-2 py-1 font-normal">Disc.</th>
                <th className="text-left px-2 py-1 font-normal">Grade</th>
                <th className="text-right px-2 py-1 font-normal">NAV P&L</th>
                <th className="text-right px-2 py-1 font-normal">Realized</th>
                <th className="text-right px-2 py-1 font-normal">Intraday</th>
                <th className="text-right px-2 py-1 font-normal">Next day</th>
                <th className="text-left px-2 py-1 font-normal">Tags</th>
              </tr>
            </thead>
            <tbody>
              {data.points.map((p) => (
                <tr key={p.date} className="border-b border-gray-800/60 text-gray-300">
                  <td className="px-2 py-1">{p.date}</td>
                  <td className={`px-2 py-1 text-right ${p.disciplineAvg == null ? 'text-gray-600' : p.disciplineAvg >= 4 ? 'text-emerald-400' : p.disciplineAvg < 3 ? 'text-red-400' : ''}`}>
                    {p.disciplineAvg != null ? p.disciplineAvg.toFixed(1) : '—'}
                  </td>
                  <td className="px-2 py-1">{p.setupGrade ?? '—'}</td>
                  <td className={`px-2 py-1 text-right ${p.navDayPnl != null ? pnlColor(p.navDayPnl) : 'text-gray-600'}`}>{p.navDayPnl != null ? formatSignedCurrency(p.navDayPnl) : '—'}</td>
                  <td className={`px-2 py-1 text-right ${pnlColor(p.realized)}`}>{formatSignedCurrency(p.realized)} <span className="text-gray-600">({p.lots})</span></td>
                  <td className={`px-2 py-1 text-right ${pnlColor(p.intradayPnl)}`}>{p.intradayPnl !== 0 ? formatSignedCurrency(p.intradayPnl) : '—'}</td>
                  <td className={`px-2 py-1 text-right ${p.nextNavDayPnl != null ? pnlColor(p.nextNavDayPnl) : 'text-gray-600'}`}>{p.nextNavDayPnl != null ? formatSignedCurrency(p.nextNavDayPnl) : '—'}</td>
                  <td className="px-2 py-1">
                    {p.tags.map((t) => (
                      <span key={t.id} className={`inline-block mr-1 mb-0.5 px-1.5 rounded text-[10px] ${t.kind === 'good' ? 'bg-emerald-900/50 text-emerald-300' : 'bg-red-900/50 text-red-300'}`}>{t.name}</span>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
