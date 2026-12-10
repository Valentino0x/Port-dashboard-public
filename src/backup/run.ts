/**
 * One backup run: the work behind `npm run backup` and the backend's nightly
 * child process (src/backup/index.ts). Heavy and synchronous on purpose
 * (VACUUM INTO, integrity_check, scrypt + AES over the whole database), so it
 * never runs on the backend's own event loop.
 *
 *   1. Skip (status 'skipped', nothing written anywhere, not even backup_runs)
 *      while data/HANDOFF.json or data/TRANSFER.lock exists: this computer
 *      isn't live, or a transfer is swapping its database.
 *   2. Take the run lock (data/backup-staging/backup.lock, holding a pid; a
 *      dead pid's lock, or one over 6 h old, is broken). A second run while
 *      one holds it is 'skipped'.
 *   3. Snapshot the live database with VACUUM INTO on its own connection: one
 *      read transaction, so a consistent copy while the backend keeps writing.
 *   4. integrity_check the snapshot (src/backup/sqlite.ts says why not quick_check).
 *   5. Encrypt it with the hand-off's own writer and format (src/transfer/bundle.ts,
 *      header format 'pcc-backup'), together with copies (in staging) of
 *      everything a hand-off carries besides the database (src/transfer/collect.ts),
 *      into the backup folder under a temporary name, <name>.partial.
 *   6. Read that file back (decrypt and stream every record) and check the
 *      database entry's sha256 against the snapshot's; only then rename it to
 *      PCC-backup-<ET time>-<machine>-<id>.pccbak, retrying for about 2 minutes
 *      while OneDrive holds it (FINAL_RENAME). A file that doesn't read back is
 *      deleted and the run fails; one that reads back but can't be renamed is
 *      kept as <name>.partial (the run still counts as failed).
 *   7. Retention (src/backup/policy.ts), then delete this machine's own
 *      .partial leftovers over 6 h old (a run killed mid-write).
 *   8. Record the run in backup_runs; the staging files go on success and on failure.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { BACKUP_FORMAT, BundleError, readBundle, renameWithRetry, safeEntryPath, sha256File, writeBundle, type BundleFile } from '../transfer/bundle';
import { collectCarryFiles, DB_ENTRY } from '../transfer/collect';
import { readGuard } from '../transfer/guard';
import { backupFolderOf, BackupError, ensureBackupFolder, loadBackupConfig, LOCK_NAME, passphraseOf, type BackupConfig, type ConfigOptions } from './config';
import { listPartials } from './folder';
import { lockIsStale, readLock, type LockInfo } from './lock';
import { backupFileName, PARTIAL_SUFFIX } from './names';
import { planRetention } from './policy';
import { integrityCheck, tableCounts } from './sqlite';
import { recordRun, type BackupStatus, type BackupTrigger } from './store';

export { LOCK_STALE_MS, lockIsStale, readLock, type LockInfo } from './lock';

/** This machine's .partial backups older than this are leftovers of a killed run. */
export const PARTIAL_STALE_MS = 6 * 3_600_000;
/**
 * The final rename, after the file has been read back: by then a sync client
 * (OneDrive) or a virus scanner has had the closed file for a while and may be
 * uploading it. The run is in a process of its own, so waiting is free: waits
 * of 1 + 2 + ... + 15 s, about 2 minutes (graceful-fs waits up to 60 s for the
 * same Windows problem).
 */
export const FINAL_RENAME = { tries: 16, waitMs: 1000 };

export interface BackupResult {
  status: BackupStatus;
  trigger: BackupTrigger;
  startedAt: string;
  finishedAt: string;
  ms: number;
  /** Full path of the backup written (ok runs). */
  file: string | null;
  folder: string | null;
  bytes: number | null;
  error: string | null;
  /** Old backups retention deleted. */
  removed: string[];
  /** A backup_runs row was written for this run. */
  recorded: boolean;
  machine: string;
}

