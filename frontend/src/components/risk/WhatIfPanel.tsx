import { useCallback, useEffect, useMemo, useState } from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine, CartesianGrid, Legend } from 'recharts';
import { hedgePnl, type WhatIfAxisKey, type WhatIfData } from '../../lib/whatif-types';
import { formatCompact, formatNumber, formatSignedCurrency } from '../../utils/format';
import { pnlColor } from '../../utils/colors';
import AccountTag from '../AccountTag';

/** Horizon line colors: day 0 brightest, later horizons cooler. */
const H_COLORS = ['#e5e7eb', '#60a5fa', '#f59e0b', '#a78bfa'];
const H_LABEL = (h: number) => (h === 0 ? 'Day 0' : `+${h} session${h === 1 ? '' : 's'}`);
const TABLE_MOVES = [-10, -5, 5];
const IV_SOURCE: Record<string, string> = { broker: 'broker', mark: 'from mark', iv30: '30d ATM', delta: 'none (Δ)' };

function useWhatIf() {
  const [data, setData] = useState<WhatIfData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/risk/whatif');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
    const id = setInterval(load, 30_000);
    return () => clearInterval(id);
  }, [load]);
  return { data, loading, error };
}

function Seg<T extends string | number>({ options, value, onChange, label }: {
  options: { id: T; label: string }[]; value: T; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">{label}</span>
      <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
        {options.map((o) => (
          <button
            key={String(o.id)}
            onClick={() => onChange(o.id)}
            className={`px-3 py-1 text-[11px] font-mono transition-colors ${value === o.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function WhatIfPanel() {
  const { data, loading, error } = useWhatIf();
  const [axis, setAxis] = useState<WhatIfAxisKey>('qqq');
  const [ivIdx, setIvIdx] = useState(2);
  const [hedgeText, setHedgeText] = useState<Record<WhatIfAxisKey, string>>({ qqq: '0', gold: '0' });

  const hedge = data?.hedges.find((h) => (axis === 'qqq' ? h.key === 'MNQ' : h.key === 'MGC'));
  const n = Number(hedgeText[axis]);
  const contracts = Number.isFinite(n) ? Math.trunc(n) : 0;

  const chart = useMemo(() => {
    if (!data) return [];
    const a = data.axes[axis];
    const g = a.grid[ivIdx] ?? a.grid[2];
    return a.moves.map((m, i) => {
      const hp = hedgePnl(contracts, hedge, axis, m);
      const row: Record<string, number> = { move: m };
      data.horizons.forEach((_, hi) => { row[`h${hi}`] = g[hi][i] + hp; });
      if (contracts !== 0) row.unhedged = g[0][i];
      return row;
    });
  }, [data, axis, ivIdx, contracts, hedge]);

  if (loading && !data) {
    return <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">Repricing the book…</div>;
  }
  if (error && !data) {
    return <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">{error}</div>;
  }
  if (!data) return null;

  const a = data.axes[axis];
  const g = a.grid[ivIdx] ?? a.grid[2];
  const ivShift = data.ivShifts[ivIdx] ?? 0;
  const hedgeUnit = hedge?.price ? hedge.multiplier * hedge.price : null;

  return (
    <div className="space-y-4">
      {/* Controls */}
      <div className="flex flex-wrap items-center gap-4">
        <Seg label="Axis" value={axis} onChange={setAxis} options={[{ id: 'qqq', label: 'QQQ' }, { id: 'gold', label: 'Gold' }]} />
        <Seg
          label="IV shift"
          value={ivIdx}
          onChange={setIvIdx}
          options={data.ivShifts.map((s, i) => ({ id: i, label: s === 0 ? '0' : `${s > 0 ? '+' : ''}${s}` }))}
        />
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Hedge</span>
          <span className="text-[11px] font-mono text-gray-400">add</span>
          <input
            type="number"
            step={1}
            value={hedgeText[axis]}
            onChange={(e) => setHedgeText((t) => ({ ...t, [axis]: e.target.value }))}
            className="w-16 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-[11px] font-mono text-gray-200 text-right"
            title="Contracts; negative = short"
          />
          <span className="text-[11px] font-mono text-gray-400">{hedge?.key ?? ''}</span>
          {hedgeUnit != null && (
            <span className={`text-[10px] font-mono ${hedge?.stale ? 'text-amber-400/90' : 'text-gray-600'}`}>
              ({formatCompact(hedgeUnit)} notional each @ {formatNumber(hedge!.price!, 2)}
              {hedge?.priceSource === 'close' ? ` · last close ${hedge.priceAsOf ?? ''}` : hedge?.priceSource === 'held' ? ' · held contract' : ''})
            </span>
          )}
        </div>
      </div>

      {(data.staleUnderlyings ?? []).length > 0 && (
        <div className="bg-amber-900/20 border border-amber-800/60 rounded px-3 py-2 text-[11px] font-mono text-amber-300">
          No live quote: options on {(data.staleUnderlyings ?? []).map((u) => `${u.key} (close ${u.asOf ?? '?'})`).join(', ')} are priced off the last close — their curves can be a session behind.
        </div>
      )}

      {/* Summary line */}
      <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono text-gray-500">
        <span>{a.label}: {formatSignedCurrency(a.dollarsPerPct)} per +1% (day 0)</span>
        <span>r {(data.r * 100).toFixed(2)}% ({data.rSource})</span>
        <span>
          Model Δ {formatNumber(data.greeks.model.delta)} sh · Θ {formatSignedCurrency(data.greeks.model.theta)}/day · V {formatSignedCurrency(data.greeks.model.vega)}/pt
          {data.greeks.snapshot && (
            <span className="text-gray-600"> (broker Δ {formatNumber(data.greeks.snapshot.totalDelta)} · Θ {formatSignedCurrency(data.greeks.snapshot.totalTheta)} · V {formatSignedCurrency(data.greeks.snapshot.totalVega)})</span>
          )}
        </span>
        <span>as of {new Date(data.asOf).toLocaleTimeString()}</span>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        {/* Chart */}
        <div className="xl:col-span-2 bg-gray-900/80 border border-gray-800 rounded p-4">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">
            P&L vs {a.label} move · IV {ivShift === 0 ? 'unchanged' : `${ivShift > 0 ? '+' : ''}${ivShift} pts`}
            {contracts !== 0 && ` · with ${contracts > 0 ? '+' : ''}${contracts} ${hedge?.key}`}
          </div>
          <ResponsiveContainer width="100%" height={320}>
            <LineChart data={chart} margin={{ top: 8, right: 16, bottom: 4, left: 0 }}>
              <CartesianGrid stroke="#1f2937" strokeDasharray="3 3" />
              <XAxis
                dataKey="move"
                type="number"
                domain={[-15, 10]}
                ticks={[-15, -10, -5, 0, 5, 10]}
                tickFormatter={(v) => `${v > 0 ? '+' : ''}${v}%`}
                tick={{ fontSize: 11, fill: '#6b7280' }}
                tickLine={false}
                axisLine={{ stroke: '#374151' }}
              />
              <YAxis
                tick={{ fontSize: 11, fill: '#6b7280' }}
                tickLine={false}
                axisLine={false}
                tickFormatter={(v) => formatCompact(Number(v))}
                width={70}
              />
              <ReferenceLine y={0} stroke="#4b5563" />
              <ReferenceLine x={0} stroke="#4b5563" />
              <Tooltip
                contentStyle={{ backgroundColor: '#111827', border: '1px solid #374151', borderRadius: 6, fontFamily: 'monospace', fontSize: 11 }}
                labelStyle={{ color: '#9ca3af' }}
                labelFormatter={(v) => `${a.label} ${Number(v) > 0 ? '+' : ''}${v}%`}
                formatter={(value, name) => [formatSignedCurrency(Number(value ?? 0)), String(name)]}
              />
              <Legend wrapperStyle={{ fontSize: 11, fontFamily: 'monospace' }} />
              {contracts !== 0 && (
                <Line type="monotone" dataKey="unhedged" name="Day 0 unhedged" stroke="#6b7280" strokeDasharray="4 4" strokeWidth={1} dot={false} isAnimationActive={false} />
              )}
              {data.horizons.map((h, hi) => (
                <Line
                  key={h}
                  type="monotone"
                  dataKey={`h${hi}`}
                  name={H_LABEL(h)}
                  stroke={H_COLORS[hi % H_COLORS.length]}
                  strokeWidth={hi === 0 ? 2 : 1.5}
                  dot={false}
                  isAnimationActive={false}
                />
              ))}
            </LineChart>
          </ResponsiveContainer>
        </div>

        {/* Table */}
        <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">P&L at {a.label} moves</div>
          <table className="w-full text-[11px] font-mono">
            <thead>
              <tr className="text-gray-500 border-b border-gray-800">
                <th className="text-left px-2 py-1.5">Horizon</th>
                {TABLE_MOVES.map((m) => <th key={m} className="text-right px-2 py-1.5">{m > 0 ? '+' : ''}{m}%</th>)}
              </tr>
            </thead>
            <tbody>
              {data.horizons.map((h, hi) => (
                <tr key={h} className="border-b border-gray-800/50">
                  <td className="px-2 py-1.5 text-gray-300">{H_LABEL(h)}</td>
                  {TABLE_MOVES.map((m) => {
                    const i = a.moves.indexOf(m);
                    const v = i >= 0 ? g[hi][i] : 0;
                    const hv = v + hedgePnl(contracts, hedge, axis, m);
                    return (
                      <td key={m} className="px-2 py-1.5 text-right">
                        <div className={pnlColor(v)}>{formatSignedCurrency(v)}</div>
                        {contracts !== 0 && <div className={`text-[10px] ${pnlColor(hv)}`}>→ {formatSignedCurrency(hv)}</div>}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {contracts !== 0 && (
                <tr className="text-gray-500">
                  <td className="px-2 py-1.5">{contracts > 0 ? '+' : ''}{contracts} {hedge?.key} leg</td>
                  {TABLE_MOVES.map((m) => {
                    const v = hedgePnl(contracts, hedge, axis, m);
                    return <td key={m} className={`px-2 py-1.5 text-right ${pnlColor(v)}`}>{formatSignedCurrency(v)}</td>;
                  })}
                </tr>
              )}
            </tbody>
          </table>
          <div className="text-[10px] font-mono text-gray-600 mt-3 leading-relaxed">
            Stocks and futures move by beta; options are repriced (Black-76), losing time value to each horizon.
            The hedge is linear. {contracts !== 0 && '→ = with the hedge.'}
          </div>
        </div>
      </div>

      {/* Flags */}
      {data.flagged.length > 0 && (
        <div className="bg-amber-900/10 border border-amber-800/60 rounded p-3">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-amber-400 mb-2">Flagged ({data.flagged.length})</div>
          <ul className="space-y-1 text-[11px] font-mono text-amber-200/90">
            {data.flagged.map((f, i) => (
              <li key={i}><span className="text-gray-300">{f.symbol}</span> <span className="text-gray-500">{f.accountTag}</span> — {f.reason}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Positions */}
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">Positions (day 0, IV unchanged)</div>
        <table className="w-full text-[11px] font-mono">
          <thead>
            <tr className="text-gray-500 border-b border-gray-800">
              <th className="text-left px-2 py-1.5">Symbol</th>
              <th className="text-left px-2 py-1.5">Acct</th>
              <th className="text-right px-2 py-1.5">Qty</th>
              <th className="text-right px-2 py-1.5">β QQQ</th>
              <th className="text-right px-2 py-1.5">β Gold</th>
              <th className="text-right px-2 py-1.5">IV</th>
              <th className="text-right px-2 py-1.5">Model / mark</th>
              <th className="text-right px-2 py-1.5">QQQ −10%</th>
              <th className="text-right px-2 py-1.5">Gold −10%</th>
            </tr>
          </thead>
          <tbody>
            {data.positions.map((p) => (
              <tr key={p.id} className="border-b border-gray-800/50 hover:bg-gray-800/30">
                <td className="px-2 py-1.5 text-gray-200">{p.symbol}</td>
                <td className="px-2 py-1.5"><AccountTag tag={p.accountTag} /></td>
                <td className="px-2 py-1.5 text-right text-gray-300">{formatNumber(p.quantity)}</td>
                <td className={`px-2 py-1.5 text-right ${p.betaAssumed.qqq ? 'text-amber-400' : 'text-gray-300'}`}>{p.beta.qqq.toFixed(2)}</td>
                <td className={`px-2 py-1.5 text-right ${p.betaAssumed.gold ? 'text-amber-400' : 'text-gray-300'}`}>{p.beta.gold.toFixed(2)}</td>
                <td className={`px-2 py-1.5 text-right ${p.ivSource === 'delta' ? 'text-amber-400' : 'text-gray-400'}`}>
                  {p.iv != null ? `${(p.iv * 100).toFixed(1)}%` : '—'}
                  {p.ivSource && <span className="text-gray-600"> {IV_SOURCE[p.ivSource]}</span>}
                </td>
                <td className="px-2 py-1.5 text-right text-gray-500">
                  {p.modelValue != null ? `${p.modelValue.toFixed(2)} / ${p.mark?.toFixed(2)}` : '—'}
                </td>
                <td className={`px-2 py-1.5 text-right ${pnlColor(p.pnlMinus10.qqq)}`}>{formatSignedCurrency(p.pnlMinus10.qqq)}</td>
                <td className={`px-2 py-1.5 text-right ${pnlColor(p.pnlMinus10.gold)}`}>{formatSignedCurrency(p.pnlMinus10.gold)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
