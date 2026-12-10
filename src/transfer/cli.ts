/**
 * Move the dashboard between computers (see MIGRATION.md).
 *
 *   npm run handoff           on the computer you are leaving
 *   npm run takeover          on the computer you are moving to
 *   npm run transfer:status   where things stand
 *
 * Handoff stops the dashboard, packs the database, .env, config/ and Claude's
 * notes into one encrypted .pccx file in the transfer folder (a cloud-synced
 * folder or a USB drive), and locks this computer. Takeover picks the newest
 * file that decrypts, proves nothing on this computer would be lost, backs up,
 * swaps it in, keeps the fresher broker logins, pulls code, and starts the
 * dashboard. Only one computer is ever live (guard.ts).
 *
 * Nothing taken from a transfer file's public header is trusted before the
 * file decrypts, and no path is ever built from it.
 */
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { HANDOFF_FILE, HandoffMarker, LOCK_FILE, readGuard, TransferLock } from './guard';
import { BACKUP_FORMAT, BundleError, BundleFile, PublicHeader, readBundle, readPublicHeader, sha256File, TRANSFER_FORMAT, writeBundle, WRONG_PASSPHRASE } from './bundle';
import { CERT_FILES, collectCarryFiles, DB_ENTRY, EXTRA_DATA_FILES, machineNameOf, nameSlug } from './collect';
import { ask, askHidden, interactive, UserError } from './prompt';
import { mergeEnv, parseEnvText, setEnvKey } from './envfile';
import { findLocalOnly } from './containment';
import { loadState, newerToken, readHandoff, saveState, STATE_FILE, TokenMeta, TransferState, writeFileAtomic, writeJsonAtomic } from './state';
import { memoryDirFor, mergeMemory } from './memory';
import * as procs from './procs';
import * as git from './git';
import { runningBackup } from '../backup/lock';

const BUNDLE_RE = /^PCC-.+\.pccx$/i;
const KEEP_BUNDLES = 3;
const KEEP_BACKUPS = 3;
const MAX_TRIES = 6;
/** Files the other computer needs from GitHub before it can take over. */
const TOOL_FILES = ['src/transfer/cli.ts', 'src/transfer/guard.ts', 'Takeover.cmd'];

/** Not an error: there was simply nothing to do (exit code 0). */
class Done extends Error {}

// ── output ──────────────────────────────────────────────────────────────────
const out = (s = '') => process.stdout.write(`${s}\n`);
const ok = (s: string) => out(`  [ok] ${s}`);
const warn = (s: string) => out(`  [!]  ${s}`);
const info = (s: string) => out(`       ${s}`);
const step = (s: string) => out(`\n== ${s}`);
/** Strip control characters from anything that came from a file or another computer. */
const clean = (s: unknown) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, 100);
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;
const money = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function ago(iso: string): string {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (m < 0) return 'in the future (check the clocks)';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}
const list = (xs: string[], max = 8) => (xs.length > max ? `${xs.slice(0, max).join(', ')} (+${xs.length - max} more)` : xs.join(', '));

// ── args ────────────────────────────────────────────────────────────────────
export const USAGE = `Move the dashboard between computers (see MIGRATION.md)

  npm run handoff            leaving this computer   (or double-click Handoff.cmd)
  npm run takeover           arriving here           (or double-click Takeover.cmd)
  npm run transfer:status    where things stand

Takeover options:   npm run takeover -- [file.pccx] [options]
  file.pccx          use this transfer file, not the newest (or drag it onto Takeover.cmd)
  --reclaim          use this computer again without a new file (its data as of its hand-off)
  --discard-local    replace this computer's data although it has records the file lacks
  --force            accept a file older than this computer's own hand-off
  --no-pull          don't git pull      --no-start   don't start the dashboard

Handoff options:    npm run handoff -- [options]
  --snapshot-now     record today's NAV snapshot first, even before the close
  --allow-dirty      hand off although code here is not committed/pushed
  --force            hand off although another computer's file is waiting here
  --no-start         if the hand-off fails, don't restart the dashboard

Both:  --dir <folder>  use this transfer folder     --yes  answer "yes" to questions`;

const VALUE_FLAGS = new Set(['dir', 'root', 'memory-dir']);
const COMMON_FLAGS = ['dir', 'yes', 'root', 'memory-dir', 'no-procs', 'no-git', 'no-snapshot', 'no-memory'];
const CMD_FLAGS: Record<string, string[]> = {
  handoff: ['snapshot-now', 'allow-dirty', 'force', 'no-start'],
  takeover: ['reclaim', 'discard-local', 'force', 'no-pull', 'no-start', 'open-desktop'],
  status: [],
};
type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]): { cmd: string; positional: string[]; flags: Flags } {
  const [cmd = 'status', ...rest] = argv;
  const flags: Flags = {};
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const k = a.slice(2, eq > 0 ? eq : undefined);
    if (eq > 0) flags[k] = a.slice(eq + 1);
    else if (VALUE_FLAGS.has(k) && rest[i + 1] !== undefined) flags[k] = rest[++i];
    else flags[k] = true;
  }
  return { cmd, positional, flags };
}

