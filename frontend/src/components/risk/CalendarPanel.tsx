import { useCallback, useEffect, useMemo, useState } from 'react';
import type { CalendarOverviewData, EconHeatLine } from '../../lib/whatif-types';
import { usePortfolio } from '../../hooks/usePortfolio';
import { useLinkedSymbol } from '../../lib/groups';
import { formatCompact, formatNumber, formatSignedCurrency } from '../../utils/format';
import { pnlColor } from '../../utils/colors';
import AccountTag from '../AccountTag';

interface NextEarnings {
  date: string;
  time: 'bmo' | 'amc' | null;
  days: number;
  lastSession: string;
  fiscalQuarter: string | null;
  epsForecast: number | null;
}

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayLabel = (d: string) => `${WEEKDAY[new Date(`${d}T12:00:00Z`).getUTCDay()]} ${d.slice(5)}`;
const clock = (t: string | null) => {
  if (!t) return 'all day';
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
};
const KIND_COLOR: Record<string, string> = {
  quad: 'text-amber-300', opex: 'text-gray-300', vix: 'text-violet-300', rebalance: 'text-sky-300',
  russell: 'text-sky-300', holiday: 'text-red-300',
};

function useCalendar() {
  const [data, setData] = useState<CalendarOverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/calendar/overview');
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
    const id = setInterval(load, 60_000);
    return () => clearInterval(id);
  }, [load]);
  return { data, loading, error };
}

/** "Major release tomorrow: CPI — typical range $X on your size" lines (also shown above Limits & Heat). */
export function EconHeatBanner({ lines }: { lines: EconHeatLine[] | undefined | null }) {
  if (!lines || lines.length === 0) return null;
  return (
    <div className="bg-amber-900/10 border border-amber-800/60 rounded px-3 py-2 mb-3 space-y-0.5">
      {lines.map((l, i) => (
        <div key={i} className="text-[11px] font-mono text-amber-200/90">
          <span className="text-amber-400 uppercase tracking-wider mr-2">{l.family}</span>
          {l.text}
        </div>
      ))}
    </div>
  );
}

function Countdown({ n, date }: { n: number | null; date: string | null }) {
  if (date == null || n == null) return <span className="text-gray-600">—</span>;
  const color = n <= 5 ? 'text-red-300' : n <= 15 ? 'text-amber-300' : 'text-gray-300';
  return (
    <span>
      <span className="text-gray-300">{dayLabel(date)}</span>
      <span className={`ml-2 ${color}`}>{n === 0 ? 'passed' : `${n} session${n === 1 ? '' : 's'}`}</span>
    </span>
  );
}

