/**
 * SQLite-backed cache for completed ai-hedge-fund runs. LLM calls are expensive;
 * an identical request (same tickers, dates, analysts, model) returns the prior
 * result instantly.
 */
import { createHash } from 'crypto';
import { getDb } from '../db/schema';
import type { HedgeFundResult } from './hedgeFund';

export interface CacheKeyParts {
  tickers: string[];
  startDate: string | null;
  endDate: string | null;
  analysts: string[];
  modelName: string;
  modelProvider: string;
}

export function buildCacheKey(parts: CacheKeyParts): string {
  const normalized = {
    tickers: [...parts.tickers].map((t) => t.toUpperCase()).sort(),
    startDate: parts.startDate ?? '',
    endDate: parts.endDate ?? '',
    analysts: [...parts.analysts].sort(),
    modelName: parts.modelName,
    modelProvider: parts.modelProvider,
  };
  return createHash('sha1').update(JSON.stringify(normalized)).digest('hex');
}

export interface CachedRun {
  cacheKey: string;
  result: HedgeFundResult;
  createdAt: string;
  durationMs: number | null;
}

interface CachedRunRow {
  cache_key: string;
  result_json: string;
  created_at: string;
  duration_ms: number | null;
}

export function getCachedRun(cacheKey: string): CachedRun | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT cache_key, result_json, created_at, duration_ms FROM hedge_fund_runs WHERE cache_key = ?',
  ).get(cacheKey) as CachedRunRow | undefined;
  if (!row) return null;
  return {
    cacheKey: row.cache_key,
    result: JSON.parse(row.result_json) as HedgeFundResult,
    createdAt: row.created_at,
    durationMs: row.duration_ms,
  };
}

export function saveCachedRun(
  parts: CacheKeyParts,
  result: HedgeFundResult,
  durationMs: number,
): void {
  const db = getDb();
  const cacheKey = buildCacheKey(parts);
  db.prepare(`
    INSERT OR REPLACE INTO hedge_fund_runs
      (cache_key, tickers, start_date, end_date, analysts, model_name, model_provider, result_json, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    cacheKey,
    JSON.stringify(parts.tickers),
    parts.startDate,
    parts.endDate,
    JSON.stringify(parts.analysts),
    parts.modelName,
    parts.modelProvider,
    JSON.stringify(result),
    durationMs,
  );
}

interface RunListRow {
  id: number;
  cache_key: string;
  tickers: string;
  start_date: string | null;
  end_date: string | null;
  analysts: string;
  model_name: string | null;
  model_provider: string | null;
  created_at: string;
  duration_ms: number | null;
}

export interface RunListItem {
  id: number;
  cacheKey: string;
  tickers: string[];
  startDate: string | null;
  endDate: string | null;
  analysts: string[];
  modelName: string | null;
  modelProvider: string | null;
  createdAt: string;
  durationMs: number | null;
}

export function listRecentRuns(limit = 50): RunListItem[] {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, cache_key, tickers, start_date, end_date, analysts,
           model_name, model_provider, created_at, duration_ms
    FROM hedge_fund_runs
    ORDER BY created_at DESC
    LIMIT ?
  `).all(limit) as RunListRow[];
  return rows.map((r) => ({
    id: r.id,
    cacheKey: r.cache_key,
    tickers: JSON.parse(r.tickers),
    startDate: r.start_date,
    endDate: r.end_date,
    analysts: JSON.parse(r.analysts),
    modelName: r.model_name,
    modelProvider: r.model_provider,
    createdAt: r.created_at,
    durationMs: r.duration_ms,
  }));
}
