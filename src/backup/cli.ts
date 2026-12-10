/**
 * Nightly encrypted backups (src/backup/, MIGRATION.md "Nightly backups").
 *
 *   npm run backup            make one now (the backend makes one at 9:30 PM ET)
 *   npm run backup:status     the backups in the folder and the last runs
 *   npm run backup:restore    decrypt one into data/restore-<time>/ and check it
 *                             (never touches the live database: the swap is by hand)
 *
 * The backend runs `run --trigger cron|catch-up --result-line` in a child
 * process, so the heavy work never blocks its event loop; --result-line ends
 * the output with the result as JSON (RESULT_PREFIX).
 */
import '../config/env'; // loads .env (DB_PATH, the passphrase, the folders) like the backend
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { BundleError } from '../transfer/bundle';
import { readGuard } from '../transfer/guard';
import { ask, askHidden, interactive, UserError } from '../transfer/prompt';
import { backupFolderOf, BackupError, cloudFoldersOf, loadBackupConfig, passphraseOf, RESULT_PREFIX, type ConfigOptions } from './config';
import { listBackupFiles, listPartials, type BackupFileInfo } from './folder';
import { backupDue } from './policy';
import { defaultRestoreDir, restoreBackup } from './restore';
import { runBackup } from './run';
import { KEY_TABLES } from './sqlite';
import { msOf, recentRuns, runFacts, TRIGGERS, type BackupTrigger } from './store';

const USAGE = `Nightly encrypted backups (see MIGRATION.md)

  npm run backup                      make one now
  npm run backup:status               the backups in the folder and the last runs
  npm run backup:restore -- [file.pccbak] [--out <folder>]
                                      decrypt one into data/restore-<time>/ (or --out) and check it;
                                      never writes the live database

Backups go to PCC_BACKUP_DIR, else a PCC-backup folder beside PCC_TRANSFER_DIR,
encrypted with the hand-off passphrase (PCC_TRANSFER_PASSPHRASE).`;

// The backend that started this run can go away while it runs (a tsx watch reload): a write to
// its closed pipe must not end the run, which still records itself and cleans up.
for (const s of [process.stdout, process.stderr]) s.on('error', () => { /* reader gone */ });
const out = (s = '') => process.stdout.write(`${s}\n`);
const clean = (s: unknown) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '?').slice(0, 300);
const mb = (n: number | null | undefined) => (n === null || n === undefined ? '-' : `${(n / 1024 / 1024).toFixed(1)} MB`);
function ago(ms: number | null): string {
  if (ms === null) return '-';
  const m = Math.round((Date.now() - ms) / 60_000);
  if (m < 0) return 'in the future (check the clock)';
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
}
const etWhen = (stamp: string) => `${stamp.slice(0, 10)} ${stamp.slice(11, 13)}:${stamp.slice(13, 15)} ET`;

type Flags = Record<string, string | boolean>;
const VALUE_FLAGS = new Set(['trigger', 'root', 'memory-dir', 'out']);
const CMD_FLAGS: Record<string, string[]> = {
  run: ['trigger', 'result-line', 'root', 'memory-dir', 'no-memory'],
  status: ['root'],
  restore: ['out', 'root'],
};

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

function configOptions(flags: Flags): ConfigOptions {
  const o: ConfigOptions = {};
  if (typeof flags.root === 'string') o.root = flags.root;
  if (flags['no-memory']) o.memoryDir = null;
  else if (typeof flags['memory-dir'] === 'string') o.memoryDir = flags['memory-dir'];
  return o;
}

// ── run ─────────────────────────────────────────────────────────────────────
async function cmdRun(flags: Flags): Promise<number> {
  const trigger = (typeof flags.trigger === 'string' ? flags.trigger : 'manual') as BackupTrigger;
  if (!TRIGGERS.includes(trigger)) throw new UserError(`--trigger must be one of ${TRIGGERS.join(', ')}`);
  const r = await runBackup({ ...configOptions(flags), trigger, log: (s) => out(`  ${s}`) });
  if (r.status === 'ok') out(`  [ok] Backup written: ${r.file} (${mb(r.bytes)}, ${(r.ms / 1000).toFixed(1)} s)`);
  else if (r.status === 'skipped') out(`  [--] Skipped: ${clean(r.error)}`);
  else out(`  [!]  Backup FAILED: ${clean(r.error)}`);
  if (flags['result-line']) out(`${RESULT_PREFIX}${JSON.stringify(r)}`);
  return r.status === 'failed' ? 1 : 0;
}

