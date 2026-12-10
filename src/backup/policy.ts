/**
 * The nightly backup's decisions, pure and tested (tests/backup.test.ts):
 * which old files to delete, whether a catch-up run is due, and when to alert.
 */
import { isoWeekId } from '../util/market-hours';
import { parseBackupName, type BackupName } from './names';

const HOUR = 3_600_000;

/** The newest backups always kept. */
export const KEEP_NEWEST = 7;
/** Older weeks that keep one backup each (their newest), beyond the weeks the newest already cover. */
export const KEEP_WEEKS = 4;
/** The catch-up runs once the newest successful backup is older than this. */
export const DUE_AFTER_MS = 26 * HOUR;
/** No successful backup for this long (with the backend up a while) raises the alert. */
export const ALERT_NO_OK_MS = 48 * HOUR;
export const ALERT_MIN_UPTIME_MS = 2 * HOUR;

export interface RetentionPlan {
  keep: string[];
  remove: string[];
  /** Names left alone because they aren't this machine's backups (other computers' files, anything else). */
  ignored: string[];
}

/**
 * Which of a folder's files to delete. Only this machine's backups (exact name
 * pattern, machine part equal to `machine`) are considered; everything else is
 * ignored, never removed. Of those, keep the newest KEEP_NEWEST; then, going
 * back week by week (ISO weeks of the ET date), the newest backup of each of
 * the next KEEP_WEEKS older weeks that have one and that no kept file covers
 * yet: a week with no backup is skipped, so after a gap (the computer off for
 * a trip) older weeks are kept, not only the last 4 calendar weeks. The file
 * just written is always kept. With one backup a night that is about seven
 * days of dailies plus a month or so of weeklies, 11 files at most.
 */
export function planRetention(names: string[], machine: string, justWritten: string | null, keepNewest = KEEP_NEWEST, keepWeeks = KEEP_WEEKS): RetentionPlan {
  const mine: BackupName[] = [];
  const ignored: string[] = [];
  for (const n of names) {
    const p = parseBackupName(n);
    if (p && p.machine === machine) mine.push(p);
    else ignored.push(n);
  }
  // Newest first; the id breaks a tie within one second.
  mine.sort((a, b) => (a.stamp === b.stamp ? b.id.localeCompare(a.id) : b.stamp.localeCompare(a.stamp)));
  const keep = new Set<string>(mine.slice(0, keepNewest).map((p) => p.name));
  const covered = new Set(mine.slice(0, keepNewest).map((p) => isoWeekId(p.date)));
  let weeks = 0;
  for (const p of mine.slice(keepNewest)) {
    if (weeks >= keepWeeks) break;
    const w = isoWeekId(p.date);
    if (covered.has(w)) continue;
    covered.add(w);
    keep.add(p.name); // the first one met in a week is its newest
    weeks++;
  }
  if (justWritten && mine.some((p) => p.name === justWritten)) keep.add(justWritten);
  return {
    keep: mine.filter((p) => keep.has(p.name)).map((p) => p.name),
    remove: mine.filter((p) => !keep.has(p.name)).map((p) => p.name),
    ignored,
  };
}

/** After n failed attempts in a row, the catch-up waits about n hours (at most 4) before the next try. */
export function retryGapMs(failuresInARow: number): number {
  if (failuresInARow <= 0) return 0;
  return Math.min(failuresInARow, 4) * HOUR - 10 * 60_000;
}

export interface DueInput {
  now: number;
  /** When the newest successful backup finished; null = none on record. */
  lastOkAt: number | null;
  /** When the newest attempt (ok or failed) started; null = none. */
  lastAttemptAt: number | null;
  /** Failed attempts since the newest successful one. */
  failuresInARow: number;
  /** A run is under way. */
  running?: boolean;
}

/** Is a catch-up backup due? The nightly cron runs regardless; this is the hourly tick's question. */
export function backupDue(s: DueInput): { due: boolean; reason: string } {
  if (s.running) return { due: false, reason: 'a backup is running' };
  if (s.lastOkAt !== null && s.now - s.lastOkAt <= DUE_AFTER_MS) {
    return { due: false, reason: `the newest successful backup is ${hoursText(s.now - s.lastOkAt)} old` };
  }
  const why = s.lastOkAt === null ? 'no successful backup on record' : `the newest successful backup is ${hoursText(s.now - s.lastOkAt)} old`;
  const gap = retryGapMs(s.failuresInARow);
  if (gap > 0 && s.lastAttemptAt !== null && s.now - s.lastAttemptAt < gap) {
    return { due: false, reason: `${why}; ${s.failuresInARow} failed attempt(s) in a row, the next try waits until ${new Date(s.lastAttemptAt + gap).toISOString()}` };
  }
  return { due: true, reason: why };
}

export interface AlertInput {
  now: number;
  /** When this backend started. */
  upSince: number;
  lastOkAt: number | null;
  /** The latest attempts, newest first (skipped runs left out). */
  attempts: Array<{ status: 'ok' | 'failed'; error: string | null }>;
}

/** The backup alert to raise now, or null: the last two attempts failed, or nothing succeeded in 48 h while the backend has been up over 2 h. */
export function backupAlert(s: AlertInput): { title: string; body: string } | null {
  const [a, b] = s.attempts;
  const lastOk = s.lastOkAt === null ? 'There is no successful backup on record.' : `The newest successful backup is ${hoursText(s.now - s.lastOkAt)} old.`;
  if (a?.status === 'failed' && b?.status === 'failed') {
    return {
      title: 'Backup failed twice in a row',
      body: `${lastOk} Last error: ${(a.error ?? 'unknown').slice(0, 300)}. See npm run backup:status.`,
    };
  }
  if (s.now - s.upSince > ALERT_MIN_UPTIME_MS && (s.lastOkAt === null || s.now - s.lastOkAt > ALERT_NO_OK_MS)) {
    return {
      title: 'No backup in 48 hours',
      body: `${lastOk}${a?.status === 'failed' && a.error ? ` Last error: ${a.error.slice(0, 300)}.` : ''} See npm run backup:status.`,
    };
  }
  return null;
}

function hoursText(ms: number): string {
  const h = ms / HOUR;
  return h < 48 ? `${Math.max(0, Math.round(h))} h` : `${Math.round(h / 24)} days`;
}
