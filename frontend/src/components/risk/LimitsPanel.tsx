import { useEffect, useState } from 'react';
import type { HeatData, Settings } from '../../types';
import { useSettings } from '../../hooks/useActionable';
import { formatCurrency, formatSignedCurrency } from '../../utils/format';
import { pnlColor } from '../../utils/colors';
import AccountTag from '../AccountTag';

interface Props {
  heat: HeatData | null;
  error: string | null;
  onChanged?: () => void;
}

const LIMIT_FIELDS: { key: keyof Settings; label: string; unit: string; hint: string; nullable?: boolean; kind?: 'number' | 'list' | 'bool' }[] = [
  { key: 'maxOpenRiskPct', label: 'Max open risk', unit: '% NAV', hint: 'Sum of loss-if-stopped across the book (plus premium on unstopped long options).' },
  { key: 'maxPositionRiskPct', label: 'Max risk per position', unit: '% NAV', hint: 'Loss-if-stopped on any single position.' },
  { key: 'maxSingleNamePct', label: 'Max single name', unit: '% NAV', hint: 'Exposure per underlying (futures by root), all accounts combined.' },
  { key: 'maxUnstoppedPositions', label: 'Max positions without a stop', unit: 'count', hint: 'Positions over $500 with neither a resting broker stop nor a plan stop.' },
  { key: 'daytradeLossCap', label: 'Daytrade loss cap', unit: '$ / day', hint: 'Realized loss on same-day round trips. Tile turns red and alerts at breach. Blank = off.', nullable: true },
  { key: 'dailyLossCap', label: 'Daily stop', unit: '$ / day', hint: 'Realized P&L today: trades closed today (futures by Globex session), every account; open positions never count. Alerts (phone) at 75% and at the stop, then on every new entry. Blank = off.', nullable: true },
  // The morning checklist's day rules (Playbook Phase 3), beside the daily stop.
  { key: 'givebackPct', label: 'Giveback rule', unit: '% of peak', hint: "Stop trading after giving back this share of the day's peak P&L (critical alert, phone). Readings 9:30 AM–8 PM ET, reporting accounts only. Blank = off.", nullable: true },
  { key: 'givebackMinPeak', label: 'Giveback arms at', unit: '$ peak', hint: "The giveback rule watches only once the day's peak P&L reaches this." },
  { key: 'maxTradesPerDay', label: 'Max trades a day', unit: 'count', hint: 'Trades opened in a session (flat → open; one order\'s legs count once; futures by Globex session). One alert when passed. Blank = off.', nullable: true },
  // Discipline rules (the 2026-11-05 strategy review).
  { key: 'monthlyTurnoverCap', label: 'Monthly dollars traded', unit: '$ / month', hint: 'Stock + option cost basis of lots closed in the month. Blank = off.', nullable: true },
  { key: 'maxFirstFill', label: 'Max first fill', unit: '$', hint: 'A new trip\'s first fill above this alerts. Blank = off.', nullable: true },
  { key: 'sameDayAllowed', label: 'Same-day trades allowed in', unit: 'tickers', hint: 'Comma-separated. Any other same-day round trip alerts.', kind: 'list' },
  { key: 'flagMixedTrend', label: 'Flag mixed-trend entries', unit: 'on/off', hint: 'Alert when a trip starts on a daily chart whose 50/200 trend is mixed.', kind: 'bool' },
  { key: 'maxBookBeta', label: 'Max book vs QQQ', unit: 'x', hint: 'QQQ-equivalent exposure (delta $ × beta) / NAV. Blank = off.', nullable: true },
  { key: 'maxCommodityFuturesPct', label: 'Max commodity futures', unit: '% NAV', hint: 'Metals, energy and ags futures notional. Blank = off.', nullable: true },
  // The 2026-11-19 money map's rules 2–4, as alerts at entry.
  { key: 'flagAveragingDown', label: 'Flag averaging down', unit: 'on/off', hint: 'Rule 2: alert when a stock or option add is priced against your average entry. Once per name a day.', kind: 'bool' },
  { key: 'flagNearMoneyCalls', label: 'Flag near-the-money long calls', unit: 'on/off', hint: 'Rule 3: alert on a call bought with 60+ days to expiry struck within 10% of the prior close.', kind: 'bool' },
  { key: 'maxFuturesNotionalNw', label: 'Max futures per instrument', unit: 'x NAV', hint: 'Rule 4: notional per instrument (micros with their root) as a multiple of NAV. Blank = off.', nullable: true },
  { key: 'flagFuturesAfterLoss', label: 'Flag futures after a losing week', unit: 'on/off', hint: 'Rule 4: alert on a futures entry in an instrument that has lost money since Monday.', kind: 'bool' },
];

/** A setting as the form's text: lists comma-joined, booleans 'true'/'false', null blank. */
function asText(v: unknown): string {
  if (v == null) return '';
  if (Array.isArray(v)) return v.join(', ');
  return String(v);
}

