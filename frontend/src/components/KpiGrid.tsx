import { useState, type ReactNode } from 'react';
import type { DashboardSnapshot, HeatData } from '../types';
import { formatCurrency, formatSignedCurrency, formatPercent } from '../utils/format';
import { pnlColor } from '../utils/colors';
import { updateSettings } from '../hooks/useActionable';

interface Props {
  snapshot: DashboardSnapshot;
  heat?: HeatData | null;
}

/**
 * Open risk = what the book loses if every stop is hit (plus premium on
 * unstopped long options). Colored against the configured limit so the tile
 * is a guardrail, not a statistic.
 */
function OpenRiskTile({ heat }: { heat: HeatData | null | undefined }) {
  if (!heat) return <Tile label="Open Risk" value="—" sub={<span className="text-gray-600">computing…</span>} />;
  const { openRisk, openRiskPct, unstoppedCount, unstoppedExposurePct } = heat.totals;
  const limit = heat.limits.maxOpenRiskPct;
  const over = openRiskPct > limit;
  const warn = !over && openRiskPct > limit * 0.8;
  const cls = over ? 'bg-red-950/60 border-red-500' : warn ? 'bg-amber-950/40 border-amber-500/70' : 'bg-gray-900 border-gray-800';
  return (
    <Tile
      label="Open Risk"
      value={formatCurrency(openRisk)}
      valueClass={over ? 'text-red-300' : warn ? 'text-amber-300' : 'text-gray-100'}
      className={cls}
      sub={
        <span className={over ? 'text-red-300' : 'text-gray-500'}>
          {openRiskPct.toFixed(2)}% of NAV · limit {limit}%
          {unstoppedCount > 0 && (
            <span className={unstoppedCount > heat.limits.maxUnstoppedPositions ? ' text-amber-400' : ''}>
              {' '}· {unstoppedCount} no stop ({unstoppedExposurePct.toFixed(1)}%)
            </span>
          )}
        </span>
      }
    />
  );
}

function Tile({ label, value, valueClass, sub, className, action }: {
  label: string; value: string; valueClass?: string; sub?: ReactNode; className?: string; action?: ReactNode;
}) {
  return (
    <div className={`rounded-lg px-4 py-3 border ${className ?? 'bg-gray-900 border-gray-800'}`}>
      <div className="flex items-center justify-between">
        <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">{label}</div>
        {action}
      </div>
      <div className={`text-xl font-semibold font-mono mt-1 ${valueClass ?? 'text-gray-100'}`}>{value}</div>
      {sub != null && <div className="text-xs font-mono mt-0.5">{sub}</div>}
    </div>
  );
}

/**
 * Daytrade tile with its loss cap. The cap is the one guardrail the closed-
 * trade data most clearly asks for (intraday equity has been the book's
 * largest and most consistent leak), so it lives on the tile itself: amber at
 * 75% of the cap, red and pulsing once breached. The pencil edits the cap in
 * place (persisted server-side; the alert engine reads the same value).
 */
