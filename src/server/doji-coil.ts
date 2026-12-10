/**
 * Doji & Coil scan API — on-demand multi-timeframe scan of the Idea Engine
 * universe (or an ad-hoc symbol list), with progress while it runs and the
 * last result persisted to data/doji-coil-last.json so it survives restarts.
 *
 *   GET  /api/doji-coil                 -> { running, progress, result, error, ... }
 *   POST /api/doji-coil/run {symbols?}  -> 202 + status (409 if already running)
 *   GET  /doji-coil                     -> printable light-theme HTML of the last result
 *   GET  /doji-coil/fragment            -> table + CSS only, for embedding
 */
import fs from 'fs';
import path from 'path';
import { Router, Request, Response } from 'express';
import { env } from '../config/env';
import { activeUniverseTickers } from '../db/ideas';
import { isAuthenticated } from '../brokers/tradestation/auth';
import { makeTradeStationSource } from '../scans/doji-coil/bars';
import { defaultEarnings, defaultOptionsNotes, DATA_DIR } from '../scans/doji-coil/providers';
import { CSS, renderPage, renderTable } from '../scans/doji-coil/render';
import { DojiCoilResult, scan } from '../scans/doji-coil/scan';

const LAST_RESULT_FILE = path.join(DATA_DIR, 'doji-coil-last.json');

interface JobState {
  running: boolean;
  phase: 'idle' | 'bars' | 'scanning' | 'done' | 'error';
  done: number;
  total: number;
  detail: string;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  /** Which symbols the last run covered: the universe, or an ad-hoc list. */
  source: 'universe' | 'custom' | null;
}

let job: JobState = {
  running: false, phase: 'idle', done: 0, total: 0, detail: '',
  startedAt: null, finishedAt: null, error: null, source: null,
};
let lastResult: DojiCoilResult | null = loadLastResult();

function loadLastResult(): DojiCoilResult | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(LAST_RESULT_FILE, 'utf8')) as DojiCoilResult & { finishedAt?: string; source?: JobState['source'] };
    if (Array.isArray(parsed.rows)) {
      job = { ...job, phase: 'done', finishedAt: parsed.finishedAt ?? null, source: parsed.source ?? null };
      return parsed;
    }
  } catch { /* no prior result */ }
  return null;
}

function saveLastResult(result: DojiCoilResult): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LAST_RESULT_FILE, JSON.stringify({ ...result, finishedAt: job.finishedAt, source: job.source }));
  } catch (e) {
    console.warn('[doji-coil] could not persist result:', String(e));
  }
}

function parseSymbols(raw: unknown): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,;]+/) : [];
  return [...new Set(list.map((s) => String(s).trim().toUpperCase().replace(/^\$/, '')).filter((s) => /^[A-Z][A-Z0-9.\-/]{0,9}$/.test(s)))];
}

async function startScan(symbols: string[], source: JobState['source']): Promise<void> {
  job = {
    running: true, phase: 'bars', done: 0, total: symbols.length, detail: 'refreshing daily bars',
    startedAt: new Date().toISOString(), finishedAt: null, error: null, source,
  };
  try {
    const src = makeTradeStationSource();
    const result = await scan({
      symbols,
      getBars: src.getBars,
      prepare: src.prepare,
      getEarnings: defaultEarnings(env.FINNHUB_TOKEN || undefined),
      getOptionsNotes: defaultOptionsNotes,
      log: (m) => console.log(`[doji-coil] ${m}`),
      onProgress: (done, total, symbol, phase) => {
        job = { ...job, phase, done, total, detail: `${phase === 'bars' ? 'bars' : 'scanning'} ${symbol}` };
      },
    });
    job = { ...job, running: false, phase: 'done', finishedAt: new Date().toISOString(), detail: `${result.rows.length} candidates` };
    lastResult = result;
    saveLastResult(result);
  } catch (e) {
    job = { ...job, running: false, phase: 'error', finishedAt: new Date().toISOString(), error: String((e as Error).message ?? e) };
    console.error('[doji-coil] scan failed:', e);
  }
}

function status() {
  return { ...job, authenticated: isAuthenticated(), result: lastResult };
}

/** The newest scan result (kept current after each run) — JACK reads its states as setup tags. */
export function lastDojiCoilResult(): DojiCoilResult | null {
  return lastResult;
}

export const dojiCoilRouter = Router();

dojiCoilRouter.get('/api/doji-coil', (_req: Request, res: Response) => {
  res.json(status());
});

dojiCoilRouter.post('/api/doji-coil/run', (req: Request, res: Response) => {
  if (job.running) return res.status(409).json({ ...status(), error: 'a scan is already running' });
  if (!isAuthenticated()) return res.status(400).json({ error: 'TradeStation is not authenticated' });
  const custom = parseSymbols((req.body ?? {}).symbols);
  const symbols = custom.length ? custom : activeUniverseTickers();
  if (!symbols.length) return res.status(400).json({ error: 'no symbols — add tickers to the Idea Engine universe or pass symbols' });
  void startScan(symbols, custom.length ? 'custom' : 'universe');
  res.status(202).json(status());
});

dojiCoilRouter.get('/doji-coil', (_req: Request, res: Response) => {
  if (!lastResult) return res.status(404).type('text').send('No Doji & Coil scan yet — run one from the dashboard tab.');
  res.type('html').send(renderPage(lastResult));
});

dojiCoilRouter.get('/doji-coil/fragment', (_req: Request, res: Response) => {
  if (!lastResult) return res.status(404).type('text').send('No Doji & Coil scan yet.');
  res.type('html').send(`<style>${CSS}</style>${renderTable(lastResult)}`);
});
