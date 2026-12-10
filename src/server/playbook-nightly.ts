/**
 * The Playbook's nightly job (src/playbook/nightly.ts, runs.ts), Phase 4.
 * Mounted after playbookChartsRouter, which leaves these paths to it.
 * Journaling and research only; nothing here touches orders.
 *
 *   GET  /api/playbook/runs?job&from&to&limit       NightlyRunsResponse (limit 1–200, default 30; newest first)
 *   GET  /api/playbook/nightly/status               NightlyStatus
 *   POST /api/playbook/nightly/run                  { job?: 'post-close' | 'evening', session?: 'YYYY-MM-DD' } → 202 { run_uid, job, run_date };
 *                                                   409 { error, run_uid } while one runs. Never alerts, never stands in for the scheduled run.
 *   GET  /api/playbook/trades/:key/marks            TradeMarksResponse (C8: one open-trade note per session; unknown key → marks [])
 *   GET  /api/playbook/candidates?for=YYYY-MM-DD    CandidateList for that session (C16); 404 when none was computed
 *
 * Errors are `{ error, ...extra }` with the PlaybookError's status; anything
 * else is a 500 `{ error: 'nightly request failed' }`.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { cleanDate, cleanEnum } from '../playbook/fields';
import { nightlyStatus, startManualRun } from '../playbook/nightly';
import type { NightlyRunsResponse, RunJob } from '../playbook/run-types';
import { candidatesFor, listRuns, marksFor } from '../playbook/runs';
import { PlaybookError } from '../playbook/types';

export const playbookNightlyRouter = Router();

const JOBS: readonly RunJob[] = ['post-close', 'evening'];

function one(query: Record<string, unknown>, k: string): string | undefined {
  const v = query[k];
  if (v === undefined || v === '') return undefined;
  if (typeof v !== 'string') throw new PlaybookError(400, `${k}: give it once`);
  return v;
}

playbookNightlyRouter.get('/api/playbook/runs', (req: Request, res: Response) => {
  const q = req.query as Record<string, unknown>;
  const job = cleanEnum('job', one(q, 'job'), JOBS) ?? undefined;
  const from = cleanDate('from', one(q, 'from')) ?? undefined;
  const to = cleanDate('to', one(q, 'to')) ?? undefined;
  const raw = one(q, 'limit');
  const limit = raw === undefined ? undefined : /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200)) throw new PlaybookError(400, 'limit: a whole number from 1 to 200');
  const out: NightlyRunsResponse = { status: nightlyStatus(), runs: listRuns({ job, from, to, limit }) };
  res.json(out);
});

playbookNightlyRouter.get('/api/playbook/nightly/status', (_req: Request, res: Response) => {
  res.json(nightlyStatus());
});

playbookNightlyRouter.post('/api/playbook/nightly/run', (req: Request, res: Response) => {
  res.status(202).json(startManualRun(req.body));
});

playbookNightlyRouter.get('/api/playbook/trades/:key/marks', (req: Request, res: Response) => {
  res.json(marksFor(String(req.params.key ?? '')));
});

playbookNightlyRouter.get('/api/playbook/candidates', (req: Request, res: Response) => {
  const forDate = cleanDate('for', one(req.query as Record<string, unknown>, 'for'));
  if (!forDate) throw new PlaybookError(400, 'for: a session date (YYYY-MM-DD) is required');
  const list = candidatesFor(forDate);
  if (!list) throw new PlaybookError(404, `no candidate list for ${forDate}`);
  res.json(list);
});

playbookNightlyRouter.use('/api/playbook', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(err); return; }
  if (err instanceof PlaybookError) { res.status(err.status).json({ error: err.message, ...(err.extra ?? {}) }); return; }
  console.error('[playbook-nightly]', err);
  res.status(500).json({ error: 'nightly request failed' });
});
