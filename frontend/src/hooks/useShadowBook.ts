/**
 * Data layer for the Shadow Book tab. Polls /api/shadow/book — fast while
 * the engine is in-session with brackets working, slow otherwise.
 */
import { useCallback, useEffect, useState } from 'react';

export interface ShadowTrade {
  id: number;
  hit_id: number | null;
  scan_date: string;
  period_id: string;
  ticker: string;
  setup_key: string;
  setup_name: string;
  score: number;
  side: 'long' | 'short';
  entry_kind: 'stop' | 'limit';
  status: 'armed' | 'open' | 'closed' | 'expired';
  entry_price: number;
  stop_price: number;
  target_price: number;
  quantity: number;
  risk_usd: number;
  expires_on: string;
  armed_at: string;
  filled_at: string | null;
  fill_price: number | null;
  exited_at: string | null;
  exit_price: number | null;
  exit_reason: 'stop' | 'target' | 'manual' | null;
  resolved_by: 'quote' | 'bar' | null;
  pnl_usd: number | null;
  r_multiple: number | null;
  mfe_price: number | null;
  mae_price: number | null;
  created_at: string;
  updated_at: string;
  /** Present on armed/open rows: engine's last polled price + live R. */
  last?: number | null;
  unrealizedR?: number | null;
  /** Armed rows: would the last print trigger the entry right now? */
  triggered?: boolean | null;
  /** Armed rows: (last − entry) / entry, in %. */
  distancePct?: number | null;
  /** Closed rows: the real round trip you took on this idea, if any. */
  real?: { tripKey: string; pnl: number; openDate: string; closeDate: string; daysHeld: number } | null;
}

export interface ShadowEngineStatus {
  running: boolean;
  inSession: boolean;
  authenticated: boolean;
  watchingArmed: number;
  /** Armed rows past their window — awaiting reconciliation-night resolution. */
  staleArmed: number;
  watchingOpen: number;
  lastTickAt: string | null;
  lastError: string | null;
  /** Live fills withheld until the previous session's bar is reconciled. */
  heldForReconcile: string | null;
  pollMs: number;
  topN: number;
  riskUsd: number;
  longOnly: boolean;
}

export interface ShadowStatsRow {
  setup_key: string | null; // null = overall
  trades: number;
  wins: number;
  losses: number;
  win_rate: number | null;
  avg_r: number | null;
  total_r: number | null;
  total_pnl: number | null;
  quote_resolved: number;
}

export interface ShadowBook {
  status: ShadowEngineStatus;
  armed: ShadowTrade[];
  open: ShadowTrade[];
  closed: ShadowTrade[];
  expired: ShadowTrade[];
  stats: ShadowStatsRow[];
  /** Rows taken out of the book (never counted or watched), by reason. */
  voided?: { reason: string; count: number; closed: number; open: number }[];
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  if (!res.ok) {
    let detail = '';
    try {
      const body = (await res.json()) as { error?: string; detail?: string };
      detail = body.error ?? body.detail ?? '';
    } catch { /* non-JSON error body */ }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function useShadowBook() {
  const [book, setBook] = useState<ShadowBook | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setBook(await req<ShadowBook>('/api/shadow/book'));
    } catch { /* transient — server restarting */ }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 5s while the engine is live-watching brackets in-session, 60s otherwise.
  const active = Boolean(
    book?.status.inSession && (book.status.watchingArmed > 0 || book.status.watchingOpen > 0),
  );
  useEffect(() => {
    const t = setInterval(() => void refresh(), active ? 5_000 : 60_000);
    return () => clearInterval(t);
  }, [active, refresh]);

  const closeTrade = useCallback(async (id: number) => {
    await req<ShadowTrade>(`/api/shadow/trades/${id}/close`, { method: 'POST' });
    await refresh();
  }, [refresh]);

  return { book, error, setError, refresh, closeTrade };
}

// ── MFE/MAE excursions + exit what-ifs ──

export interface ExcursionBucket {
  key: string;
  n: number;
  withExcursion: number;
  avgR: number;
  avgMfeR: number | null;
  avgMaeR: number | null;
  hit1R: number | null;
  hit2R: number | null;
  stoppedAfter1R: number;
  whatIf: Record<string, number | null>;
  best: { strategy: string; avgR: number } | null;
}

export interface ExcursionStats {
  strategies: { key: string; label: string }[];
  overall: ExcursionBucket;
  bySide: ExcursionBucket[];
  bySetup: ExcursionBucket[];
  byScore: ExcursionBucket[];
  targetR: { setup_key: string; avgTargetR: number }[];
}

export function useShadowExcursions() {
  const [data, setData] = useState<ExcursionStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    req<ExcursionStats>('/api/shadow/excursions').then(setData).catch((e) => setError(String(e)));
  }, []);
  return { data, error };
}
