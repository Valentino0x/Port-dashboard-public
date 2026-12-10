import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { env } from './config/env';
import { createApp } from './server/app';
import { startWebSocketServer, stopWebSocketServer } from './server/ws';
import { startSnapshotScheduler, stopSnapshotScheduler } from './history/snapshot-scheduler';
import { startIdeaScheduler, stopIdeaScheduler } from './ideas/scheduler';
import { startShadowEngine, stopShadowEngine } from './shadow/engine';
import { startJack, stopJack } from './jack';
import { startDailyFive, stopDailyFive } from './daily-five';
import { startVolMonitor, stopVolMonitor } from './vol/monitor';
import { startStretchMonitor, stopStretchMonitor } from './stretch/monitor';
import { startCrashRiskMonitor, stopCrashRiskMonitor } from './crash-risk/monitor';
import { startBottomWatch, stopBottomWatch } from './bottom-watch/monitor';
import { startTweetFeed, stopTweetFeed } from './tweet-feed';
import { startDisciplineMonitor, stopDisciplineMonitor } from './discipline/monitor';
import { getDashboardSnapshot } from './engine/portfolio';
import { evaluateSnapshotAlerts, evaluateHeatAlerts, emitAlert } from './alerts/engine';
import { startCalendar, stopCalendar } from './calendar';
import { getDb, closeDb } from './db/schema';
import { ensureTokenTable } from './db/tokens';
import { seedFromConfig } from './db/manual-futures-db';
import { restoreToken as restoreTS } from './brokers/tradestation/auth';
import { restoreToken as restoreSchwab } from './brokers/schwab/auth';
import { connect as ibkrConnect, disconnect as ibkrDisconnect } from './brokers/ibkr/connection';
import { syncClosedTradesShared } from './history/trade-sync';
import { startChartCapture, stopChartCapture } from './playbook/chart-capture';
import { startChecklist, stopChecklist } from './checklist';
import { startPlaybookNightly, stopPlaybookNightly } from './playbook/nightly';
import { startObservedStops, stopObservedStops } from './playbook/observed-stops';
import { startBackup, stopBackup } from './backup';
import { startStatementWatcher, stopStatementWatcher } from './history/statement-watcher';
import { scanStatementDirectory, STATEMENTS_DIR } from './history/statement-import';
import { describeGuard, readGuard } from './transfer/guard';

// A computer that handed the dashboard off stays locked until `npm run takeover`
// brings the data back; running here would fork the database (src/transfer/).
const transferGuard = readGuard(env.DB_PATH);
if (transferGuard) {
  console.error(describeGuard(transferGuard));
  process.exit(3);
}

// Initialize database
getDb();
ensureTokenTable();
seedFromConfig();
console.log(`[db] Database initialized at ${env.DB_PATH}`);

// Restore saved tokens
const tsRestored = restoreTS();
const schwabRestored = restoreSchwab();
console.log(`[auth] TradeStation: ${tsRestored ? 'restored from DB' : 'not authenticated'}`);
console.log(`[auth] Schwab: ${schwabRestored ? 'restored from DB' : 'not authenticated'}`);

// Connect to IBKR TWS (non-blocking — silently skip if TWS not running)
ibkrConnect()
  .then(() => console.log('[ibkr] Connected to TWS'))
  .catch(() => console.log('[ibkr] TWS not available (skipping)'));

// Start Express server (HTTPS for Schwab callback compatibility)
const app = createApp();

const certPath = path.resolve(__dirname, '../data/server.cert');
const keyPath = path.resolve(__dirname, '../data/server.key');

// HTTP on :8080 — the dashboard frontend's API target (Vite proxies /api + /auth here)
// and TradeStation's OAuth callback origin (TS keys are preconfigured for bare-origin
// localhost callbacks, including http://localhost:8080). This MUST always be up, or the
// whole dashboard API silently breaks (positions, P&L, report-card saves, …) — which is
// exactly what happens when the cert is missing and we only bind HTTPS.
// HTTPS on :3000 — required for Schwab's https://127.0.0.1:3000 callback (cert-gated).
const HTTPS_PORT = env.PORT;     // 3000
const HTTP_PORT = 8080;

// Always-on HTTP listener — deliberately decoupled from cert presence so a missing cert
// can only ever disable Schwab's HTTPS callback, never the dashboard API.
const httpServer = http.createServer(app).listen(HTTP_PORT, () => {
  console.log(`[http]  Running on port ${HTTP_PORT}`);
});

// Primary :3000 listener: HTTPS when a cert exists (Schwab OAuth), else an HTTP fallback so
// the port stays reachable — Schwab OAuth stays disabled until a cert is generated.
let server: http.Server | https.Server;