// ── prompts ─────────────────────────────────────────────────────────────────
/** --yes answers routine questions; questions that guard against losing work need a typed answer or their own flag. */
async function confirm(question: string, flags: Flags, opts: { defaultYes?: boolean; yesFlag?: boolean; nonInteractive?: string } = {}): Promise<boolean> {
  const { defaultYes = false, yesFlag = true } = opts;
  if (yesFlag && flags.yes) return true;
  if (!interactive()) throw new UserError(opts.nonInteractive ?? `${question} - re-run with --yes to confirm`);
  const a = (await ask(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'}`)).toLowerCase();
  return a ? a.startsWith('y') : defaultYes;
}

// ── context ─────────────────────────────────────────────────────────────────
interface Ctx {
  flags: Flags;
  root: string;
  dataDir: string;
  dbPath: string;
  envPath: string;
  envText: string;
  env: Map<string, string>;
  machineName: string;
  noProcs: boolean;
  noGit: boolean;
}

function loadCtx(flags: Flags): Ctx {
  const root = path.resolve(String(flags.root ?? process.cwd()));
  if (!fs.existsSync(path.join(root, 'package.json'))) {
    throw new UserError(`Run this inside the portfolio-dashboard folder (no package.json in ${root}).`);
  }
  const envPath = path.join(root, '.env');
  const envText = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
  const env = parseEnvText(envText);
  const dbPath = path.resolve(root, env.get('DB_PATH') || './data/portfolio.db');
  const dataDir = path.dirname(dbPath);
  fs.mkdirSync(dataDir, { recursive: true });
  const machineName = machineNameOf(env);
  return { flags, root, dataDir, dbPath, envPath, envText, env, machineName, noProcs: !!flags['no-procs'], noGit: !!flags['no-git'] };
}

function saveEnvKey(ctx: Ctx, key: string, value: string): void {
  ctx.envText = setEnvKey(ctx.envText, key, value);
  writeFileAtomic(ctx.envPath, ctx.envText);
  ctx.env = parseEnvText(ctx.envText);
}

const expandHome = (p: string) => path.resolve(p.replace(/^~(?=$|[\\/])/, os.homedir()));

function suggestFolders(): string[] {
  const home = os.homedir();
  const cands = [process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial,
    path.join(home, 'Dropbox'), path.join(home, 'Google Drive'), 'G:\\My Drive', path.join(home, 'iCloudDrive')];
  const seen = new Set<string>();
  return cands.filter((c): c is string => !!c && fs.existsSync(c) && !seen.has(c.toLowerCase()) && !!seen.add(c.toLowerCase()))
    .map((c) => path.join(c, 'PCC-transfer'));
}

/** Warn about anything in the transfer folder that is not an (encrypted) transfer file. */
function warnLooseFiles(dir: string): void {
  let loose: string[] = [];
  try {
    // Nightly backups (.pccbak, src/backup/) are encrypted too, should PCC_BACKUP_DIR point here.
    loose = fs.readdirSync(dir).filter((n) => !BUNDLE_RE.test(n) && !/\.(pccx|pccbak)\.partial$/i.test(n) && !/\.pccbak$/i.test(n) && !/^desktop\.ini$/i.test(n) && !n.startsWith('.'));
  } catch {
    return;
  }
  if (!loose.length) return;
  warn(`The transfer folder also holds files that are NOT encrypted: ${clean(list(loose, 5))}`);
  info('If they are an old manual copy (portfolio.db, env-additions.txt...) they contain your broker');
  info('logins - delete them, and empty the cloud recycle bin.');
}

async function askFolder(ctx: Ctx, mustExist: boolean, why = ''): Promise<string> {
  if (why) warn(why);
  else {
    out('\n  Pick the transfer folder: somewhere both computers can reach, like a');
    out('  OneDrive / Dropbox / Google Drive folder, or a folder on a USB drive.');
    out('  Transfer files written there are encrypted. This is asked once per computer.');
  }
  for (;;) {
    const sugg = suggestFolders();
    sugg.forEach((s, i) => info(`${i + 1}) ${s}`));
    const a = await ask(sugg.length ? 'Folder (number or path; Enter to stop)' : 'Folder path (Enter to stop)');
    if (!a) throw new UserError('Stopped. Plug in the drive or let the cloud folder sync, then run this again.');
    const dir = expandHome(/^\d+$/.test(a) && sugg[Number(a) - 1] ? sugg[Number(a) - 1] : a);
    if (mustExist && !fs.existsSync(dir)) {
      warn(`Not found: ${dir}`);
      continue;
    }
    fs.mkdirSync(dir, { recursive: true });
    saveEnvKey(ctx, 'PCC_TRANSFER_DIR', dir);
    ok(`Saved PCC_TRANSFER_DIR in .env (${dir})`);
    return dir;
  }
}

async function transferDir(ctx: Ctx, mustExist: boolean): Promise<string> {
  const flagDir = typeof ctx.flags.dir === 'string' && ctx.flags.dir ? ctx.flags.dir : '';
  const saved = flagDir || process.env.PCC_TRANSFER_DIR || ctx.env.get('PCC_TRANSFER_DIR') || '';
  let dir = saved ? expandHome(saved) : '';
  if (!dir) dir = await askFolder(ctx, mustExist);
  else if (!fs.existsSync(dir)) {
    if (!mustExist && flagDir) fs.mkdirSync(dir, { recursive: true });
    else if (interactive() && !flagDir) dir = await askFolder(ctx, mustExist, `Transfer folder not found: ${dir} (drive not plugged in, or a different drive letter?)`);
    else if (!mustExist) fs.mkdirSync(dir, { recursive: true });
    else throw new UserError(`Transfer folder not found: ${dir}\n       Plug in the drive or let the cloud folder sync, or pass --dir <folder>.`);
  }
  warnLooseFiles(dir);
  return dir;
}

async function passphrase(ctx: Ctx, mode: 'new' | 'existing'): Promise<{ value: string; prompted: boolean }> {
  const p = process.env.PCC_TRANSFER_PASSPHRASE || ctx.env.get('PCC_TRANSFER_PASSPHRASE');
  if (p) return { value: p, prompted: false };
  if (mode === 'existing') return { value: await askHidden('Transfer passphrase (the one you set on the other computer)'), prompted: true };
  out('\n  Choose a transfer passphrase. Transfer files are encrypted with it because');
  out('  they hold your broker logins and API keys. Use 12+ characters (a few words is');
  out('  easiest), and keep it in your password manager: you type it once on each other');
  out("  computer. It is saved in this computer's .env (which is not in git).");
  const a = await askHidden('New passphrase');
  if (a.length < 12) throw new UserError('the passphrase must be at least 12 characters');
  if (a.includes("'") && a.includes('"') && a.includes('`')) throw new UserError("the passphrase can't contain all three quote characters ' \" `");
  if ((await askHidden('Type it again')) !== a) throw new UserError('the two passphrases did not match');
  saveEnvKey(ctx, 'PCC_TRANSFER_PASSPHRASE', a);
  ok('Saved PCC_TRANSFER_PASSPHRASE in .env');
  return { value: a, prompted: true };
}

// ── database helpers (direct better-sqlite3: the app's getDb() is guarded) ──
interface DbSummary {
  lastSnapshot?: { date: string; nav: number };
  lastScan?: string;
  shadowTrades?: number;
  tokens: TokenMeta[];
}

function dbSummary(dbPath: string): DbSummary {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  const get = <T>(sql: string): T | undefined => {
    try {
      return db.prepare(sql).get() as T | undefined;
    } catch {
      return undefined;
    }
  };
  try {
    const snap = get<{ date: string; total_value: number }>('SELECT date, total_value FROM portfolio_snapshots ORDER BY date DESC LIMIT 1');
    let tokens: TokenMeta[] = [];
    try {
      tokens = db.prepare('SELECT broker, expires_at, refresh_expires_at FROM auth_tokens').all() as TokenMeta[];
    } catch { /* no tokens table */ }
    return {
      lastSnapshot: snap ? { date: snap.date, nav: snap.total_value } : undefined,
      lastScan: get<{ d: string }>("SELECT MAX(scan_date) AS d FROM idea_scans WHERE status = 'done'")?.d,
      shadowTrades: get<{ n: number }>('SELECT COUNT(*) AS n FROM shadow_trades')?.n,
      tokens,
    };
  } finally {
    db.close();
  }
}

function describeDb(s: DbSummary): string {
  const parts = [];
  if (s.lastSnapshot) parts.push(`last snapshot ${clean(s.lastSnapshot.date)} (NAV ${money(s.lastSnapshot.nav)})`);
  if (s.lastScan) parts.push(`latest scan ${clean(s.lastScan)}`);
  if (s.shadowTrades !== undefined) parts.push(`${s.shadowTrades.toLocaleString('en-US')} shadow trades`);
  return parts.join(', ') || 'empty';
}

function schwabLine(t: TokenMeta | undefined): string | null {
  if (!t?.refresh_expires_at) return null;
  const days = (t.refresh_expires_at - Date.now()) / 86_400_000;
  if (days < 0) return 'Schwab login has EXPIRED - log in again at https://127.0.0.1:3000/auth/schwab';
  if (days < 2) return `Schwab login expires in ${Math.max(1, Math.round(days * 24))} h - renew at https://127.0.0.1:3000/auth/schwab`;
  return null;
}

/** Flush the WAL into the main file (so its hash means something), check it, and hash it. */
async function checkpointAndHash(dbPath: string): Promise<{ sha256: string; bytes: number }> {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const ck = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    if (ck[0]?.busy) throw new UserError('the database is still open in another program - close it and retry');
    const qc = db.pragma('quick_check', { simple: true });
    if (qc !== 'ok') throw new UserError(`this computer's database failed its integrity check (${clean(qc)}) - stopping`);
  } finally {
    db.close();
  }
  return { sha256: await sha256File(dbPath), bytes: fs.statSync(dbPath).size };
}

function quickCheck(dbPath: string): void {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const qc = db.pragma('quick_check', { simple: true });
    if (qc !== 'ok') throw new UserError(`the database copy failed its integrity check (${clean(qc)})`);
  } finally {
    db.close();
  }
}

// ── locks ───────────────────────────────────────────────────────────────────
const lockPath = (ctx: Ctx) => path.join(ctx.dataDir, LOCK_FILE);

/** Is `pid` a running transfer command (not just any process that reused the number)? */
function transferRunning(pid: number): boolean {
  if (pid === process.pid) return false;
  try {
    return procs.listProcs().some((p) => p.pid === pid && /transfer[\\/]cli\.ts/i.test(p.cmd));
  } catch {
    return procs.pidAlive(pid); // can't tell - be careful
  }
}

