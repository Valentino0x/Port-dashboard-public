/**
 * Find, stop and start this repo's backend for a computer transfer.
 *
 * The backend is started three ways: the VS Code "Backend dev server" task
 * (npm run dev -> tsx watch), a minimized PowerShell window that tees the log to
 * data/backend-dev.log, or the desktop app spawning `node` itself. All of them
 * own :8080, so stopping walks up from the listener to the outermost launcher
 * that belongs to the backend and kills that tree, plus any idle
 * `tsx watch src/index.ts` whose server already exited (VS Code's task on a
 * handed-off computer). It never touches Vite (:5173) or Electron, refuses if
 * :8080 is held by something else, and fails closed: if the process list
 * cannot be read, it throws instead of assuming nothing is running.
 */
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export const PORTS = [8080, 3000, 3001];
const IS_WIN = process.platform === 'win32';

export class ProcError extends Error {}

export interface Proc {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
  /** Creation time (Windows FILETIME, UTC) when known. */
  created?: number;
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { ok: !r.error && r.status === 0, out: r.stdout ?? '' };
}

/** Run PowerShell and return stdout; throws (fail closed) if it could not run. */
function ps(command: string): string {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    `[Console]::OutputEncoding = [Text.Encoding]::UTF8; ${command}`], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    throw new ProcError(`could not check which programs are running (${r.error?.message ?? String(r.stderr ?? '').trim().split(/\r?\n/)[0] ?? 'PowerShell failed'}). `
      + 'Close the dashboard (its "PCC backend" window or the desktop app) by hand and retry.');
  }
  return r.stdout ?? '';
}

function asArray<T>(json: string): T[] {
  const s = json.trim();
  if (!s) return [];
  const v = JSON.parse(s) as T | T[];
  return Array.isArray(v) ? v : [v];
}

export function listProcs(): Proc[] {
  if (IS_WIN) {
    const rows = asArray<{ ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null; Created: number | null }>(ps(
      "ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n='Created';e={ if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { $null } }})",
    ));
    return rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, name: r.Name ?? '', cmd: r.CommandLine ?? '', created: r.Created ?? undefined }));
  }
  const r = run('ps', ['-eo', 'pid=,ppid=,comm=,args=']);
  if (!r.ok) throw new ProcError('could not list running programs (ps failed)');
  return r.out.split('\n').filter(Boolean).map((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(l);
    return m ? { pid: Number(m[1]), ppid: Number(m[2]), name: m[3], cmd: m[4] } : null;
  }).filter((p): p is Proc => !!p);
}

