/**
 * Idea Engine API — universe management (paste/upload), scan trigger +
 * progress, ranked hits with memos, and the on-demand full workup.
 * Self-contained router mounted in app.ts (same pattern as reportcard.ts).
 */
import { Router, Request, Response } from 'express';
import {
  addScanCost,
  addTickers,
  getHit,
  hitsForScan,
  latestFinishedScan,
  listScans,
  listUniverse,
  recentHits,
  setTaken,
  removeTicker,
  replaceUniverse,
  setPublished,
  setTickerActive,
  HitRow,
} from '../db/ideas';
import { parseHitPlans, saveMemo } from '../db/ideas';
import { parseTickerText, parseTickerUpload } from '../ideas/universe';
import { getScanProgress, runIdeaScan } from '../ideas/scanner';
import { BarsVerifyBusyError, barsVerifyStatus, runBarsVerify } from '../ideas/bars';
import { generateTechnicalMemo } from '../ideas/memo';
import { runFullWorkup } from '../ideas/workup';
import { SETUPS } from '../ideas/setups';
import { SetupHit, TradeLevels } from '../ideas/types';

export const ideasRouter = Router();

const NO_LEVELS: TradeLevels = { entry: null, stop: null, target: null, riskReward: null };

/** Hit row → API shape: stats_json/workup_json parsed for the frontend. */
function serializeHit(row: HitRow) {
  const { stats_json, workup_json, ...rest } = row;
  let plans: ReturnType<typeof parseHitPlans> = { stats: {}, levels: null, levelsConfirm: null };
  try {
    plans = parseHitPlans(stats_json);
  } catch { /* leave defaults */ }
  let workup: unknown = null;
  if (workup_json) {
    try { workup = JSON.parse(workup_json); } catch { /* leave null */ }
  }
  return { ...rest, ...plans, workup };
}

// ── Universe ──

ideasRouter.get('/api/ideas/universe', (_req: Request, res: Response) => {
  res.json(listUniverse());
});

// Paste import: { text, replace? } — accepts newline/comma/space lists or CSV.
ideasRouter.post('/api/ideas/universe', (req: Request, res: Response) => {
  try {
    const { text, replace } = (req.body ?? {}) as { text?: string; replace?: boolean };
    if (!text || typeof text !== 'string') return res.status(400).json({ error: 'text required' });
    const tickers = parseTickerText(text);
    if (tickers.length === 0) return res.status(400).json({ error: 'no valid tickers found in the pasted text' });
    if (replace) {
      const { count } = replaceUniverse(tickers);
      return res.json({ mode: 'replace', count, added: tickers, existing: [] });
    }
    const { added, existing } = addTickers(tickers);
    res.json({ mode: 'append', count: listUniverse().length, added, existing });
  } catch (e) {
    res.status(500).json({ error: 'universe import failed', detail: String(e) });
  }
});

// File upload: { fileBase64, filename, replace? } — .xlsx/.xlsm/.csv/.txt.
ideasRouter.post('/api/ideas/universe/upload', async (req: Request, res: Response) => {
  try {
    const { fileBase64, filename, replace } = (req.body ?? {}) as {
      fileBase64?: string; filename?: string; replace?: boolean;
    };
    if (!fileBase64 || !filename) return res.status(400).json({ error: 'fileBase64 and filename required' });
    const tickers = await parseTickerUpload(Buffer.from(fileBase64, 'base64'), filename);
    if (tickers.length === 0) return res.status(400).json({ error: `no valid tickers found in ${filename}` });
    if (replace) {
      const { count } = replaceUniverse(tickers);
      return res.json({ mode: 'replace', count, added: tickers, existing: [] });
    }
    const { added, existing } = addTickers(tickers);
    res.json({ mode: 'append', count: listUniverse().length, added, existing });
  } catch (e) {
    res.status(400).json({ error: 'file import failed', detail: String(e) });
  }
});

ideasRouter.delete('/api/ideas/universe/:ticker', (req: Request, res: Response) => {
  const ticker = String(req.params.ticker).toUpperCase();
  const ok = removeTicker(ticker);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ removed: ticker });
});

ideasRouter.post('/api/ideas/universe/:ticker/active', (req: Request, res: Response) => {
  const { active } = (req.body ?? {}) as { active?: boolean };
  if (typeof active !== 'boolean') return res.status(400).json({ error: 'active (boolean) required' });
  const ticker = String(req.params.ticker).toUpperCase();
  const ok = setTickerActive(ticker, active);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ ticker, active });
});

// ── Setups (metadata for the dashboard) ──

ideasRouter.get('/api/ideas/setups', (_req: Request, res: Response) => {
  res.json(SETUPS.map(({ key, name, description }) => ({ key, name, description })));
});

// ── Scans ──

ideasRouter.get('/api/ideas/status', (_req: Request, res: Response) => {
  res.json({ progress: getScanProgress(), latest: latestFinishedScan() });
});

ideasRouter.post('/api/ideas/scan', (_req: Request, res: Response) => {
  if (getScanProgress().running) return res.status(409).json({ error: 'a scan is already running' });
  // Scheduled scans wait for a running verify (scanner.ts); a manual one is refused instead.
  if (barsVerifyStatus().running) return res.status(409).json({ error: 'a bar verify is running; scan after it', status: barsVerifyStatus() });
  runIdeaScan('manual').catch((err) => console.error('[ideas] manual scan failed:', String(err)));
  res.json({ started: true });
});

// ── Bar cache verify (split heal, src/ideas/bars.ts) ──