/** Take the transfer lock exclusively; throws if another transfer holds it. */
function acquireLock(ctx: Ctx, op: TransferLock['op'], s: string): void {
  const lock: TransferLock = { op, startedAt: new Date().toISOString(), pid: process.pid, step: s };
  try {
    fs.writeFileSync(lockPath(ctx), JSON.stringify(lock, null, 2), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    throw new UserError('Another transfer is running on this computer right now. Let it finish, then try again.');
  }
}

function setStep(ctx: Ctx, s: string, backupDir?: string): void {
  const g = readGuard(ctx.dbPath);
  if (g?.kind !== 'lock' || g.lock?.pid !== process.pid) return; // not ours
  const lock: TransferLock = { ...g.lock, step: s };
  if (backupDir) lock.backupDir = backupDir;
  writeJsonAtomic(lockPath(ctx), lock);
}

function releaseLock(ctx: Ctx): void {
  const g = readGuard(ctx.dbPath);
  if (g?.kind === 'lock' && (!g.lock || g.lock.pid === process.pid)) {
    try { fs.unlinkSync(lockPath(ctx)); } catch { /* already gone */ }
  }
}

function sweepStaging(ctx: Ctx): void {
  for (const n of fs.existsSync(ctx.dataDir) ? fs.readdirSync(ctx.dataDir) : []) {
    if (n === 'transfer-staging' || n.startsWith('transfer-staging-')) fs.rmSync(path.join(ctx.dataDir, n), { recursive: true, force: true });
  }
}

// ── transfer files ──────────────────────────────────────────────────────────
interface BundleRef {
  file: string;
  header: PublicHeader;
}

/**
 * Transfer files in a folder (headers validated, not yet authenticated), newest
 * first. A nightly backup (src/backup/) is never listed, even when one was
 * renamed to .pccx: its header says 'pcc-backup', and that header is bound into
 * the file's GCM tag, so a backup can't pass for a hand-off and still open.
 */
function listBundles(dir: string): BundleRef[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => BUNDLE_RE.test(n));
  } catch { /* missing folder */ }
  const refs: BundleRef[] = [];
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      const header = readPublicHeader(file);
      if (header.format === TRANSFER_FORMAT) refs.push({ file, header });
    } catch { /* not a transfer file, or still syncing */ }
  }
  return refs.sort((a, b) => Date.parse(b.header.createdAt) - Date.parse(a.header.createdAt));
}

const knownIds = (st: TransferState) => new Set([st.lastImport?.bundleId, st.lastExport?.bundleId, ...st.lineage].filter((x): x is string => !!x));

/**
 * A transfer file from another computer that this one has not taken over yet:
 * not in this computer's history, newer than anything it last exported or
 * imported, and (when a passphrase is given) actually opening with it — so a
 * junk file in the folder can never make a computer think it is behind.
 */
async function waitingFile(dir: string, st: TransferState, pass: string | null): Promise<BundleRef | null> {
  const known = knownIds(st);
  const since = Math.max(Date.parse(st.lastImport?.createdAt ?? '') || 0, Date.parse(st.lastExport?.at ?? '') || 0);
  for (const b of listBundles(dir).filter((x) => !known.has(x.header.bundleId) && Date.parse(x.header.createdAt) > since).slice(0, 3)) {
    if (!pass) return b;
    try {
      await readBundle(b.file, pass, null);
      return b;
    } catch {
      warn(`Ignoring ${path.basename(b.file)}: it does not open with your passphrase.`);
    }
  }
  return null;
}

/**
 * Delete this history's older transfer files beyond the newest few. Only files
 * whose id is in this computer's own lineage are ever removed, so a file planted
 * in the folder (which can't be authenticated without the passphrase) can never
 * push a real one out.
 */
function pruneBundles(dir: string, st: TransferState, keepFile: string): string[] {
  const known = knownIds(st);
  const removed: string[] = [];
  for (const b of listBundles(dir).filter((x) => known.has(x.header.bundleId)).slice(KEEP_BUNDLES)) {
    if (path.resolve(b.file) === path.resolve(keepFile)) continue;
    try {
      fs.unlinkSync(b.file);
      removed.push(path.basename(b.file));
    } catch { /* sync client holding it */ }
  }
  return removed;
}

// ── backups ─────────────────────────────────────────────────────────────────
interface BackupEntry {
  original: string;
  /** Where the old copy was saved; null when nothing existed before (rollback deletes the new file). */
  saved: string | null;
  mode: 'moved' | 'copied';
}
interface BackupRecord {
  createdAt: string;
  reason: string;
  entries: BackupEntry[];
}

class Backup {
  readonly record: BackupRecord;
  constructor(readonly dir: string, reason: string) {
    fs.mkdirSync(dir, { recursive: true });
    this.record = { createdAt: new Date().toISOString(), reason, entries: [] };
    this.save();
  }
  private save() {
    writeJsonAtomic(path.join(this.dir, 'backup.json'), this.record);
  }
  private savedPath(original: string, root: string) {
    const rel = path.relative(root, original);
    return path.join(this.dir, rel.startsWith('..') ? path.basename(original) : rel);
  }
  get savedSomething(): boolean {
    return this.record.entries.some((e) => e.saved);
  }
  move(original: string, root: string) {
    if (!fs.existsSync(original)) return;
    const saved = this.savedPath(original, root);
    fs.mkdirSync(path.dirname(saved), { recursive: true });
    fs.renameSync(original, saved);
    this.record.entries.push({ original, saved, mode: 'moved' });
    this.save();
  }
  /** Record (and copy) a file before it is overwritten or created. */
  before(original: string, root: string) {
    if (this.record.entries.some((e) => e.original === original)) return;
    if (fs.existsSync(original)) {
      const saved = this.savedPath(original, root);
      fs.mkdirSync(path.dirname(saved), { recursive: true });
      fs.copyFileSync(original, saved);
      this.record.entries.push({ original, saved, mode: 'copied' });
    } else {
      this.record.entries.push({ original, saved: null, mode: 'copied' });
    }
    this.save();
  }
}

/** Undo an interrupted takeover from its backup record. */
function rollback(backupDir: string): string[] {
  const done: string[] = [];
  let rec: BackupRecord;
  try {
    rec = JSON.parse(fs.readFileSync(path.join(backupDir, 'backup.json'), 'utf8')) as BackupRecord;
  } catch {
    return done;
  }
  const aside = path.join(backupDir, `rolled-back-${Date.now()}`);
  for (const e of [...rec.entries].reverse()) {
    if (fs.existsSync(e.original)) {
      fs.mkdirSync(aside, { recursive: true });
      fs.renameSync(e.original, path.join(aside, path.basename(e.original)));
    }
    if (e.saved && fs.existsSync(e.saved)) {
      fs.mkdirSync(path.dirname(e.original), { recursive: true });
      if (e.mode === 'moved') fs.renameSync(e.saved, e.original);
      else fs.copyFileSync(e.saved, e.original);
    }
    done.push(e.original);
  }
  return done;
}

/** Keep the newest few takeover backups; backups of deliberately discarded data are kept until the user deletes them. */
function pruneBackups(dataDir: string, keep: string): void {
  const root = path.join(dataDir, 'transfer-backups');
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory() && !d.endsWith('-discarded')).sort().reverse();
  } catch {
    return;
  }
  for (const d of dirs.slice(KEEP_BACKUPS)) {
    const full = path.join(root, d);
    if (path.resolve(full) !== path.resolve(keep)) fs.rmSync(full, { recursive: true, force: true });
  }
}

const stamp = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
const slug = nameSlug;

/** Takeover never uses a nightly backup: it holds no hand-off lineage, and this computer may be the one that made it. */
const backupRefusal = (file: string) => `${clean(path.basename(file))} is a nightly backup (npm run backup), not a hand-off - takeover never uses one.\n`
  + "       To look inside it without touching this computer's data: npm run backup:restore -- <file>\n"
  + '       To move computers: double-click Handoff.cmd on the other computer, then Takeover.cmd here.';

/** A previous handoff/takeover that died midway: undo what it did so this run starts clean. */
function recoverInterrupted(ctx: Ctx): void {
  const g = readGuard(ctx.dbPath);
  if (g?.kind === 'lock') {
    const l = g.lock;
    if (l && transferRunning(l.pid) && !ctx.flags.force) {
      throw new UserError(`Another transfer is running on this computer (${l.op}, step "${l.step}"). Let it finish.\n`
        + '       If no transfer window is open, re-run with --force to clean up.');
    }
    warn(`A previous ${l?.op ?? 'transfer'} was interrupted${l ? ` at step "${clean(l.step)}"` : ''}. Cleaning up first.`);
    if (l?.op === 'takeover' && l.backupDir) {
      const restored = rollback(l.backupDir);
      if (restored.length) ok(`Put back ${restored.length} file(s) from ${path.relative(ctx.root, l.backupDir)}`);
    }
    try { fs.unlinkSync(lockPath(ctx)); } catch { /* gone */ }
  }
  sweepStaging(ctx);
}

