/**
 * Vol regime API (Macro → Vol) — VIX skew, vol-index term structure, the
 * exhaustion checklist and the SPX-after-signal scorecard.
 *
 *   GET /api/vol -> VolSnapshot (src/vol/monitor.ts), shared for a minute
 */
import { Router, Request, Response } from 'express';
import { getVolSnapshot } from '../vol/monitor';

export const volRouter = Router();

volRouter.get('/api/vol', async (_req: Request, res: Response) => {
  try {
    res.json(await getVolSnapshot());
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute vol regime', detail: String(err) });
  }
});
