// Tweet feed — the desktop app's X reader.
//
// Protected X accounts can only be read by an account that follows them, so
// the backend's public poller can't see them (src/tweet-feed/discovery.ts).
// This reader does it the way the owner would: a persistent Electron session
// ('persist:x-reader') logged into X once, through the "Tweet feed → Connect X
// account…" menu. Every poll interval it loads each followed handle's profile
// page in a hidden window, captures the UserTweets GraphQL response X's own
// front end fetches (via the DevTools protocol, so the page itself is never
// touched), and POSTs that JSON to the backend, which parses and stores it
// (POST /tweet-feed/api/ingest). Which handles to read, and one-shot requests
// to log in or read now, come from GET /tweet-feed/api/reader/targets.
//
// Nothing here touches the dashboard's own windows, and a failure here never
// stops the app: every step is caught and reported to the backend's health.
'use strict';
const os = require('os');
const { BrowserWindow, dialog, session } = require('electron');

const PARTITION = 'persist:x-reader';
const X_ORIGIN = 'https://x.com';
const CHECK_IN_MS = 15_000;          // how often targets (and login/read-now requests) are fetched
const DEFAULT_POLL_SEC = 180;
const PAGE_TIMEOUT_MS = 45_000;      // waiting for the timeline request on a profile page
const HANDLE_GAP_MS = 2_500;
/**
 * The GraphQL operation a profile page fetches its posts with. It was
 * UserTweets for years; on 2026-10-25 the page called UserOriginalsTimeline.
 * Any User…Timeline / UserTweets operation is accepted so the next rename
 * doesn't silence the reader; the backend parser walks the payload generically.
 */
const TIMELINE_RE = /\/i\/api\/graphql\/[^/]+\/(UserTweets(AndReplies)?|User\w*Timeline)(\?|$)/;