/** port -> listening pid */
export function listeners(ports = PORTS): Map<number, number> {
  const out = new Map<number, number>();
  if (IS_WIN) {
    const rows = asArray<{ LocalPort: number; OwningProcess: number }>(ps(
      `ConvertTo-Json -Compress -InputObject @(Get-NetTCPConnection -State Listen -LocalPort ${ports.join(',')} -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess); exit 0`,
    ));
    for (const r of rows) if (!out.has(r.LocalPort)) out.set(r.LocalPort, r.OwningProcess);
    return out;
  }
  for (const p of ports) {
    const pid = Number(run('lsof', ['-nP', `-iTCP:${p}`, '-sTCP:LISTEN', '-t']).out.split('\n')[0]);
    if (pid) out.set(p, pid);
  }
  return out;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const norm = (s: string) => s.normalize('NFC').toLowerCase().replace(/\//g, '\\');
/** Does this command line name the repo folder itself (not e.g. a "...-old" sibling)? */
function namesRepo(cmd: string, repo: string): boolean {
  const s = norm(cmd);
  for (let i = s.indexOf(repo); i >= 0; i = s.indexOf(repo, i + 1)) {
    if (/^($|[\\"'\s])/.test(s.slice(i + repo.length))) return true;
  }
  return false;
}
const isNode = (p: Proc) => /^node(\.exe)?$/i.test(p.name);
const isServerCmd = (c: string) => /(^|[\s"'\\/])(src[\\/]index\.ts|dist[\\/]index\.js)("|\s|$)/i.test(c);
const isWatcherCmd = (c: string) => /tsx[\\/]dist[\\/]cli\.mjs"?\s+watch\s+src[\\/]index\.ts/i.test(c);
const isUiProc = (p: Proc) => /^electron(\.exe)?$/i.test(p.name) || /[\\/]vite[\\/]bin[\\/]vite\.js/i.test(p.cmd);

function isLauncher(p: Proc, repo: string): boolean {
  const n = p.name.toLowerCase();
  if (/^node(\.exe)?$/.test(n)) return (namesRepo(p.cmd, repo) && /tsx[\\/]dist[\\/]cli\.mjs/i.test(p.cmd)) || /npm-cli\.js"?\s+run\s+dev\b/i.test(p.cmd);
  if (/^cmd(\.exe)?$/.test(n)) return /tsx\s+watch\s+src[\\/]index\.ts|node\s+dist[\\/]index\.js|npm(\.cmd)?\s+run\s+dev\b/i.test(p.cmd);
  return false;
}

/** A parent must be older than its child; otherwise its pid was reused by an unrelated process. */
const olderThan = (parent: Proc, child: Proc) => parent.created === undefined || child.created === undefined || parent.created <= child.created;

function subtree(all: Proc[], root: Proc): Proc[] {
  const kids = new Map<number, Proc[]>();
  for (const p of all) kids.set(p.ppid, [...(kids.get(p.ppid) ?? []), p]);
  const out: Proc[] = [root];
  const seen = new Set<number>([root.pid]);
  const walk = (p: Proc) => {
    for (const k of kids.get(p.pid) ?? []) {
      if (seen.has(k.pid) || !olderThan(p, k)) continue;
      seen.add(k.pid);
      out.push(k);
      walk(k);
    }
  };
  walk(root);
  return out;
}

/** Outermost launcher above `p` that still belongs to the backend (tsx watch, npm run dev, its PowerShell window). */
function launcherRoot(p: Proc, byPid: Map<number, Proc>, repo: string, all: Proc[]): Proc {
  let root = p;
  for (let cur = p, i = 0; i < 8; i++) {
    const parent = byPid.get(cur.ppid);
    if (!parent || !olderThan(parent, cur)) break;
    const n = parent.name.toLowerCase();
    if (isLauncher(parent, repo)) {
      root = parent;
      cur = parent;
      continue;
    }
    if (/^(pwsh|powershell)(\.exe)?$/.test(n) && /npm run dev/i.test(parent.cmd) && !/frontend|vite/i.test(parent.cmd)) root = parent;
    break;
  }
  if (subtree(all, root).some((q) => isUiProc(q))) return p;
  return root;
}

export interface BackendTree {
  server: Proc | null;
  roots: Proc[];
  tree: Proc[];
}

/**
 * This repo's backend (server + launchers) and any idle watchers, or null if none.
 * Throws if :8080 is held by another program or another folder's dashboard.
 */
export function findBackend(repoRoot: string): BackendTree | null {
  const repo = norm(path.resolve(repoRoot));
  const ls = listeners();
  const all = listProcs();
  const byPid = new Map(all.map((p) => [p.pid, p]));
  const inRepoChain = (p: Proc) => {
    for (let cur: Proc | undefined = p, i = 0; cur && i < 8; i++, cur = byPid.get(cur.ppid)) if (namesRepo(cur.cmd, repo)) return true;
    return false;
  };
  const ours = (pid?: number) => {
    const p = pid === undefined ? undefined : byPid.get(pid);
    return p && isNode(p) && isServerCmd(p.cmd) && inRepoChain(p) ? p : undefined;
  };
  const server = ours(ls.get(8080)) ?? ours(ls.get(3000)) ?? ours(ls.get(3001)) ?? null;
  if (!server && ls.has(8080)) {
    const holder = byPid.get(ls.get(8080)!);
    throw new ProcError(holder && isNode(holder) && isServerCmd(holder.cmd)
      ? `port 8080 is held by a dashboard backend from another folder (pid ${holder.pid}); stop it and retry`
      : `port 8080 is held by another program (pid ${ls.get(8080)}${holder ? `, ${holder.name}` : ''}); stop it and retry`);
  }
  const roots = new Map<number, Proc>();
  if (server) {
    const r = launcherRoot(server, byPid, repo, all);
    roots.set(r.pid, r);
  }
  for (const w of all.filter((p) => isNode(p) && isWatcherCmd(p.cmd) && namesRepo(p.cmd, repo))) {
    const r = launcherRoot(w, byPid, repo, all);
    if (![...roots.values()].some((x) => subtree(all, x).some((q) => q.pid === r.pid))) roots.set(r.pid, r);
  }
  if (!roots.size) return null;
  const tree = [...roots.values()].flatMap((r) => subtree(all, r));
  return { server, roots: [...roots.values()], tree };
}

export interface DbUser {
  proc: Proc;
  what: string;
}

/**
 * Programs (other than the backend tree being stopped) that may hold this repo's
 * database open. Claude Code's sqlite MCP server is reported separately: it
 * opens a connection per query, so it does not block a transfer.
 */
export function dbUsers(repoRoot: string, dbPath: string, exclude: Set<number> = new Set()): { blocking: DbUser[]; advisory: DbUser[] } {
  const repo = norm(path.resolve(repoRoot));
  const db = norm(path.resolve(dbPath));
  const hits = listProcs().filter((p) => p.pid !== process.pid && !exclude.has(p.pid) && (
    (namesRepo(p.cmd, repo) && /run-scan|doji-coil[\\/]run|checkpoint\.ts|shadow-backtest|backup[\\/]cli\.[jt]s/i.test(p.cmd)) ||
    (isNode(p) && isServerCmd(p.cmd) && namesRepo(p.cmd, repo)) ||
    norm(p.cmd).includes(db)
  ));
  const describe = (p: Proc) => /mcp-server-sqlite/i.test(p.cmd)
    ? "Claude Code's sqlite tool (.mcp.json)"
    : /run-scan/i.test(p.cmd) ? 'an Idea Engine scan (npm run scan:ideas) - let it finish'
      : /doji-coil/i.test(p.cmd) ? 'a Doji & Coil scan (npm run scan:doji) - let it finish'
        : /backup[\\/]cli/i.test(p.cmd) ? 'a backup (npm run backup) - let it finish'
        : `pid ${p.pid}: ${p.cmd.slice(0, 110)}`;
  const isMcp = (p: Proc) => /mcp-server-sqlite|uvx/i.test(p.cmd);
  return {
    blocking: hits.filter((p) => !isMcp(p)).map((proc) => ({ proc, what: describe(proc) })),
    advisory: hits.filter(isMcp).map((proc) => ({ proc, what: describe(proc) })),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Stop the backend tree and idle watchers. Returns what was stopped (null if nothing ran). */
export async function stopBackend(repoRoot: string): Promise<BackendTree | null> {
  const t = findBackend(repoRoot);
  if (!t) return null;
  if (IS_WIN) {
    for (const r of t.roots) run('taskkill', ['/PID', String(r.pid), '/T', '/F']);
  } else {
    for (const p of [...t.tree].reverse()) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ } }
  }
  const doomed = new Set(t.tree.map((p) => p.pid));
  const stillThere = () => [...doomed].some(pidAlive) || [...listeners().values()].some((pid) => doomed.has(pid));
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    if (!stillThere()) return t;
  }
  if (!IS_WIN) for (const pid of doomed) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  await sleep(1000);
  if (stillThere()) throw new ProcError('the dashboard backend did not stop - close its "PCC backend" window (or the desktop app) and retry');
  return t;
}

export async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 10_000): Promise<T | null> {
  try {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

/** Does a dashboard answer on :8080 right now? (The fail-closed double check after stopping.) */
export async function apiAnswers(): Promise<boolean> {
  return !!(await fetchJson('http://localhost:8080/api/jack/status', undefined, 3_000));
}

const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** -WorkingDirectory takes a wildcard path; escape [ and ] so folders like "br[1]" work. */
const psDir = (s: string) => `([Management.Automation.WildcardPattern]::Escape(${psQuote(s)}))`;

function hasCommand(cmd: string): boolean {
  return spawnSync(IS_WIN ? 'where' : 'which', [cmd], { windowsHide: true }).status === 0;
}

/** Start the backend in its own minimized window (Windows) or detached (elsewhere), logging to data/backend-dev.log. */
export function startBackend(repoRoot: string): void {
  if (IS_WIN) {
    const shell = hasCommand('pwsh') ? 'pwsh' : 'powershell';
    const inner = "$host.UI.RawUI.WindowTitle='PCC backend (npm run dev)'; npm run dev 2>&1 | Tee-Object -FilePath data\\backend-dev.log";
    ps(`Start-Process ${shell} -WorkingDirectory ${psDir(repoRoot)} -WindowStyle Minimized -ArgumentList @('-NoExit','-Command',${psQuote(inner)})`);
    return;
  }
  const log = fs.openSync(path.join(repoRoot, 'data', 'backend-dev.log'), 'w');
  spawn('npm', ['run', 'dev'], { cwd: repoRoot, detached: true, stdio: ['ignore', log, log] }).unref();
}

export function openDesktop(repoRoot: string): void {
  if (IS_WIN) {
    ps(`Start-Process npm.cmd -WorkingDirectory ${psDir(repoRoot)} -WindowStyle Minimized -ArgumentList @('run','desktop')`);
    return;
  }
  spawn('npm', ['run', 'desktop'], { cwd: repoRoot, detached: true, stdio: 'ignore' }).unref();
}

/** Wait until a backend started at or after `sinceMs` answers. */
export async function waitForBackend(sinceMs: number, timeoutMs = 180_000): Promise<Record<string, unknown> | null> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const s = await fetchJson<Record<string, unknown>>('http://localhost:8080/api/jack/status', undefined, 5_000);
    const started = s ? Date.parse(String(s.serverStartedAt ?? '')) : NaN;
    if (s && (Number.isNaN(started) || started >= sinceMs - 5_000)) return s;
    await sleep(2_000);
  }
  return null;
}