/** How long a hand-off or takeover waits for a running backup before giving up (a 430 MB one takes a few minutes). */
const BACKUP_WAIT_MS = 15 * 60_000;

/**
 * A nightly backup runs as a child of the backend, so stopping the backend's
 * process tree would kill it mid-write (an unencrypted snapshot left in
 * data/backup-staging/, a half-written file in the cloud folder). Wait for it
 * instead; a backup that starts from here on skips, since TRANSFER.lock is held.
 */
async function waitForBackup(ctx: Ctx): Promise<void> {
  let b = runningBackup(ctx.dataDir);
  if (!b) return;
  warn(`A backup is running (pid ${b.pid}, ${clean(String(b.trigger))}, since ${when(b.startedAt)}) - waiting for it to finish.`);
  const until = Date.now() + BACKUP_WAIT_MS;
  while (b && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 2000));
    b = runningBackup(ctx.dataDir);
  }
  if (b) {
    throw new UserError(`A backup is still running (pid ${b.pid}) after ${BACKUP_WAIT_MS / 60_000} minutes - let it finish`
      + ' (npm run backup:status), then run this again.');
  }
  ok('The backup finished');
}

/** Stop this repo's backend for a transfer; refuses (without stopping anything) if other programs use the database. */
async function stopDashboard(ctx: Ctx): Promise<boolean> {
  if (ctx.noProcs) return false;
  await waitForBackup(ctx);
  try {
    const before = procs.findBackend(ctx.root);
    const exclude = new Set((before?.tree ?? []).map((p) => p.pid));
    const users = procs.dbUsers(ctx.root, ctx.dbPath, exclude);
    for (const u of users.advisory) warn(`${u.what} can open this database. It is not locked by a transfer - don't write through it on a handed-off computer.`);
    if (users.blocking.length) {
      throw new UserError(`These programs are using the database; close them and retry:\n${users.blocking.map((u) => `       - ${clean(u.what)}`).join('\n')}`);
    }
    const stopped = await procs.stopBackend(ctx.root);
    if (stopped?.server) ok(`Stopped the dashboard backend (pid ${stopped.server.pid})`);
    else if (stopped) ok("Stopped VS Code's waiting backend task (its dashboard was not running)");
    if (await procs.apiAnswers()) {
      throw new UserError('The dashboard still answers on http://localhost:8080 but could not be stopped -\n'
        + '       close its "PCC backend" window (or the desktop app) and retry.');
    }
    return !!stopped?.server;
  } catch (e) {
    if (e instanceof procs.ProcError) throw new UserError(e.message);
    throw e;
  }
}

function restartAfterFailure(ctx: Ctx, wasRunning: boolean): void {
  if (!wasRunning || ctx.flags['no-start'] || ctx.noProcs) return;
  try {
    procs.startBackend(ctx.root);
    warn("Restarted the dashboard here with this computer's own data.");
  } catch (e) {
    warn(`Could not restart the dashboard (${clean((e as Error).message)}) - start it as usual.`);
  }
}

// ── ET helpers ──────────────────────────────────────────────────────────────
function et(d = new Date()): { date: string; minutes: number; weekend: boolean } {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(d).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: (Number(p.hour) % 24) * 60 + Number(p.minute), weekend: p.weekday === 'Sat' || p.weekday === 'Sun' };
}

async function maybeSnapshot(ctx: Ctx): Promise<void> {
  if (ctx.flags['no-snapshot'] || ctx.noProcs) return;
  const now = et();
  const st = await procs.fetchJson<{ lastRecorded?: { date?: string } | null }>('http://localhost:8080/api/history/snapshot-status');
  if (!st) {
    if (!now.weekend) {
      warn("The dashboard isn't running here, so today's NAV snapshot can't be checked or recorded.");
      info('To record it, stop now (Ctrl+C), start the dashboard, wait for it to load, and run Handoff again.');
    }
    return;
  }
  if (st.lastRecorded?.date === now.date) return;
  const closed = now.weekend || now.minutes >= 16 * 60 + 15;
  if (!closed && !ctx.flags['snapshot-now']) {
    warn("Today's NAV snapshot isn't recorded yet (it's taken at 10 PM ET by whichever computer is running).");
    if (!interactive() || !(await confirm('Record it now with intraday values?', ctx.flags, { yesFlag: false }))) {
      info('Continuing without it. If no computer runs tonight, today will have no snapshot.');
      return;
    }
  }
  const r = await procs.fetchJson<{ status: string; date?: string; nav?: number; blockers?: string[] }>(
    'http://localhost:8080/api/admin/snapshot', { method: 'POST' }, 120_000,
  );
  if (r?.status === 'saved') ok(`Recorded today's snapshot first (${clean(r.date)}, NAV ${money(r.nav ?? 0)})`);
  else warn(`Could not record today's snapshot (${r ? `${clean(r.status)}${r.blockers?.length ? `: ${clean(r.blockers.join('; '))}` : ''}` : 'no answer'}) - continuing`);
}

