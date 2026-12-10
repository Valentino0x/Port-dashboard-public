/**
 * Playbook trade charts (src/playbook/chart.ts, bars.ts, chart-capture.ts),
 * Phase 2. Mounted after playbookRouter, which leaves these paths to it.
 * Research and journaling only; nothing here touches orders.
 *
 *   GET  /api/playbook/trades/:key/chart?cached=1   TradeChartPayload (cached=1: no TradeStation request); 404 for an unknown trade
 *   GET  /api/playbook/charts/status                ChartCacheStatus
 *   POST /api/playbook/charts/capture               { session?: 'YYYY-MM-DD' } (default today) → CaptureResult; 409 while one runs
 *
 * Errors are `{ error, ...extra }` with the PlaybookError's status; anything
 * else is a 500 `{ error: 'chart request failed' }`. Data gaps are not errors:
 * the payload carries them as notes.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { etToday } from '../util/market-hours';
import { chartCacheStatus } from '../playbook/bars';
import { buildTradeChart } from '../playbook/chart';
import { captureSession } from '../playbook/chart-capture';
import { bodyObject, cleanDate } from '../playbook/fields';
import { getTrade } from '../playbook/trades-data';
import { PlaybookError } from '../playbook/types';

export const playbookChartsRouter = Router();

playbookChartsRouter.get('/api/playbook/trades/:key/chart', async (req: Request, res: Response) => {
  const trade = getTrade(String(req.params.key ?? ''), { marks: null });
  if (!trade) throw new PlaybookError(404, 'trade not found');
  const cached = req.query.cached === '1' || req.query.cached === 'true';
  res.json(await buildTradeChart(trade, { cachedOnly: cached }));
});

playbookChartsRouter.get('/api/playbook/charts/status', (_req: Request, res: Response) => {
  res.json(chartCacheStatus());
});

playbookChartsRouter.post('/api/playbook/charts/capture', async (req: Request, res: Response) => {
  const session = cleanDate('session', bodyObject(req.body).session) ?? etToday();
  res.json(await captureSession(session));
});

playbookChartsRouter.use('/api/playbook', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  if (err instanceof PlaybookError) { res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) }); return; }
  console.error('[playbook-charts]', err);
  res.status(500).json({ error: 'chart request failed' });
});
