import { useState, useEffect, useCallback, useRef } from 'react';
import type { StirData, InflationResponse, RegimeData, FactorMonitorData, VolRegimeData, StretchData, CrashRiskData, BottomWatchData } from '../types';

export function useStir(enabled: boolean) {
  const [data, setData] = useState<StirData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/macro/stir');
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
    if (!enabled) return;
    setLoading(true);
    fetch_();
    const id = setInterval(fetch_, 5_000);
    return () => clearInterval(id);
  }, [enabled, fetch_]);

  return { data, loading, error };
}

export function useInflation(enabled: boolean) {
  const [data, setData] = useState<InflationResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetched = useRef(false);

  useEffect(() => {
    if (!enabled || fetched.current) return;
    fetched.current = true;
    setLoading(true);
    fetch('/api/macro/inflation')
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        setData(json);
        setError(null);
        // If all series are empty (no FRED key), allow retry on next tab switch
        const hasAnyData = json.cpi?.history?.length > 0 || json.pce?.history?.length > 0;
        if (!hasAnyData) fetched.current = false;
      })
      .catch((err) => {
        setError(String(err));
        fetched.current = false;
      })
      .finally(() => setLoading(false));
  }, [enabled]);

  return { data, loading, error };
}

export function useRegimes(
  enabled: boolean,
  lookback = 20,
  volWindow = 21,
) {
  const [data, setData] = useState<RegimeData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch(`/api/macro/regimes?lookback=${lookback}&vol=${volWindow}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
      setError(null);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, [lookback, volWindow]);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
    const id = setInterval(fetch_, 60_000);
    return () => clearInterval(id);
  }, [enabled, fetch_]);

  return { data, loading, error };
}

export function useFactorMonitor(enabled: boolean) {
  const [data, setData] = useState<FactorMonitorData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/factors');
      const json = await res.json().catch(() => null);
      // A config error comes back as a 500 whose detail names the file and entry.
      if (!res.ok) throw new Error(json?.detail ?? json?.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const barsLoading = data?.loadingBars != null;
  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
  }, [enabled, fetch_]);

  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') fetch_();
    }, barsLoading ? 4_000 : 60_000);
    return () => clearInterval(id);
  }, [enabled, barsLoading, fetch_]);

  return { data, loading, error, reload: fetch_ };
}

export function useVolRegime(enabled: boolean) {
  const [data, setData] = useState<VolRegimeData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/vol');
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.detail ?? json?.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const barsLoading = data?.loadingBars != null;
  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
  }, [enabled, fetch_]);

  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') fetch_();
    }, barsLoading ? 4_000 : 60_000);
    return () => clearInterval(id);
  }, [enabled, barsLoading, fetch_]);

  return { data, loading, error };
}

/** The stretch strip at the top of the Macro tab; refreshed every minute. */
export function useStretch(enabled: boolean) {
  const [data, setData] = useState<StretchData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/stretch');
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.detail ?? json?.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
    const id = setInterval(fetch_, 60_000);
    return () => clearInterval(id);
  }, [enabled, fetch_]);

  return { data, loading, error };
}

/** The Crash Risk Index (the Macro tab's Crash Risk sub-tab); every 30 s while it is open (the live reading caches quotes 30 s). */
export function useCrashRisk(enabled: boolean) {
  const [data, setData] = useState<CrashRiskData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/crash-risk');
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.detail ?? json?.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  // While VVIX / COR1M history downloads, follow progress closely.
  const barsLoading = data?.loading != null;
  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
  }, [enabled, fetch_]);

  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') fetch_();
    }, barsLoading ? 4_000 : 30_000);
    return () => clearInterval(id);
  }, [enabled, barsLoading, fetch_]);

  return { data, loading, error };
}

/** The Bottom Watch checklist under the crash index; every 30 s while open (live rows cache quotes 30 s), every 4 s while its bars download. */
export function useBottomWatch(enabled: boolean) {
  const [data, setData] = useState<BottomWatchData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetch_ = useCallback(async () => {
    try {
      const res = await fetch('/api/bottom-watch');
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.detail ?? json?.error ?? `HTTP ${res.status}`);
      setData(json);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const barsLoading = data?.loading != null;
  useEffect(() => {
    if (!enabled) return;
    setLoading(true);
    fetch_();
  }, [enabled, fetch_]);

  useEffect(() => {
    if (!enabled) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') fetch_();
    }, barsLoading ? 4_000 : 30_000);
    return () => clearInterval(id);
  }, [enabled, barsLoading, fetch_]);

  return { data, loading, error };
}
