import { useCallback, useEffect, useState } from 'react';
import type { Settings, AlertRow, HoldingPeriodStats, HeatData, PositionPlan, RoundTrip, TradeJournal, SetupStatsData, ContributionStats, EdgeReport, EdgeFilter, DisciplineReport } from '../types';

export async function fetchSettings(): Promise<Settings> {
  const res = await fetch('/api/settings');
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail ?? 'Failed to save settings');
  }
  return res.json();
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetchSettings().then(setSettings).catch((e) => setError(String(e)));
  }, []);
  const save = useCallback(async (patch: Partial<Settings>) => {
    const next = await updateSettings(patch);
    setSettings(next);
    return next;
  }, []);
  return { settings, error, save };
}

export async function fetchAlerts(opts?: { limit?: number; unacked?: boolean }): Promise<AlertRow[]> {
  const params = new URLSearchParams();
  if (opts?.limit) params.set('limit', String(opts.limit));
  if (opts?.unacked) params.set('unacked', '1');
  const res = await fetch(`/api/alerts?${params}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function ackAlert(id: number): Promise<void> {
  const res = await fetch(`/api/alerts/${id}/ack`, { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

export async function ackAllAlerts(): Promise<void> {
  const res = await fetch('/api/alerts/ack-all', { method: 'POST' });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
}

export async function fetchHoldingPeriod(year?: number): Promise<HoldingPeriodStats> {
  const res = await fetch(`/api/history/holding-period${year ? `?year=${year}` : ''}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

/** Name of the DOM event useWebSocket dispatches for typed (non-snapshot) messages. */
export const WS_MESSAGE_EVENT = 'dashboard-ws-message';

// ── Portfolio heat ──

export async function fetchHeat(): Promise<HeatData> {
  const res = await fetch('/api/risk/heat');
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function savePlan(input: {
  accountId: string; symbol: string;
  stopPrice?: number | null; targetPrice?: number | null; note?: string | null; setup?: string | null;
}): Promise<PositionPlan> {
  const res = await fetch('/api/positions/plan', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail ?? 'Failed to save plan');
  }
  return res.json();
}

/** Poll heat while mounted. `intervalMs` defaults to 15s (working orders are cached server-side). */
export function useHeat(enabled = true, intervalMs = 15_000) {
  const [heat, setHeat] = useState<HeatData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    fetchHeat().then((h) => { setHeat(h); setError(null); }).catch((e) => setError(String(e)));
  }, []);
  useEffect(() => {
    if (!enabled) return;
    reload();
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') reload();
    }, intervalMs);
    return () => clearInterval(t);
  }, [enabled, intervalMs, reload]);
  return { heat, error, reload };
}

// ── Discipline: the strategy review's rules against the live book ──

export async function fetchDiscipline(): Promise<DisciplineReport> {
  const res = await fetch('/api/discipline');
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export function useDiscipline(enabled = true, intervalMs = 60_000) {
  const [report, setReport] = useState<DisciplineReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    fetchDiscipline().then((r) => { setReport(r); setError(null); }).catch((e) => setError(String(e)));
  }, []);
  useEffect(() => {
    if (!enabled) return;
    reload();
    const t = setInterval(() => {
      if (document.visibilityState !== 'hidden') reload();
    }, intervalMs);
    return () => clearInterval(t);
  }, [enabled, intervalMs, reload]);
  return { report, error, reload };
}

// ── Round trips + trade journal ──

export async function fetchRoundTrips(opts: {
  year?: number; accountTag?: string; assetType?: string; symbol?: string; setup?: string;
  untagged?: boolean; page?: number; pageSize?: number;
}): Promise<{ trips: RoundTrip[]; total: number; untagged: number }> {
  const params = new URLSearchParams();
  if (opts.year) params.set('year', String(opts.year));
  if (opts.accountTag) params.set('accountTag', opts.accountTag);
  if (opts.assetType) params.set('assetType', opts.assetType);
  if (opts.symbol) params.set('symbol', opts.symbol);
  if (opts.setup) params.set('setup', opts.setup);
  if (opts.untagged) params.set('untagged', '1');
  if (opts.page) params.set('page', String(opts.page));
  if (opts.pageSize) params.set('pageSize', String(opts.pageSize));
  const res = await fetch(`/api/trades/round-trips?${params}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function saveJournal(input: {
  tripKey: string; setup?: string | null; grade?: string | null; note?: string | null;
  tags?: string[] | null; riskUsd?: number | null; ideaHitId?: number | null;
  /** The flow line the trade was taken on; null unlinks. */
  flowRef?: { tweetId: string; lineNo: number } | null;
}): Promise<TradeJournal> {
  const res = await fetch('/api/trades/journal', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.detail ?? 'Failed to save journal');
  }
  return res.json();
}

export async function fetchSetupStats(year?: number): Promise<SetupStatsData> {
  const res = await fetch(`/api/trades/setup-stats${year ? `?year=${year}` : ''}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

export async function fetchEdge(opts: { year?: number; dim?: string; filters?: EdgeFilter[]; minN?: number }): Promise<EdgeReport> {
  const params = new URLSearchParams();
  if (opts.year) params.set('year', String(opts.year));
  if (opts.dim) params.set('dim', opts.dim);
  if (opts.minN) params.set('minN', String(opts.minN));
  if (opts.filters?.length) params.set('filters', JSON.stringify(opts.filters));
  const res = await fetch(`/api/trades/edge?${params}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}

// ── P&L contribution ──

export async function fetchContribution(year?: number): Promise<ContributionStats> {
  const res = await fetch(`/api/history/contribution${year ? `?year=${year}` : ''}`);
  if (!res.ok) throw new Error(await res.text());
  return res.json();
}
