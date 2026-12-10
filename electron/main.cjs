// Portfolio Command Center — desktop shell.
//
// Electron wraps the existing web dashboard: the Express/WebSocket backend
// keeps running as a separate Node process (started here if it isn't already
// up) and every window is the React app loaded from it. What the shell adds:
//
//   • window.open('/panel/<tab>?group=A') from the page becomes a native
//     BrowserWindow, so any tab can live on any monitor;
//   • the layout (main window + every panel window, with its link group) is
//     saved on exit and restored on launch (electron/window-state.cjs);
//   • Windows notifications work while the app is minimized.
//
// The backend runs under the system `node`, not inside Electron, because
// better-sqlite3 is compiled for Node's ABI and we don't want a desktop build
// to break `npm run dev`. Start order: Vite dev server (:5173) if it's up →
// backend serving frontend/dist (:8080) if it's up → spawn the backend.
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const { spawn } = require('child_process');
const { app, BrowserWindow, dialog, Menu, shell } = require('electron');
const state = require('./window-state.cjs');
const xReader = require('./x-reader.cjs');

const ROOT = path.resolve(__dirname, '..');
const DEV_URL = 'http://127.0.0.1:5173';
const API_URL = 'http://localhost:8080';

app.setAppUserModelId('com.portfolio.commandcenter');
app.setName('Portfolio Command Center');

if (!app.requestSingleInstanceLock()) {
  app.quit();
}

/** @type {Set<BrowserWindow>} */
const windows = new Set();
/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {import('child_process').ChildProcess | null} */
let backend = null;
let baseUrl = API_URL;
let quitting = false;

// ── Diagnostics log ────────────────────────────────────────────────────────
// %APPDATA%/Portfolio Command Center/desktop.log — renderer crashes, load
// failures and a per-process memory line every few minutes, so "the desktop
// ran out of memory" can be pinned to a process after the fact.

const LOG_MAX_BYTES = 2 * 1024 * 1024;
function logFile() { return path.join(app.getPath('userData'), 'desktop.log'); }

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  console.log('[desktop]', msg);
  try {
    const file = logFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size > LOG_MAX_BYTES) fs.truncateSync(file, 0); } catch { /* new file */ }
    fs.appendFileSync(file, line + '\n');
  } catch { /* logging must never break the app */ }
}

/**
 * OS pid → { win, tag } for every renderer a window owns: its page, plus any
 * cross-origin iframe Chromium put in its own process (the TradingView chart
 * embed is one — it shows up as a separate "Tab" in the metrics).
 */
function rendererOwners() {
  const owners = new Map();
  for (const win of windows) {
    if (win.isDestroyed()) continue;
    const page = currentPath(win) ?? '?';
    try { owners.set(win.webContents.getOSProcessId(), { win, tag: page }); } catch { continue; }
    try {
      for (const frame of win.webContents.mainFrame.framesInSubtree) {
        if (frame === win.webContents.mainFrame || !frame.osProcessId || owners.has(frame.osProcessId)) continue;
        let host = 'iframe';
        try { host = new URL(frame.url).host || host; } catch { /* about:blank */ }
        owners.set(frame.osProcessId, { win, tag: `${page} <iframe ${host}>` });
      }
    } catch { /* frame tree gone */ }
  }
  return owners;
}

/** One entry per Chromium process with private memory, tagged by owner. */
function memoryReport() {
  const owners = rendererOwners();
  return app.getAppMetrics().map((m) => {
    const mb = Math.round(m.memory.privateBytes / 1024);
    const owner = owners.get(m.pid);
    const tag = owner ? owner.tag : (m.name ? m.name : m.type.toLowerCase());
    return { pid: m.pid, type: m.type, tag, mb, win: owner ? owner.win : null };
  });
}

function formatMemory(report) {
  return report.map((r) => `${r.tag}=${r.mb}MB`).join(' ');
}

// ── Backend discovery / startup ────────────────────────────────────────────

