/**
 * Nightly backup status (src/backup/). Read-only; runs are started by the
 * schedule or by `npm run backup`, never from here.
 *
 *   GET /api/backup/status -> BackupStatusView: last run, newest file and its
 *       age, file counts, the folder, and whether a catch-up run is due
 */
import { Router, Request, Response } from 'express';
import { backupStatus } from '../backup';

export const backupRouter = Router();

backupRouter.get('/api/backup/status', (_req: Request, res: Response) => {
  try {
    res.json(backupStatus());
  } catch (err) {
    res.status(500).json({ error: 'Failed to read the backup status', detail: String(err) });
  }
});
