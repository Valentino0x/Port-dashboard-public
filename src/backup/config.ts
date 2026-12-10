/**
 * Where the nightly backup reads from and writes to. Read at call time (never
 * at import), from the environment first and then the repo's .env, the way the
 * hand-off reads its settings (src/transfer/cli.ts).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { parseEnvText } from '../transfer/envfile';
import { machineNameOf, nameSlug } from '../transfer/collect';
import { memoryDirFor } from '../transfer/memory';

/** The repo root, from src/backup or dist/backup alike. */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** Snapshot copies and the run lock, under the database's folder. */
export const STAGING_DIR = 'backup-staging';
export const LOCK_NAME = 'backup.lock';
/** The default folder name beside PCC_TRANSFER_DIR. */
export const DEFAULT_FOLDER_NAME = 'PCC-backup';
/** The backup process's last stdout line, for the backend that started it: this prefix, then the result as JSON. */
export const RESULT_PREFIX = '@@PCC-BACKUP-RESULT@@ ';

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupError';
  }
}

export interface BackupConfig {
  root: string;
  envPath: string;
  envFile: Map<string, string>;
  /** The live database, resolved as getDb() resolves DB_PATH. */
  dbPath: string;
  dataDir: string;
  stagingRoot: string;
  machineName: string;
  /** The machine part of this computer's backup file names. */
  machineSlug: string;
  /** Claude's notes for this repo; null = leave them out. */
  memoryDir: string | null;
}

export interface ConfigOptions {
  /** The repo root whose .env, config/ and notes are carried (default: this checkout). */
  root?: string;
  /** Claude's notes folder; null leaves them out (default: the repo's Claude Code project notes). */
  memoryDir?: string | null;
}

export function loadBackupConfig(o: ConfigOptions = {}): BackupConfig {
  const root = path.resolve(o.root ?? REPO_ROOT);
  const envPath = path.join(root, '.env');
  let envFile = new Map<string, string>();
  try {
    envFile = parseEnvText(fs.readFileSync(envPath, 'utf8'));
  } catch { /* no .env */ }
  const dbPath = path.resolve(process.env.DB_PATH || envFile.get('DB_PATH') || './data/portfolio.db');
  const dataDir = path.dirname(dbPath);
  const machineName = machineNameOf(envFile);
  return {
    root, envPath, envFile, dbPath, dataDir,
    stagingRoot: path.join(dataDir, STAGING_DIR),
    machineName,
    machineSlug: nameSlug(machineName),
    memoryDir: o.memoryDir === undefined ? memoryDirFor(root) : o.memoryDir,
  };
}

const setting = (cfg: BackupConfig, key: string): string => (process.env[key] || cfg.envFile.get(key) || '').trim();
const expandHome = (p: string) => path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()));

/** The hand-off's passphrase (PCC_TRANSFER_PASSPHRASE), or null. */
export function passphraseOf(cfg: BackupConfig): string | null {
  return process.env.PCC_TRANSFER_PASSPHRASE || cfg.envFile.get('PCC_TRANSFER_PASSPHRASE') || null;
}

export interface BackupFolder {
  dir: string | null;
  source: 'PCC_BACKUP_DIR' | 'beside PCC_TRANSFER_DIR' | null;
  /** Why there is no folder. */
  error: string | null;
}

/** PCC_BACKUP_DIR, else a PCC-backup folder next to PCC_TRANSFER_DIR. Nothing is created here. */
export function backupFolderOf(cfg: BackupConfig): BackupFolder {
  const explicit = setting(cfg, 'PCC_BACKUP_DIR');
  if (explicit) return { dir: expandHome(explicit), source: 'PCC_BACKUP_DIR', error: null };
  const transfer = setting(cfg, 'PCC_TRANSFER_DIR');
  if (transfer) return { dir: path.join(path.dirname(expandHome(transfer)), DEFAULT_FOLDER_NAME), source: 'beside PCC_TRANSFER_DIR', error: null };
  return {
    dir: null,
    source: null,
    error: 'no backup folder: set PCC_BACKUP_DIR in .env (or PCC_TRANSFER_DIR, and backups go to a PCC-backup folder beside it)',
  };
}

/** Is `inner` the same folder as `outer`, or inside it? */
export function within(inner: string, outer: string): boolean {
  const rel = path.relative(path.resolve(outer), path.resolve(inner));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Folders a sync client uploads, where a restore must never put the decrypted
 * .env and database: the backup folder, PCC_TRANSFER_DIR, and the OneDrive
 * roots Windows names in the environment (unless this checkout itself lives
 * under one: then data/restore-<time>/ is no worse than the live files beside it).
 */
export function cloudFoldersOf(cfg: BackupConfig, env: NodeJS.ProcessEnv = process.env): Array<{ dir: string; what: string }> {
  const out: Array<{ dir: string; what: string }> = [];
  const backup = backupFolderOf(cfg).dir;
  if (backup) out.push({ dir: backup, what: 'the backup folder' });
  const transfer = setting(cfg, 'PCC_TRANSFER_DIR');
  if (transfer) out.push({ dir: expandHome(transfer), what: 'the transfer folder (PCC_TRANSFER_DIR)' });
  for (const k of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const d = (env[k] ?? '').trim();
    if (d && path.isAbsolute(d) && !within(cfg.root, d)) out.push({ dir: path.resolve(d), what: `OneDrive (${k})` });
  }
  return out;
}

/**
 * The folder, created if missing, but only inside a parent that exists: a
 * cloud folder that isn't there (unplugged drive, OneDrive not set up) fails
 * the run rather than filling a local folder nobody syncs.
 */
export function ensureBackupFolder(folder: BackupFolder): string {
  if (!folder.dir) throw new BackupError(folder.error ?? 'no backup folder');
  const dir = folder.dir;
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new BackupError(`the backup folder ${dir} is a file, not a folder`);
    return dir;
  }
  if (!fs.existsSync(path.dirname(dir))) {
    throw new BackupError(`the backup folder ${dir} can't be reached: ${path.dirname(dir)} doesn't exist (drive not plugged in, or the cloud folder not set up?)`);
  }
  fs.mkdirSync(dir);
  return dir;
}
