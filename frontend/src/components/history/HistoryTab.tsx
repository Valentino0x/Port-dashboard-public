import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, ReferenceLine } from 'recharts';
import type { EquityCurvePoint, CashFlow } from '../../types';
import { fetchEquityCurve, fetchCashFlows, addCashFlow, deleteCashFlow } from '../../hooks/usePortfolio';
import { formatCurrency, formatSignedCurrency, formatCompact, formatPercent } from '../../utils/format';
import { pnlColor, CHART_COLORS } from '../../utils/colors';
import { listTrades } from '../playbook/api';
import type { TradeSummary } from '../playbook/tradeTypes';
import { showInPlaybook } from '../../lib/handoff';
import { useLinkedSymbol } from '../../lib/groups';
import { useHeat } from '../../hooks/useActionable';
import AccountTag from '../AccountTag';
import YtdPnLPanel from '../YtdPnLPanel';
import HoldingPeriodPanel from '../HoldingPeriodPanel';
import ContributionPanel from '../ContributionPanel';
import EquityCurve from '../EquityCurve';
import RoundTripsTable from '../RoundTripsTable';
import PnlCalendar from './PnlCalendar';
import TaxPanel from './TaxPanel';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface MonthRow { month: string; label: string; short: string; nav: number; pnl: number | null; pct: number | null }

interface SnapAttempt { at: string; status: 'saved' | 'skipped' | 'error'; date?: string; nav?: number; blockers: string[]; detail?: string }
interface SnapStatus { lastRecorded: { date: string; totalValue: number } | null; lastAttempt: SnapAttempt | null }

interface ImportReport {
  added: number;
  unchanged: number;
  overwritten: number;
  conflicts: Array<{ date: string; existingNav: number; incomingNav: number }>;
  dateRange: { first: string; last: string } | null;
  cashFlowsAdded?: number;
  // v3: idea + shadow tables
  ideaUniverseAdded?: number;
  ideaScansAdded?: number;
  ideaHitsAdded?: number;
  ideaHitsEnriched?: number;
  shadowTradesAdded?: number;
  shadowTradesAdvanced?: number;
  shadowConflicts?: number;
  // v4: broker fills + prior-year Section 1256 figures
  fillsAdded?: number;
  fillsEnriched?: number;
  fillConflicts?: number;
  fillsSkipped?: number;
  closedTradesRebuilt?: string[];
  taxPriorAdded?: number;
  taxPriorUpdated?: number;
  taxPriorConflicts?: number[];
}

/** Today's date as YYYY-MM-DD in ET — matches how snapshots and flows are dated. */
function todayET(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
}

/** "Jul 14" from a YYYY-MM-DD key. Parsed by hand — `new Date('2026-07-14')`
 *  is UTC midnight, which renders as the previous day west of Greenwich. */
