/**
 * Data layer for the Doji & Coil tab. Loads the last scan result on mount
 * and polls /api/doji-coil quickly while a scan is running.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export type Timeframe = 'QTR' | 'MO' | 'WK' | '2D' | '4H';
export type SignalState = 'Trigger' | 'Pullback' | 'Watch';

export interface DcSignal {
  tf: Timeframe;
  state: SignalState;
  hi: number;
  lo: number;
}

export interface DcRow {
  symbol: string;
  last: number;
  asOf: string;
  pullbackPct: number | null;
  sma50: number | null;
  sma200: number | null;
  doji: DcSignal[];
  coil: DcSignal[];
  emaNotes: string[];
  rs: { wk: '+' | '-' | null; d2: '+' | '-' | null; aligned: boolean };
  nextEarnings: string | null;
  optionsNote: string | null;
  rank: number;
}

export interface DcResult {
  asOf: string | null;
  rows: DcRow[];
  errors: { symbol: string; error: string }[];
  scanned: number;
  config: { timeframes: Timeframe[] };
}

export interface DcStatus {
  running: boolean;
  phase: 'idle' | 'bars' | 'scanning' | 'done' | 'error';
  done: number;
  total: number;
  detail: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  source: 'universe' | 'custom' | null;
  authenticated: boolean;
  result: DcResult | null;
}

const POLL_RUNNING_MS = 1_500;
const POLL_IDLE_MS = 60_000;

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export function useDojiCoil() {
  const [status, setStatus] = useState<DcStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);

  const refresh = useCallback(async () => {
    try {
      const s = await api<DcStatus>('/api/doji-coil');
      setStatus(s);
      return s;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const tick = async () => {
      const s = await refresh();
      if (!mountedRef.current) return;
      timer.current = window.setTimeout(tick, s?.running ? POLL_RUNNING_MS : POLL_IDLE_MS);
    };
    void tick();
    return () => {
      mountedRef.current = false;
      if (timer.current !== null) window.clearTimeout(timer.current);
    };
  }, [refresh]);

  const runScan = useCallback(async (symbols?: string) => {
    setError(null);
    const s = await api<DcStatus>('/api/doji-coil/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(symbols && symbols.trim() ? { symbols } : {}),
    });
    if (!mountedRef.current) return;
    setStatus(s);
    // Restart polling at the fast cadence right away.
    if (timer.current !== null) window.clearTimeout(timer.current);
    const tick = async () => {
      const next = await refresh();
      if (!mountedRef.current) return;
      timer.current = window.setTimeout(tick, next?.running ? POLL_RUNNING_MS : POLL_IDLE_MS);
    };
    timer.current = window.setTimeout(tick, POLL_RUNNING_MS);
  }, [refresh]);

  return { status, error, setError, runScan, refresh };
}
