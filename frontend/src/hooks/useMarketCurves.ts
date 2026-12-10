import { useState, useEffect, useRef } from 'react';
import type { CurvesData } from '../types';

const POLL_INTERVAL = 5_000;

export function useMarketCurves(enabled: boolean) {
  const [data, setData] = useState<CurvesData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const hasLoadedRef = useRef(false);

  useEffect(() => {
    if (!enabled) return;

    let mounted = true;
    const fetchCurves = async () => {
      if (document.visibilityState === 'hidden') return;
      try {
        if (!hasLoadedRef.current) setLoading(true);
        const res = await fetch('/api/markets/curves');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (mounted) {
          hasLoadedRef.current = true;
          setData(json);
          setError(null);
        }
      } catch (err) {
        if (mounted) setError(String(err));
      } finally {
        if (mounted) setLoading(false);
      }
    };

    fetchCurves();
    intervalRef.current = setInterval(fetchCurves, POLL_INTERVAL);

    return () => {
      mounted = false;
      clearInterval(intervalRef.current);
    };
  }, [enabled]);

  return { data, loading, error };
}
