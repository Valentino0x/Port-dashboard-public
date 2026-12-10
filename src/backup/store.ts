/**
 * backup_runs: one row per backup attempt (src/backup/run.ts writes it from
 * the backup process; the backend writes it only for a run that died before
 * it could). Created lazily on whatever connection is handed in (the
 * src/calendar/schema.ts pattern), since the backup process opens the
 * database itself rather than through getDb(). A log: it travels with the
 * database but never blocks a takeover.
 */
import type Database from 'better-sqlite3';

export type BackupStatus = 'ok' | 'failed' | 'skipped';
export type BackupTrigger = 'cron' | 'catch-up' | 'manual';
export const TRIGGERS: BackupTrigger[] = ['cron', 'catch-up', 'manual'];

const DDL = `
  CREATE TABLE IF NOT EXISTS backup_runs (
    id          INTEGER PRIMARY KEY,
    started_at  TEXT NOT NULL,          -- ISO UTC
    finished_at TEXT,                   -- ISO UTC
    status      TEXT NOT NULL,          -- 'ok' | 'failed' | 'skipped'
    trigger     TEXT NOT NULL,          -- 'cron' | 'catch-up' | 'manual'
    file        TEXT,                   -- the backup's file name (ok runs)
    folder      TEXT,                   -- the folder it was written to
    bytes       INTEGER,
    ms          INTEGER,
    error       TEXT,
    machine     TEXT                    -- the computer that ran it (the table travels in hand-offs)
  );
  CREATE INDEX IF NOT EXISTS idx_backup_runs_started ON backup_runs(started_at);
`;

let ensured: Database.Database | null = null;

/** Create the table on this handle once; returns the handle. */
export function ensureBackupTable(db: Database.Database): Database.Database {
  if (ensured === db) return db;
  db.exec(DDL);
  ensured = db;
  return db;
}

export interface BackupRunRow {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: BackupStatus;
  trigger: BackupTrigger;
  file: string | null;
  folder: string | null;
  bytes: number | null;
  ms: number | null;
  error: string | null;
  machine: string | null;
}

export function recordRun(db: Database.Database, r: Omit<BackupRunRow, 'id'>): number {
  const info = ensureBackupTable(db).prepare(`
    INSERT INTO backup_runs (started_at, finished_at, status, trigger, file, folder, bytes, ms, error, machine)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.started_at, r.finished_at, r.status, r.trigger, r.file, r.folder, r.bytes, r.ms, r.error, r.machine);
  return Number(info.lastInsertRowid);
}

/** Readers never create the table (a read-only connection can't): no table reads as no runs. */
function hasTable(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'backup_runs'").get();
}

export function recentRuns(db: Database.Database, limit = 10): BackupRunRow[] {
  if (!hasTable(db)) return [];
  return db.prepare('SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT ?').all(limit) as BackupRunRow[];
}

export interface RunFacts {
  lastRun: BackupRunRow | null;
  lastOk: BackupRunRow | null;
  /** The latest ok/failed attempts, newest first (skipped runs left out). */
  attempts: BackupRunRow[];
  /** Failed attempts since the newest ok one. */
  failuresInARow: number;
}

export function runFacts(db: Database.Database): RunFacts {
  if (!hasTable(db)) return { lastRun: null, lastOk: null, attempts: [], failuresInARow: 0 };
  const t = db;
  const lastRun = (t.prepare('SELECT * FROM backup_runs ORDER BY started_at DESC, id DESC LIMIT 1').get() as BackupRunRow | undefined) ?? null;
  const lastOk = (t.prepare("SELECT * FROM backup_runs WHERE status = 'ok' ORDER BY finished_at DESC, id DESC LIMIT 1").get() as BackupRunRow | undefined) ?? null;
  const attempts = t.prepare("SELECT * FROM backup_runs WHERE status IN ('ok', 'failed') ORDER BY started_at DESC, id DESC LIMIT 20").all() as BackupRunRow[];
  let failuresInARow = 0;
  for (const a of attempts) {
    if (a.status !== 'failed') break;
    failuresInARow++;
  }
  return { lastRun, lastOk, attempts, failuresInARow };
}

export const msOf = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : null;
};
