/**
 * Crash Risk Index API (top of the Macro tab).
 *
 *   GET /api/crash-risk -> CrashRiskSnapshot (src/crash-risk/monitor.ts)
 */
import { Router, Request, Response } from 'express';
import { getCrashRiskSnapshot } from '../crash-risk/monitor';

export const crashRiskRouter = Router();

crashRiskRouter.get('/api/crash-risk', async (_req: Request, res: Response) => {
  try {
    res.json(await getCrashRiskSnapshot());
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute the crash risk index', detail: String(err) });
  }
});