let apiBase = 'http://localhost:8080';
let log = (msg) => console.log('[desktop]', msg);
let checkTimer = null;
let stopped = true;
let cycling = false;
let lastCycleAt = 0;
let pollSec = DEFAULT_POLL_SEC;
let loginWin = null;
let loginPromptedThisRun = false;
let lastReportAt = 0;
const status = { loggedIn: null, lastError: null, lastRunAt: null, handles: 0 };

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/** A current Chrome UA for this Chromium: Electron's default advertises Electron, which X serves a degraded page to. */
function chromeUA() {
  const major = String(process.versions.chrome || '130').split('.')[0];
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function xSession() {
  const s = session.fromPartition(PARTITION);
  s.setUserAgent(chromeUA());
  return s;
}

async function isLoggedIn() {
  try {
    const cookies = await xSession().cookies.get({ name: 'auth_token' });
    return cookies.some((c) => /(^|\.)x\.com$/.test(c.domain || '') || /(^|\.)twitter\.com$/.test(c.domain || ''));
  } catch {
    return false;
  }
}

// ── Backend calls ──────────────────────────────────────────────────────────

async function api(method, path, body) {
  try {
    const res = await fetch(apiBase + path, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).error || ''; } catch { /* no body */ }
      log(`x-reader: ${method} ${path} → HTTP ${res.status}${detail ? ` (${detail})` : ''}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    // Backend down (handed off, restarting): try again at the next check-in.
    return null;
  }
}

function report(extra) {
  lastReportAt = Date.now();
  return api('POST', '/tweet-feed/api/reader/status', { loggedIn: status.loggedIn, error: status.lastError, machine: os.hostname(), ...extra });
}

// ── Reading one profile page ───────────────────────────────────────────────

/**
 * Load x.com/<handle> in a hidden window on the X session and resolve with
 * the first UserTweets response body. Resolves { ok, status, body } or
 * { ok: false, error }; never rejects. The window is destroyed either way.
 */
function readTimeline(handle) {
  return new Promise((resolve) => {
    let win = null;
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (win && !win.isDestroyed()) { try { win.webContents.debugger.detach(); } catch { /* not attached */ } win.destroy(); } } catch { /* gone */ }
      resolve(result);
    };
    try {
      win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 1600,
        webPreferences: {
          partition: PARTITION,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      win.webContents.setAudioMuted(true);
      const dbg = win.webContents.debugger;
      const pending = new Map();
      dbg.on('message', (_event, method, params) => {
        try {
          if (method === 'Network.responseReceived') {
            const url = (params.response && params.response.url) || '';
            if (TIMELINE_RE.test(url)) pending.set(params.requestId, { status: params.response.status });
          } else if (method === 'Network.loadingFinished' && pending.has(params.requestId)) {
            const meta = pending.get(params.requestId);
            pending.delete(params.requestId);
            dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId })
              .then(({ body, base64Encoded }) => finish({ ok: true, status: meta.status, body: base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body }))
              .catch((err) => finish({ ok: false, error: `could not read the timeline response: ${err.message}` }));
          } else if (method === 'Network.loadingFailed' && pending.has(params.requestId)) {
            pending.delete(params.requestId);
            finish({ ok: false, error: `timeline request failed: ${params.errorText || 'unknown'}` });
          }
        } catch (err) {
          finish({ ok: false, error: `reader error: ${err.message}` });
        }
      });
      win.webContents.on('did-navigate', (_e, url) => {
        if (/\/i\/flow\/login|\/login\b|\/account\/access/.test(url)) finish({ ok: false, error: 'not-logged-in' });
      });
      win.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
        if (isMainFrame && code !== -3) finish({ ok: false, error: `page failed to load: ${code} ${desc}` });
      });
      win.webContents.on('render-process-gone', (_e, details) => finish({ ok: false, error: `page renderer gone: ${details.reason}` }));
      timer = setTimeout(() => finish({ ok: false, error: 'timed out waiting for the timeline request (X slow, rate-limited, or the page format changed)' }), PAGE_TIMEOUT_MS);
      // Start the navigation first: on a window that has no renderer yet, the
      // DevTools Network.enable command never returns (seen 2026-10-25). The
      // timeline request comes seconds after the page's JS boots, so attaching
      // right after the load begins still catches it.
      win.loadURL(`${X_ORIGIN}/${encodeURIComponent(handle)}`).catch(() => { /* did-fail-load reports it */ });
      dbg.attach('1.3');
      dbg.sendCommand('Network.enable')
        .catch((err) => finish({ ok: false, error: `could not watch the page's requests: ${err.message}` }));
    } catch (err) {
      finish({ ok: false, error: `could not create the reader window: ${err.message}` });
    }
  });
}

// ── The cycle ──────────────────────────────────────────────────────────────

async function readAll(handles) {
  status.lastRunAt = new Date().toISOString();
  status.handles = handles.length;
  let errors = 0;
  for (let i = 0; i < handles.length; i++) {
    if (stopped) return;
    if (i > 0) await sleep(HANDLE_GAP_MS);
    const handle = handles[i];
    const r = await readTimeline(handle);
    if (r.ok && r.status < 400) {
      let payload = null;
      try { payload = JSON.parse(r.body); } catch { /* not JSON */ }
      if (payload) {
        const out = await api('POST', '/tweet-feed/api/ingest', { handle, reader: 'browser', payload });
        if (out && out.inserted) log(`x-reader: @${handle}: ${out.inserted} new tweet(s)`);
        if (out && out.error) errors++;
        continue;
      }
      r.error = 'the timeline response was not JSON';
    }
    errors++;
    const error = r.ok ? `X answered HTTP ${r.status} for the timeline${r.status === 429 ? ' (rate limited)' : ''}` : r.error;
    const human = error === 'not-logged-in' ? 'X login needed: desktop app → Tweet feed → Connect X account…' : error;
    await api('POST', '/tweet-feed/api/ingest', { handle, reader: 'browser', error: human });
    if (error === 'not-logged-in') { status.loggedIn = false; break; }
  }
  status.lastError = errors ? `${errors} of ${handles.length} handle(s) failed on the last read` : null;
}