export default function CalendarPanel() {
  const { data, loading, error } = useCalendar();
  const { snapshot } = usePortfolio();
  const link = useLinkedSymbol();
  const [earningsMap, setEarningsMap] = useState<Record<string, NextEarnings | null>>({});

  // Aggregate held equities + options by underlying so we can check overnight earnings gap risk.
  const heldUnderlyings = useMemo(() => {
    const map = new Map<string, {
      symbol: string;
      marketValue: number;
      openPnL: number;
      hasStock: boolean;
      hasOption: boolean;
      accounts: Set<string>;
    }>();
    for (const p of snapshot?.positions ?? []) {
      if (p.assetType !== 'equity' && p.assetType !== 'option') continue;
      const sym = (p.assetType === 'option' ? (p.underlyingSymbol || p.symbol) : p.symbol).trim().toUpperCase();
      if (!sym || sym.startsWith('/')) continue;
      let row = map.get(sym);
      if (!row) {
        row = { symbol: sym, marketValue: 0, openPnL: 0, hasStock: false, hasOption: false, accounts: new Set() };
        map.set(sym, row);
      }
      row.marketValue += Math.abs(p.marketValue ?? 0);
      row.openPnL += p.openPnL ?? 0;
      if (p.assetType === 'equity') row.hasStock = true;
      if (p.assetType === 'option') row.hasOption = true;
      if (p.accountTag) row.accounts.add(p.accountTag);
    }
    return [...map.values()];
  }, [snapshot?.positions]);

  const heldKey = useMemo(() => heldUnderlyings.map((h) => h.symbol).sort().join(','), [heldUnderlyings]);

  useEffect(() => {
    if (!heldKey) { setEarningsMap({}); return; }
    let cancelled = false;
    fetch(`/api/jack/earnings?symbols=${encodeURIComponent(heldKey)}`)
      .then((r) => (r.ok ? r.json() : {}))
      .then((d: Record<string, NextEarnings | null>) => { if (!cancelled) setEarningsMap(d ?? {}); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [heldKey]);

  const upcomingEarnings = useMemo(() => {
    const nav = snapshot?.allocation.total.value || 0;
    return heldUnderlyings
      .map((h) => ({ ...h, er: earningsMap[h.symbol] ?? null, pctNav: nav > 0 ? (h.marketValue / nav) * 100 : null }))
      .filter((h): h is typeof h & { er: NextEarnings } => h.er != null && h.er.days >= 0)
      .sort((a, b) => a.er.days - b.er.days || b.marketValue - a.marketValue);
  }, [heldUnderlyings, earningsMap, snapshot?.allocation.total.value]);

  const imminentEarnings = upcomingEarnings.filter((h) => h.er.days <= 3);

  if (loading && !data) {
    return <div className="flex items-center justify-center h-64 text-gray-500 font-mono text-sm">Loading calendar…</div>;
  }
  if (error && !data) {
    return <div className="bg-red-900/20 border border-red-800 rounded p-4 text-red-400 text-sm font-mono">{error}</div>;
  }
  if (!data) return null;

  const heldFamilies = Object.entries(data.sizes).filter(([, s]) => s.contracts.length > 0).map(([f]) => f);
  const shownFamilies = ['NQ', 'GC', 'SI', ...heldFamilies.filter((f) => !['NQ', 'GC', 'SI'].includes(f))];
  const sessionSet = new Set(data.sessions);

  return (
    <div className="space-y-4">
      <EconHeatBanner lines={data.heat} />

      {imminentEarnings.length > 0 && (
        <div className="bg-red-950/30 border border-red-800/60 rounded px-3 py-2 space-y-0.5">
          {imminentEarnings.map((h) => (
            <div key={h.symbol} className="text-[11px] font-mono text-red-200">
              <span className="text-red-400 uppercase tracking-wider mr-2">EARNINGS GAP RISK</span>
              <button
                type="button"
                onClick={() => link.publish(h.symbol, 'calendar')}
                className="font-bold underline decoration-red-500/60 hover:text-white mr-1.5"
              >
                {h.symbol}
              </button>
              reports {h.er.days === 0 ? 'TODAY' : `in ${h.er.days}d`} ({dayLabel(h.er.date)}
              {h.er.time ? ` ${h.er.time.toUpperCase()}` : ''}) · exposure {formatCompact(h.marketValue)}
              {h.pctNav != null ? ` (${h.pctNav.toFixed(1)}% NAV)` : ''}
              {h.hasOption ? ' · includes options' : ''}
            </div>
          ))}
        </div>
      )}

      {/* Held book upcoming earnings */}
      {heldUnderlyings.length > 0 && (
        <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
          <div className="flex items-baseline justify-between mb-3 gap-2 flex-wrap">
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
              Held book · upcoming earnings ({upcomingEarnings.length} of {heldUnderlyings.length} names)
            </div>
            <div className="text-[10px] font-mono text-gray-600">
              Click any ticker to link · flags overnight gap risk across equities &amp; options
            </div>
          </div>
          {upcomingEarnings.length === 0 ? (
            <div className="text-[11px] font-mono text-gray-500 py-2">
              No upcoming earnings dates stored for your {heldUnderlyings.length} held equity/option names.
            </div>
          ) : (
            <table className="w-full text-[11px] font-mono">
              <thead>
                <tr className="text-gray-500 border-b border-gray-800">
                  <th className="text-left px-2 py-1.5">Ticker</th>
                  <th className="text-left px-2 py-1.5">Report Date</th>
                  <th className="text-left px-2 py-1.5">Time</th>
                  <th className="text-right px-2 py-1.5">Days</th>
                  <th className="text-left px-2 py-1.5">Last Session</th>
                  <th className="text-left px-2 py-1.5">Type</th>
                  <th className="text-left px-2 py-1.5">Accts</th>
                  <th className="text-right px-2 py-1.5">Exposure</th>
                  <th className="text-right px-2 py-1.5">Open P&amp;L</th>
                </tr>
              </thead>
              <tbody>
                {upcomingEarnings.map((h) => {
                  const daysCls = h.er.days <= 2 ? 'text-red-400 font-bold' : h.er.days <= 7 ? 'text-amber-300 font-semibold' : 'text-gray-300';
                  const inst = h.hasStock && h.hasOption ? 'Stock + Opt' : h.hasOption ? 'Options' : 'Equity';
                  return (
                    <tr
                      key={h.symbol}
                      onClick={() => link.publish(h.symbol, 'calendar')}
                      className={`border-b border-gray-800/50 cursor-pointer transition-colors ${
                        link.symbol === h.symbol ? 'bg-gray-800/60' : 'hover:bg-gray-800/30'
                      }`}
                    >
                      <td className="px-2 py-1.5 text-gray-100 font-semibold">{h.symbol}</td>
                      <td className="px-2 py-1.5 text-gray-300 whitespace-nowrap">{dayLabel(h.er.date)}</td>
                      <td className="px-2 py-1.5 text-gray-400 uppercase">{h.er.time ?? '—'}</td>
                      <td className={`px-2 py-1.5 text-right whitespace-nowrap ${daysCls}`}>
                        {h.er.days === 0 ? 'TODAY' : `${h.er.days}d`}
                      </td>
                      <td className="px-2 py-1.5 text-gray-400 whitespace-nowrap">{dayLabel(h.er.lastSession)}</td>
                      <td className={`px-2 py-1.5 whitespace-nowrap ${h.hasOption ? 'text-amber-300' : 'text-gray-400'}`}>{inst}</td>
                      <td className="px-2 py-1.5 whitespace-nowrap">
                        {[...h.accounts].map((t) => <AccountTag key={t} tag={t} />)}
                      </td>
                      <td className="px-2 py-1.5 text-right text-gray-200 whitespace-nowrap">
                        {formatCompact(h.marketValue)}
                        {h.pctNav != null && <span className="text-gray-500 ml-1">({h.pctNav.toFixed(1)}%)</span>}
                      </td>
                      <td className={`px-2 py-1.5 text-right whitespace-nowrap ${pnlColor(h.openPnL)}`}>
                        {formatSignedCurrency(h.openPnL)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Releases */}
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
        <div className="flex items-baseline justify-between mb-3">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">
            Major US releases · next 10 sessions ({dayLabel(data.sessions[0])} – {dayLabel(data.sessions[data.sessions.length - 1])})
          </div>
          <div className="text-[10px] font-mono text-gray-600">
            Typical range = median release-day high−low in ATR14 × today's ATR
            {data.ranges?.coverageFrom ? ` · history ${data.ranges.coverageFrom} → ${data.ranges.coverageTo}` : ''}
          </div>
        </div>
        {(data.uncovered ?? []).length > 0 && (
          <div className="text-[10px] font-mono text-amber-400/90 mb-2">
            No calendar data yet for {(data.uncovered ?? []).map(dayLabel).join(', ')} — releases on those days aren't listed until Nasdaq's response for them is calibrated.
          </div>
        )}
        {data.releases.length === 0 ? (
          <div className="text-[11px] font-mono text-gray-500 py-4">
            No major releases stored for these sessions{data.econ.eventsStored === 0 ? ' yet — the calendar fetch runs at startup and daily from 8 AM ET' : ''}.
          </div>
        ) : (
          <table className="w-full text-[11px] font-mono">
            <thead>
              <tr className="text-gray-500 border-b border-gray-800">
                <th className="text-left px-2 py-1.5">Date</th>
                <th className="text-left px-2 py-1.5">ET</th>
                <th className="text-left px-2 py-1.5">Release</th>
                <th className="text-right px-2 py-1.5">Consensus</th>
                <th className="text-right px-2 py-1.5">Previous</th>
                {shownFamilies.map((f) => (
                  <th key={f} className="text-right px-2 py-1.5">
                    /{f} range{heldFamilies.includes(f) ? ' (your size)' : ' (1 lot)'}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.releases.filter((r) => sessionSet.has(r.date) || r.date >= data.today).map((r) => (
                <tr key={`${r.date}-${r.release}`} className="border-b border-gray-800/50 hover:bg-gray-800/30 align-top">
                  <td className="px-2 py-1.5 text-gray-300 whitespace-nowrap">{dayLabel(r.date)}</td>
                  <td className="px-2 py-1.5 text-gray-400 whitespace-nowrap">{clock(r.time_et)}</td>
                  <td className="px-2 py-1.5">
                    <div className="text-gray-200">{r.label}</div>
                    <div className="text-[10px] text-gray-600">{[...new Set(r.events.map((e) => e.event))].join(' · ')}</div>
                  </td>
                  <td className="px-2 py-1.5 text-right text-gray-300 whitespace-nowrap">
                    {r.events.map((e, i) => <div key={i}>{e.actual ? <span className="text-gray-100">{e.actual} <span className="text-gray-600">vs</span> </span> : null}{e.consensus ?? '—'}</div>)}
                  </td>
                  <td className="px-2 py-1.5 text-right text-gray-500 whitespace-nowrap">
                    {r.events.map((e, i) => <div key={i}>{e.previous ?? '—'}</div>)}
                  </td>
                  {shownFamilies.map((f) => {
                    const x = r.ranges.find((y) => y.family === f);
                    const held = heldFamilies.includes(f);
                    const dollars = held ? x?.onSize : x?.perContract;
                    return (
                      <td key={f} className="px-2 py-1.5 text-right whitespace-nowrap">
                        <div className={held ? 'text-amber-200' : 'text-gray-400'}>{dollars != null && dollars > 0 ? formatCompact(dollars) : '—'}</div>
                        <div className="text-[10px] text-gray-600">
                          {x?.atrUnits != null ? `${x.atrUnits.toFixed(2)} ATR` : ''}
                          {x?.ratio != null ? ` · ${x.ratio.toFixed(2)}× quiet` : ''}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {/* Held futures */}
        <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">Held futures · first notice / last trade</div>
          {data.contracts.length === 0 ? (
            <div className="text-[11px] font-mono text-gray-500">No held futures with a known expiry rule.</div>
          ) : (
            <table className="w-full text-[11px] font-mono">
              <thead>
                <tr className="text-gray-500 border-b border-gray-800">
                  <th className="text-left px-2 py-1.5">Contract</th>
                  <th className="text-left px-2 py-1.5">Acct</th>
                  <th className="text-right px-2 py-1.5">Qty</th>
                  <th className="text-left px-2 py-1.5">First notice</th>
                  <th className="text-left px-2 py-1.5">Last trade</th>
                  <th className="text-left px-2 py-1.5">Roll</th>
                </tr>
              </thead>
              <tbody>
                {data.contracts.map((c) => (
                  <tr key={c.contract} className="border-b border-gray-800/50">
                    <td className="px-2 py-1.5 text-gray-200">{c.contract}</td>
                    <td className="px-2 py-1.5">{c.accountTag.split(',').map((t) => <AccountTag key={t} tag={t} />)}</td>
                    <td className="px-2 py-1.5 text-right text-gray-300">{formatNumber(c.quantity)}</td>
                    <td className="px-2 py-1.5"><Countdown n={c.sessionsToFnd} date={c.fnd} /></td>
                    <td className="px-2 py-1.5"><Countdown n={c.sessionsToLtd} date={c.ltd} /></td>
                    <td className="px-2 py-1.5"><Countdown n={c.sessionsToRoll} date={c.roll} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="text-[10px] font-mono text-gray-600 mt-3">
            Alert <span className="text-gray-400">futures-expiry</span> 5 sessions before first notice (last trade when there is none).
          </div>
        </div>

        {/* Mechanics */}
        <div className="bg-gray-900/80 border border-gray-800 rounded p-4 overflow-x-auto">
          <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-3">Market mechanics · next 60 days</div>
          <table className="w-full text-[11px] font-mono">
            <tbody>
              {data.mechanics.map((m, i) => (
                <tr key={i} className="border-b border-gray-800/50">
                  <td className="px-2 py-1.5 text-gray-300 whitespace-nowrap">{dayLabel(m.date)}</td>
                  <td className={`px-2 py-1.5 ${KIND_COLOR[m.kind] ?? 'text-gray-300'}`}>{m.label}</td>
                  <td className="px-2 py-1.5 text-right text-gray-500 whitespace-nowrap">
                    {m.date === data.today ? 'today' : m.sessionsAway === 0 ? '' : `${m.sessionsAway} session${m.sessionsAway === 1 ? '' : 's'}`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="text-[10px] font-mono text-gray-600">
        Nasdaq economic calendar: {formatNumber(data.econ.eventsStored)} events over {formatNumber(data.econ.daysStored)} days
        {data.econ.running ? ` · fetching (${data.econ.backfillRemaining ?? '?'} backfill days left)` : ''}
        {data.econ.lastShift ? ` · response date shift ${data.econ.lastShift.shift > 0 ? '+' : ''}${data.econ.lastShift.shift} day (calibrated ${data.econ.lastShift.date})` : ''}
        {data.econ.lastError ? ` · last error ${data.econ.lastError}` : ''}
      </div>
    </div>
  );
}