function probe(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode !== undefined && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** Newest mtime of any file under `dir` (recursive), 0 if it doesn't exist. */
function newestMtime(dir) {
  let newest = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else {
      try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch { /* vanished */ }
    }
  }
  return newest;
}

/**
 * The compiled backend (`npm run build` → dist/) is only used when it is at
 * least as new as every file in src/. A stale dist silently ran a months-old
 * server — without the routes the current UI needs — whenever the shell had
 * to start the backend itself; otherwise fall back to tsx on the sources.
 */
function backendArgs() {
  const dist = path.join(ROOT, 'dist', 'index.js');
  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const fromSource = [tsxCli, path.join(ROOT, 'src', 'index.ts')];
  if (!fs.existsSync(dist)) return fromSource;
  const distAge = fs.statSync(dist).mtimeMs;
  const srcAge = newestMtime(path.join(ROOT, 'src'));
  if (distAge >= srcAge) return [dist];
  log(`dist/index.js is older than src/ (${new Date(distAge).toISOString()} < ${new Date(srcAge).toISOString()}); running from source — run "npm run build" to refresh it`);
  return fromSource;
}

function spawnBackend() {
  const args = backendArgs();
  log(`starting backend: node ${args.join(' ')}`);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  backend = spawn(process.platform === 'win32' ? 'node.exe' : 'node', args, {
    cwd: ROOT,
    env,
    stdio: 'inherit',
    windowsHide: true,
  });
  backend.on('exit', (code) => {
    console.log(`[desktop] backend exited (${code})`);
    backend = null;
  });
}

function stopBackend() {
  if (!backend || backend.killed) return;
  if (process.platform === 'win32') {
    // kill the whole tree (tsx spawns a child) — plain .kill() leaves orphans
    spawn('taskkill', ['/pid', String(backend.pid), '/T', '/F'], { windowsHide: true });
  } else {
    backend.kill('SIGTERM');
  }
}

/**
 * True when frontend/dist is a build of the current frontend sources. A
 * stale build must not be shown (the user would be looking at old UI), so
 * it counts only if index.html is at least as new as everything in
 * frontend/src and its package.json / lockfile.
 */
function builtUiIsFresh() {
  const fe = path.join(ROOT, 'frontend');
  const index = path.join(fe, 'dist', 'index.html');
  if (!fs.existsSync(index)) return false;
  const built = fs.statSync(index).mtimeMs;
  const inputs = [path.join(fe, 'src'), path.join(fe, 'index.html'), path.join(fe, 'package.json'), path.join(fe, 'package-lock.json')];
  const newest = Math.max(...inputs.map((p) => {
    try { return fs.statSync(p).isDirectory() ? newestMtime(p) : fs.statSync(p).mtimeMs; } catch { return 0; }
  }));
  return built >= newest;
}

async function waitForApi() {
  const apiUp = await probe(`${API_URL}/api/groups`);
  if (apiUp) return;
  spawnBackend();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await probe(`${API_URL}/api/groups`)) return;
  }
  log('backend did not answer within 30s; windows will keep retrying their load');
}

/**
 * Which UI to load. The production build served by the backend (:8080) is
 * preferred whenever it is current: React's development build records
 * per-render performance entries and double-renders under StrictMode, so a
 * dev-server window left open all day grows until Chromium kills it. The
 * Vite dev server is used when the build is missing or stale, or on demand
 * (`npm run desktop -- --dev`, or PCC_UI=dev), so hot reload still works
 * while developing.
 */