async function checkIn() {
  if (stopped || cycling) return;
  cycling = true;
  try {
    const targets = await api('GET', '/tweet-feed/api/reader/targets');
    if (!targets) return;
    pollSec = Number(targets.pollSec) > 0 ? Number(targets.pollSec) : DEFAULT_POLL_SEC;
    if (targets.loginRequested) openLogin();
    const handles = Array.isArray(targets.handles) ? targets.handles.filter((h) => typeof h === 'string') : [];
    const due = targets.readNow || Date.now() - lastCycleAt >= pollSec * 1000;
    if (!due) {
      // The backend forgets the reader's state when it restarts; remind it once a minute between reads.
      if (status.loggedIn !== null && Date.now() - lastReportAt >= 60_000) await report();
      return;
    }
    lastCycleAt = Date.now();
    const loggedIn = await isLoggedIn();
    status.loggedIn = loggedIn;
    if (!loggedIn) {
      status.lastError = handles.length ? 'X login needed: Tweet feed → Connect X account…' : null;
      await report();
      for (const handle of handles) await api('POST', '/tweet-feed/api/ingest', { handle, reader: 'browser', error: status.lastError });
      // Once per app run, offer the login window unprompted when there is something to read.
      if (handles.length && !loginPromptedThisRun) { loginPromptedThisRun = true; openLogin(); }
      return;
    }
    if (handles.length) await readAll(handles);
    await report();
  } catch (err) {
    log(`x-reader: check-in failed: ${err.message}`);
  } finally {
    cycling = false;
  }
}

// ── Login window ───────────────────────────────────────────────────────────

function openLogin() {
  if (loginWin && !loginWin.isDestroyed()) { loginWin.focus(); return; }
  loginWin = new BrowserWindow({
    width: 560,
    height: 820,
    title: 'Connect X account — Portfolio Command Center',
    autoHideMenuBar: true,
    webPreferences: { partition: PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const win = loginWin;
  let poll = null;
  const done = async () => {
    clearInterval(poll);
    status.loggedIn = true;
    status.lastError = null;
    log('x-reader: X login detected');
    if (!win.isDestroyed()) win.close();
    await report({ loggedIn: true, error: null });
    lastCycleAt = 0; // read right away
    void checkIn();
    dialog.showMessageBox({
      type: 'info', title: 'Portfolio Command Center', buttons: ['OK'],
      message: 'X account connected.',
      detail: 'The desktop app will now read the followed accounts every few minutes while it is open. '
        + 'Use Tweet feed → Disconnect X account to sign out.',
    }).catch(() => { /* dialog closed */ });
  };
  poll = setInterval(async () => {
    if (win.isDestroyed()) { clearInterval(poll); return; }
    if (await isLoggedIn()) await done();
  }, 1500);
  win.on('closed', () => { clearInterval(poll); if (loginWin === win) loginWin = null; });
  win.on('page-title-updated', (ev) => ev.preventDefault());
  win.loadURL(`${X_ORIGIN}/i/flow/login`);
}

async function disconnect() {
  try {
    await xSession().clearStorageData();
    status.loggedIn = false;
    await report({ loggedIn: false, error: 'X account disconnected' });
    log('x-reader: X session cleared');
    dialog.showMessageBox({ type: 'info', title: 'Portfolio Command Center', buttons: ['OK'], message: 'X account disconnected.' }).catch(() => {});
  } catch (err) {
    log(`x-reader: disconnect failed: ${err.message}`);
  }
}

function readNow() {
  lastCycleAt = 0;
  void checkIn();
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

function start(opts = {}) {
  if (opts.apiBase) apiBase = opts.apiBase;
  if (opts.log) log = opts.log;
  stopped = false;
  clearInterval(checkTimer);
  checkTimer = setInterval(() => void checkIn(), CHECK_IN_MS);
  setTimeout(() => void checkIn(), 20_000);
  log('x-reader: started (checks in every 15 s; reads followed accounts each poll interval)');
}

function stop() {
  stopped = true;
  clearInterval(checkTimer);
  checkTimer = null;
  if (loginWin && !loginWin.isDestroyed()) loginWin.close();
}

function currentStatus() {
  return { ...status, pollSec, apiBase };
}

module.exports = { start, stop, openLogin, disconnect, readNow, currentStatus, isLoggedIn };