// ── status ──────────────────────────────────────────────────────────────────
function cmdStatus(flags: Flags): number {
  const cfg = loadBackupConfig({ ...configOptions(flags), memoryDir: null });
  out(`\nBackups - ${cfg.machineName}`);
  const folder = backupFolderOf(cfg);
  let files: BackupFileInfo[] = [];
  if (!folder.dir) out(`  [!]  ${folder.error}`);
  else if (!fs.existsSync(folder.dir)) out(`  [!]  Backup folder ${folder.dir} (${folder.source}) doesn't exist yet: the first backup creates it.`);
  else {
    files = listBackupFiles(folder.dir);
    const partials = listPartials(folder.dir);
    out(`  Folder: ${folder.dir} (${folder.source}), ${files.length} backup(s)${partials.length ? `, ${partials.length} still being written or left half-written` : ''}`);
    for (const f of files.slice(0, 15)) {
      out(`       ${etWhen(f.stamp)}  ${f.machine === cfg.machineSlug ? `${f.machine} (this computer)` : f.machine}  ${mb(f.bytes)}  ${ago(f.at)}`);
    }
    if (files.length > 15) out(`       ... and ${files.length - 15} older`);
  }
  out(`  Passphrase: ${passphraseOf(cfg) ? 'set (PCC_TRANSFER_PASSPHRASE)' : 'NOT SET - backups fail until PCC_TRANSFER_PASSPHRASE is in .env'}`);

  const guard = readGuard(cfg.dbPath);
  if (guard) {
    out(`  This computer is ${guard.kind === 'handoff' ? 'handed off' : 'mid-transfer'}: no backups run here, and its database isn't read.`);
    return 0;
  }
  if (!fs.existsSync(cfg.dbPath)) {
    out(`  No database at ${cfg.dbPath}.`);
    return 0;
  }
  // Only SELECTs, but not a read-only connection: one of those leaves -wal / -shm files behind when it is the last to close.
  const db = new Database(cfg.dbPath, { fileMustExist: true, timeout: 10_000 });
  try {
    const runs = recentRuns(db, 10);
    const facts = runFacts(db);
    out(runs.length ? '\n  Last runs:' : '\n  No backup runs recorded yet.');
    for (const r of runs) {
      const bits = [r.status.toUpperCase().padEnd(7), r.trigger.padEnd(8), new Date(r.started_at).toLocaleString(), r.machine ?? '', r.file ? `${r.file} (${mb(r.bytes)})` : '', r.error ? clean(r.error) : ''];
      out(`       ${bits.filter(Boolean).join('  ')}`);
    }
    const due = backupDue({ now: Date.now(), lastOkAt: msOf(facts.lastOk?.finished_at), lastAttemptAt: msOf(facts.attempts[0]?.started_at), failuresInARow: facts.failuresInARow });
    out(`\n  ${due.due ? 'A catch-up backup is due' : 'No catch-up due'}: ${due.reason}.`);
    out('  The backend makes one every night at 9:30 PM ET; 10 min after it starts, and hourly after that, it catches up');
    out('  whenever the newest successful backup is over 26 h old.');
  } finally {
    db.close();
  }
  return 0;
}

// ── restore ─────────────────────────────────────────────────────────────────
async function pickBackup(dir: string | null): Promise<string> {
  if (!dir || !fs.existsSync(dir)) throw new UserError('No backup folder to choose from - pass the file: npm run backup:restore -- <file.pccbak>');
  const files = listBackupFiles(dir);
  if (!files.length) throw new UserError(`No backups in ${dir}.`);
  if (!interactive()) throw new UserError('Which backup? Pass the file: npm run backup:restore -- <file.pccbak>  (npm run backup:status lists them)');
  out('\n  Backups, newest first:');
  files.slice(0, 20).forEach((f, i) => out(`    ${String(i + 1).padStart(2)}) ${etWhen(f.stamp)}  ${f.machine}  ${mb(f.bytes)}  ${ago(f.at)}`));
  const a = await ask('Which one (number)', '1');
  const pick = files[Number(a) - 1];
  if (!/^\d+$/.test(a) || !pick) throw new UserError('Stopped: not one of the numbers listed.');
  return pick.file;
}