if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
  const sslOptions = {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
  };
  server = https.createServer(sslOptions, app).listen(HTTPS_PORT, () => {
    console.log(`[https] Running on port ${HTTPS_PORT}`);
  });
} else {
  server = http.createServer(app).listen(HTTPS_PORT, () => {
    console.log(`[http]  Running on port ${HTTPS_PORT} (no SSL cert — Schwab OAuth disabled until data/server.cert exists)`);
  });
}

console.log(`[auth] Auth URLs:`);
console.log(`  TradeStation: http://localhost:${HTTP_PORT}/auth/ts`);
console.log(`  Schwab:       https://127.0.0.1:${HTTPS_PORT}/auth/schwab`);

// Start WebSocket server
startWebSocketServer(env.WS_PORT);

// Start snapshot scheduler (10 PM ET daily)
startSnapshotScheduler();

// Start nightly idea scan (8:00 PM ET Mon-Fri, with startup catch-up)
startIdeaScheduler();

// Start shadow trade engine (simulated brackets from scan hits — no orders)
startShadowEngine();

// JACK research terminal: pipeline after each idea scan + universe quote poller
startJack();

// Daily Five: nightly watchlist draft after the JACK pipeline; posts to X only on approval
startDailyFive();

// Vol regime: VIX skew + term structure, recorded every 5 min in session
startVolMonitor();

// Stretch strip (Macro tab): long index history + the QQQ washout alert after each settled close
startStretchMonitor();
// Crash Risk Index (Macro tab): VIX / VVIX / COR1M / SPY under its 100-day on fixed thresholds (percentile score as the second reading)
startCrashRiskMonitor();
// Bottom Watch (Macro tab → Crash Risk): the 23-signal capitulation / bottoming checklist, each beside its record
startBottomWatch();

// Tweet feed: followed X accounts polled every TWEET_FEED_POLL_SEC (protected ones via the desktop X reader)
startTweetFeed();

// Discipline rules (daily stop, turnover, same-day, first fill, trend, beta,
// commodities) every minute in session, with or without a window open.
startDisciplineMonitor({
  snapshot: getDashboardSnapshot,
  snapshotRules: evaluateSnapshotAlerts,
  heatRules: evaluateHeatAlerts,
});

// Economic calendar (Nasdaq, 8 AM ET daily + background backfill) and the
// in-app econ-event / futures-expiry alerts (src/calendar/).
startCalendar({ snapshot: getDashboardSnapshot, emit: emitAlert });
// Playbook trade charts: 1-minute and daily bars of the day's trades, cached after 20:10 ET (src/playbook/chart-capture.ts).
startChartCapture();
// Morning checklist: daily 7:30 AM ET (re-read 9:25, lock prompt 9:30), weekly Sunday 6 PM ET, with a catch-up tick (src/checklist/).
startChecklist();
// Playbook nightly job: post-close 5:20 PM ET on trading days, candidates after each JACK pipeline run, a catch-up tick
// (src/playbook/nightly.ts). After startDailyFive, so the Daily Five's pipeline hook runs before the nightly's.
startPlaybookNightly();
// The first stop seen on each open Playbook leg, from the once-a-minute heat pass (src/playbook/observed-stops.ts).
startObservedStops();
// Nightly encrypted backup to the backup folder (9:30 PM ET, catch-up hourly), each run in a child process (src/backup/).
startBackup({ emit: emitAlert });

// Sync closed trades on startup (non-blocking; shares a run already in flight)
syncClosedTradesShared()
  .then((n) => console.log(`[trade-sync] Synced ${n} trades on startup`))
  .catch((err) => console.warn('[trade-sync] Startup sync failed:', String(err)));

// Start statement watcher and initial scan
if (!fs.existsSync(STATEMENTS_DIR)) {
  fs.mkdirSync(STATEMENTS_DIR, { recursive: true });
}
startStatementWatcher(STATEMENTS_DIR);
scanStatementDirectory()
  .then((n) => { if (n > 0) console.log(`[statements] Imported ${n} statement(s) on startup`); })
  .catch((err) => console.warn('[statements] Startup scan failed:', String(err)));

// Graceful shutdown
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down...');
  ibkrDisconnect();
  stopStatementWatcher();
  stopSnapshotScheduler();
  stopIdeaScheduler();
  stopShadowEngine();
  stopJack();
  stopDailyFive();
  stopVolMonitor();
  stopStretchMonitor();
  stopCrashRiskMonitor();
  stopBottomWatch();
  stopTweetFeed();
  stopDisciplineMonitor();
  stopCalendar();
  stopChartCapture();
  stopChecklist();
  stopObservedStops();
  stopPlaybookNightly();
  stopBackup();
  stopWebSocketServer();

  const closeOne = (s: http.Server | https.Server) =>
    new Promise<void>((resolve) => s.close(() => resolve()));
  const timer = setTimeout(() => {
    closeDb();
    process.exit(0);
  }, 3000);
  timer.unref();

  Promise.all([closeOne(server), closeOne(httpServer)]).finally(() => {
    clearTimeout(timer);
    closeDb();
    process.exit(0);
  });
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
