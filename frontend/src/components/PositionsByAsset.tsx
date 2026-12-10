import { Fragment, useState } from 'react';
import type { AllocationBreakdown, UnifiedPosition, HeatData, PositionHeat } from '../types';
import { formatCurrency, formatSignedCurrency, formatNumber, formatPercent } from '../utils/format';
import { pnlColor } from '../utils/colors';
import { savePlan } from '../hooks/useActionable';
import { useLinkedSymbol } from '../lib/groups';
import AccountTag from './AccountTag';

interface Props {
  allocation: AllocationBreakdown;
  positions: UnifiedPosition[];
  heat?: HeatData | null;
  onPlanSaved?: () => void;
}

type SortKey = 'symbol' | 'assetType' | 'quantity' | 'averageCost' | 'currentPrice' | 'marketValue' | 'dayPnL' | 'openPnL' | 'openPnLPercent' | 'accountTag' | 'portfolioPercent' | 'risk' | 'rNow' | 'daysHeld';
type FilterKey = 'all' | 'equity' | 'option' | 'future' | 'crypto' | 'unstopped';

const assetLabel: Record<string, string> = { equity: 'Equity', option: 'Option', future: 'Future', crypto: 'Crypto' };

/** Dust filter: positions worth less than this are hidden by default. */
const MIN_MARKET_VALUE = 500;

function rootOf(pos: UnifiedPosition): string {
  if (pos.underlyingSymbol) return pos.underlyingSymbol;
  if (pos.assetType === 'option') return pos.symbol.trim().split(/\s+/)[0];
  if (pos.assetType === 'future') return pos.symbol.replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '');
  return pos.symbol;
}

/**
 * Inline stop editor. Broker resting stops are shown read-only (the broker
 * is the source of truth); everything else is a "plan" stop the trader types
 * here, persisted server-side and used for risk-if-stopped and R.
 */
function StopCell({ h, pos, onSaved }: { h: PositionHeat | undefined; pos: UnifiedPosition; onSaved?: () => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const v = draft.trim();
      const num = v === '' ? null : Number(v);
      if (num !== null && !Number.isFinite(num)) {
        setErr('invalid');
        return;
      }
      await savePlan({ accountId: pos.accountId, symbol: pos.symbol, stopPrice: num });
      setEditing(false);
      onSaved?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'save failed');
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <span className="flex flex-col gap-0.5">
        <span className="flex items-center gap-1">
          <input
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') { setEditing(false); setErr(null); } }}
            placeholder="none"
            className="w-20 bg-gray-800 border border-gray-600 rounded px-1 py-0.5 text-xs font-mono text-gray-100"
          />
          <button onClick={() => void save()} disabled={busy} className="text-xs text-emerald-400">✓</button>
          <button onClick={() => { setEditing(false); setErr(null); }} className="text-xs text-gray-500">✕</button>
        </span>
        {err && <span className="text-[10px] text-red-400">{err}</span>}
      </span>
    );
  }

  const isBroker = h?.stopSource === 'broker';
  const label = h?.stop != null
    ? formatCurrency(h.stop, 2)
    : h?.stopSource === 'premium' ? 'prem.'
      : h?.stopSource === 'spread' ? 'spread'
        : h?.stopSource === 'covered' ? 'covered' : '—';
  const cls = h?.stop == null
    ? (h?.breaches.includes('no-stop') ? 'text-amber-400' : 'text-gray-600')
    : isBroker ? 'text-sky-300' : 'text-gray-200';

  const distPct = h?.stop != null && pos.currentPrice > 0
    ? ((h.stop - pos.currentPrice) / pos.currentPrice) * 100
    : null;

  return (
    <button
      className={`font-mono ${cls} hover:underline decoration-dotted text-left leading-tight`}
      title={isBroker
        ? `Broker resting stop${h?.stopCoveredQty != null ? ` covering ${h.stopCoveredQty}` : ''} — click to set a plan stop as fallback`
        : h?.stopSource === 'plan' ? 'Plan stop (click to edit)'
          : h?.stopSource === 'spread' ? 'One leg of a vertical: risk is what the spread can still lose (on the leg that carries it)'
            : h?.stopSource === 'covered' ? 'Call covered by shares in the same account'
              : 'No stop — click to set one'}
      onClick={() => { setDraft(h?.plan?.stopPrice != null ? String(h.plan.stopPrice) : ''); setErr(null); setEditing(true); }}
    >
      <div>{label}{isBroker && <span className="ml-1 text-[9px] text-sky-500 align-super">B</span>}</div>
      {distPct !== null && (
        <div className="text-[10px] text-gray-500">{distPct >= 0 ? '+' : ''}{distPct.toFixed(1)}%</div>
      )}
    </button>
  );
}

