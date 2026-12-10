/**
 * Restore = decrypt a backup into a folder of its own (data/restore-<time>/ by
 * default) and check it. It never writes the live database or any live file:
 * the folder must be new or empty and must not contain the repo or the live
 * database, and every file is created exclusively (readBundle opens with 'wx').
 * Nor may it sit in a cloud-synced folder (the backup folder, PCC_TRANSFER_DIR,
 * OneDrive): that would upload the decrypted .env and database.
 * Swapping the restored database in is left to the owner, by hand (the steps
 * are printed by `npm run backup:restore`).
 */
import fs from 'fs';
import path from 'path';
import { BACKUP_FORMAT, BundleError, readBundle, readPublicHeader, sha256File, WRONG_PASSPHRASE, type PublicHeader } from '../transfer/bundle';
import { DB_ENTRY } from '../transfer/collect';
import { BackupError, within } from './config';
import { etStamp } from './names';
import { integrityCheck, tableCounts } from './sqlite';

export const WRONG_BACKUP_PASSPHRASE = 'Could not open the backup: wrong passphrase (it is the hand-off passphrase, PCC_TRANSFER_PASSPHRASE), or the file is damaged or still syncing.';

export interface RestoreResult {
  outDir: string;
  dbFile: string;
  sha256: string;
  header: PublicHeader;
  manifest: Record<string, unknown>;
  /** 'ok', or what integrity_check found. */
  integrity: string;
  counts: Record<string, number | null>;
  /** The counts the backup recorded when it was made. */
  recordedCounts: Record<string, number | null> | null;
  files: string[];
}

export function defaultRestoreDir(dataDir: string, now = new Date()): string {
  return path.join(dataDir, `restore-${etStamp(now)}`);
}

/** Throws unless `outDir` is a safe place to extract into; returns whether it had to be created. */
export function checkRestoreDir(outDir: string, live: { dbPath: string; root: string; cloudDirs?: Array<{ dir: string; what: string }> }): boolean {
  if (within(live.dbPath, outDir) || within(live.root, outDir)) {
    throw new BackupError(`won't restore into ${outDir}: it holds the live dashboard (${within(live.root, outDir) ? live.root : live.dbPath}). Pick a new folder.`);
  }
  // config/ travels whole in every hand-off: a restored .env there would be carried along.
  if (within(outDir, path.join(live.root, 'config'))) throw new BackupError(`won't restore into ${outDir}: it is inside config/, which hand-offs carry. Pick another folder.`);
  const cloud = (live.cloudDirs ?? []).find((c) => within(outDir, c.dir));
  if (cloud) {
    throw new BackupError(`won't restore into a cloud-synced folder: ${outDir} is inside ${cloud.what} (${cloud.dir}), `
      + 'and it would upload the decrypted .env (broker keys) and an unencrypted copy of the database. Pick a local folder.');
  }
  if (!fs.existsSync(outDir)) return true;
  if (!fs.statSync(outDir).isDirectory()) throw new BackupError(`${outDir} is a file`);
  if (fs.readdirSync(outDir).length) throw new BackupError(`${outDir} is not empty; restore into a new folder`);
  return false;
}

function clearOut(outDir: string, created: boolean): void {
  try {
    if (created) fs.rmSync(outDir, { recursive: true, force: true });
    else for (const n of fs.readdirSync(outDir)) fs.rmSync(path.join(outDir, n), { recursive: true, force: true });
  } catch { /* best effort */ }
}

/** `cloudDirs`: folders never restored into (cloudFoldersOf; the CLI passes them). */
export async function restoreBackup(o: { file: string; passphrase: string; outDir: string; liveDbPath: string; root: string; cloudDirs?: Array<{ dir: string; what: string }> }): Promise<RestoreResult> {
  const file = path.resolve(o.file);
  const outDir = path.resolve(o.outDir);
  if (!fs.existsSync(file)) throw new BackupError(`no such file: ${file}`);
  let header: PublicHeader;
  try {
    header = readPublicHeader(file);
  } catch (e) {
    throw new BackupError(`${path.basename(file)} is not a backup file (${(e as Error).message})`);
  }
  if (header.format !== BACKUP_FORMAT) throw new BackupError(`${path.basename(file)} is a hand-off file, not a backup: use Takeover.cmd for it`);
  const created = checkRestoreDir(outDir, { dbPath: o.liveDbPath, root: o.root, cloudDirs: o.cloudDirs });
  fs.mkdirSync(outDir, { recursive: true });

  let read: Awaited<ReturnType<typeof readBundle>>;
  try {
    read = await readBundle(file, o.passphrase, outDir);
  } catch (e) {
    clearOut(outDir, created); // files streamed out before the tag was checked are not trustworthy
    if (e instanceof BundleError && e.message === WRONG_PASSPHRASE) throw new BackupError(WRONG_BACKUP_PASSPHRASE);
    throw e;
  }
  const fail = (why: string): never => {
    clearOut(outDir, created);
    throw new BackupError(why);
  };
  const m = read.manifest;
  if (m.kind !== 'backup' || m.format !== BACKUP_FORMAT) fail(`${path.basename(file)} decrypted, but its contents don't say it is a backup`);
  const entry = read.entries.find((e) => e.path === DB_ENTRY);
  if (!entry) fail('the backup has no database in it');
  const dbFile = path.join(outDir, ...DB_ENTRY.split('/'));
  const sha256 = await sha256File(dbFile);
  const recorded = (m.db ?? {}) as { sha256?: unknown; counts?: Record<string, number | null> };
  if (sha256 !== entry!.sha256 || (typeof recorded.sha256 === 'string' && recorded.sha256 !== sha256)) {
    fail('the restored database does not match the checksum the backup recorded');
  }
  return {
    outDir,
    dbFile,
    sha256,
    header: read.header,
    manifest: m,
    integrity: integrityCheck(dbFile),
    counts: tableCounts(dbFile),
    recordedCounts: recorded.counts && typeof recorded.counts === 'object' ? recorded.counts : null,
    files: read.entries.map((e) => e.path),
  };
}