// Refetch whole and compare stored daily bars with TradeStation's, inside the
// backend (TradeStation rotates its refresh token on use, so a separate
// process fetching would log the backend out). Body { dryRun?, symbols? };
// default every stored symbol but the futures roots, paced like the nightly
// refresh. Answers when the run is done (minutes for the whole universe);
// GET …/status reports progress meanwhile. One run at a time, and not during a scan.
ideasRouter.post('/api/ideas/bars/verify', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { dryRun?: unknown; symbols?: unknown };
  if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return res.status(400).json({ error: 'dryRun must be true or false' });
  if (body.symbols !== undefined && !(Array.isArray(body.symbols) && body.symbols.every((s) => typeof s === 'string'))) {
    return res.status(400).json({ error: 'symbols must be a list of tickers' });
  }
  // An explicit empty list is a mistake, not "everything" (leave symbols out for every stored symbol).
  if (Array.isArray(body.symbols) && !(body.symbols as string[]).some((s) => s.trim())) {
    return res.status(400).json({ error: 'symbols is empty; leave it out to verify every stored symbol' });
  }
  if (barsVerifyStatus().running) return res.status(409).json({ error: 'a bar verify is already running', status: barsVerifyStatus() });
  if (getScanProgress().running) return res.status(409).json({ error: 'an idea scan is running (it verifies its own slice); try again after it' });
  try {
    res.json(await runBarsVerify({ dryRun: body.dryRun === true, symbols: body.symbols as string[] | undefined }));
  } catch (e) {
    if (e instanceof BarsVerifyBusyError) return res.status(409).json({ error: e.message, status: barsVerifyStatus() });
    res.status(500).json({ error: 'bar verify failed', detail: String(e) });
  }
});

ideasRouter.get('/api/ideas/bars/verify/status', (_req: Request, res: Response) => {
  res.json(barsVerifyStatus());
});

ideasRouter.get('/api/ideas/scans', (_req: Request, res: Response) => {
  res.json(listScans(30));
});

// Latest finished scan + its ranked hits.
ideasRouter.get('/api/ideas/latest', (_req: Request, res: Response) => {
  const scan = latestFinishedScan();
  if (!scan) return res.json({ scan: null, hits: [] });
  res.json({ scan, hits: hitsForScan(scan.id).map(serializeHit) });
});

// Idea history across nights.
ideasRouter.get('/api/ideas/history', (_req: Request, res: Response) => {
  res.json(recentHits(200).map(serializeHit));
});

// ── Hits / memos / workup ──

ideasRouter.get('/api/ideas/hits/:id', (req: Request, res: Response) => {
  const row = getHit(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'not found' });
  res.json(serializeHit(row));
});

ideasRouter.post('/api/ideas/hits/:id/published', (req: Request, res: Response) => {
  const { published } = (req.body ?? {}) as { published?: boolean };
  if (typeof published !== 'boolean') return res.status(400).json({ error: 'published (boolean) required' });
  const ok = setPublished(Number(req.params.id), published);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ id: Number(req.params.id), published });
});

// Generate (or regenerate) the technical memo for one hit on demand — for
// hits that ranked below the nightly top-N.
ideasRouter.post('/api/ideas/hits/:id/memo', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const row = getHit(id);
  if (!row) return res.status(404).json({ error: 'not found' });
  try {
    const parsed = parseHitPlans(row.stats_json);
    const hit: SetupHit = {
      ticker: row.ticker,
      setupKey: row.setup_key,
      setupName: row.setup_name,
      score: row.score,
      stats: parsed.stats,
      levels: parsed.levels ?? NO_LEVELS,
      levelsConfirm: parsed.levelsConfirm,
    };
    const memo = await generateTechnicalMemo(hit, row.scan_date);
    saveMemo(id, memo.memoMd, memo.threadMd, memo.model);
    addScanCost(row.scan_id, memo.usage?.estimated_cost_usd);
    res.json(serializeHit(getHit(id)!));
  } catch (e) {
    res.status(500).json({ error: 'memo generation failed', detail: String(e) });
  }
});

const inFlightWorkups = new Set<number>();

// Full workup: web-search catalysts + optional hedge-fund agents + synthesis.
// Synchronous response (typically 1–3 minutes) — the frontend shows progress state.
ideasRouter.post('/api/ideas/hits/:id/workup', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const row = getHit(id);
  if (!row) return res.status(404).json({ error: 'not found' });
  if (inFlightWorkups.has(id)) return res.status(409).json({ error: 'workup already running for this idea' });
  inFlightWorkups.add(id);
  try {
    const result = await runFullWorkup(id);
    addScanCost(row.scan_id, result.usage?.estimated_cost_usd);
    res.json(serializeHit(getHit(id)!));
  } catch (e) {
    res.status(500).json({ error: 'workup failed', detail: String(e) });
  } finally {
    inFlightWorkups.delete(id);
  }
});

// "I took this" — marks the hit so real round trips on that ticker in the
// following week link back to it (journal suggestion + shadow-vs-real column).
ideasRouter.post('/api/ideas/hits/:id/taken', (req: Request, res: Response) => {
  const { taken } = (req.body ?? {}) as { taken?: boolean };
  if (typeof taken !== 'boolean') return res.status(400).json({ error: 'taken (boolean) required' });
  const ok = setTaken(Number(req.params.id), taken);
  if (!ok) return res.status(404).json({ error: 'not found' });
  res.json({ id: Number(req.params.id), taken });
});