// ── handoff ─────────────────────────────────────────────────────────────────
async function handoff(ctx: Ctx): Promise<void> {
  out(`\nHanding off the dashboard from ${ctx.machineName}`);
  recoverInterrupted(ctx);
  const existing = readHandoff(ctx.dataDir);
  if (existing) {
    ok(`Already handed off ${when(existing.handedOffAt)}. Nothing to do.`);
    info('To use this computer again: double-click Takeover.cmd');
    return;
  }
  if (!fs.existsSync(ctx.dbPath)) throw new UserError(`No database at ${ctx.dbPath} - nothing to hand off.`);
  const state = loadState(ctx.dataDir);

  step('Checking code');
  if (!ctx.noGit) {
    const g = git.gitInfo(ctx.root);
    if (!g) warn('Not a git checkout - skipping the code check.');
    else {
      if (!ctx.flags['allow-dirty'] && (!g.upstream || TOOL_FILES.some((f) => !git.onUpstream(ctx.root, f)))) {
        throw new UserError('The hand-off tool itself (src/transfer/, Takeover.cmd) is not on GitHub yet, so the other\n'
          + '       computer could not take over. Commit and push first (or ask Claude to), then run Handoff again.');
      }
      if (g.changes.length) {
        const shown = [...g.changes].sort((a, b) => Number(!a.startsWith('??')) - Number(!b.startsWith('??')));
        warn(`${g.changes.length} file(s) here are not committed, so the other computer will not have them:`);
        for (const l of shown.slice(0, 12)) info(clean(l));
        if (shown.length > 12) info(`... and ${shown.length - 12} more`);
        if (!ctx.flags['allow-dirty'] && !(await confirm('Hand off WITHOUT these changes? The other computer will run older code', ctx.flags,
          { yesFlag: false, nonInteractive: 'Code here is not committed - commit and push first, or re-run with --allow-dirty to leave it behind.' }))) {
          throw new UserError('Stopped. Commit and push the changes (or ask Claude to), then run Handoff again.');
        }
      }
      if (g.ahead > 0) {
        warn(`${g.ahead} commit(s) here are not on GitHub yet.`);
        if (await confirm('Push them now so the other computer can pull them?', ctx.flags, { defaultYes: true })) {
          const r = git.push(ctx.root);
          if (r.ok) ok('Pushed.');
          else warn(`git push failed - the other computer will run older code:\n${clean(r.out)}`);
        }
      }
      if (!g.changes.length && !g.ahead) ok(`Code is committed and pushed (${clean(g.branch)} @ ${g.head.slice(0, 7)})`);
    }
  }

  const dir = await transferDir(ctx, false);
  const pass = await passphrase(ctx, 'new');

  // Clicked Hand off on the computer that should be taking over?
  if (!ctx.flags.force) {
    const waiting = await waitingFile(dir, state, pass.value);
    if (waiting) {
      throw new UserError(`${clean(waiting.header.machineName)} handed the dashboard off ${ago(waiting.header.createdAt)}, and this computer has not taken over yet.\n`
        + '       You probably want Takeover.cmd. Handing off now would send this computer\'s older data.\n'
        + '       (To hand off anyway: npm run handoff -- --force)');
    }
  }

  step('Stopping the dashboard on this computer');
  await maybeSnapshot(ctx);
  acquireLock(ctx, 'handoff', 'stopping the dashboard');
  let wasRunning = false;
  let res: { bytes: number } | null = null;
  let notes = 0;
  const staging = path.join(ctx.dataDir, `transfer-staging-${process.pid}`);
  try {
    wasRunning = await stopDashboard(ctx);
    if (!wasRunning && !ctx.noProcs) ok('The dashboard was not running');

    step('Packing');
    setStep(ctx, 'packing');
    const live = await checkpointAndHash(ctx.dbPath);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    const dbCopy = path.join(staging, 'portfolio.db');
    {
      const db = new Database(ctx.dbPath, { fileMustExist: true });
      try {
        db.exec(`VACUUM INTO '${dbCopy.replace(/'/g, "''")}'`);
      } finally {
        db.close();
      }
    }
    quickCheck(dbCopy);
    const summary = dbSummary(dbCopy);
    ok(`Database: ${describeDb(summary)}`);

    const memDir = typeof ctx.flags['memory-dir'] === 'string' ? ctx.flags['memory-dir'] : memoryDirFor(ctx.root);
    const carry = collectCarryFiles({ root: ctx.root, dataDir: ctx.dataDir, envPath: ctx.envPath, memoryDir: ctx.flags['no-memory'] ? null : memDir });
    const files: BundleFile[] = [{ path: DB_ENTRY, source: dbCopy }, ...carry.files];
    notes = carry.notes;

    const bundleId = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const lineage = [bundleId, ...state.lineage];
    const g = ctx.noGit ? null : git.gitInfo(ctx.root);
    const header = { format: TRANSFER_FORMAT, version: 1, bundleId, createdAt, machineName: ctx.machineName };
    const manifest = {
      format: TRANSFER_FORMAT, version: 1, bundleId, createdAt, lineage,
      source: { machineId: state.machineId, machineName: ctx.machineName, hostname: os.hostname(), platform: process.platform },
      git: g ? { head: g.head, branch: g.branch, upstream: g.upstream, uncommitted: g.changes.length, unpushed: g.ahead } : null,
      db: { summary },
    };
    const outFile = path.join(dir, `PCC-${stamp()}-${slug(ctx.machineName)}-${bundleId.slice(0, 6)}.pccx`);
    res = await writeBundle(outFile, pass.value, header, manifest, files);
    setStep(ctx, 'verifying the transfer file');
    await readBundle(outFile, pass.value, null); // read back before locking this computer
    ok(`Wrote ${path.basename(outFile)} (${mb(res.bytes)}) and read it back OK`);
    info(`Contents: database, ${files.some((f) => f.path === '.env') ? '.env, ' : ''}${files.filter((f) => f.path.startsWith('config/')).length} config file(s), ${notes} Claude note(s)`);

    if (!ctx.noProcs && await procs.apiAnswers()) {
      throw new UserError('A dashboard started again on this computer while packing - close it and run Handoff again.');
    }
    const marker: HandoffMarker = { handedOffAt: createdAt, machineName: ctx.machineName, bundleId, bundleFile: outFile, dbSha256: live.sha256, dbBytes: live.bytes };
    writeJsonAtomic(path.join(ctx.dataDir, HANDOFF_FILE), marker);
    state.lineage = lineage;
    state.lastExport = { bundleId, at: createdAt, file: outFile };
    saveState(ctx.dataDir, state);
    releaseLock(ctx);
    const removed = pruneBundles(dir, state, outFile);
    if (removed.length) info(`Removed older transfer files: ${list(removed)}`);
  } catch (e) {
    releaseLock(ctx);
    restartAfterFailure(ctx, wasRunning);
    throw e;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  out(`\nDone. This computer's dashboard is now locked (so the two copies can't drift apart).`);
  out(`The transfer file is ${mb(res.bytes)}. Leave this computer ON and online until your cloud`);
  out('folder shows it as uploaded (OneDrive: green tick) - if it shuts down first, the other');
  out('computer will not get it. You can close the desktop app here.');
  out('\nOn the other computer: double-click Takeover.cmd in the portfolio-dashboard folder.');
  out('  (If it has no Takeover.cmd yet, run "git pull" in that folder first.)');
}

// ── takeover ────────────────────────────────────────────────────────────────
async function reclaim(ctx: Ctx): Promise<void> {
  const h = readHandoff(ctx.dataDir);
  if (!h) {
    ok('This computer is not handed off - nothing to reclaim.');
    return;
  }
  warn(`This computer handed off ${when(h.handedOffAt)}. Reclaiming uses its data as it was then:`);
  info("anything the other computer recorded since will NOT be here, and when it is handed back");
  info('the two copies will need a merge (ask Claude).');
  if (!(await confirm('Unlock this computer anyway?', ctx.flags))) throw new UserError('Stopped.');
  if (fs.existsSync(ctx.dbPath)) {
    const now = await checkpointAndHash(ctx.dbPath);
    if (now.sha256 !== h.dbSha256) warn("This computer's database changed after the hand-off.");
  }
  fs.unlinkSync(path.join(ctx.dataDir, HANDOFF_FILE));
  ok('Unlocked.');
  await startAndReport(ctx, Date.now());
}

async function startAndReport(ctx: Ctx, since: number): Promise<void> {
  if (ctx.flags['no-start'] || ctx.noProcs) {
    info('Start the dashboard as usual (desktop app, or npm run dev).');
    return;
  }
  step('Starting the dashboard');
  try {
    procs.startBackend(ctx.root);
  } catch (e) {
    warn(`Could not start the dashboard (${clean((e as Error).message)}) - start it as usual (npm run dev).`);
    return;
  }
  const s = await procs.waitForBackend(since);
  if (!s) warn('The backend did not answer within 3 minutes - check the "PCC backend" window or data/backend-dev.log.');
  else {
    ok('Dashboard is up (http://localhost:8080)');
    const auth = await procs.fetchJson<Record<string, boolean>>('http://localhost:8080/auth/status');
    if (auth) {
      for (const [b, label, url] of [['tradestation', 'TradeStation', 'http://localhost:8080/auth/ts'], ['schwab', 'Schwab', 'https://127.0.0.1:3000/auth/schwab']] as const) {
        if (auth[b]) ok(`${label} logged in`);
        else warn(`${label} needs a login: ${url}`);
      }
    }
  }
  if (ctx.flags['open-desktop']) {
    try {
      procs.openDesktop(ctx.root);
      ok('Opening the desktop app');
    } catch {
      warn('Could not open the desktop app - open it as usual.');
    }
  } else {
    info('Open the dashboard: the desktop app (npm run desktop), or http://localhost:8080');
  }
}

async function takeover(ctx: Ctx, positional: string[]): Promise<void> {
  out(`\nTaking over the dashboard on ${ctx.machineName}`);
  recoverInterrupted(ctx);
  if (ctx.flags.reclaim) return reclaim(ctx);

  const handoffMarker = readHandoff(ctx.dataDir);
  const state = loadState(ctx.dataDir);
  const isOwn = (id: string) => (handoffMarker ? handoffMarker.bundleId === id : state.lastExport?.bundleId === id);

  let candidates: BundleRef[];
  if (positional[0]) {
    const file = path.resolve(positional[0]);
    if (!fs.existsSync(file)) throw new UserError(`No such transfer file: ${file}`);
    let header: PublicHeader;
    try {
      header = readPublicHeader(file);
    } catch (e) {
      throw new UserError(`${path.basename(file)} is not a usable transfer file (${clean((e as Error).message)}).`);
    }
    if (header.format !== TRANSFER_FORMAT) throw new UserError(backupRefusal(file));
    candidates = [{ file, header }];
  } else {
    const dir = await transferDir(ctx, true);
    candidates = listBundles(dir);
    if (!candidates.length) {
      throw new UserError(`No transfer file in ${dir}.\n       On the other computer double-click Handoff.cmd, wait for the folder to sync, then try again.`);
    }
  }
  const nothingNew = (): Error => {
    if (!handoffMarker) {
      return new Done('The newest transfer file is the one this computer made, and this computer is already live.\n'
        + '       Nothing to take over. When you leave, double-click Handoff.cmd.');
    }
    return new UserError('The newest transfer file is the one THIS computer made, so nothing newer has arrived yet.\n'
      + '       - If you ran Handoff on the other computer, its file has not synced here yet: wait a few minutes\n'
      + '         (that computer must stay on until the upload finishes) and run Takeover again.\n'
      + '       - If you forgot to: run Handoff.cmd there if you can reach it (e.g. Remote Desktop). Otherwise\n'
      + `         npm run takeover -- --reclaim   uses this computer's data from ${when(handoffMarker.handedOffAt)};\n`
      + '         what the other computer recorded since stays there and will need a merge.');
  };

  // Try the newest files first; a file that won't open is skipped (it may be still
  // syncing, or not a real transfer file), so a junk file can never block a takeover.
  step('Unpacking');
  const stagingRoot = path.join(ctx.dataDir, 'transfer-staging');
  const staging = path.join(stagingRoot, `run-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  acquireLock(ctx, 'takeover', 'unpacking');
  let pick: BundleRef | null = null;
  let manifest: Record<string, unknown> = {};
  let pass = await passphrase(ctx, 'existing').catch((e) => { releaseLock(ctx); throw e; });
  let wasRunning = false;
  let backup: Backup | null = null;
  let committed = false;
  try {
    for (let prompts = 0; !pick; prompts++) {
      const skipped: string[] = [];
      let sawOwn = false;
      for (const c of candidates.slice(0, MAX_TRIES)) {
        if (isOwn(c.header.bundleId)) {
          sawOwn = true; // everything older than this computer's own file is stale
          break;
        }
        if (handoffMarker && Date.parse(c.header.createdAt) < Date.parse(handoffMarker.handedOffAt) && !ctx.flags.force && !positional[0]) continue;
        fs.rmSync(staging, { recursive: true, force: true });
        try {
          manifest = (await readBundle(c.file, pass.value, staging)).manifest;
          pick = c;
          break;
        } catch (e) {
          fs.rmSync(staging, { recursive: true, force: true });
          if (!(e instanceof BundleError)) throw e;
          skipped.push(`${path.basename(c.file)}: ${e.message === WRONG_PASSPHRASE ? 'did not open' : clean(e.message)}`);
        }
      }
      if (pick) {
        for (const s of skipped) warn(`Skipped ${s}`);
        break;
      }
      if (!skipped.length) {
        if (sawOwn) throw nothingNew();
        throw new UserError(handoffMarker
          ? `No transfer file newer than this computer's own hand-off (${when(handoffMarker.handedOffAt)}).\n       Is the folder still syncing? Did the other computer run Handoff?`
          : 'No transfer file to take over from.');
      }
      if (interactive() && prompts < 2 && skipped.every((s) => s.endsWith('did not open'))) {
        warn(pass.prompted ? 'Wrong passphrase (or the file is still syncing).' : 'The saved passphrase did not open the file.');
        info('Usually the file is still syncing: press Enter to stop, wait, and run Takeover again.');
        info('If you changed the passphrase on the other computer, type the new one.');
        const p = await askHidden('Transfer passphrase (Enter to stop)');
        if (!p) throw new UserError('Stopped. Nothing was changed.');
        pass = { value: p, prompted: true };
        continue;
      }
      const why = skipped.map((s) => `       - skipped ${s}`).join('\n');
      if (sawOwn) {
        const e = nothingNew();
        e.message += `\n${why}`;
        throw e;
      }
      throw new UserError(`${WRONG_PASSPHRASE}\n${why}`);
    }
    const hdr = pick.header; // authenticated now: it is bound into the file's GCM tag
    // Never a backup (listBundles and the file check above already leave them out; this holds even if they didn't).
    if (hdr.format !== TRANSFER_FORMAT || manifest.format === BACKUP_FORMAT || manifest.kind === 'backup') throw new UserError(backupRefusal(pick.file));
    ok(`${positional[0] ? 'Transfer file' : 'Newest transfer file'}: ${path.basename(pick.file)} - from ${clean(hdr.machineName)}, ${when(hdr.createdAt)} (${ago(hdr.createdAt)})`);
    if (!handoffMarker && state.lastImport?.bundleId === hdr.bundleId && !ctx.flags.force) {
      ok(`Already took over from this file ${when(state.lastImport.at)}. Nothing to do.`);
      return;
    }

    const stagedDb = path.join(staging, 'data', 'portfolio.db');
    if (!fs.existsSync(stagedDb)) throw new UserError('The transfer file has no database in it.');
    quickCheck(stagedDb);
    const incoming = dbSummary(stagedDb);
    ok(`Decrypted and verified. Its database: ${describeDb(incoming)}`);
    const lineage = Array.isArray(manifest.lineage) ? (manifest.lineage as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    const src = (manifest.source ?? {}) as { machineName?: string };
    const srcName = clean(src.machineName ?? hdr.machineName);
    const srcGit = (manifest.git ?? null) as { head?: string; uncommitted?: number; unpushed?: number } | null;

    setStep(ctx, 'stopping the dashboard');
    wasRunning = await stopDashboard(ctx);

    step('Checking nothing on this computer would be lost');
    setStep(ctx, 'comparing databases');
    let discarded = false;
    if (!fs.existsSync(ctx.dbPath)) ok('No database here yet - nothing to compare.');
    else {
      const local = await checkpointAndHash(ctx.dbPath);
      const linear = !!handoffMarker && handoffMarker.dbSha256 === local.sha256 && lineage.includes(handoffMarker.bundleId);
      if (linear) {
        ok('This computer has not changed since it handed off, and the file descends from that hand-off.');
      } else {
        const rep = findLocalOnly(ctx.dbPath, stagedDb);
        for (const gr of rep.info) info(`(fyi) ${gr.count} ${clean(gr.label)}${gr.samples.length ? `: ${clean(list(gr.samples, 3))}` : ''}`);
        if (rep.blocking.length) {
          warn('This computer has records the incoming file does not:');
          for (const gr of rep.blocking) {
            info(`${gr.count} ${clean(gr.label)}`);
            for (const s of gr.samples) info(`    ${clean(s)}`);
          }
          if (!ctx.flags['discard-local']) {
            throw new UserError('Stopped - nothing was changed. This happens when both computers ran the dashboard.\n'
              + '       - If it lists only scans, idea hits, Shadow Book trades or alerts from the last day or so,\n'
              + '         they came from this computer\'s dashboard starting up - safe to replace:\n'
              + '             npm run takeover -- --discard-local\n'
              + '       - If it lists NAV snapshots, cash flows, journal or Report Card entries you made here,\n'
              + '         broker fills older than a week (possibly the only copy), or tax figures entered by hand,\n'
              + '         ask Claude to merge the two databases instead.');
          }
          discarded = true;
          warn("--discard-local: replacing anyway. This computer's data is kept in the backup folder until you delete it.");
        } else {
          ok(handoffMarker ? 'Compared the databases: everything here is already in the incoming file.'
            : 'First takeover on this computer: compared the databases - everything here is already in the incoming file.');
        }
      }
    }

    if (!ctx.noGit && !ctx.flags['no-pull'] && srcGit?.head) {
      step('Updating code');
      setStep(ctx, 'updating code');
      const g = git.gitInfo(ctx.root);
      if (!g) warn('Not a git checkout - skipping.');
      else if (g.head === srcGit.head) ok(`Same code as the other computer (${g.head.slice(0, 7)})`);
      else {
        const before = g.head;
        let pullFailure: string | null = null;
        git.fetch(ctx.root);
        if (git.hasCommit(ctx.root, srcGit.head) && git.isAncestor(ctx.root, srcGit.head, before)) {
          ok(`This computer already has the other computer's code (${srcGit.head.slice(0, 7)}) and more.`);
        } else {
          const r = git.pullFastForward(ctx.root);
          const after = git.gitInfo(ctx.root)?.head ?? before;
          if (r.ok) ok(after === before ? 'Code already up to date.' : `Pulled ${before.slice(0, 7)} -> ${after.slice(0, 7)}`);
          else pullFailure = /would be overwritten|local changes/i.test(r.out)
            ? `code edited here overlaps what the other computer changed. Ask Claude to sort it out.`
            : `git pull failed:\n${clean(r.out)}`;
          for (const [lockFile, prefix] of [['package-lock.json', ''], ['frontend/package-lock.json', 'frontend']] as const) {
            if (after !== before && git.changedFiles(ctx.root, before, after, lockFile).length) {
              out(`       npm install${prefix ? ` (${prefix})` : ''} ...`);
              const res = spawnSync('npm', ['install'], { cwd: path.join(ctx.root, prefix), stdio: 'inherit', shell: true });
              if (res.status === 0) ok(`npm install${prefix ? ` (${prefix})` : ''} done`);
              else warn(`npm install${prefix ? ` (${prefix})` : ''} failed - run it by hand`);
            }
          }
        }
        // Older code must never open the incoming database: its nightly scan and
        // Shadow engine would rewrite what newer code corrected (in October 2026
        // the old direction rule would re-flip fixed hits and expire corrected
        // brackets). Nothing has changed yet, so stopping here is free.
        const now = git.gitInfo(ctx.root)?.head ?? before;
        if (!git.hasCommit(ctx.root, srcGit.head) || !git.isAncestor(ctx.root, srcGit.head, now)) {
          const why = !git.hasCommit(ctx.root, srcGit.head)
            ? 'The other computer had commits that were never pushed. On it, run "git push" (or ask Claude), then run Takeover here again.'
            : pullFailure ?? 'This computer\'s code has diverged from the other computer\'s. Ask Claude to sort it out.';
          throw new UserError(
            `This computer's code (${now.slice(0, 7)}) doesn't include the other computer's (${srcGit.head.slice(0, 7)}), ` +
            `so older code would run on newer data. Nothing was changed.\n       ${why}\n` +
            '       Only if you are sure the code difference is harmless: npm run takeover -- --no-pull',
          );
        }
      }
      if (srcGit.uncommitted) warn(`The other computer had ${srcGit.uncommitted} uncommitted file(s) that did not come along.`);
    }

    step('Switching to the incoming data');
    const backupDir = path.join(ctx.dataDir, 'transfer-backups', `${stamp()}-takeover${discarded ? '-discarded' : ''}`);
    setStep(ctx, 'backing up this computer', backupDir);
    backup = new Backup(backupDir, `${discarded ? 'DISCARDED local data - ' : ''}takeover from ${srcName} (${hdr.bundleId})`);
    const localDbForTokens = path.join(backupDir, path.relative(ctx.root, ctx.dbPath));
    for (const sfx of ['', '-wal', '-shm']) backup.move(ctx.dbPath + sfx, ctx.root);
    backup.before(ctx.envPath, ctx.root);
    backup.before(path.join(ctx.dataDir, HANDOFF_FILE), ctx.root);
    backup.before(path.join(ctx.dataDir, STATE_FILE), ctx.root);

    setStep(ctx, 'installing the database', backupDir);
    fs.renameSync(stagedDb, ctx.dbPath);

    // Broker logins: keep whichever copy is newer (normally the other computer's).
    if (fs.existsSync(localDbForTokens)) {
      const mine = new Database(localDbForTokens, { readonly: true });
      const theirs = new Database(ctx.dbPath);
      try {
        const rows = (db: Database.Database) => {
          try {
            return db.prepare('SELECT * FROM auth_tokens').all() as Array<TokenMeta & Record<string, unknown>>;
          } catch {
            return [];
          }
        };
        const m = new Map(rows(mine).map((r) => [r.broker, r]));
        const t = new Map(rows(theirs).map((r) => [r.broker, r]));
        const theirCols = new Set((theirs.prepare('PRAGMA table_info(auth_tokens)').all() as Array<{ name: string }>).map((c) => c.name));
        for (const broker of new Set([...m.keys(), ...t.keys()])) {
          const label = broker === 'tradestation' ? 'TradeStation' : broker === 'schwab' ? 'Schwab' : clean(broker);
          if (newerToken(t.get(broker), m.get(broker)) === 'b' && theirCols.size) {
            const r = m.get(broker)!;
            const cols = Object.keys(r).filter((c) => theirCols.has(c));
            theirs.prepare(`INSERT OR REPLACE INTO auth_tokens (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => r[c]));
            ok(`${label} login: kept this computer's (newer)`);
          } else if (t.get(broker)) {
            const r = t.get(broker)!;
            const expired = !!r.refresh_expires_at && r.refresh_expires_at < Date.now();
            (expired ? warn : ok)(`${label} login: from ${srcName}${r.refresh_expires_at ? (expired ? ' - EXPIRED, log in again' : `, valid until ${new Date(r.refresh_expires_at).toLocaleDateString()}`) : ''}`);
          }
        }
      } finally {
        mine.close();
        theirs.close();
      }
    }

    setStep(ctx, 'merging settings', backupDir);
    const stagedEnv = path.join(staging, '.env');
    if (fs.existsSync(stagedEnv)) {
      const merged = mergeEnv(ctx.envText, fs.readFileSync(stagedEnv, 'utf8'));
      let text = merged.text;
      if (!parseEnvText(text).get('PCC_TRANSFER_PASSPHRASE')) {
        try {
          text = setEnvKey(text, 'PCC_TRANSFER_PASSPHRASE', pass.value);
        } catch {
          warn("Could not save the passphrase in .env (it has every quote character) - you'll be asked for it next time.");
        }
      }
      const mergedDb = path.resolve(ctx.root, parseEnvText(text).get('DB_PATH') || './data/portfolio.db');
      if (mergedDb !== ctx.dbPath) throw new UserError('Internal check failed: the merged .env would point DB_PATH elsewhere - stopping (rolled back).');
      writeFileAtomic(ctx.envPath, text);
      ctx.envText = text;
      ctx.env = parseEnvText(text);
      const r = merged.report;
      const bits = [
        r.updated.length && `${r.updated.length} updated (${list(r.updated, 6)})`,
        r.added.length && `${r.added.length} added (${list(r.added, 6)})`,
        r.keptHere.length && `kept this computer's ${list(r.keptHere, 6)}`,
        r.keptNonEmpty.length && `kept non-empty ${list(r.keptNonEmpty, 6)}`,
        r.onlyHere.length && `${r.onlyHere.length} only here, kept`,
      ].filter(Boolean);
      ok(`.env: ${bits.length ? clean(bits.join('; ')) : 'no changes'}`);
      if (r.skippedMachineSpecific.length) info(`Not copied (per computer - set here if needed): ${clean(list(r.skippedMachineSpecific, 6))}`);
    }
    let configCount = 0;
    const placeTree = (rel: string): void => {
      const from = path.join(staging, rel);
      if (!fs.existsSync(from)) return;
      for (const n of fs.readdirSync(from)) {
        const r2 = path.join(rel, n);
        const f = path.join(staging, r2);
        if (fs.statSync(f).isDirectory()) {
          placeTree(r2);
          continue;
        }
        const dest = path.join(ctx.root, r2);
        if (fs.existsSync(dest) && fs.readFileSync(dest).equals(fs.readFileSync(f))) continue;
        backup!.before(dest, ctx.root);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(f, dest);
        configCount++;
      }
    };
    placeTree('config');
    for (const n of EXTRA_DATA_FILES) {
      const f = path.join(staging, 'data', n);
      if (!fs.existsSync(f)) continue;
      const dest = path.join(ctx.dataDir, n);
      if (fs.existsSync(dest) && fs.readFileSync(dest).equals(fs.readFileSync(f))) continue;
      backup.before(dest, ctx.root);
      fs.copyFileSync(f, dest);
      configCount++;
    }
    for (const n of CERT_FILES) {
      const f = path.join(staging, 'data', n);
      const dest = path.join(ctx.dataDir, n);
      if (fs.existsSync(f) && !fs.existsSync(dest)) {
        backup.before(dest, ctx.root);
        fs.copyFileSync(f, dest);
        ok(`Installed ${n} (this computer had none)`);
      }
    }
    if (configCount) ok(`Updated ${configCount} config/data file(s)`);

    // Done with the risky part: unlock as the live computer.
    try { fs.unlinkSync(path.join(ctx.dataDir, HANDOFF_FILE)); } catch { /* was not handed off */ }
    state.lineage = lineage.length ? lineage : [hdr.bundleId];
    state.lastImport = { bundleId: hdr.bundleId, at: new Date().toISOString(), fromMachine: srcName, createdAt: hdr.createdAt };
    saveState(ctx.dataDir, state);
    committed = true;
    releaseLock(ctx);

    if (!ctx.flags['no-memory']) {
      try {
        const entries = ((manifest.entries ?? []) as Array<{ path: string; mtimeMs?: number }>).filter((e) => e.path.startsWith('claude-memory/'));
        const incomingNotes = entries.map((e) => ({ name: e.path.slice('claude-memory/'.length), file: path.join(staging, ...e.path.split('/')), mtimeMs: e.mtimeMs ?? 0 }));
        const memDir = typeof ctx.flags['memory-dir'] === 'string' ? ctx.flags['memory-dir'] : memoryDirFor(ctx.root);
        if (incomingNotes.length) {
          const r = mergeMemory(incomingNotes, memDir, path.join(backup.dir, 'claude-memory'));
          const bits = [r.added.length && `${r.added.length} added`, r.updated.length && `${r.updated.length} updated`, r.keptHere.length && `${r.keptHere.length} newer here, kept`].filter(Boolean);
          ok(`Claude notes: ${bits.length ? bits.join(', ') : 'already in sync'}`);
        }
      } catch (e) {
        warn(`Could not merge Claude's notes (${clean((e as Error).message)}) - not critical.`);
      }
    }
    pruneBackups(ctx.dataDir, backup.dir);
    if (backup.savedSomething) {
      info(discarded
        ? `This computer's previous data is kept in ${path.relative(ctx.root, backup.dir)} until you delete it.`
        : `This computer's previous data is in ${path.relative(ctx.root, backup.dir)} (the last ${KEEP_BACKUPS} are kept).`);
    }
  } catch (e) {
    if (backup && !committed) {
      const restored = rollback(backup.dir);
      warn(`Takeover failed - put back ${restored.length} file(s) from the backup.`);
    }
    releaseLock(ctx);
    if (!committed) restartAfterFailure(ctx, wasRunning);
    throw e;
  } finally {
    releaseLock(ctx);
    fs.rmSync(staging, { recursive: true, force: true });
    try { fs.rmdirSync(stagingRoot); } catch { /* not empty / not there */ }
  }

  await startAndReport(ctx, Date.now());
  const kept = fs.existsSync(ctx.dbPath) ? dbSummary(ctx.dbPath).tokens.find((t) => t.broker === 'schwab') : undefined;
  const sl = schwabLine(kept);
  if (sl) warn(sl);
  out(`\nDone. ${ctx.machineName} is now the live computer.`);
  out('When you leave it, double-click Handoff.cmd (and leave it on until the file uploads).');
}