export default function PositionsByAsset({ allocation, positions, heat, onPlanSaved }: Props) {
  const [sortKey, setSortKey] = useState<SortKey>('openPnL');
  const [sortAsc, setSortAsc] = useState(false);
  const [showSmall, setShowSmall] = useState(false);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [groupByUnderlying, setGroupByUnderlying] = useState(false);
  const link = useLinkedSymbol();

  const totalValue = allocation.total.value || 1;
  const getPortfolioPercent = (pos: UnifiedPosition) =>
    (Math.abs(pos.notionalValue ?? pos.marketValue) / totalValue) * 100;
  const heatById = new Map<string, PositionHeat>((heat?.positions ?? []).map((h) => [h.id, h]));
  const limits = heat?.limits;

  const smallCount = positions.filter((p) => Math.abs(p.marketValue) < MIN_MARKET_VALUE).length;
  const baseVisible = showSmall
    ? positions
    : positions.filter((p) => Math.abs(p.marketValue) >= MIN_MARKET_VALUE);

  const visible = baseVisible.filter((p) => {
    if (filter === 'all') return true;
    if (filter === 'unstopped') return Boolean(heatById.get(p.id)?.breaches.includes('no-stop'));
    return p.assetType === filter;
  });

  const sortValue = (p: UnifiedPosition): number | string => {
    const h = heatById.get(p.id);
    switch (sortKey) {
      case 'portfolioPercent': return getPortfolioPercent(p);
      case 'risk': return h?.riskIfStopped ?? -Infinity;
      case 'rNow': return h?.rNow ?? -Infinity;
      case 'daysHeld': return h?.daysHeld ?? -1;
      default: return p[sortKey] as number | string;
    }
  };

  const sorted = [...visible].sort((a, b) => {
    const aVal = sortValue(a);
    const bVal = sortValue(b);
    const cmp = typeof aVal === 'string' ? aVal.localeCompare(bVal as string) : (aVal as number) - (bVal as number);
    return sortAsc ? cmp : -cmp;
  });

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc(!sortAsc);
    else { setSortKey(key); setSortAsc(key === 'symbol' || key === 'assetType' || key === 'accountTag'); }
  };

  const header = (label: string, key: SortKey, title?: string) => (
    <th
      className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase cursor-pointer hover:text-gray-200 select-none whitespace-nowrap"
      onClick={() => handleSort(key)}
      title={title}
    >
      {label} {sortKey === key ? (sortAsc ? '▲' : '▼') : ''}
    </th>
  );

  const summary = [
    { label: 'Equities', count: allocation.equities.positionCount, value: allocation.equities.value },
    { label: 'Options', count: allocation.options.positionCount, value: allocation.options.value },
    { label: 'Futures', count: allocation.futures.positionCount, value: allocation.futures.value },
    { label: 'Crypto', count: allocation.crypto.positionCount, value: allocation.crypto.value },
  ];

  const unstopped = heat?.totals.unstoppedCount ?? 0;

  const filterButtons: { id: FilterKey; label: string; warn?: boolean }[] = [
    { id: 'all', label: `All (${baseVisible.length})` },
    { id: 'equity', label: `Equities (${baseVisible.filter((p) => p.assetType === 'equity').length})` },
    { id: 'option', label: `Options (${baseVisible.filter((p) => p.assetType === 'option').length})` },
    { id: 'future', label: `Futures (${baseVisible.filter((p) => p.assetType === 'future').length})` },
    { id: 'crypto', label: `Crypto (${baseVisible.filter((p) => p.assetType === 'crypto').length})` },
    { id: 'unstopped', label: `Unstopped (${unstopped})`, warn: unstopped > 0 },
  ];

  const renderPositionRow = (pos: UnifiedPosition, indented = false) => {
    const pct = getPortfolioPercent(pos);
    const isHigh = pct > (limits?.maxSingleNamePct ?? 10);
    const h = heatById.get(pos.id);
    const noStop = h?.breaches.includes('no-stop');
    const riskBreach = h?.breaches.includes('position-risk');
    const isFreeRoll = h?.riskIfStopped != null && h.riskIfStopped <= 0 && h.stop != null;
    const isPyramidReady = h?.rNow != null && h.rNow >= 1.0;
    const rowAccent = riskBreach ? 'border-l-2 border-red-500' : noStop ? 'border-l-2 border-amber-500/70' : 'border-l-2 border-transparent';
    const linkSym = rootOf(pos);

    return (
      <tr key={pos.id} className={`hover:bg-gray-800/30 ${rowAccent}`}>
        <td className={`px-3 py-2 font-medium ${indented ? 'pl-7 text-gray-300' : ''}`}>
          <div className="flex items-center gap-1.5 flex-wrap">
            {indented && <span className="text-gray-600">↳</span>}
            <button
              type="button"
              onClick={() => link.publish(linkSym, 'positions')}
              className="hover:text-sky-300 text-left"
              title={`Open ${linkSym} in linked panels`}
            >
              {pos.symbol}
            </button>
            {pos.chain && (
              <span className="px-1.5 py-0.5 rounded bg-gray-800 text-[10px] font-mono text-gray-400 uppercase">{pos.chain}</span>
            )}
            {pos.assetType === 'option' && pos.daysToExpiration != null && (
              <span className={`px-1 py-0.5 rounded text-[10px] font-mono ${pos.daysToExpiration <= 7 ? 'bg-red-950/70 text-red-300' : 'bg-gray-800 text-gray-400'}`}>
                {pos.daysToExpiration}d{pos.greeks ? ` · ${pos.greeks.delta.toFixed(2)}Δ` : ''}
              </span>
            )}
            {isFreeRoll && (
              <span className="px-1 py-0.5 rounded bg-emerald-950/70 border border-emerald-700/60 text-[10px] font-mono text-emerald-300" title="Stop is at or past breakeven (free roll)">
                BE
              </span>
            )}
            {isPyramidReady && (
              <span className="px-1 py-0.5 rounded bg-sky-950/70 border border-sky-700/60 text-[10px] font-mono text-sky-300" title="Up ≥ +1R — right-tail winner / pyramid candidate">
                1R+
              </span>
            )}
          </div>
        </td>
        <td className="px-3 py-2 text-gray-400">{assetLabel[pos.assetType] ?? pos.assetType}</td>
        <td className="px-3 py-2 font-mono">{formatNumber(pos.quantity)}</td>
        <td className="px-3 py-2 font-mono text-gray-400">
          {pos.costBasisAvailable === false ? '—' : formatCurrency(pos.averageCost, 2)}
        </td>
        <td className="px-3 py-2 font-mono">{formatCurrency(pos.currentPrice, 2)}</td>
        <td className="px-3 py-2 font-mono">{formatCurrency(pos.marketValue)}</td>
        <td className={`px-3 py-2 font-mono ${pnlColor(pos.dayPnL)}`}>
          {formatSignedCurrency(pos.dayPnL)}
        </td>
        <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnL)}`}>
          {pos.costBasisAvailable === false ? '—' : formatSignedCurrency(pos.openPnL)}
        </td>
        <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnLPercent)}`}>
          {pos.costBasisAvailable === false ? '—' : formatPercent(pos.openPnLPercent)}
        </td>
        <td className="px-3 py-2 text-xs">
          {pos.assetType === 'crypto' ? <span className="text-gray-700">—</span> : <StopCell h={h} pos={pos} onSaved={onPlanSaved} />}
        </td>
        <td className={`px-3 py-2 font-mono text-xs ${riskBreach ? 'text-red-400 font-bold' : h?.riskIfStopped != null && h.riskIfStopped < 0 ? 'text-emerald-400' : 'text-gray-300'}`}>
          {h?.riskIfStopped != null ? (
            <>
              {h.riskIfStopped < 0 ? `+${formatCurrency(-h.riskIfStopped)}` : formatCurrency(h.riskIfStopped)}
              <span className="text-gray-500 ml-1">{h.riskPct != null ? `${h.riskPct.toFixed(2)}%` : ''}</span>
            </>
          ) : <span className="text-gray-700">—</span>}
        </td>
        <td className={`px-3 py-2 font-mono text-xs ${h?.rNow != null ? pnlColor(h.rNow) : 'text-gray-700'}`}>
          {h?.rNow != null ? `${h.rNow >= 0 ? '+' : ''}${h.rNow.toFixed(2)}R` : '—'}
        </td>
        <td className="px-3 py-2 font-mono text-xs text-gray-400">
          {h?.daysHeld != null ? `${h.daysHeldApprox ? '≥' : ''}${h.daysHeld}` : '—'}
        </td>
        <td className="px-3 py-2"><AccountTag tag={pos.accountTag} /></td>
        <td className={`px-3 py-2 font-mono ${isHigh ? 'text-red-500 font-bold' : 'text-gray-400'}`}>
          {pct.toFixed(1)}%
        </td>
      </tr>
    );
  };

  // Optional grouping by underlying (shares + options across accounts)
  const groupedEntries: Array<{ root: string; items: UnifiedPosition[] }> = [];
  if (groupByUnderlying) {
    const byRoot = new Map<string, UnifiedPosition[]>();
    for (const p of sorted) {
      const r = rootOf(p);
      const arr = byRoot.get(r) ?? [];
      arr.push(p);
      byRoot.set(r, arr);
    }
    for (const [root, items] of byRoot) groupedEntries.push({ root, items });
  }

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex flex-wrap items-center gap-4 mb-3">
        <span className="text-xs text-gray-500 uppercase tracking-wider">All Positions</span>
        {summary.map((s) => (
          <span key={s.label} className="text-sm text-gray-400">
            {s.label} <span className="text-xs text-gray-500">({s.count}) {formatCurrency(s.value)}</span>
          </span>
        ))}
        {heat && (
          <span className={`text-xs font-mono ${unstopped > (limits?.maxUnstoppedPositions ?? 5) ? 'text-amber-400' : 'text-gray-500'}`}>
            {unstopped} without a stop · {heat.totals.brokerStops} broker · {heat.totals.planStops} plan
          </span>
        )}
        {smallCount > 0 && (
          <button
            className="ml-auto text-xs text-gray-500 hover:text-gray-300 underline decoration-dotted"
            onClick={() => setShowSmall(!showSmall)}
          >
            {showSmall
              ? `Hide ${smallCount} under ${formatCurrency(MIN_MARKET_VALUE)}`
              : `${smallCount} under ${formatCurrency(MIN_MARKET_VALUE)} hidden`}
          </button>
        )}
      </div>

      {/* Filter pills + Group by underlying toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <div className="flex flex-wrap gap-1.5">
          {filterButtons.map((b) => (
            <button
              key={b.id}
              type="button"
              onClick={() => setFilter(b.id)}
              className={`px-2.5 py-1 rounded text-xs font-mono border transition-colors ${
                filter === b.id
                  ? 'bg-gray-700 border-gray-600 text-white'
                  : b.warn
                    ? 'bg-gray-900 border-amber-800/60 text-amber-300 hover:bg-gray-800'
                    : 'bg-gray-900 border-gray-800 text-gray-400 hover:text-gray-200'
              }`}
            >
              {b.label}
            </button>
          ))}
        </div>
        <label className="inline-flex items-center gap-2 text-xs text-gray-400 hover:text-gray-200 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={groupByUnderlying}
            onChange={(e) => setGroupByUnderlying(e.target.checked)}
            className="rounded border-gray-700 bg-gray-900"
          />
          <span>Group by underlying</span>
        </label>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-800">
            <tr>
              {header('Symbol', 'symbol')}
              {header('Type', 'assetType')}
              {header('Qty', 'quantity')}
              {header('Avg Cost', 'averageCost')}
              {header('Price', 'currentPrice')}
              {header('Mkt Value', 'marketValue')}
              {header('Day P&L', 'dayPnL')}
              {header('Open P&L', 'openPnL')}
              {header('Open %', 'openPnLPercent')}
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase whitespace-nowrap" title="Resting broker stop (B) or your plan stop. Click to edit.">Stop</th>
              {header('Risk', 'risk', 'Loss if the stop is hit (% of NAV). Long options with no stop show premium at risk.')}
              {header('R', 'rNow', 'Open P&L in multiples of initial risk (entry − stop)')}
              {header('Days', 'daysHeld', 'Days since the dashboard first saw this position')}
              {header('Acct', 'accountTag')}
              {header('% Port', 'portfolioPercent')}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {groupByUnderlying
              ? groupedEntries.map(({ root, items }) => {
                  if (items.length === 1) return renderPositionRow(items[0], false);
                  const sumVal = items.reduce((s, p) => s + p.marketValue, 0);
                  const sumDay = items.reduce((s, p) => s + p.dayPnL, 0);
                  const sumOpen = items.reduce((s, p) => s + (p.costBasisAvailable === false ? 0 : p.openPnL), 0);
                  const sumPct = items.reduce((s, p) => s + getPortfolioPercent(p), 0);
                  const sumRisk = items.reduce((s, p) => s + (heatById.get(p.id)?.riskIfStopped ?? 0), 0);
                  const accts = [...new Set(items.map((p) => p.accountTag))].join(', ');
                  return (
                    <Fragment key={`grp-${root}`}>
                      <tr className="bg-gray-900/80 border-l-2 border-gray-700">
                        <td className="px-3 py-2 font-semibold">
                          <button
                            type="button"
                            onClick={() => link.publish(root, 'positions')}
                            className="hover:text-sky-300"
                          >
                            {root}
                          </button>
                          <span className="ml-2 text-xs text-gray-500 font-normal">({items.length} legs)</span>
                        </td>
                        <td className="px-3 py-2 text-xs text-gray-500">Combined</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 font-mono font-semibold">{formatCurrency(sumVal)}</td>
                        <td className={`px-3 py-2 font-mono font-semibold ${pnlColor(sumDay)}`}>{formatSignedCurrency(sumDay)}</td>
                        <td className={`px-3 py-2 font-mono font-semibold ${pnlColor(sumOpen)}`}>{formatSignedCurrency(sumOpen)}</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 font-mono text-xs text-gray-300">
                          {sumRisk !== 0 ? formatCurrency(sumRisk) : '—'}
                        </td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 text-gray-600">—</td>
                        <td className="px-3 py-2 text-xs font-mono text-gray-400">{accts}</td>
                        <td className={`px-3 py-2 font-mono font-semibold ${sumPct > (limits?.maxSingleNamePct ?? 10) ? 'text-red-500' : 'text-gray-300'}`}>
                          {sumPct.toFixed(1)}%
                        </td>
                      </tr>
                      {items.map((p) => renderPositionRow(p, true))}
                    </Fragment>
                  );
                })
              : sorted.map((pos) => renderPositionRow(pos, false))}
            {sorted.length === 0 && (
              <tr>
                <td colSpan={15} className="px-3 py-6 text-center text-gray-500">
                  {positions.length > 0
                    ? `No matching positions above ${formatCurrency(MIN_MARKET_VALUE)}`
                    : 'No open positions'}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