async function resolveBaseUrl() {
  // --wait-backend: launched alongside the VS Code "Backend dev server" task on
  // folder open. Give that server time to bind :8080 before waitForApi() would
  // spawn a second one — the loser dies on EADDRINUSE, and if ours wins it
  // takes the task's server down with it on quit. Vite comes up faster than
  // the backend, so waiting first also lets the probe below see it.
  if (process.argv.includes('--wait-backend')) {
    for (let i = 0; i < 120 && !(await probe(`${API_URL}/api/groups`)); i++) await sleep(500);
  }
  const wantDev = process.argv.includes('--dev') || process.env.PCC_UI === 'dev';
  const viteUp = await probe(`${DEV_URL}/`);
  if (viteUp && wantDev) {
    log(`using Vite dev server at ${DEV_URL} (requested)`);
    await waitForApi();
    return DEV_URL;
  }
  if (builtUiIsFresh()) {
    await waitForApi();
    log(`using built UI from ${API_URL}`);
    return API_URL;
  }
  if (viteUp) {
    log(`frontend/dist is missing or older than frontend/src — using Vite dev server at ${DEV_URL}. Run "npm run desktop:build" for the leaner production UI.`);
    await waitForApi();
    return DEV_URL;
  }
  log('frontend/dist is missing or stale and Vite is not running — the built UI may be out of date; run "npm run desktop:build"');
  await waitForApi();
  return API_URL;
}

// ── Windows ────────────────────────────────────────────────────────────────

function isPanelPath(u) {
  return u.pathname.startsWith('/panel/');
}

function currentPath(win) {
  try {
    const u = new URL(win.webContents.getURL());
    return u.pathname + u.search;
  } catch {
    return null;
  }
}

function persistLayout() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const panels = [];
  for (const win of windows) {
    if (win === mainWindow || win.isDestroyed()) continue;
    const url = currentPath(win);
    if (!url || !url.startsWith('/panel/')) continue;
    panels.push({ url, bounds: win.getNormalBounds() });
  }
  state.save({ main: mainWindow.getNormalBounds(), maximized: mainWindow.isMaximized(), panels });
}

let persistTimer = null;
function schedulePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(persistLayout, 400);
}

function createWindow({ urlPath, bounds, isMain = false }) {
  const win = new BrowserWindow({
    ...bounds,
    minWidth: 480,
    minHeight: 320,
    backgroundColor: '#030712',
    autoHideMenuBar: true,
    title: isMain ? 'Portfolio Command Center' : 'Portfolio',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  windows.add(win);

  // The page calls window.open('/panel/<tab>?group=X') — make it a real window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    let u;
    try { u = new URL(url); } catch { return { action: 'deny' }; }
    if (u.origin === new URL(baseUrl).origin) {
      createWindow({ urlPath: u.pathname + u.search, bounds: state.cascadeFrom(win) });
    } else {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Keep the OS title in step with the page's <title> (panel windows set it).
  win.on('page-title-updated', (ev, title) => { ev.preventDefault(); win.setTitle(title); });
  win.on('resize', schedulePersist);
  win.on('move', schedulePersist);
  win.on('closed', () => {
    windows.delete(win);
    if (win === mainWindow) mainWindow = null;
    if (!quitting) schedulePersist();
  });

  // A renderer that Chromium killed (out of memory, crash) leaves the window
  // showing nothing but the background colour. Log which process it was, with
  // the memory of every process at that moment, and bring the page back.
  let crashes = 0;
  win.webContents.on('render-process-gone', (_ev, details) => {
    if (quitting || win.isDestroyed()) return;
    crashes += 1;
    log(`renderer for ${urlPath} gone: ${details.reason} (exit ${details.exitCode}); memory now: ${formatMemory(memoryReport())}`);
    const delay = Math.min(30_000, 1_500 * crashes);
    setTimeout(() => { if (!win.isDestroyed()) win.loadURL(baseUrl + urlPath); }, delay);
  });
  win.webContents.on('unresponsive', () => log(`renderer for ${urlPath} unresponsive; memory: ${formatMemory(memoryReport())}`));

  // A load that fails (backend still starting, Vite mid-restart) also leaves
  // a blank window; retry with a growing pause instead of staying blank.
  let loadRetries = 0;
  win.webContents.on('did-fail-load', (_ev, code, desc, _url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED: navigation superseded */ || quitting) return;
    loadRetries += 1;
    const delay = Math.min(15_000, 1_000 * loadRetries);
    log(`load of ${urlPath} failed (${code} ${desc}); retry ${loadRetries} in ${delay}ms`);
    setTimeout(() => { if (!win.isDestroyed()) win.loadURL(baseUrl + urlPath); }, delay);
  });
  win.webContents.on('did-finish-load', () => { loadRetries = 0; });

  win.loadURL(baseUrl + urlPath);
  return win;
}

// ── Memory watchdog ────────────────────────────────────────────────────────
// Logs every process's private memory every 5 minutes and reloads a window
// whose renderer has grown past PCC_RENDERER_MAX_MB (default 2048) before
// Chromium kills it. Dashboard state lives on the server, so a reload costs
// nothing but a repaint; the log line says which page did it.

const RENDERER_MAX_MB = Number(process.env.PCC_RENDERER_MAX_MB) || 2048;
const WATCHDOG_TICK_MS = 60_000;
const MEMORY_LOG_EVERY_MS = 5 * 60_000;
let lastMemoryLog = 0;
const reloadedAt = new Map();

function memoryWatchdog() {
  if (quitting) return;
  const report = memoryReport();
  const now = Date.now();
  if (now - lastMemoryLog >= MEMORY_LOG_EVERY_MS) {
    lastMemoryLog = now;
    log(`memory: ${formatMemory(report)}`);
  }
  for (const r of report) {
    const win = r.win;
    if (!win || win.isDestroyed() || r.mb < RENDERER_MAX_MB) continue;
    // Don't thrash a page that immediately balloons again.
    if (now - (reloadedAt.get(win) ?? 0) < 10 * 60_000) continue;
    reloadedAt.set(win, now);
    log(`renderer for ${r.tag} at ${r.mb}MB (limit ${RENDERER_MAX_MB}MB) — reloading its window; memory: ${formatMemory(report)}`);
    win.webContents.reloadIgnoringCache();
  }
}

let watchdogTimer = null;

/**
 * Serving the built UI, an open window keeps the JS it loaded at launch, so a
 * fresh `npm run desktop:build` was invisible until a manual reload. Watch
 * dist/index.html (rewritten by every build) and reload every window once the
 * build settles. Polling, not fs.watch — the build replaces the file.
 */
function watchBuiltUi() {
  if (baseUrl !== API_URL) return;
  const index = path.join(ROOT, 'frontend', 'dist', 'index.html');
  let timer = null;
  fs.watchFile(index, { interval: 2000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs || cur.mtimeMs === 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      log('frontend/dist rebuilt — reloading windows');
      for (const win of windows) if (!win.isDestroyed()) win.webContents.reloadIgnoringCache();
    }, 3000);
  });
}