export interface RunOptions extends ConfigOptions {
  trigger?: BackupTrigger;
  log?: (line: string) => void;
  /** Test seams: run after the snapshot passed its check, and after the file was written (given its temporary name, before it is read back). */
  hooks?: {
    afterSnapshot?: (snapshot: string) => void | Promise<void>;
    afterWrite?: (file: string) => void | Promise<void>;
  };
  /** The final rename's retry budget (default FINAL_RENAME); tests shorten it. */
  finalRename?: { tries: number; waitMs: number };
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── lock ────────────────────────────────────────────────────────────────────
function acquireLock(cfg: BackupConfig, trigger: BackupTrigger): { ok: true } | { ok: false; holder: LockInfo | null } {
  fs.mkdirSync(cfg.stagingRoot, { recursive: true });
  const file = path.join(cfg.stagingRoot, LOCK_NAME);
  const mine: LockInfo = { pid: process.pid, startedAt: new Date().toISOString(), trigger, host: os.hostname() };
  for (let i = 0; i < 3; i++) {
    try {
      fs.writeFileSync(file, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const held = readLock(file);
    if (held.mtimeMs === null) continue; // released meanwhile
    if (!lockIsStale(held.info, held.mtimeMs, Date.now())) return { ok: false, holder: held.info };
    try { fs.unlinkSync(file); } catch { /* another run broke it first */ }
  }
  return { ok: false, holder: readLock(file).info };
}

function releaseLock(cfg: BackupConfig): void {
  const file = path.join(cfg.stagingRoot, LOCK_NAME);
  if (readLock(file).info?.pid === process.pid) {
    try { fs.unlinkSync(file); } catch { /* already gone */ }
  }
}

/** Everything in staging but the lock: copies left by a run that died. Only called while holding the lock. */
function sweepStaging(cfg: BackupConfig, log: (s: string) => void): void {
  for (const n of fs.readdirSync(cfg.stagingRoot)) {
    if (n === LOCK_NAME) continue;
    fs.rmSync(path.join(cfg.stagingRoot, n), { recursive: true, force: true });
    log(`removed ${n} left in ${path.basename(cfg.stagingRoot)} by an earlier run`);
  }
}

// ── steps ───────────────────────────────────────────────────────────────────
/** VACUUM INTO on a connection of its own: a single read transaction, so a consistent copy while the backend writes. */
function snapshot(dbPath: string, out: string): void {
  const db = new Database(dbPath, { fileMustExist: true, timeout: 30_000 });
  try {
    db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

/**
 * Copies of the carried files (.env, config/, notes: all small) in the run's
 * staging folder. writeBundle hashes its sources first and packs them after
 * the database, tens of seconds later; a note or config file saved in between
 * (Claude sessions and the owner keep working while the backup runs) would
 * fail the whole run as "changed while it was being packed". A file that
 * vanished since it was listed is left out.
 */
function stageCarryFiles(files: BundleFile[], dir: string, log: (s: string) => void): BundleFile[] {
  const out: BundleFile[] = [];
  for (const f of files) {
    const dest = path.join(dir, ...safeEntryPath(f.path).split('/'));
    let mtimeMs: number;
    try {
      mtimeMs = f.mtimeMs ?? fs.statSync(f.source).mtimeMs;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(f.source, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      log(`${f.path} went away while the backup ran; left out`);
      continue;
    }
    out.push({ path: f.path, source: dest, mtimeMs });
  }
  return out;
}

async function verifyBackup(file: string, passphrase: string, bundleId: string, sha256: string, bytes: number): Promise<void> {
  let back: Awaited<ReturnType<typeof readBundle>>;
  try {
    back = await readBundle(file, passphrase, null);
  } catch (e) {
    throw new BackupError(`the backup just written does not read back (${msg(e)})`);
  }
  if (back.header.format !== BACKUP_FORMAT || back.header.bundleId !== bundleId) throw new BackupError('the backup just written reads back with another header');
  const e = back.entries.find((x) => x.path === DB_ENTRY);
  if (!e || e.sha256 !== sha256 || e.size !== bytes) throw new BackupError('the backup just written reads back with a different database (checksum mismatch)');
}

function applyRetention(folder: string, machineSlug: string, justWritten: string, log: (s: string) => void): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch (e) {
    log(`retention skipped: could not list ${folder} (${msg(e)})`);
    return [];
  }
  const removed: string[] = [];
  for (const n of planRetention(names, machineSlug, justWritten).remove) {
    try {
      fs.unlinkSync(path.join(folder, n));
      removed.push(n);
    } catch (e) {
      log(`could not delete the old backup ${n} (${msg(e)}); it stays until a later run`);
    }
  }
  return removed;
}

function sweepPartials(folder: string, machineSlug: string, now: number, log: (s: string) => void): void {
  try {
    for (const p of listPartials(folder)) {
      if (p.machine !== machineSlug || now - p.mtimeMs <= PARTIAL_STALE_MS) continue;
      try {
        fs.unlinkSync(p.file);
        log(`removed ${path.basename(p.file)}, a half-written backup from a run that was stopped`);
      } catch (e) {
        log(`could not delete ${path.basename(p.file)} (${msg(e)})`);
      }
    }
  } catch { /* folder unreadable: retention already said so */ }
}

/** Delete a temporary file (and writeBundle's own), retrying while a sync client holds it; says so if it can't. */
async function removeTemp(file: string, log: (s: string) => void): Promise<void> {
  for (const f of [file, `${file}${PARTIAL_SUFFIX}`]) {
    for (let i = 1; fs.existsSync(f); i++) {
      try {
        fs.unlinkSync(f);
      } catch (e) {
        if (i >= 5) {
          log(`could not delete ${path.basename(f)} (${msg(e)}); a later run removes it`);
          break;
        }
        await new Promise((r) => setTimeout(r, 400 * i));
      }
    }
  }
}

/** Write the run's row, unless this computer has since been handed off (its database must stay as it was handed off). */
function record(cfg: BackupConfig, r: BackupResult, log: (s: string) => void): boolean {
  if (readGuard(cfg.dbPath) || !fs.existsSync(cfg.dbPath)) return false;
  let db: Database.Database | null = null;
  try {
    db = new Database(cfg.dbPath, { fileMustExist: true, timeout: 15_000 });
    recordRun(db, {
      started_at: r.startedAt, finished_at: r.finishedAt, status: r.status, trigger: r.trigger,
      file: r.file ? path.basename(r.file) : null, folder: r.folder, bytes: r.bytes, ms: r.ms, error: r.error, machine: r.machine,
    });
    return true;
  } catch (e) {
    log(`could not record the run in backup_runs (${msg(e)})`);
    return false;
  } finally {
    db?.close();
  }
}

// ── the run ─────────────────────────────────────────────────────────────────
let inFlight = false;

export async function runBackup(o: RunOptions = {}): Promise<BackupResult> {
  const trigger = o.trigger ?? 'manual';
  const log = o.log ?? ((s: string) => console.log(`[backup] ${s}`));
  const t0 = Date.now();
  const cfg = loadBackupConfig(o);
  const finish = (r: Partial<BackupResult> & { status: BackupStatus }, write: boolean): BackupResult => {
    const end = Date.now();
    const res: BackupResult = {
      trigger, startedAt: new Date(t0).toISOString(), finishedAt: new Date(end).toISOString(), ms: end - t0,
      file: null, folder: null, bytes: null, error: null, removed: [], recorded: false, machine: cfg.machineName, ...r,
    };
    if (write) res.recorded = record(cfg, res, log);
    return res;
  };

  const guard = readGuard(cfg.dbPath);
  if (guard) {
    return finish({
      status: 'skipped',
      error: guard.kind === 'handoff' ? 'this computer is handed off (data/HANDOFF.json): its database is not live here' : 'a computer transfer is in progress (data/TRANSFER.lock)',
    }, false);
  }
  if (!fs.existsSync(cfg.dbPath)) return finish({ status: 'failed', error: `no database at ${cfg.dbPath}` }, false);
  if (inFlight) return finish({ status: 'skipped', error: 'a backup is already running in this process' }, true);
  inFlight = true;
  let lock: ReturnType<typeof acquireLock>;
  try {
    lock = acquireLock(cfg, trigger);
  } catch (e) {
    inFlight = false;
    return finish({ status: 'failed', error: `could not take the backup lock (${msg(e)})` }, true);
  }
  if (!lock.ok) {
    inFlight = false;
    const h = lock.holder;
    return finish({ status: 'skipped', error: `another backup is running${h ? ` (pid ${h.pid}, ${h.trigger}, since ${h.startedAt})` : ''}` }, true);
  }

  let runDir: string | null = null;
  let tmpFile: string | null = null;
  let folder: string | null = null;
  /** The written file decrypted back with the snapshot's checksum: from then on it is never deleted. */
  let readBack = false;
  try {
    sweepStaging(cfg, log);
    const pass = passphraseOf(cfg);
    if (!pass) throw new BackupError('PCC_TRANSFER_PASSPHRASE is not set. Backups are encrypted with the hand-off passphrase: set it in .env (a first hand-off does that too)');
    folder = ensureBackupFolder(backupFolderOf(cfg));

    runDir = path.join(cfg.stagingRoot, `run-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(runDir);
    const snap = path.join(runDir, 'portfolio.db');
    let t = Date.now();
    snapshot(cfg.dbPath, snap);
    const snapBytes = fs.statSync(snap).size;
    log(`snapshot: ${(snapBytes / 1024 / 1024).toFixed(1)} MB in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    t = Date.now();
    const check = integrityCheck(snap);
    if (check !== 'ok') throw new BackupError(`the snapshot failed its integrity check: ${check}`);
    log(`integrity_check ok in ${((Date.now() - t) / 1000).toFixed(1)} s`);
    const snapSha = await sha256File(snap);
    const counts = tableCounts(snap);
    await o.hooks?.afterSnapshot?.(snap);

    const carry = collectCarryFiles({ root: cfg.root, dataDir: cfg.dataDir, envPath: cfg.envPath, memoryDir: cfg.memoryDir });
    const carried = stageCarryFiles(carry.files, path.join(runDir, 'carry'), log);
    const files: BundleFile[] = [{ path: DB_ENTRY, source: snap }, ...carried];
    const bundleId = crypto.randomUUID();
    const created = new Date();
    const createdAt = created.toISOString();
    const outFile = path.join(folder, backupFileName(created, cfg.machineSlug, bundleId.slice(0, 6)));
    // Written and read back under a temporary name; only a backup that reads back gets the real one.
    tmpFile = `${outFile}${PARTIAL_SUFFIX}`;
    const header = { format: BACKUP_FORMAT, version: 1, bundleId, createdAt, machineName: cfg.machineName };
    const manifest = {
      format: BACKUP_FORMAT,
      kind: 'backup',
      version: 1,
      bundleId,
      createdAt,
      trigger,
      note: 'A nightly backup, not a hand-off: takeover refuses it. Restore it with npm run backup:restore.',
      source: { machineName: cfg.machineName, hostname: os.hostname(), platform: process.platform },
      db: { entry: DB_ENTRY, sha256: snapSha, bytes: snapBytes, check: 'integrity_check', counts },
      carried: { files: carried.length, notes: carried.filter((f) => f.path.startsWith('claude-memory/')).length },
    };
    t = Date.now();
    const written = await writeBundle(tmpFile, pass, header, manifest, files);
    await o.hooks?.afterWrite?.(tmpFile);
    await verifyBackup(tmpFile, pass, bundleId, snapSha, snapBytes);
    readBack = true;
    const budget = o.finalRename ?? FINAL_RENAME;
    try {
      await renameWithRetry(tmpFile, outFile, budget.tries, budget.waitMs);
    } catch (e) {
      throw new BackupError(`the backup reads back, but the folder refused its final name (${msg(e)}; OneDrive or a virus scanner holding it?). `
        + `It is kept as ${path.basename(tmpFile)}: rename it to ${path.basename(outFile)} to use it`);
    }
    log(`wrote ${path.basename(outFile)} (${(written.bytes / 1024 / 1024).toFixed(1)} MB) in ${((Date.now() - t) / 1000).toFixed(1)} s and read it back OK`);

    const removed = applyRetention(folder, cfg.machineSlug, path.basename(outFile), log);
    if (removed.length) log(`removed ${removed.length} older backup(s): ${removed.join(', ')}`);
    sweepPartials(folder, cfg.machineSlug, Date.now(), log);
    return finish({ status: 'ok', file: outFile, folder, bytes: written.bytes, removed }, true);
  } catch (e) {
    // Never keep a backup that doesn't read back; never delete one that does (a later successful
    // run's sweepPartials removes it after PARTIAL_STALE_MS).
    if (tmpFile && !readBack) await removeTemp(tmpFile, log);
    const error = e instanceof BackupError || e instanceof BundleError ? e.message : `${msg(e)}`;
    log(`FAILED: ${error}`);
    return finish({ status: 'failed', folder, error }, true);
  } finally {
    try {
      if (runDir) fs.rmSync(runDir, { recursive: true, force: true });
    } catch (e) {
      log(`could not remove ${runDir} (${msg(e)}); the next run removes it`);
    }
    releaseLock(cfg);
    try { fs.rmdirSync(cfg.stagingRoot); } catch { /* not empty, or gone */ }
    inFlight = false;
  }
}
