/**
 * Data hooks for JACK panels. One small polling primitive (usePoll) plus a
 * refresh bus: a finished pipeline run (WS `{type:'jack'}`) or a local action
 * (adding a ticker, running the pipeline) re-fetches every live hook at once.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { jackApi, type PriceAlert } from './api';

const REFRESH_EVENT = 'jack-refresh';

/** Ask every mounted JACK hook to re-fetch now. */
export function refreshJack(): void {
  window.dispatchEvent(new Event(REFRESH_EVENT));
}

let wsWired = false;
function wireWs(): void {
  if (wsWired) return;
  wsWired = true;
  window.addEventListener('dashboard-ws-message', (ev) => {
    const msg = (ev as CustomEvent).detail as { type?: string } | undefined;
    if (msg?.type === 'jack') refreshJack();
  });
}

export interface Poll<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
}

/**
 * Fetch `fetcher()` whenever `key` changes and every `intervalMs` after that
 * (0 = no polling). `key === null` disables the hook. Data from a previous
 * key stays visible until the new fetch lands, so panels don't flash empty.
 * Paused while the window is hidden.
 */
export function usePoll<T>(key: string | null, fetcher: () => Promise<T>, intervalMs: number): Poll<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;
  const seq = useRef(0);

  const run = useCallback(async () => {
    if (key === null) return;
    const mine = ++seq.current;
    setLoading(true);
    try {
      const d = await fetchRef.current();
      if (mine === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (mine === seq.current) setError((e as Error).message);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [key]);

  useEffect(() => {
    wireWs();
    if (key === null) { setData(null); return; }
    void run();
    const onRefresh = () => { void run(); };
    window.addEventListener(REFRESH_EVENT, onRefresh);
    let timer: number | null = null;
    if (intervalMs > 0) {
      timer = window.setInterval(() => {
        if (document.visibilityState === 'visible') void run();
      }, intervalMs);
    }
    return () => {
      window.removeEventListener(REFRESH_EVENT, onRefresh);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [key, intervalMs, run]);

  return { data, error, loading, refresh: () => { void run(); } };
}

const PRICE_ALERTS_EVENT = 'jack-price-alerts';

/** Tell every price-alert list (charts, Alert rules panel) to re-fetch. */
export function priceAlertsChanged(): void {
  window.dispatchEvent(new Event(PRICE_ALERTS_EVENT));
}

/**
 * Price alerts — one symbol's, or all with `symbol === undefined`. Re-fetches
 * on a local add/delete and when one fires (WS alert of kind price-alert), so
 * a triggered level leaves the chart right away.
 */
export function usePriceAlerts(symbol: string | null | undefined): Poll<PriceAlert[]> {
  const key = symbol === null ? null : `price-alerts:${symbol ?? '*'}`;
  const poll = usePoll<PriceAlert[]>(
    key,
    () => jackApi<PriceAlert[]>(`/price-alerts${symbol ? `?symbol=${encodeURIComponent(symbol)}` : ''}`),
    60_000,
  );
  const { refresh } = poll;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    if (key === null) return;
    const onLocal = () => refreshRef.current();
    const onWs = (ev: Event) => {
      const msg = (ev as CustomEvent).detail as { type?: string; alert?: { kind?: string } } | undefined;
      if (msg?.type === 'alert' && msg.alert?.kind === 'price-alert') refreshRef.current();
    };
    window.addEventListener(PRICE_ALERTS_EVENT, onLocal);
    window.addEventListener('dashboard-ws-message', onWs);
    return () => {
      window.removeEventListener(PRICE_ALERTS_EVENT, onLocal);
      window.removeEventListener('dashboard-ws-message', onWs);
    };
  }, [key]);
  return poll;
}

/** Debounce a value (formula typing → one filter request). */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}