/**
 * A computer that handed the dashboard off to another one is locked
 * (src/transfer/guard.ts) and its backend refuses to start. Say so, and offer
 * to take over, instead of opening windows that can never load.
 */
/** The guard files live beside the database (src/transfer/guard.ts), wherever DB_PATH puts it. */
function transferDataDir() {
  let dbPath = '';
  try { dbPath = require('dotenv').parse(fs.readFileSync(path.join(ROOT, '.env'))).DB_PATH || ''; } catch { /* no .env */ }
  return path.dirname(path.resolve(ROOT, dbPath || './data/portfolio.db'));
}
const transferGuarded = () => {
  const d = transferDataDir();
  return fs.existsSync(path.join(d, 'HANDOFF.json')) || fs.existsSync(path.join(d, 'TRANSFER.lock'));
};

let noticeOpen = false;
async function showTransferNotice() {
  if (noticeOpen) return;
  noticeOpen = true;
  try {
    const dataDir = transferDataDir();
    if (fs.existsSync(path.join(dataDir, 'TRANSFER.lock'))) {
      await dialog.showMessageBox({
        type: 'info', title: 'Portfolio Command Center', buttons: ['OK'],
        message: 'A computer transfer is in progress.',
        detail: 'Let the hand-off / take-over window finish, then open the desktop app again.\n\n'
          + 'If no such window is open, the transfer was interrupted: double-click Takeover.cmd '
          + '(or Handoff.cmd, whichever you ran) in the portfolio-dashboard folder and it will clean up.',
      });
      return;
    }
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(path.join(dataDir, 'HANDOFF.json'), 'utf8')); } catch { /* unreadable */ }
    const when = marker ? new Date(marker.handedOffAt).toLocaleString() : 'earlier';
    const { response } = await dialog.showMessageBox({
      type: 'info', title: 'Portfolio Command Center', buttons: ['Take over here', 'Quit'], defaultId: 0, cancelId: 1, noLink: true,
      message: 'This computer handed the dashboard off.',
      detail: `It was handed off on ${when} and is locked so your data stays in one place.\n\n`
        + 'Take over here to bring in everything the other computer recorded since. '
        + '(First double-click Handoff.cmd on the other computer and let the transfer folder sync.)',
    });
    if (response !== 0) return;
    log('handed off: launching takeover');
    // A visible console: takeover may ask for the passphrase and shows its progress;
    // --open-desktop reopens this app when it is done. The script is named relative to
    // cwd so cmd.exe never parses the repo path (a folder with "&" would break it).
    if (process.platform === 'win32') {
      spawn('cmd.exe', ['/d', '/c', 'start', 'Take over the dashboard', 'cmd.exe', '/d', '/c', '.\\Takeover.cmd', '--open-desktop'],
        { cwd: ROOT, detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('npm', ['run', 'takeover', '--', '--open-desktop'], { cwd: ROOT, detached: true, stdio: 'ignore' }).unref();
    }
  } finally {
    noticeOpen = false;
  }
}