function formatDayLabel(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${MONTH_NAMES[Number(m) - 1]} ${Number(d)}`;
}

/** Month-end NAV per month (ascending), with NAV-based P&L vs the prior month-end.
 *  P&L excludes external cash flows recorded between the two month-end snapshots
 *  (via `cumFlowUpTo`), so a deposit or withdrawal isn't read as a gain/loss. */
function deriveMonths(points: EquityCurvePoint[], cumFlowUpTo: (date: string) => number): MonthRow[] {
  const map = new Map<string, { nav: number; last: string }>();
  for (const p of points) {
    const m = p.date.slice(0, 7);
    const cur = map.get(m) ?? { nav: 0, last: '' };
    if (p.date >= cur.last) { cur.nav = p.totalValue; cur.last = p.date; }
    map.set(m, cur);
  }
  const sorted = [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return sorted.map(([m, v], i) => {
    const [y, mo] = m.split('-');
    const prev = i > 0 ? sorted[i - 1][1] : null;
    const flow = prev ? cumFlowUpTo(v.last) - cumFlowUpTo(prev.last) : 0;
    const pnl = prev === null ? null : (v.nav - prev.nav) - flow;
    const pct = prev === null || prev.nav === 0 ? null : (((v.nav - prev.nav) - flow) / prev.nav) * 100;
    return { month: m, label: `${MONTH_NAMES[Number(mo) - 1]} ${y}`, short: MONTH_NAMES[Number(mo) - 1], nav: v.nav, pnl, pct };
  });
}

type HistoryView = 'returns' | 'performance' | 'tax';

const VIEWS: { id: HistoryView; label: string }[] = [
  { id: 'returns', label: 'Returns' },
  { id: 'performance', label: 'Performance & Edge' },
  { id: 'tax', label: 'Tax' },
];

function readHistoryView(): HistoryView {
  try {
    const saved = localStorage.getItem('history.view');
    if (saved === 'performance' || saved === 'tax') return saved;
  } catch { /* ignore */ }
  return 'returns';
}

/** History: Returns (NAV, cash flows, calendar) | Performance & Edge (YTD P&L, holding periods, contribution, round trips) | Tax. */
export default function HistoryTab() {
  const [view, setView] = useState<HistoryView>(readHistoryView);
  const pick = (v: HistoryView) => {
    setView(v);
    try { localStorage.setItem('history.view', v); } catch { /* per-viewer convenience only */ }
  };
  return (
    <div>
      <div className="px-6 pt-4 max-w-[1400px] mx-auto flex justify-end">
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {VIEWS.map((v) => (
            <button
              key={v.id}
              onClick={() => pick(v.id)}
              className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider transition-colors ${
                view === v.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {v.label}
            </button>
          ))}
        </div>
      </div>
      {view === 'returns' ? <ReturnsView /> : view === 'performance' ? <PerformanceView /> : <TaxPanel />}
    </div>
  );
}

function PerformanceView() {
  const { heat } = useHeat(true, 60_000);
  return (
    <div className="max-w-[1400px] mx-auto text-gray-100">
      <div className="px-6 pt-4 pb-2">
        <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">Performance &amp; Edge</h1>
        <p className="text-sm text-gray-500 mt-1 max-w-2xl">
          Realized &amp; unrealized YTD P&amp;L, holding-period breakdown, name contribution, equity curve, and round-trip edge analysis.
        </p>
      </div>
      <YtdPnLPanel />
      <HoldingPeriodPanel />
      <ContributionPanel heat={heat} />
      <EquityCurve />
      <RoundTripsTable />
    </div>
  );
}

function ReturnsView() {
  const [points, setPoints] = useState<EquityCurvePoint[]>([]);
  const [loading, setLoading] = useState(true);
  const [snap, setSnap] = useState<SnapStatus | null>(null);
  const [snapping, setSnapping] = useState(false);
  const [snapMsg, setSnapMsg] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  const [importErr, setImportErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Manual cash-flow entry (deposits / withdrawals)
  const [flows, setFlows] = useState<CashFlow[]>([]);
  const [flowDate, setFlowDate] = useState(todayET);
  const [flowKind, setFlowKind] = useState<'withdrawal' | 'deposit'>('withdrawal');
  const [flowTag, setFlowTag] = useState('');
  const [flowAmount, setFlowAmount] = useState('');
  const [flowNote, setFlowNote] = useState('');
  const [flowErr, setFlowErr] = useState<string | null>(null);
  const [savingFlow, setSavingFlow] = useState(false);

  // Clickable P&L calendar day drill-down
  const link = useLinkedSymbol();
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [dayTrades, setDayTrades] = useState<TradeSummary[] | null>(null);
  const [dayLoading, setDayLoading] = useState(false);
  const [dayErr, setDayErr] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedDate) { setDayTrades(null); setDayErr(null); return; }
    let cancelled = false;
    setDayLoading(true);
    setDayErr(null);
    listTrades({ from: selectedDate, to: selectedDate })
      .then((res) => { if (!cancelled) setDayTrades(res.trades); })
      .catch((e) => { if (!cancelled) setDayErr(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (!cancelled) setDayLoading(false); });
    return () => { cancelled = true; };
  }, [selectedDate]);

  const loadStatus = () => fetch('/api/history/snapshot-status').then((r) => r.json()).then(setSnap).catch(() => {});
  const loadFlows = () => fetchCashFlows().then(setFlows).catch(() => {});

  // Refresh on mount, every 60s, and whenever the tab regains focus — so a new
  // nightly snapshot (or one taken elsewhere) shows up without a manual reload
  // instead of leaving the calendar/table stuck on stale empty data.
  useEffect(() => {
    let cancelled = false;
    const refresh = () => {
      fetchEquityCurve().then((p) => { if (!cancelled) setPoints(p); }).catch(() => {});
      loadStatus();
      loadFlows();
    };
    fetchEquityCurve()
      .then((p) => { if (!cancelled) setPoints(p); })
      .catch(() => {})
      .finally(() => { if (!cancelled) setLoading(false); });
    loadStatus();
    loadFlows();

    const interval = setInterval(refresh, 60_000);
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  const snapshotNow = async () => {
    setSnapping(true);
    setSnapMsg(null);
    try {
      const r = await fetch('/api/admin/snapshot', { method: 'POST' });
      const res: SnapAttempt = await r.json();
      if (res.status === 'saved') {
        setSnapMsg(`Saved ${res.date} · ${formatCurrency(res.nav ?? 0)}`);
        fetchEquityCurve().then(setPoints).catch(() => {});
      } else if (res.status === 'skipped') {
        setSnapMsg(`Skipped — ${res.blockers.join('; ')}`);
      } else {
        setSnapMsg(`Error — ${res.detail ?? 'failed'}`);
      }
      loadStatus();
    } catch {
      setSnapMsg('Request failed');
    } finally {
      setSnapping(false);
    }
  };

  const exportHistory = () => {
    // Plain navigation so the browser honours the Content-Disposition filename.
    window.location.href = '/api/history/export';
  };

  const importHistory = async (file: File, overwrite: boolean) => {
    setImporting(true);
    setImportErr(null);
    setImportReport(null);
    try {
      const text = await file.text();
      const r = await fetch(`/api/history/import?overwrite=${overwrite}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: text,
      });
      const res = await r.json();
      if (!r.ok) {
        setImportErr(res.detail ?? 'Import failed');
      } else {
        setImportReport(res as ImportReport);
        fetchEquityCurve().then(setPoints).catch(() => {});
        loadStatus();
        loadFlows();
      }
    } catch (e) {
      setImportErr(e instanceof Error ? e.message : 'Could not read file');
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const submitFlow = async (e: FormEvent) => {
    e.preventDefault();
    const magnitude = Math.abs(parseFloat(flowAmount));
    if (!Number.isFinite(magnitude) || magnitude === 0) {
      setFlowErr('Enter a non-zero amount');
      return;
    }
    setSavingFlow(true);
    setFlowErr(null);
    try {
      // Withdrawals reduce NAV, so store them negative; deposits positive.
      const signed = flowKind === 'withdrawal' ? -magnitude : magnitude;
      await addCashFlow({ date: flowDate, amount: signed, note: flowNote.trim() || undefined, accountTag: flowTag || undefined });
      setFlowAmount('');
      setFlowNote('');
      await loadFlows();
    } catch (err) {
      setFlowErr(err instanceof Error ? err.message : 'Failed to add entry');
    } finally {
      setSavingFlow(false);
    }
  };

  const removeFlow = async (id: number) => {
    try {
      await deleteCashFlow(id);
      setFlows((prev) => prev.filter((f) => f.id !== id));
    } catch { /* leave the row; a failed delete is non-fatal */ }
  };

  // Signed cash flow summed per date, plus a cumulative lookup: total external
  // flow on or before a given date. Subtracting this from NAV deltas is what
  // keeps deposits/withdrawals out of every P&L figure below.
  const flowByDate = useMemo(() => {
    const o: Record<string, number> = {};
    for (const f of flows) o[f.date] = (o[f.date] ?? 0) + f.amount;
    return o;
  }, [flows]);
  const cumFlowUpTo = useMemo(() => {
    const entries = Object.entries(flowByDate).sort((a, b) => a[0].localeCompare(b[0]));
    return (date: string) => {
      let sum = 0;
      for (const [d, amt] of entries) {
        if (d <= date) sum += amt; else break;
      }
      return sum;
    };
  }, [flowByDate]);

  const monthsAsc = useMemo(() => deriveMonths(points, cumFlowUpTo), [points, cumFlowUpTo]);
  const monthly = useMemo(() => [...monthsAsc].reverse(), [monthsAsc]);
  // YTD covers the current ET year only (the table and charts span every
  // snapshot). Baseline = the last month-end before this year (normally
  // December's), else this year's first month-end, whose own P&L is then null.
  const ytdView = useMemo(() => {
    const year = todayET().slice(0, 4);
    const months = monthsAsc.filter((m) => m.month.startsWith(`${year}-`));
    const prior = [...monthsAsc].reverse().find((m) => m.month < `${year}-01`);
    const baseline = prior?.nav ?? months[0]?.nav ?? 0;
    const pnl = months.reduce((s, m) => s + (m.pnl ?? 0), 0);
    return {
      year,
      pnl,
      pct: baseline ? (pnl / baseline) * 100 : 0,
      // Something to show only once a month of this year has a month-end before it.
      show: months.some((m) => m.pnl !== null),
    };
  }, [monthsAsc]);
  const dailyAsc = useMemo(
    () => [...points].sort((a, b) => a.date.localeCompare(b.date)),
    [points],
  );
  // Cumulative curve is baselined on the first snapshot rather than the first
  // month-end: deriveMonths treats each month's last snapshot as its month-end,
  // so for a single in-progress month that baseline is today and the series
  // collapses to one point at zero. Cash flows since the baseline are netted out
  // so a deposit/withdrawal doesn't step the curve.
  const cumulative = useMemo(() => {
    const base = dailyAsc[0]?.totalValue ?? 0;
    const baseFlow = cumFlowUpTo(dailyAsc[0]?.date ?? '');
    return dailyAsc.map((p) => {
      const delta = (p.totalValue - base) - (cumFlowUpTo(p.date) - baseFlow);
      return {
        date: p.date,
        label: formatDayLabel(p.date),
        cum: Math.round(delta),
        // Return on initial capital: flow-adjusted P&L over the first-snapshot
        // NAV (the header's YTD % uses the month-end NAV before this year).
        cumPct: base ? (delta / base) * 100 : 0,
      };
    });
  }, [dailyAsc, cumFlowUpTo]);
  // Daily P&L for the calendar = day-over-day change in flow-adjusted NAV. Noisy
  // intra-month (raw snapshots), but telescopes to the correct month-end totals,
  // and a wire in/out on a given day nets to ~0 rather than a false green/red.
  const pnlByDate = useMemo(() => {
    const o: Record<string, number> = {};
    let prevAdj: number | null = null;
    for (const p of [...points].sort((a, b) => a.date.localeCompare(b.date))) {
      const adj = p.totalValue - cumFlowUpTo(p.date);
      if (prevAdj !== null) o[p.date] = adj - prevAdj;
      prevAdj = adj;
    }
    return o;
  }, [points, cumFlowUpTo]);

  // YTD = sum of this year's (already flow-adjusted) monthly P&Ls, as a return
  // on the month-end NAV before the year (ytdView).
  const { pnl: ytd, pct: ytdPct } = ytdView;

  return (
    <div className="p-6 max-w-[1400px] mx-auto text-gray-100 space-y-6">
      <div className="flex items-end justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-base font-mono uppercase tracking-[0.2em] text-gray-200">History</h1>
          <p className="text-sm text-gray-500 mt-1 max-w-2xl">
            The <span className="text-gray-300">Monthly NAV</span> table uses month-end NAV changes (reconciles with your statements).
            The cumulative chart and calendar tiles use raw daily snapshots and can be noisy; both span every snapshot,
            while YTD counts only this year&apos;s months, from the month-end before the year.
            Deposits &amp; withdrawals recorded below are netted out of every P&amp;L figure.
          </p>
        </div>
        {ytdView.show && (
          <div className="text-right">
            <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">{ytdView.year} YTD P&amp;L</div>
            <div className={`text-2xl font-semibold font-mono ${pnlColor(ytd)}`}>
              {formatSignedCurrency(ytd)} <span className="text-base">({formatPercent(ytdPct)})</span>
            </div>
          </div>
        )}
      </div>

      {/* Snapshot status + manual trigger */}
      <div className="flex items-center justify-between flex-wrap gap-2 text-xs font-mono bg-gray-900/60 border border-gray-800 rounded px-3 py-2">
        <div className="text-gray-400">
          Last snapshot:{' '}
          {snap?.lastRecorded
            ? <span className="text-gray-200">{snap.lastRecorded.date} · {formatCurrency(snap.lastRecorded.totalValue)}</span>
            : <span className="text-gray-500">none yet</span>}
          {snap?.lastAttempt?.status === 'skipped' && (
            <span className="ml-3 text-yellow-400">⚠ last auto-attempt skipped: {snap.lastAttempt.blockers.join('; ')}</span>
          )}
          <span className="ml-3 text-gray-600">scheduled 10:00 PM ET daily</span>
        </div>
        <div className="flex items-center gap-3">
          {snapMsg && <span className={snapMsg.startsWith('Saved') ? 'text-emerald-400' : 'text-yellow-400'}>{snapMsg}</span>}
          <button
            onClick={snapshotNow}
            disabled={snapping}
            className="px-3 py-1 rounded bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 disabled:opacity-40"
          >
            {snapping ? 'Snapshotting…' : 'Snapshot now'}
          </button>
        </div>
      </div>

      {/* History export / merge (src/db/history-io.ts). Not a backup: the
          journal, plans, settings and most other tables travel only with a
          hand-off (MIGRATION.md) or a copy of data/portfolio.db. */}
      <div className="bg-gray-900/60 border border-gray-800 rounded px-3 py-2 text-xs font-mono space-y-2">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <span className="text-gray-400">
            Export / merge history
            <span className="ml-2 text-gray-600">
              NAV snapshots, cash entries, ideas, shadow book, broker fills and prior-year 1256 figures.
              Merging only adds what you don&apos;t already have. Not a backup: the journal, plans and
              settings move only with a hand-off.
            </span>
          </span>
          <div className="flex items-center gap-2">
            <button
              onClick={exportHistory}
              disabled={points.length === 0}
              className="px-3 py-1 rounded bg-gray-700/50 text-gray-100 hover:bg-gray-700/70 disabled:opacity-40"
            >
              Export ({points.length})
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) importHistory(f, false);
              }}
            />
            <button
              onClick={() => fileRef.current?.click()}
              disabled={importing}
              className="px-3 py-1 rounded bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 disabled:opacity-40"
            >
              {importing ? 'Merging…' : 'Import & merge'}
            </button>
          </div>
        </div>

        {importErr && <div className="text-red-400">✕ {importErr}</div>}

        {importReport && (
          <div className="space-y-1">
            <div className="text-emerald-400">
              ✓ Merged{importReport.dateRange && ` ${importReport.dateRange.first} → ${importReport.dateRange.last}`}:{' '}
              {importReport.added} added, {importReport.unchanged} already present
              {importReport.overwritten > 0 && `, ${importReport.overwritten} overwritten`}
              {importReport.cashFlowsAdded
                ? ` · ${importReport.cashFlowsAdded} cash ${importReport.cashFlowsAdded === 1 ? 'entry' : 'entries'}`
                : ''}
            </div>
            {Boolean(
              (importReport.ideaUniverseAdded ?? 0) + (importReport.ideaScansAdded ?? 0) +
              (importReport.ideaHitsAdded ?? 0) + (importReport.ideaHitsEnriched ?? 0),
            ) && (
              <div className="text-emerald-400/80">
                ✓ Ideas: {importReport.ideaUniverseAdded ?? 0} tickers, {importReport.ideaScansAdded ?? 0} scans,{' '}
                {importReport.ideaHitsAdded ?? 0} hits added
                {(importReport.ideaHitsEnriched ?? 0) > 0 && `, ${importReport.ideaHitsEnriched} enriched with memos/workups`}
              </div>
            )}
            {Boolean((importReport.shadowTradesAdded ?? 0) + (importReport.shadowTradesAdvanced ?? 0)) && (
              <div className="text-emerald-400/80">
                ✓ Shadow book: {importReport.shadowTradesAdded ?? 0} trades added
                {(importReport.shadowTradesAdvanced ?? 0) > 0 && `, ${importReport.shadowTradesAdvanced} advanced to a later state`}
              </div>
            )}
            {Boolean((importReport.fillsAdded ?? 0) + (importReport.fillsEnriched ?? 0)) && (
              <div className="text-emerald-400/80">
                ✓ Fills: {importReport.fillsAdded ?? 0} added
                {(importReport.fillsEnriched ?? 0) > 0 && `, ${importReport.fillsEnriched} gained their fees`}
                {(importReport.closedTradesRebuilt?.length ?? 0) > 0 && ` · closed trades rebuilt (${importReport.closedTradesRebuilt!.join(', ')})`}
              </div>
            )}
            {(importReport.fillConflicts ?? 0) > 0 && (
              <div className="text-yellow-400">
                ⚠ {importReport.fillConflicts} fill{(importReport.fillConflicts ?? 0) > 1 ? 's' : ''} differ from this
                machine&apos;s under the same id — kept local
              </div>
            )}
            {(importReport.fillsSkipped ?? 0) > 0 && (
              <div className="text-yellow-400">
                ⚠ {importReport.fillsSkipped} fill{(importReport.fillsSkipped ?? 0) > 1 ? 's' : ''} missing here fall inside
                this machine&apos;s own trade history (a bust its sync removed, or one the next sync fetches) — not added
              </div>
            )}
            {Boolean((importReport.taxPriorAdded ?? 0) + (importReport.taxPriorUpdated ?? 0)) && (
              <div className="text-emerald-400/80">
                ✓ Prior-year 1256 figures: {importReport.taxPriorAdded ?? 0} added, {importReport.taxPriorUpdated ?? 0} updated
              </div>
            )}
            {(importReport.taxPriorConflicts?.length ?? 0) > 0 && (
              <div className="text-yellow-400">
                ⚠ Prior-year 1256 figures differ for {importReport.taxPriorConflicts!.join(', ')} — kept local
              </div>
            )}
            {(importReport.shadowConflicts ?? 0) > 0 && (
              <div className="text-yellow-400">
                ⚠ {importReport.shadowConflicts} shadow trade{(importReport.shadowConflicts ?? 0) > 1 ? 's' : ''} closed
                differently on each machine — kept local (re-import with overwrite to take the file's version)
              </div>
            )}
            {importReport.conflicts.length > 0 && (
              <div className="text-yellow-400">
                <div>
                  ⚠ {importReport.conflicts.length} date{importReport.conflicts.length > 1 ? 's' : ''} differ and were kept as-is:
                </div>
                <ul className="ml-4 mt-1 space-y-0.5 text-gray-400">
                  {importReport.conflicts.slice(0, 5).map((c) => (
                    <li key={c.date}>
                      {c.date}: kept {formatCurrency(c.existingNav)} · file had {formatCurrency(c.incomingNav)}
                    </li>
                  ))}
                  {importReport.conflicts.length > 5 && (
                    <li>…and {importReport.conflicts.length - 5} more</li>
                  )}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Manual cash entries — deposits/withdrawals excluded from P&L */}
      <div className="bg-gray-900/60 border border-gray-800 rounded px-3 py-3 text-xs font-mono space-y-3">
        <div className="text-gray-400">
          Manual cash entries
          <span className="ml-2 text-gray-600">
            Deposits &amp; withdrawals move NAV but aren&apos;t P&amp;L — record them here and they&apos;re removed from the curve, calendar &amp; monthly table.
          </span>
        </div>

        <form onSubmit={submitFlow} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-gray-600">Date</span>
            <input
              type="date"
              value={flowDate}
              onChange={(e) => setFlowDate(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-gray-600">Type</span>
            <select
              value={flowKind}
              onChange={(e) => setFlowKind(e.target.value as 'withdrawal' | 'deposit')}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100"
            >
              <option value="withdrawal">Withdrawal (out)</option>
              <option value="deposit">Deposit (in)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-gray-600">Amount</span>
            <input
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={flowAmount}
              placeholder="50000"
              onChange={(e) => setFlowAmount(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100 w-32"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[10px] uppercase tracking-wider text-gray-600">Account</span>
            <select
              value={flowTag}
              onChange={(e) => setFlowTag(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100"
            >
              <option value="">Portfolio (untagged)</option>
              {['TS-R', 'TS-M', 'SC-4k', 'SC-M', 'CB'].map((t) => (
                <option key={t} value={t}>{t}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1 flex-1 min-w-[10rem]">
            <span className="text-[10px] uppercase tracking-wider text-gray-600">Note (optional)</span>
            <input
              type="text"
              value={flowNote}
              placeholder="wire to bank"
              onChange={(e) => setFlowNote(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-2 py-1 text-gray-100 w-full"
            />
          </label>
          <button
            type="submit"
            disabled={savingFlow}
            className="px-3 py-1 rounded bg-blue-500/30 text-blue-100 hover:bg-blue-500/40 disabled:opacity-40"
          >
            {savingFlow ? 'Adding…' : 'Add entry'}
          </button>
        </form>

        {flowErr && <div className="text-red-400">✕ {flowErr}</div>}

        {flows.length > 0 && (
          <ul className="space-y-1">
            {[...flows].reverse().map((f) => (
              <li key={f.id} className="flex items-center justify-between gap-3 border-t border-gray-800/60 pt-1">
                <span className="text-gray-400">
                  {f.date}
                  <span className={`ml-3 ${f.amount < 0 ? 'text-red-300' : 'text-emerald-300'}`}>
                    {formatSignedCurrency(f.amount)}
                  </span>
                  <span className="ml-2 text-gray-600">{f.amount < 0 ? 'withdrawal' : 'deposit'}</span>
                  {f.account_tag && <span className="ml-2 text-sky-300/80">{f.account_tag}</span>}
                  {f.note && <span className="ml-3 text-gray-500">· {f.note}</span>}
                </span>
                <button
                  onClick={() => removeFlow(f.id)}
                  className="text-gray-600 hover:text-red-400"
                  title="Delete entry"
                >
                  ✕
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {loading ? (
        <div className="text-gray-500 font-mono text-sm">Loading…</div>
      ) : points.length === 0 ? (
        <div className="text-gray-500 font-mono text-sm py-8 text-center">No history yet.</div>
      ) : (
        <>
          {/* Monthly NAV + P&L table */}
          <div className="bg-gray-900/60 border border-gray-800 rounded p-4">
            <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Monthly NAV (since first snapshot)</div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-gray-800">
                  <tr>
                    <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Month</th>
                    <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">Month-End NAV</th>
                    <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">Monthly P&amp;L</th>
                    <th className="px-3 py-2 text-right text-xs font-medium text-gray-400 uppercase">% Gain</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-800/50">
                  {monthly.map((r) => (
                    <tr key={r.month} className="hover:bg-gray-800/30">
                      <td className="px-3 py-2 font-mono text-gray-200">{r.label}</td>
                      <td className="px-3 py-2 font-mono text-right">{formatCurrency(r.nav)}</td>
                      <td className={`px-3 py-2 font-mono text-right ${r.pnl === null ? 'text-gray-600' : pnlColor(r.pnl)}`}>
                        {r.pnl === null ? '—' : formatSignedCurrency(r.pnl)}
                      </td>
                      <td className={`px-3 py-2 font-mono text-right ${r.pct === null ? 'text-gray-600' : pnlColor(r.pct)}`}>
                        {r.pct === null ? 'baseline' : formatPercent(r.pct)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Cumulative P&L (daily, $ and %) + PnL calendar */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-6">
              <div className="bg-gray-900/60 border border-gray-800 rounded p-4">
                <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Cumulative P&amp;L (daily, since first snapshot)</div>
                <ResponsiveContainer width="100%" height={300}>
                  <LineChart data={cumulative}>
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      tickLine={false}
                      axisLine={{ stroke: '#374151' }}
                      interval="preserveStartEnd"
                      minTickGap={28}
                    />
                    <YAxis tick={{ fontSize: 11, fill: '#6b7280' }} tickLine={false} axisLine={false} tickFormatter={(v) => formatCompact(v)} width={60} />
                    <Tooltip
                      contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
                      labelStyle={{ color: '#9ca3af' }}
                      formatter={(value) => [formatSignedCurrency(Number(value ?? 0)), 'Cumulative P&L']}
                      labelFormatter={(label, payload) => payload?.[0]?.payload?.date ?? label}
                    />
                    <ReferenceLine y={0} stroke="#4b5563" strokeDasharray="3 3" />
                    <Line
                      type="monotone"
                      dataKey="cum"
                      stroke={CHART_COLORS.line}
                      strokeWidth={2}
                      // Per-point dots stay legible for about a month of history;
                      // beyond that they smear into the line.
                      dot={cumulative.length <= 31 ? { r: 3, fill: CHART_COLORS.line } : false}
                      activeDot={{ r: 4 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>

              <div className="bg-gray-900/60 border border-gray-800 rounded p-4">
                <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Cumulative P&amp;L % (daily, since first snapshot)</div>
                <ResponsiveContainer width="100%" height={300}>
                  <LineChart data={cumulative}>
                    <XAxis
                      dataKey="label"
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      tickLine={false}
                      axisLine={{ stroke: '#374151' }}
                      interval="preserveStartEnd"
                      minTickGap={28}
                    />
                    <YAxis
                      tick={{ fontSize: 11, fill: '#6b7280' }}
                      tickLine={false}
                      axisLine={false}
                      tickFormatter={(v) => `${v}%`}
                      width={60}
                    />
                    <Tooltip
                      contentStyle={{ backgroundColor: '#1f2937', border: '1px solid #374151', borderRadius: 8 }}
                      labelStyle={{ color: '#9ca3af' }}
                      formatter={(value) => [formatPercent(Number(value ?? 0)), 'Cumulative P&L %']}
                      labelFormatter={(label, payload) => payload?.[0]?.payload?.date ?? label}
                    />
                    <ReferenceLine y={0} stroke="#4b5563" strokeDasharray="3 3" />
                    <Line
                      type="monotone"
                      dataKey="cumPct"
                      stroke={CHART_COLORS.line}
                      strokeWidth={2}
                      dot={cumulative.length <= 31 ? { r: 3, fill: CHART_COLORS.line } : false}
                      activeDot={{ r: 4 }}
                    />
                  </LineChart>
                </ResponsiveContainer>
              </div>
            </div>

            <div className="space-y-4">
              <PnlCalendar
                pnlByDate={pnlByDate}
                flowByDate={flowByDate}
                selected={selectedDate}
                onPick={(d) => setSelectedDate((prev) => (prev === d ? null : d))}
              />
              {selectedDate && (
                <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span className="text-xs font-mono uppercase tracking-[0.2em] text-gray-300">
                        Trades on {selectedDate}
                      </span>
                      {pnlByDate[selectedDate] !== undefined && (
                        <span className={`text-xs font-mono font-semibold ${pnlColor(pnlByDate[selectedDate])}`}>
                          Day P&amp;L: {formatSignedCurrency(pnlByDate[selectedDate])}
                        </span>
                      )}
                      {flowByDate[selectedDate] !== undefined && (
                        <span className="text-[11px] font-mono text-amber-300">
                          Cash flow: {formatSignedCurrency(flowByDate[selectedDate])}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedDate(null)}
                      className="text-xs font-mono text-gray-500 hover:text-gray-200"
                    >
                      Close ✕
                    </button>
                  </div>
                  {dayLoading ? (
                    <div className="text-xs font-mono text-gray-500 py-3">Loading trades for {selectedDate}…</div>
                  ) : dayErr ? (
                    <div className="text-xs font-mono text-red-400 py-2">{dayErr}</div>
                  ) : !dayTrades || dayTrades.length === 0 ? (
                    <div className="text-xs font-mono text-gray-500 py-2">
                      No recorded trades overlapped {selectedDate}.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs font-mono">
                        <thead>
                          <tr className="text-left text-[10px] text-gray-500 uppercase border-b border-gray-800">
                            <th className="py-1.5 pr-2">Trade</th>
                            <th className="py-1.5 pr-2">Acct</th>
                            <th className="py-1.5 pr-2">Side</th>
                            <th className="py-1.5 pr-2">Status</th>
                            <th className="py-1.5 pr-2 text-right">Net P&amp;L</th>
                            <th className="py-1.5 pr-2 text-right">R</th>
                            <th className="py-1.5 text-right">Playbook</th>
                          </tr>
                        </thead>
                        <tbody>
                          {dayTrades.map((t) => (
                            <tr
                              key={t.key}
                              onClick={() => link.publish(t.ticker, 'history')}
                              className="border-t border-gray-800/60 hover:bg-gray-800/40 cursor-pointer"
                            >
                              <td className="py-1.5 pr-2 text-gray-100 font-semibold whitespace-nowrap">{t.display}</td>
                              <td className="py-1.5 pr-2"><AccountTag tag={t.account_tag} /></td>
                              <td className={`py-1.5 pr-2 uppercase ${t.direction === 'long' ? 'text-emerald-400' : 'text-red-400'}`}>
                                {t.direction}
                              </td>
                              <td className="py-1.5 pr-2 text-gray-400 uppercase">{t.status}</td>
                              <td className={`py-1.5 pr-2 text-right whitespace-nowrap ${pnlColor(t.net)}`}>
                                {formatSignedCurrency(t.net)}
                              </td>
                              <td className={`py-1.5 pr-2 text-right whitespace-nowrap ${t.r == null ? 'text-gray-600' : pnlColor(t.r)}`}>
                                {t.r != null ? `${t.r >= 0 ? '+' : ''}${t.r.toFixed(2)}R` : '—'}
                              </td>
                              <td className="py-1.5 text-right">
                                <button
                                  type="button"
                                  onClick={(e) => { e.stopPropagation(); showInPlaybook({ trade: t.key }); }}
                                  className="text-sky-400 hover:text-sky-200 whitespace-nowrap"
                                  title="Open trade in Playbook"
                                >
                                  Open ↗
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