async function cmdRestore(positional: string[], flags: Flags): Promise<number> {
  const cfg = loadBackupConfig({ ...configOptions(flags), memoryDir: null });
  const file = positional[0] ? path.resolve(positional[0]) : await pickBackup(backupFolderOf(cfg).dir);
  const pass = passphraseOf(cfg) ?? await askHidden('Backup passphrase (the hand-off passphrase)',
    'needs the passphrase: set PCC_TRANSFER_PASSPHRASE in .env, or run this in a terminal window to type it');
  const outDir = typeof flags.out === 'string' ? path.resolve(flags.out) : defaultRestoreDir(cfg.dataDir);
  out(`\nRestoring ${path.basename(file)} into ${outDir}`);
  const r = await restoreBackup({ file, passphrase: pass, outDir, liveDbPath: cfg.dbPath, root: cfg.root, cloudDirs: cloudFoldersOf(cfg) });
  out(`  [ok] Decrypted: made ${new Date(r.header.createdAt).toLocaleString()} on ${clean(r.header.machineName)}`);
  out(`  [ok] Database sha256 matches the backup's record (${r.sha256.slice(0, 16)}...)`);
  out(r.integrity === 'ok' ? '  [ok] integrity_check: ok' : `  [!]  integrity_check FAILED: ${clean(r.integrity)}`);
  out('\n  Rows in key tables (as backed up -> restored):');
  for (const t of KEY_TABLES) {
    const n = r.counts[t];
    const was = r.recordedCounts?.[t];
    out(`       ${t.padEnd(20)} ${was === undefined ? '' : `${was ?? '-'} -> `}${n ?? '(no such table)'}`);
  }
  const others = r.files.filter((f) => f !== 'data/portfolio.db');
  if (others.length) out(`\n  Also restored (${others.length}): ${others.slice(0, 8).join(', ')}${others.length > 8 ? ', ...' : ''}`);
  const live = cfg.dbPath;
  out(`
  Nothing live was changed. To make this the live database (by hand):
    1. Stop the dashboard: close the desktop app and the "PCC backend" window
       (or Ctrl+C in VS Code's backend task).
    2. Keep the current database: MOVE ${path.basename(live)} and, if present,
       ${path.basename(live)}-wal and ${path.basename(live)}-shm out of ${path.dirname(live)}
       into a folder of their own. The -wal file belongs to the current database
       and must not stay beside the restored one.
    3. Copy ${r.dbFile}
       to ${live}
    4. Start the dashboard as usual.
  Don't do this on a computer that is handed off: take over there instead.
  ${others.some((f) => f === '.env') ? `${outDir} holds a decrypted .env (broker keys): delete the folder when you're done.` : `Delete ${outDir} when you're done.`}`);
  return r.integrity === 'ok' ? 0 : 1;
}

// ── main ────────────────────────────────────────────────────────────────────
async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv.some((a) => ['help', '--help', '-h', '/?'].includes(a))) {
    out(USAGE);
    return 0;
  }
  const { cmd, positional, flags } = parseArgs(argv);
  if (!CMD_FLAGS[cmd]) throw new UserError(`unknown command "${clean(cmd)}"\n\n${USAGE}`);
  const allowed = new Set(CMD_FLAGS[cmd]);
  const bad = [...Object.keys(flags).filter((f) => !allowed.has(f)).map((f) => `--${f}`), ...positional.filter((p) => p.startsWith('-'))];
  if (bad.length) throw new UserError(`unknown option ${clean(bad.join(', '))}\n\n${USAGE}`);
  if (positional.length > (cmd === 'restore' ? 1 : 0)) throw new UserError(`unexpected argument ${clean(positional.join(' '))}\n\n${USAGE}`);
  if (cmd === 'run') return cmdRun(flags);
  if (cmd === 'restore') return cmdRestore(positional, flags);
  return cmdStatus(flags);
}

main().then(
  (code) => { process.exitCode = code; },
  (e) => {
    if (e instanceof UserError || e instanceof BackupError || e instanceof BundleError) out(`\n  ${(e as Error).message}\n`);
    else out(`\n  Failed: ${(e as Error).stack ?? String(e)}\n`);
    process.exitCode = 1;
  },
);