/**
 * The standard menus (kept so Ctrl+R, F12, zoom and the window list still
 * work — the bar is hidden until Alt is pressed) plus the tweet feed's
 * controls for the X reader.
 */
function buildMenu() {
  return Menu.buildFromTemplate([
    { label: 'File', submenu: [{ role: 'quit' }] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    {
      label: 'Tweet feed',
      submenu: [
        { label: 'Connect X account…', click: () => xReader.openLogin() },
        { label: 'Read followed accounts now', click: () => xReader.readNow() },
        { type: 'separator' },
        { label: 'Disconnect X account', click: () => { void xReader.disconnect(); } },
      ],
    },
  ]);
}

async function launch() {
  if (transferGuarded()) {
    await showTransferNotice();
    app.quit();
    return;
  }
  // Handed off while this app stays open: say so instead of letting windows loop on a dead backend.
  fs.watchFile(path.join(transferDataDir(), 'HANDOFF.json'), { interval: 5000 }, async (cur) => {
    if (!cur.mtimeMs || quitting || noticeOpen) return;
    noticeOpen = true;
    log('this computer was handed off while the app was open');
    await dialog.showMessageBox({
      type: 'info', title: 'Portfolio Command Center', buttons: ['OK'],
      message: 'Handed off.',
      detail: 'The dashboard on this computer is now locked, so the desktop app will close. '
        + 'Leave the computer on until the transfer file has finished uploading.',
    });
    app.quit();
  });
  baseUrl = await resolveBaseUrl();
  log(`launch: ui from ${baseUrl}, electron ${process.versions.electron}, log at ${logFile()}`);
  watchdogTimer = setInterval(memoryWatchdog, WATCHDOG_TICK_MS);
  watchBuiltUi();
  Menu.setApplicationMenu(buildMenu());
  // Tweet feed: read the protected X accounts the owner follows, logged in as them (electron/x-reader.cjs).
  xReader.start({ apiBase: API_URL, log });
  const saved = state.load();

  mainWindow = createWindow({
    urlPath: '/',
    bounds: state.onScreen(saved.main, state.DEFAULT_MAIN),
    isMain: true,
  });
  if (saved.maximized) mainWindow.maximize();

  for (const p of saved.panels) {
    createWindow({ urlPath: p.url, bounds: state.onScreen(p.bounds, state.cascadeFrom(mainWindow)) });
  }
}

app.on('second-instance', async () => {
  if (transferGuarded()) {
    await showTransferNotice();
    app.quit();
    return;
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(launch).catch((err) => {
  console.error('[desktop] failed to start:', err);
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  persistLayout();
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('will-quit', () => {
  clearInterval(watchdogTimer);
  xReader.stop();
  stopBackend();
});
