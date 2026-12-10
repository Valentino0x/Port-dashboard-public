/**
 * Research bar store admin routes (src/research/). The probe and the fetch run
 * inside this backend, the only process that may call TradeStation (it owns
 * the rotating refresh token and the shared 429 backoff); `npm run
 * research:bars` (scripts/research/bars.ts) only calls these routes.
 *
 *   GET  /api/research/bars/status[?plan=1]  counts per tier / kind / status,
 *        the running job's progress, last errors, the probe summary, the DB
 *        file size (plan=1 adds the tier sizes the next fetch would use)
 *   POST /api/research/bars/probe {force?}    ~17 GETs, once; 202, 409 while a
 *        job runs or inside a pause window (unless force)
 *   POST /api/research/bars/fetch {tier: 'daily'|'t1'|'t2'|'all', symbols?,
 *        force?, t1From?, t2Years?}            202, 409 while a job runs
 *   POST /api/research/bars/stop               stop after the requests in flight
 *   GET  /api/research/bars/coverage[?symbol=X] one symbol's daily gaps and
 *        15-minute reconciliation, or every symbol's daily gaps
 * Research only: nothing here places, changes or cancels an order.
 */
import { Router, Request, Response } from 'express';
import {
  FETCH_TIERS, FetchTier, ResearchBusyError, ResearchRefusedError, researchStatus, startFetch, startProbe, stopResearch,
} from '../research/fetch';
import { allDailyGaps, symbolCoverage } from '../research/store/coverage';
import { getSymbol } from '../research/store/store';

export const researchRouter = Router();

function sendError(res: Response, e: unknown): Response {
  if (e instanceof ResearchBusyError) return res.status(409).json({ error: e.message, status: researchStatus() });
  if (e instanceof ResearchRefusedError) return res.status(e.status).json({ error: e.message, ...(e.until ? { until: e.until } : {}) });
  return res.status(500).json({ error: 'research bar store request failed', detail: String(e) });
}

researchRouter.get('/api/research/bars/status', (req: Request, res: Response) => {
  try {
    res.json(researchStatus({ plan: String((req.query as Record<string, unknown>)?.plan ?? '') === '1' }));
  } catch (e) {
    sendError(res, e);
  }
});

researchRouter.post('/api/research/bars/probe', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { force?: unknown };
  if (body.force !== undefined && typeof body.force !== 'boolean') return res.status(400).json({ error: 'force must be true or false' });
  try {
    res.status(202).json({ started: true, job: startProbe({ force: body.force === true }) });
  } catch (e) {
    sendError(res, e);
  }
});

researchRouter.post('/api/research/bars/fetch', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { tier?: unknown; symbols?: unknown; force?: unknown; t1From?: unknown; t2Years?: unknown };
  if (typeof body.tier !== 'string' || !FETCH_TIERS.includes(body.tier as FetchTier)) {
    return res.status(400).json({ error: `tier must be one of ${FETCH_TIERS.join(', ')}` });
  }
  if (body.symbols !== undefined && !(Array.isArray(body.symbols) && body.symbols.every((s) => typeof s === 'string' && s.trim()))) {
    return res.status(400).json({ error: 'symbols must be a list of tickers' });
  }
  if (Array.isArray(body.symbols) && !body.symbols.length) return res.status(400).json({ error: 'symbols is empty; leave it out for the whole tier' });
  if (body.force !== undefined && typeof body.force !== 'boolean') return res.status(400).json({ error: 'force must be true or false' });
  if (body.t1From !== undefined && body.t1From !== null && !(typeof body.t1From === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.t1From))) {
    return res.status(400).json({ error: 't1From must be a YYYY-MM-DD date or null' });
  }
  if (body.t2Years !== undefined && !(typeof body.t2Years === 'number' && body.t2Years > 0 && body.t2Years <= 30)) {
    return res.status(400).json({ error: 't2Years must be a number of years (0-30]' });
  }
  try {
    const job = startFetch({
      tier: body.tier as FetchTier,
      symbols: body.symbols as string[] | undefined,
      force: body.force === true,
      t1From: (body.t1From as string | null | undefined) ?? null,
      t2Years: body.t2Years as number | undefined,
    });
    res.status(202).json({ started: true, job });
  } catch (e) {
    sendError(res, e);
  }
});

researchRouter.post('/api/research/bars/stop', (_req: Request, res: Response) => {
  const stopping = stopResearch();
  res.status(stopping ? 202 : 200).json({ stopping, status: researchStatus() });
});

// No symbol: every symbol's saved daily-gap summary (rb_symbols only, no blob
// is read). One symbol: its full check, reading its month blobs one at a time
// with a yield between them, so the backend keeps answering meanwhile.
researchRouter.get('/api/research/bars/coverage', async (req: Request, res: Response) => {
  const symbol = String((req.query as Record<string, unknown>)?.symbol ?? '').trim().toUpperCase();
  try {
    if (!symbol) return res.json({ symbols: allDailyGaps() });
    if (!getSymbol(symbol)) return res.status(404).json({ error: `${symbol} is not in the research store` });
    res.json(await symbolCoverage(symbol));
  } catch (e) {
    sendError(res, e);
  }
});
