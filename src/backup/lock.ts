/**
 * The backup run lock, data/backup-staging/backup.lock: JSON with the pid of
 * the process running a backup. Read here by the backup itself (run.ts) and by
 * a hand-off or takeover (src/transfer/cli.ts), which waits for a running
 * backup instead of killing it with the backend's process tree.
 */
import fs from 'fs';
import path from 'path';
import { pidAlive } from '../transfer/procs';
import { LOCK_NAME, STAGING_DIR } from './config';

/** A lock older than this is stale even if its pid is alive (the pid was reused). The backend kills a run after an hour. */
export const LOCK_STALE_MS = 6 * 3_600_000;

export interface LockInfo {
  pid: number;
  startedAt: string;
  trigger: string;
  host: string;
}

/** Is a lock file stale? An unreadable one is once it has sat a minute (it is written in one call). */
export function lockIsStale(info: LockInfo | null, mtimeMs: number, now: number, alive: (pid: number) => boolean = pidAlive): boolean {
  if (!info || !Number.isInteger(info.pid) || info.pid <= 0) return now - mtimeMs > 60_000;
  if (!alive(info.pid)) return true;
  const t = Date.parse(info.startedAt);
  return Number.isFinite(t) && now - t > LOCK_STALE_MS;
}

export function readLock(file: string): { info: LockInfo | null; mtimeMs: number | null } {
  let mtimeMs: number | null = null;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
    return { info: JSON.parse(fs.readFileSync(file, 'utf8')) as LockInfo, mtimeMs };
  } catch {
    return { info: null, mtimeMs };
  }
}

/** The lock file for a database's folder. */
export const lockFileFor = (dataDir: string): string => path.join(dataDir, STAGING_DIR, LOCK_NAME);

/** The backup running against the database in `dataDir` (a live, fresh lock), or null. */
export function runningBackup(dataDir: string, now = Date.now()): LockInfo | null {
  const held = readLock(lockFileFor(dataDir));
  if (held.mtimeMs === null || !held.info || lockIsStale(held.info, held.mtimeMs, now)) return null;
  return held.info;
}
