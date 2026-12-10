import { useCallback, useEffect, useState } from 'react';
import type { WatchlistEntry } from '../types';

// The ticker watchlist (Playbook → Checklist). The AI Morning Brief hook that lived here was removed 2026-11-25.

export function useWatchlist(enabled = true) {
  const [entries, setEntries] = useState<WatchlistEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/watchlist');
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setEntries(await r.json());
      setError(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    refresh();
  }, [enabled, refresh]);

  const add = useCallback(async (ticker: string, note?: string) => {
    const r = await fetch('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticker, note: note ?? null }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await refresh();
  }, [refresh]);

  /** Add many tickers, refreshing only once. Returns any that failed. */
  const bulkAdd = useCallback(async (tickers: string[]): Promise<string[]> => {
    const failures: string[] = [];
    await Promise.all(tickers.map(async (t) => {
      try {
        const r = await fetch('/api/watchlist', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ticker: t, note: null }),
        });
        if (!r.ok) failures.push(t);
      } catch {
        failures.push(t);
      }
    }));
    await refresh();
    return failures;
  }, [refresh]);

  const remove = useCallback(async (ticker: string) => {
    const r = await fetch(`/api/watchlist/${encodeURIComponent(ticker)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await refresh();
  }, [refresh]);

  const clear = useCallback(async () => {
    const r = await fetch('/api/watchlist', { method: 'DELETE' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    await refresh();
  }, [refresh]);

  return { entries, loading, error, add, bulkAdd, remove, clear, refresh };
}

