/**
 * Data layer for the Idea Engine tab. Polls scan status (fast while a scan
 * runs, slow otherwise) and refreshes the hit list when a scan completes.
 */
import { useCallback, useEffect, useRef, useState } from 'react';

export interface UniverseRow {
  id: number;
  ticker: string;
  note: string | null;
  active: number;
  added_at: string;
}

export interface ScanRow {
  id: number;
  scan_date: string;
  trigger_source: string;
  started_at: string;
  finished_at: string | null;
  status: string;
  universe_count: number;
  hit_count: number;
  cost_usd: number;
  error: string | null;
}

export interface ScanProgress {
  running: boolean;
  scanId: number | null;
  phase: 'idle' | 'bars' | 'scanning' | 'memos' | 'done' | 'error';
  done: number;
  total: number;
  detail: string;
}

export interface TradeLevels {
  entry: number | null;
  stop: number | null;
  target: number | null;
  riskReward: number | null;
}

export interface IdeaHit {
  id: number;
  scan_id: number;
  scan_date: string;
  ticker: string;
  setup_key: string;
  setup_name: string;
  score: number;
  stats: Record<string, string | number | boolean | null>;
  levels: TradeLevels | null;
  /** Weekly/monthly tags: stop-entry off the daily retest bar (older backends omit it). */
  levelsConfirm?: TradeLevels | null;
  memo_md: string | null;
  thread_md: string | null;
  memo_model: string | null;
  workup_md: string | null;
  workup_at: string | null;
  workup: { usage?: { estimated_cost_usd?: number } } | null;
  published: number;
  taken: number;
  taken_at: string | null;
  created_at: string;
}

export interface ImportResult {
  mode: 'append' | 'replace';
  count: number;
  added: string[];
  existing: string[];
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

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function useIdeas() {
  const [universe, setUniverse] = useState<UniverseRow[]>([]);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [latestScan, setLatestScan] = useState<ScanRow | null>(null);
  const [hits, setHits] = useState<IdeaHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(false);

  const refreshUniverse = useCallback(async () => {
    try {
      setUniverse(await req<UniverseRow[]>('/api/ideas/universe'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const refreshLatest = useCallback(async () => {
    try {
      const r = await req<{ scan: ScanRow | null; hits: IdeaHit[] }>('/api/ideas/latest');
      setLatestScan(r.scan);
      setHits(r.hits);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const r = await req<{ progress: ScanProgress; latest: ScanRow | null }>('/api/ideas/status');
      setProgress(r.progress);
      if (wasRunning.current && !r.progress.running) void refreshLatest(); // scan just finished
      wasRunning.current = r.progress.running;
    } catch { /* transient — server restarting */ }
  }, [refreshLatest]);

  useEffect(() => {
    void refreshUniverse();
    void refreshLatest();
    void refreshStatus();
  }, [refreshUniverse, refreshLatest, refreshStatus]);

  // Fast poll while scanning, slow heartbeat otherwise.
  useEffect(() => {
    const t = setInterval(() => void refreshStatus(), progress?.running ? 2_000 : 15_000);
    return () => clearInterval(t);
  }, [progress?.running, refreshStatus]);

  const importText = useCallback(async (text: string, replace: boolean): Promise<ImportResult> => {
    const r = await req<ImportResult>('/api/ideas/universe', json({ text, replace }));
    await refreshUniverse();
    return r;
  }, [refreshUniverse]);

  const uploadFile = useCallback(async (file: File, replace: boolean): Promise<ImportResult> => {
    const fileBase64 = await fileToBase64(file);
    const r = await req<ImportResult>('/api/ideas/universe/upload', json({ fileBase64, filename: file.name, replace }));
    await refreshUniverse();
    return r;
  }, [refreshUniverse]);

  const removeTicker = useCallback(async (ticker: string) => {
    await req(`/api/ideas/universe/${encodeURIComponent(ticker)}`, { method: 'DELETE' });
    await refreshUniverse();
  }, [refreshUniverse]);

  const toggleActive = useCallback(async (ticker: string, active: boolean) => {
    await req(`/api/ideas/universe/${encodeURIComponent(ticker)}/active`, json({ active }));
    await refreshUniverse();
  }, [refreshUniverse]);

  const runScan = useCallback(async () => {
    await req('/api/ideas/scan', { method: 'POST' });
    wasRunning.current = true;
    setProgress({ running: true, scanId: null, phase: 'bars', done: 0, total: 0, detail: 'starting…' });
  }, []);

  const patchHit = useCallback((updated: IdeaHit) => {
    setHits((hs) => hs.map((h) => (h.id === updated.id ? updated : h)));
  }, []);

  const generateMemo = useCallback(async (id: number): Promise<IdeaHit> => {
    const updated = await req<IdeaHit>(`/api/ideas/hits/${id}/memo`, { method: 'POST' });
    patchHit(updated);
    return updated;
  }, [patchHit]);

  const runWorkup = useCallback(async (id: number): Promise<IdeaHit> => {
    const updated = await req<IdeaHit>(`/api/ideas/hits/${id}/workup`, { method: 'POST' });
    patchHit(updated);
    return updated;
  }, [patchHit]);

  const togglePublished = useCallback(async (id: number, published: boolean) => {
    await req(`/api/ideas/hits/${id}/published`, json({ published }));
    setHits((hs) => hs.map((h) => (h.id === id ? { ...h, published: published ? 1 : 0 } : h)));
  }, []);

  const toggleTaken = useCallback(async (id: number, taken: boolean) => {
    await req(`/api/ideas/hits/${id}/taken`, json({ taken }));
    setHits((hs) => hs.map((h) => (h.id === id ? { ...h, taken: taken ? 1 : 0 } : h)));
  }, []);

  return {
    universe,
    progress,
    latestScan,
    hits,
    error,
    setError,
    importText,
    uploadFile,
    removeTicker,
    toggleActive,
    runScan,
    generateMemo,
    runWorkup,
    togglePublished,
    toggleTaken,
  };
}