function DaytradeTile({ pnl, count, lossCap }: { pnl: number; count: number; lossCap: number | null | undefined }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const cap = lossCap ?? null;
  const used = cap && cap > 0 ? Math.max(0, -pnl) / cap : 0;
  const breached = cap != null && cap > 0 && pnl <= -cap;
  const warn = !breached && used >= 0.75;

  const tileClass = breached
    ? 'bg-red-950/70 border-red-500 animate-pulse'
    : warn
      ? 'bg-amber-950/40 border-amber-500/70'
      : 'bg-gray-900 border-gray-800';

  const save = async () => {
    setSaving(true);
    try {
      const trimmed = draft.trim();
      const value = trimmed === '' || trimmed === '0' ? null : Number(trimmed.replace(/[$,]/g, ''));
      if (value !== null && !Number.isFinite(value)) return;
      await updateSettings({ daytradeLossCap: value });
      setEditing(false);
    } finally {
      setSaving(false);
    }
  };

  const sub = editing ? (
    <span className="flex items-center gap-1">
      <span className="text-gray-500">cap $</span>
      <input
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') void save(); if (e.key === 'Escape') setEditing(false); }}
        placeholder="off"
        className="w-20 bg-gray-800 border border-gray-700 rounded px-1 py-0.5 text-xs text-gray-100 font-mono"
      />
      <button onClick={() => void save()} disabled={saving} className="text-xs text-emerald-400 hover:text-emerald-300">save</button>
    </span>
  ) : (
    <span className={breached ? 'text-red-300' : warn ? 'text-amber-300' : 'text-gray-500'}>
      {count > 0 ? `${count} round trip${count === 1 ? '' : 's'}` : 'no round trips'}
      {cap != null && cap > 0 && (
        <> · {breached ? 'CAP HIT' : `${Math.round(used * 100)}% of ${formatCurrency(cap)} cap`}</>
      )}
    </span>
  );

  return (
    <Tile
      label="Daytrade P&L"
      value={count > 0 ? formatSignedCurrency(pnl) : '—'}
      valueClass={count > 0 ? pnlColor(pnl) : 'text-gray-600'}
      className={tileClass}
      sub={sub}
      action={
        <button
          onClick={() => { setDraft(cap != null ? String(cap) : ''); setEditing((e) => !e); }}
          className="text-[10px] text-gray-600 hover:text-gray-300"
          title="Set daily daytrade loss cap"
        >
          ✎
        </button>
      }
    />
  );
}

export default function KpiGrid({ snapshot, heat }: Props) {
  const { allocation, exposure, accounts, daytrade } = snapshot;
  const overnightBP = accounts.reduce((s, a) => s + (a.overnightBuyingPower || 0), 0);
  const intradayBP = accounts.reduce((s, a) => s + (a.intradayBuyingPower || 0), 0);
  const maintMargin = accounts.reduce((s, a) => s + (a.maintenanceMargin || 0), 0);
  // Guard the shape: a WS payload pushed by a pre-upgrade backend has no `daytrade`.
  const dtPnL = daytrade?.pnl ?? 0;
  const dtCount = daytrade?.tradeCount ?? 0;

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <Tile label="NAV" value={formatCurrency(allocation.total.value)} />
        <Tile
          label="Day P&L"
          value={formatSignedCurrency(allocation.total.dayPnL)}
          valueClass={pnlColor(allocation.total.dayPnL)}
          sub={<span className={pnlColor(allocation.total.dayPnL)}>{formatPercent(allocation.total.dayPnLPercent)}</span>}
        />
        <DaytradeTile pnl={dtPnL} count={dtCount} lossCap={daytrade?.lossCap} />
        <Tile label="Open P&L" value={formatSignedCurrency(allocation.total.openPnL)} valueClass={pnlColor(allocation.total.openPnL)} />
        <OpenRiskTile heat={heat} />
        <Tile
          label="Cash"
          value={formatCurrency(allocation.cash.value)}
          sub={<span className="text-gray-500">{allocation.cash.percent.toFixed(1)}% of NAV</span>}
        />
        <Tile
          label="Overnight BP"
          value={formatCurrency(overnightBP)}
          sub={<span className="text-gray-500">{formatCurrency(intradayBP)} intraday</span>}
        />
        <Tile
          label="Net Long"
          value={formatSignedCurrency(exposure.netLong)}
          valueClass={exposure.netLong >= 0 ? 'text-emerald-400' : 'text-red-400'}
        />
        <Tile label="Gross Long" value={formatCurrency(exposure.grossLong)} valueClass="text-emerald-400" />
        <Tile label="Gross Short" value={formatCurrency(exposure.grossShort)} valueClass="text-red-400" />
        <Tile label="Maint. Margin" value={maintMargin > 0 ? formatCurrency(maintMargin) : '—'} />
      </div>
    </div>
  );
}
