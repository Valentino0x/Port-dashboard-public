/**
 * Stretch strip API (top of the Macro tab).
 *
 *   GET /api/stretch -> StretchSnapshot (src/stretch/monitor.ts)
 */
import { Router, Request, Response } from 'express';
import { getStretchSnapshot } from '../stretch/monitor';

export const stretchRouter = Router();

stretchRouter.get('/api/stretch', async (_req: Request, res: Response) => {
  try {
    res.json(await getStretchSnapshot());
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute the stretch strip', detail: String(err) });
  }
});
