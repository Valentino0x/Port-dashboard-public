/**
 * Nightly encrypted backup, backend side. The data that can't be fetched
 * again (broker fills past the brokers' ~1 year, the journal, Playbook,
 * screenshots, checklists) lives in one SQLite file; before this, the only
 * copy that left the computer was a hand-off. A backup is not a hand-off:
 * its header says 'pcc-backup', its extension is .pccbak, and takeover
 * refuses it (src/transfer/cli.ts).
 *
 * Schedule (startBackup, from src/index.ts): every day at 21:30 ET, plus a
 * catch-up tick 10 minutes after start and hourly after that, which runs one
 * when the newest successful backup is over 26 hours old (backupDue). Each run
 * is a child process (`node <execArgv> src/backup/cli.ts run`): the work is
 * synchronous and CPU-bound and must never block this event loop. One run at
 * a time: an in-process flag here, and the run lock in data/backup-staging/
 * across processes (a manual `npm run backup`). Alert kind 'backup' (warn,
 * once per ET date) when the last two attempts failed or nothing succeeded in
 * 48 hours with the backend up over 2 hours (backupAlert).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { schedule, type ScheduledTask } from 'node-cron';
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import { readGuard } from '../transfer/guard';
import { etToday } from '../util/market-hours';
import { backupFolderOf, loadBackupConfig, LOCK_NAME, passphraseOf, RESULT_PREFIX } from './config';
import { listBackupFiles, listPartials, type BackupFileInfo } from './folder';
import { backupAlert, backupDue } from './policy';
import type { BackupResult } from './run';
import { msOf, recordRun, runFacts, type BackupRunRow, type BackupTrigger } from './store';

export const TICK_FIRST_MS = 10 * 60_000;
export const TICK_EVERY_MS = 60 * 60_000;
/** A run still going after this is killed (and counts as failed). */
export const CHILD_TIMEOUT_MS = 60 * 60_000;
export const SCHEDULE = [
  'nightly at 21:30 ET',
  'catch-up 10 min after start, then hourly, when the newest successful backup is over 26 h old',
];

/** The backup command: cli.ts beside this file (src/ under tsx, dist/ when compiled). */
export const CLI_PATH = path.join(__dirname, `cli${path.extname(__filename) || '.js'}`);

type Emit = (input: { kind: string; title: string; body?: string; severity?: 'info' | 'warn' | 'critical'; dedupeKey?: string }) => unknown;

const deps: { db: () => Database.Database; emit: Emit | null; now: () => number; root?: string } = {
  db: () => getDb(),
  emit: null,
  now: () => Date.now(),
};

/** Tests: a database handle, an alert sink, a clock and a repo root (whose .env is read) in place of getDb, emitAlert, Date.now and this checkout. */
export function configureBackup(d: Partial<typeof deps>): void {
  Object.assign(deps, d);
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The backend never needs Claude's notes folder (only the run itself carries them). */
const backendConfig = () => loadBackupConfig({ root: deps.root, memoryDir: null });

/**
 * Arguments for the backup process: this process's own node flags (under tsx
 * they carry its loader) minus debugger / watch / test-runner flags, then the
 * CLI. A .ts CLI with no tsx flag gets `--import tsx`.
 */
export function childArgs(execArgv: string[], cliPath: string, args: string[]): string[] {
  const keep: string[] = [];
  for (let i = 0; i < execArgv.length; i++) {
    const a = execArgv[i];
    if (/^--(inspect-port|debug-port|watch-path)$/.test(a)) { i++; continue; }
    if (/^--(inspect|inspect-brk|inspect-wait|debug|debug-brk|inspect-port|debug-port)(=|$)/.test(a) || /^--(watch|test)/.test(a)) continue;
    keep.push(a);
  }
  if (/\.ts$/i.test(cliPath) && !keep.some((a) => /tsx/i.test(a))) keep.push('--import', 'tsx');
  return [...keep, cliPath, ...args];
}

// ── one run ─────────────────────────────────────────────────────────────────
export interface RunningBackup {
  trigger: BackupTrigger;
  startedAt: string;
  pid: number | null;
}

let running: RunningBackup | null = null;

/** A run that died without reporting: remove its staging copy and its lock (it can't). */
function cleanupAfterChild(pid: number): void {
  try {
    const root = backendConfig().stagingRoot;
    if (!fs.existsSync(root)) return;
    for (const n of fs.readdirSync(root)) {
      if (n.startsWith(`run-${pid}-`)) fs.rmSync(path.join(root, n), { recursive: true, force: true });
    }
    const lock = path.join(root, LOCK_NAME);
    try {
      if ((JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid?: number }).pid === pid) fs.unlinkSync(lock);
    } catch { /* no lock, or another run's */ }
    try { fs.rmdirSync(root); } catch { /* not empty */ }
  } catch (e) {
    console.warn('[backup] cleaning up after the backup process failed:', msg(e));
  }
}

function lineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): void {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buf += chunk;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      onLine(buf.slice(0, i).replace(/\r$/, ''));
      buf = buf.slice(i + 1);
    }
    if (buf.length > 1_000_000) buf = buf.slice(-100_000);
  });
  stream.on('end', () => { if (buf) onLine(buf); });
}

/**
 * Run one backup in a child process and wait for it (the event loop stays
 * free). Never two at once from this backend: a call while one runs returns
 * 'skipped' without starting anything.
 */
export async function runBackupInChild(trigger: BackupTrigger, o: { extraArgs?: string[]; timeoutMs?: number } = {}): Promise<BackupResult> {
  const t0 = deps.now();
  const base = (): BackupResult => ({
    status: 'failed', trigger, startedAt: new Date(t0).toISOString(), finishedAt: new Date(deps.now()).toISOString(), ms: deps.now() - t0,
    file: null, folder: null, bytes: null, error: null, removed: [], recorded: false, machine: backendConfig().machineName,
  });
  if (running) return { ...base(), status: 'skipped', error: `a backup is already running (${running.trigger}, since ${running.startedAt})` };
  running = { trigger, startedAt: new Date(t0).toISOString(), pid: null };
  try {
    const args = childArgs(process.execArgv, CLI_PATH, ['run', '--trigger', trigger, '--result-line', ...(o.extraArgs ?? [])]);
    const child = spawn(process.execPath, args, { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    running.pid = child.pid ?? null;
    let result: BackupResult | null = null;
    let errTail = '';
    lineReader(child.stdout!, (l) => {
      if (l.startsWith(RESULT_PREFIX)) {
        try { result = JSON.parse(l.slice(RESULT_PREFIX.length)) as BackupResult; } catch { /* reported below as no result */ }
      } else if (l.trim()) console.log(`[backup] ${l.trim()}`);
    });
    lineReader(child.stderr!, (l) => {
      if (!l.trim()) return;
      console.warn(`[backup] ${l}`);
      errTail = `${errTail}\n${l}`.slice(-1000);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.warn(`[backup] the backup process ran over ${Math.round((o.timeoutMs ?? CHILD_TIMEOUT_MS) / 60_000)} min - stopping it`);
      child.kill();
    }, o.timeoutMs ?? CHILD_TIMEOUT_MS);
    const exit = await new Promise<{ code: number | null; signal: string | null; error?: Error }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, signal: null, error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(timer);
    if (result) {
      const r: BackupResult = result;
      // The child couldn't write its row (say a write transaction held the database past its busy
      // timeout): write it here, or backupDue and backupAlert would go by an older success.
      if (!r.recorded && r.status !== 'skipped') r.recorded = recordFromBackend(r);
      return r;
    }
    if (child.pid) cleanupAfterChild(child.pid);
    const tail = errTail.trim().split('\n').slice(-3).join(' | ');
    const r: BackupResult = {
      ...base(),
      error: exit.error ? `could not start the backup process: ${exit.error.message}`
        : `${timedOut ? 'the backup process was stopped after running too long' : `the backup process exited (code ${exit.code}${exit.signal ? `, ${exit.signal}` : ''}) without a result`}${tail ? `: ${tail}` : ''}`,
    };
    r.recorded = recordFromBackend(r);
    return r;
  } finally {
    running = null;
    checkBackupAlerts();
  }
}

/** The row for a run that couldn't write its own (it died, or its insert timed out); never on a handed-off database. */
function recordFromBackend(r: BackupResult): boolean {
  try {
    const dbPath = backendConfig().dbPath;
    if (readGuard(dbPath) || !fs.existsSync(dbPath)) return false;
    recordRun(deps.db(), {
      started_at: r.startedAt, finished_at: r.finishedAt, status: r.status, trigger: r.trigger,
      file: r.file ? path.basename(r.file) : null, folder: r.folder, bytes: r.bytes, ms: r.ms, error: r.error, machine: r.machine,
    });
    return true;
  } catch (e) {
    console.warn(`[backup] could not record the ${r.status} run:`, msg(e));
    return false;
  }
}

// ── decisions over backup_runs ──────────────────────────────────────────────
let upSince = Date.now();

export function backupDueNow(now = deps.now()): { due: boolean; reason: string } {
  const f = runFacts(deps.db());
  return backupDue({ now, lastOkAt: msOf(f.lastOk?.finished_at), lastAttemptAt: msOf(f.attempts[0]?.started_at), failuresInARow: f.failuresInARow, running: !!running });
}

/** Raise the backup alert if it applies (deduped once per ET date). Returns what emit returned, or null. */
export function checkBackupAlerts(now = deps.now()): unknown {
  if (!deps.emit) return null;
  try {
    const f = runFacts(deps.db());
    const a = backupAlert({
      now, upSince, lastOkAt: msOf(f.lastOk?.finished_at),
      attempts: f.attempts.map((r) => ({ status: r.status === 'ok' ? 'ok' as const : 'failed' as const, error: r.error })),
    });
    if (!a) return null;
    return deps.emit({ kind: 'backup', severity: 'warn', title: a.title, body: a.body, dedupeKey: `backup-failed:${etToday(new Date(now))}` });
  } catch (e) {
    console.warn('[backup] alert check failed:', msg(e));
    return null;
  }
}

// ── schedule ────────────────────────────────────────────────────────────────
let started = false;
let task: ScheduledTask | null = null;
let firstTick: NodeJS.Timeout | null = null;
let tickTimer: NodeJS.Timeout | null = null;

async function runScheduled(trigger: BackupTrigger): Promise<void> {
  try {
    const r = await runBackupInChild(trigger);
    if (r.status === 'ok') console.log(`[backup] ${trigger}: wrote ${r.file ? path.basename(r.file) : '?'} in ${(r.ms / 1000).toFixed(0)} s`);
    else console.warn(`[backup] ${trigger}: ${r.status}${r.error ? ` - ${r.error}` : ''}`);
  } catch (e) {
    console.warn(`[backup] ${trigger} run failed:`, msg(e));
  }
}

function tick(): void {
  try {
    if (backupDueNow().due) {
      void runScheduled('catch-up'); // checks the alerts when it ends
      return;
    }
    checkBackupAlerts();
  } catch (e) {
    console.warn('[backup] tick failed:', msg(e));
  }
}

/** Idempotent. `emit` is the alert engine's emitAlert (passed in, as startCalendar does). */
export function startBackup(o: { emit?: Emit } = {}): void {
  if (started) return;
  started = true;
  upSince = Date.now();
  if (o.emit) deps.emit = o.emit;
  task = schedule('30 21 * * *', () => { if (!running) void runScheduled('cron'); }, { timezone: 'America/New_York' });
  firstTick = setTimeout(() => {
    firstTick = null;
    tick();
    tickTimer = setInterval(tick, TICK_EVERY_MS);
  }, TICK_FIRST_MS);
  console.log('[backup] Scheduled: nightly 9:30 PM ET; catch-up 10 min after start, then hourly, once the newest successful backup is over 26 h old.');
}

/** Stops the schedule; a run in flight finishes in its own process. */
export function stopBackup(): void {
  started = false;
  task?.stop();
  task = null;
  if (firstTick) clearTimeout(firstTick);
  if (tickTimer) clearInterval(tickTimer);
  firstTick = tickTimer = null;
}

// ── status (GET /api/backup/status) ─────────────────────────────────────────
const fileView = (f: BackupFileInfo | null | undefined, now: number) => (f ? {
  name: f.name, machine: f.machine, bytes: f.bytes, createdAt: new Date(f.at).toISOString(), ageHours: Math.round(((now - f.at) / 3_600_000) * 10) / 10,
} : null);

export interface BackupStatusView {
  started: boolean;
  running: RunningBackup | null;
  machine: string;
  schedule: string[];
  passphraseSet: boolean;
  folder: { dir: string | null; source: string | null; reachable: boolean; error: string | null };
  files: { count: number; mine: number; partials: number; newest: ReturnType<typeof fileView>; newestMine: ReturnType<typeof fileView> };
  lastRun: BackupRunRow | null;
  lastOk: BackupRunRow | null;
  failuresInARow: number;
  due: { due: boolean; reason: string };
}

/** Read-only: the folder by name and size (no file is opened), and backup_runs. */
export function backupStatus(now = deps.now()): BackupStatusView {
  const cfg = backendConfig();
  const folder = backupFolderOf(cfg);
  let files: BackupFileInfo[] = [];
  let partials = 0;
  let reachable = false;
  let error = folder.error;
  if (folder.dir) {
    try {
      files = listBackupFiles(folder.dir);
      partials = listPartials(folder.dir).length;
      reachable = true;
    } catch (e) {
      error = fs.existsSync(folder.dir) ? `can't read ${folder.dir}: ${msg(e)}` : `${folder.dir} doesn't exist yet (the first backup creates it)`;
    }
  }
  const f = runFacts(deps.db());
  const mine = files.filter((x) => x.machine === cfg.machineSlug);
  return {
    started,
    running: running ? { ...running } : null,
    machine: cfg.machineName,
    schedule: [...SCHEDULE],
    passphraseSet: !!passphraseOf(cfg),
    folder: { dir: folder.dir, source: folder.source, reachable, error },
    files: { count: files.length, mine: mine.length, partials, newest: fileView(files[0], now), newestMine: fileView(mine[0], now) },
    lastRun: f.lastRun,
    lastOk: f.lastOk,
    failuresInARow: f.failuresInARow,
    due: backupDue({ now, lastOkAt: msOf(f.lastOk?.finished_at), lastAttemptAt: msOf(f.attempts[0]?.started_at), failuresInARow: f.failuresInARow, running: !!running }),
  };
}