// ── status ──────────────────────────────────────────────────────────────────
async function status(ctx: Ctx): Promise<void> {
  out(`\nTransfer status - ${ctx.machineName}`);
  const h = readHandoff(ctx.dataDir);
  const g = readGuard(ctx.dbPath);
  const st = loadState(ctx.dataDir);
  if (g?.kind === 'lock') warn(`A transfer is in progress or was interrupted (${clean(g.lock?.op)}, step "${clean(g.lock?.step)}").`);
  const dirSetting = (typeof ctx.flags.dir === 'string' && ctx.flags.dir) || process.env.PCC_TRANSFER_DIR || ctx.env.get('PCC_TRANSFER_DIR');
  const dir = dirSetting ? expandHome(dirSetting) : '';
  const bs = dir && fs.existsSync(dir) ? listBundles(dir) : [];
  const pass = process.env.PCC_TRANSFER_PASSPHRASE || ctx.env.get('PCC_TRANSFER_PASSPHRASE') || null;
  const waiting = !h && bs.length ? await waitingFile(dir, st, pass) : null;
  if (h) warn(`HANDED OFF ${when(h.handedOffAt)} (${ago(h.handedOffAt)}) - locked. To use it here: Takeover.cmd`);
  else if (waiting) warn(`${clean(waiting.header.machineName)} handed off ${ago(waiting.header.createdAt)} and this computer has not taken over yet - run Takeover.cmd before using the dashboard here.`);
  else ok('This is the live computer.');
  if (!dir) info('Transfer folder: not set yet (the first hand-off asks for it).');
  else if (!fs.existsSync(dir)) warn(`Transfer folder ${dir} is not reachable right now.`);
  else {
    ok(`Transfer folder: ${dir} (${bs.length} transfer file(s))`);
    for (const b of bs.slice(0, 3)) info(`${path.basename(b.file)}  from ${clean(b.header.machineName)}, ${ago(b.header.createdAt)}`);
    warnLooseFiles(dir);
  }
  info(`Passphrase: ${process.env.PCC_TRANSFER_PASSPHRASE || ctx.env.get('PCC_TRANSFER_PASSPHRASE') ? 'saved in .env' : 'not set yet'}`);
  if (!ctx.noGit) {
    git.fetch(ctx.root);
    const gi = git.gitInfo(ctx.root);
    if (gi) info(`Code: ${clean(gi.branch)} @ ${gi.head.slice(0, 7)}; ${gi.changes.length} uncommitted file(s); ${gi.ahead} unpushed, ${gi.behind} behind GitHub`);
  }
  if (!ctx.noProcs) {
    let running = 'not running';
    try {
      const t = procs.findBackend(ctx.root);
      running = t?.server ? 'running' : t ? 'not running (an idle VS Code backend task is waiting)' : 'not running';
    } catch (e) {
      running = `unknown (${clean((e as Error).message)})`;
    }
    info(`Dashboard backend: ${running}`);
  }
  if (fs.existsSync(ctx.dbPath)) {
    const s = dbSummary(ctx.dbPath);
    info(`Database: ${describeDb(s)}`);
    const schwab = s.tokens.find((t) => t.broker === 'schwab');
    if (schwab?.refresh_expires_at) {
      if (schwab.refresh_expires_at < Date.now()) warn('Schwab login has EXPIRED - log in at https://127.0.0.1:3000/auth/schwab');
      else info(`Schwab login valid until ${new Date(schwab.refresh_expires_at).toLocaleString()}`);
    }
  }
}

