/**
 * Bottom Watch API (Macro tab → Crash Risk, under the index).
 *
 *   GET /api/bottom-watch -> BottomWatchSnapshot (src/bottom-watch/monitor.ts)
 */
import { Router, Request, Response } from 'express';
import { getBottomWatchSnapshot } from '../bottom-watch/monitor';

export const bottomWatchRouter = Router();

bottomWatchRouter.get('/api/bottom-watch', async (_req: Request, res: Response) => {
  try {
    res.json(await getBottomWatchSnapshot());
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute the bottom watch', detail: String(err) });
  }
});