function Gauge({ value, limit, label, unit }: { value: number; limit: number; label: string; unit: string }) {
  const ratio = limit > 0 ? value / limit : 0;
  const over = ratio > 1;
  const warn = !over && ratio > 0.8;
  const color = over ? 'bg-red-500' : warn ? 'bg-amber-500' : 'bg-emerald-500';
  const text = over ? 'text-red-300' : warn ? 'text-amber-300' : 'text-gray-200';
  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
      <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">{label}</div>
      <div className={`text-xl font-mono font-bold ${text}`}>
        {unit === '%' ? `${value.toFixed(2)}%` : value}
        <span className="text-xs text-gray-500 font-normal ml-2">/ {unit === '%' ? `${limit}%` : limit}</span>
      </div>
      <div className="h-1.5 bg-gray-800 rounded mt-2 overflow-hidden">
        <div className={`h-full ${color}`} style={{ width: `${Math.min(100, ratio * 100)}%` }} />
      </div>
    </div>
  );
}

export default function LimitsPanel({ heat, error, onChanged }: Props) {
  const { settings, save } = useSettings();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) return;
    const d: Record<string, string> = {};
    for (const f of LIMIT_FIELDS) d[f.key] = asText(settings[f.key]);
    setDraft(d);
  }, [settings]);

  const dirty = settings != null && LIMIT_FIELDS.some((f) => asText(settings[f.key]) !== (draft[f.key] ?? ''));

  const submit = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const patch: Partial<Settings> = {};
      for (const f of LIMIT_FIELDS) {
        const raw = (draft[f.key] ?? '').trim();
        if (f.kind === 'list') { (patch as Record<string, unknown>)[f.key] = raw.split(',').map((x) => x.trim()).filter(Boolean); continue; }
        if (f.kind === 'bool') { (patch as Record<string, unknown>)[f.key] = raw === 'true'; continue; }
        if (raw === '') {
          if (f.nullable) (patch as Record<string, unknown>)[f.key] = null;
          continue;
        }
        const n = Number(raw.replace(/[$,%]/g, ''));
        if (!Number.isFinite(n)) throw new Error(`${f.label} must be a number`);
        (patch as Record<string, unknown>)[f.key] = n;
      }
      await save(patch);
      onChanged?.();
    } catch (e) {
      // A refused setting answers 'Error: givebackPct must be …' (the server's String(err)).
      setSaveError(String(e instanceof Error ? e.message : e).replace(/^Error:\s*/, ''));
    } finally {
      setSaving(false);
    }
  };

  if (error) return <div className="text-sm text-red-400">{error}</div>;

  const unstopped = heat?.positions.filter((p) => p.breaches.includes('no-stop')) ?? [];
  const riskBreaches = heat?.positions.filter((p) => p.breaches.includes('position-risk')) ?? [];

  return (
    <div className="space-y-6">
      {/* Gauges */}
      {heat && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          <Gauge label="Open risk" value={heat.totals.openRiskPct} limit={heat.limits.maxOpenRiskPct} unit="%" />
          <Gauge label="Largest single name" value={heat.singleName[0]?.pct ?? 0} limit={heat.limits.maxSingleNamePct} unit="%" />
          <Gauge label="Positions without stop" value={heat.totals.unstoppedCount} limit={heat.limits.maxUnstoppedPositions} unit="n" />
          <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-1">Open risk breakdown</div>
            <div className="text-sm font-mono text-gray-200">{formatCurrency(heat.totals.stoppedRisk)} <span className="text-gray-500 text-xs">to stops</span></div>
            <div className="text-sm font-mono text-gray-200">{formatCurrency(heat.totals.premiumRisk)} <span className="text-gray-500 text-xs">premium at risk</span></div>
            <div className="text-sm font-mono text-amber-300">{formatCurrency(heat.totals.unstoppedExposure)} <span className="text-gray-500 text-xs">undefined ({heat.totals.unstoppedExposurePct.toFixed(1)}%)</span></div>
          </div>
        </div>
      )}

      {/* Breaches */}
      {heat && (
        <div>
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Breaches</div>
          {heat.breaches.length === 0 ? (
            <div className="text-sm text-emerald-400/80 font-mono">All limits respected.</div>
          ) : (
            <ul className="space-y-1">
              {heat.breaches.map((b, i) => (
                <li key={i} className={`text-sm font-mono px-3 py-1.5 rounded border ${b.kind === 'open-risk' ? 'border-red-500/60 bg-red-950/40 text-red-200' : 'border-amber-500/50 bg-amber-950/30 text-amber-200'}`}>
                  {b.label} <span className="text-gray-500">· limit {b.unit === '%' ? `${b.limit}%` : b.limit}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Limits form */}
        <div>
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Limits</div>
          <div className="bg-gray-900/60 border border-gray-800 rounded divide-y divide-gray-800">
            {LIMIT_FIELDS.map((f) => (
              <div key={f.key} className="flex items-center gap-3 px-3 py-2">
                <div className="flex-1">
                  <div className="text-sm text-gray-200">{f.label}</div>
                  <div className="text-[11px] text-gray-500">{f.hint}</div>
                </div>
                {f.kind === 'bool' ? (
                  <input
                    type="checkbox"
                    checked={draft[f.key] === 'true'}
                    onChange={(e) => setDraft((d) => ({ ...d, [f.key]: String(e.target.checked) }))}
                    className="w-24 accent-emerald-500"
                  />
                ) : (
                  <input
                    value={draft[f.key] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [f.key]: e.target.value }))}
                    placeholder={f.nullable ? 'off' : ''}
                    className="w-24 bg-gray-800 border border-gray-700 rounded px-2 py-1 text-sm font-mono text-gray-100 text-right"
                  />
                )}
                <div className="w-14 text-[11px] text-gray-500 font-mono">{f.unit}</div>
              </div>
            ))}
            <div className="flex items-center justify-between px-3 py-2">
              <span className="text-xs text-red-400">{saveError}</span>
              <button
                onClick={() => void submit()}
                disabled={!dirty || saving}
                className="px-3 py-1 text-xs font-mono uppercase tracking-wider rounded bg-gray-700 text-white disabled:opacity-40 hover:bg-gray-600"
              >
                {saving ? 'Saving…' : 'Save limits'}
              </button>
            </div>
          </div>
        </div>

        {/* Concentration */}
        {heat && (
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Single-name exposure</div>
            <table className="w-full text-xs font-mono">
              <thead className="text-gray-500 uppercase">
                <tr className="border-b border-gray-800">
                  <th className="text-left px-2 py-1 font-normal">Name</th>
                  <th className="text-right px-2 py-1 font-normal">Exposure</th>
                  <th className="text-right px-2 py-1 font-normal">% NAV</th>
                  <th className="text-right px-2 py-1 font-normal">Pos</th>
                </tr>
              </thead>
              <tbody>
                {heat.singleName.map((n) => (
                  <tr key={n.underlying} className={`border-b border-gray-800/60 ${n.breach ? 'text-red-300' : 'text-gray-300'}`}>
                    <td className="px-2 py-1">{n.underlying}</td>
                    <td className="px-2 py-1 text-right">{formatCurrency(n.exposure)}</td>
                    <td className="px-2 py-1 text-right">
                      <span className="inline-block w-16 h-1.5 bg-gray-800 rounded mr-2 align-middle overflow-hidden">
                        <span className={`block h-full ${n.breach ? 'bg-red-500' : 'bg-sky-500'}`} style={{ width: `${Math.min(100, (n.pct / heat.limits.maxSingleNamePct) * 100)}%` }} />
                      </span>
                      {n.pct.toFixed(1)}%
                    </td>
                    <td className="px-2 py-1 text-right text-gray-500">{n.positions}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Unstopped + per-position breaches */}
      {heat && (unstopped.length > 0 || riskBreaches.length > 0) && (
        <div>
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Positions needing attention</div>
          <table className="w-full text-xs font-mono">
            <thead className="text-gray-500 uppercase">
              <tr className="border-b border-gray-800">
                <th className="text-left px-2 py-1 font-normal">Symbol</th>
                <th className="text-left px-2 py-1 font-normal">Acct</th>
                <th className="text-right px-2 py-1 font-normal">Exposure</th>
                <th className="text-right px-2 py-1 font-normal">Open P&L</th>
                <th className="text-right px-2 py-1 font-normal">Stop</th>
                <th className="text-right px-2 py-1 font-normal">Risk</th>
                <th className="text-left px-2 py-1 font-normal">Issue</th>
              </tr>
            </thead>
            <tbody>
              {[...riskBreaches, ...unstopped.filter((u) => !riskBreaches.includes(u))]
                .sort((a, b) => b.exposure - a.exposure)
                .map((p) => (
                  <tr key={p.id} className="border-b border-gray-800/60 text-gray-300">
                    <td className="px-2 py-1">{p.symbol}</td>
                    <td className="px-2 py-1"><AccountTag tag={p.accountTag} /></td>
                    <td className="px-2 py-1 text-right">{formatCurrency(p.exposure)} <span className="text-gray-500">{p.exposurePct.toFixed(1)}%</span></td>
                    <td className={`px-2 py-1 text-right ${pnlColor(p.openPnL)}`}>{formatSignedCurrency(p.openPnL)}</td>
                    <td className="px-2 py-1 text-right">{p.stop != null ? formatCurrency(p.stop, 2) : '—'}</td>
                    <td className="px-2 py-1 text-right">{p.riskIfStopped != null ? `${formatCurrency(Math.max(0, p.riskIfStopped))} (${p.riskPct?.toFixed(2)}%)` : '—'}</td>
                    <td className="px-2 py-1">
                      {p.breaches.includes('position-risk') && <span className="text-red-300">risk over limit </span>}
                      {p.breaches.includes('no-stop') && <span className="text-amber-300">no stop</span>}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          <div className="text-[11px] text-gray-500 mt-2">Set plan stops from the Stop column in All Positions on the Portfolio tab.</div>
        </div>
      )}
    </div>
  );
}