// ── main ────────────────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.some((a) => ['help', '--help', '-h', '/?'].includes(a))) {
    out(USAGE);
    return;
  }
  const { cmd, positional, flags } = parseArgs(argv);
  if (!CMD_FLAGS[cmd]) throw new UserError(`unknown command "${clean(cmd)}"\n\n${USAGE}`);
  const allowed = new Set([...CMD_FLAGS[cmd], ...COMMON_FLAGS]);
  const bad = [...Object.keys(flags).filter((f) => !allowed.has(f)).map((f) => `--${f}`), ...positional.filter((p) => p.startsWith('-'))];
  if (bad.length) throw new UserError(`unknown option ${clean(bad.join(', '))}\n\n${USAGE}`);
  if (positional.length > (cmd === 'takeover' ? 1 : 0)) throw new UserError(`unexpected argument ${clean(positional.join(' '))}\n\n${USAGE}`);
  const ctx = loadCtx(flags);
  if (cmd === 'handoff') await handoff(ctx);
  else if (cmd === 'takeover') await takeover(ctx, positional);
  else await status(ctx);
}

main().then(
  () => process.exit(0),
  (e) => {
    if (e instanceof Done) {
      out(`  [ok] ${e.message}\n`);
      process.exit(0);
    }
    if (e instanceof UserError || e instanceof procs.ProcError || e instanceof BundleError) out(`\n  ${(e as Error).message}\n`);
    else out(`\n  Failed: ${(e as Error).stack ?? String(e)}\n`);
    process.exit(1);
  },
);
