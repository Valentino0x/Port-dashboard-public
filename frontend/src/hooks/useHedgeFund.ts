import { useCallback, useEffect, useRef, useState } from 'react';
import type { HfAgent, HfLanguageModel, HfResult, HfSseEvent, HfFlowSummary, HfFlow } from '../types';

// ── Agents / Models ──

export function useHfAgents(enabled = true) {
  const [agents, setAgents] = useState<HfAgent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    setLoading(true);
    fetch('/api/hedge-fund/agents')
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<HfAgent[]>;
      })
      .then((d) => { if (mounted) { setAgents(d); setError(null); } })
      .catch((e) => { if (mounted) setError(String(e)); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [enabled]);

  return { agents, loading, error };
}

export function useHfModels(enabled = true) {
  const [models, setModels] = useState<HfLanguageModel[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    setLoading(true);
    fetch('/api/hedge-fund/models')
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<HfLanguageModel[]>;
      })
      .then((d) => { if (mounted) { setModels(d); setError(null); } })
      .catch((e) => { if (mounted) setError(String(e)); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [enabled]);

  return { models, loading, error };
}

// ── Run / Backtest with streaming progress ──

export interface RunOptions {
  tickers: string[];
  selectedAnalysts: string[];
  startDate?: string;
  endDate?: string;
  modelName?: string;
  modelProvider?: string;
  initialCash?: number;
  forceFresh?: boolean;
}

export interface ProgressLine {
  agent: string;
  ticker: string | null;
  status: string;
  analysis: string | null;
  timestamp: string;
}

const DECODER = new TextDecoder('utf-8');

function parseChunk(chunk: string): HfSseEvent | null {
  const lines = chunk.split('\n');
  let payload = '';
  for (const l of lines) {
    if (l.startsWith('data:')) payload += l.slice(5).trimStart();
  }
  if (!payload) return null;
  try { return JSON.parse(payload) as HfSseEvent; } catch { return null; }
}

interface UseStreamingRun {
  run: (opts: RunOptions) => Promise<void>;
  cancel: () => void;
  isRunning: boolean;
  progress: ProgressLine[];
  currentAgent: string | null;
  result: HfResult | null;
  fromCache: boolean;
  error: string | null;
}

function useStreamingRun(endpoint: '/api/hedge-fund/run' | '/api/hedge-fund/backtest'): UseStreamingRun {
  const [isRunning, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressLine[]>([]);
  const [currentAgent, setCurrentAgent] = useState<string | null>(null);
  const [result, setResult] = useState<HfResult | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  useEffect(() => () => cancel(), [cancel]);

  const run = useCallback(async (opts: RunOptions) => {
    cancel();
    setProgress([]);
    setResult(null);
    setError(null);
    setFromCache(false);
    setCurrentAgent(null);
    setRunning(true);

    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
        body: JSON.stringify(opts),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
      }
      if (!res.body) throw new Error('No response body');

      const reader = res.body.getReader();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += DECODER.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const chunk = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const ev = parseChunk(chunk);
          if (!ev) continue;
          if (ev.type === 'progress') {
            const line: ProgressLine = {
              agent: ev.agent,
              ticker: ev.ticker ?? null,
              status: ev.status,
              analysis: ev.analysis ?? null,
              timestamp: ev.timestamp ?? new Date().toISOString(),
            };
            setProgress((p) => [...p, line]);
            setCurrentAgent(ev.agent);
          } else if (ev.type === 'error') {
            setError(ev.message);
          } else if (ev.type === 'complete') {
            setResult(ev.data);
            setFromCache(Boolean(ev.fromCache));
          }
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        setError(String((err as Error).message ?? err));
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }, [endpoint, cancel]);

  return { run, cancel, isRunning, progress, currentAgent, result, fromCache, error };
}

export function useHedgeFundRun() { return useStreamingRun('/api/hedge-fund/run'); }
export function useHedgeFundBacktest() { return useStreamingRun('/api/hedge-fund/backtest'); }

// ── Flows CRUD ──

export function useHfFlows(enabled = true) {
  const [flows, setFlows] = useState<HfFlowSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);

  useEffect(() => {
    if (!enabled) return;
    let mounted = true;
    setLoading(true);
    fetch('/api/hedge-fund/flows')
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<HfFlowSummary[]>;
      })
      .then((d) => { if (mounted) { setFlows(d); setError(null); } })
      .catch((e) => { if (mounted) setError(String(e)); })
      .finally(() => { if (mounted) setLoading(false); });
    return () => { mounted = false; };
  }, [enabled, version]);

  return { flows, loading, error, refresh };
}

export async function fetchFlow(id: number): Promise<HfFlow> {
  const r = await fetch(`/api/hedge-fund/flows/${id}`);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function createFlow(payload: Partial<HfFlow> & { name: string; nodes: Array<Record<string, unknown>>; edges: Array<Record<string, unknown>> }): Promise<HfFlow> {
  const r = await fetch('/api/hedge-fund/flows', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function updateFlow(id: number, patch: Partial<HfFlow>): Promise<HfFlow> {
  const r = await fetch(`/api/hedge-fund/flows/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function duplicateFlow(id: number, name?: string): Promise<HfFlow> {
  const r = await fetch(`/api/hedge-fund/flows/${id}/duplicate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(name ? { name } : {}),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

export async function deleteFlow(id: number): Promise<void> {
  const r = await fetch(`/api/hedge-fund/flows/${id}`, { method: 'DELETE' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
}
