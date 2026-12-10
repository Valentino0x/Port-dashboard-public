import express from 'express';
import cors from 'cors';
import path from 'path';
import { router } from './routes';
import { reportCardRouter } from './reportcard';
import { ideasRouter } from './ideas';
import { shadowRouter } from './shadow';
import { actionableRouter } from './actionable';
import { dojiCoilRouter } from './doji-coil';
import { groupsRouter } from './groups';
import { jackRouter } from './jack';
import { factorsRouter } from './factors';
import { volRouter } from './vol';
import { stretchRouter } from './stretch';
import { crashRiskRouter } from './crash-risk';
import { bottomWatchRouter } from './bottom-watch';
import { tweetFeedRouter } from './tweet-feed';
import { dailyFiveRouter } from './daily-five';
import { taxRouter } from './tax';
import { playbookRouter } from './playbook';
import { playbookChartsRouter } from './playbook-charts';
import { playbookNightlyRouter } from './playbook-nightly';
import { checklistRouter } from './checklist';
import { backupRouter } from './backup';
import { researchRouter } from './research';
import fs from 'fs';
import { env } from '../config/env';
import { getAccessToken as tsGetAccessToken } from '../brokers/tradestation/auth';

// Basket builder: self-contained CommonJS tool living at the repo root (outside
// src/, so it isn't compiled — it runs as-is in both dev and dist). Resolved
// relative to repo root so the path holds whether __dirname is src/server (tsx)
// or dist/server (node dist). It only sizes positions and writes a trade-list
// .txt file — it never places orders.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const basketRouter = require(
  path.resolve(__dirname, '../../basket-generator/route')
) as (cfg: {
  getAccessToken: () => Promise<string>;
  accountId: string;
  environment: 'sim' | 'live';
  tradeListDir: string;
}) => express.Router;

export function createApp(): express.Express {
  const app = express();

  // Allow same-origin / non-browser requests (no Origin header), localhost dev
  // servers, and any opt-in CORS_ORIGINS (comma-separated). Blocks random
  // websites open in the browser from querying http://localhost:8080/api/*.
  const extraOrigins = new Set(
    (process.env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  );
  app.use(cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (extraOrigins.has(origin)) return callback(null, true);
      try {
        const u = new URL(origin);
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]') {
          return callback(null, true);
        }
      } catch {
        // Malformed Origin header
      }
      callback(null, false);
    },
  }));
  // 100kb (the default) caps a history import at roughly two years of daily
  // snapshots; raised so /api/history/import isn't silently 413'd later on.
  app.use(express.json({ limit: '25mb' }));

  // Built dashboard (frontend/dist), when present: the Electron shell and any
  // phone/laptop on the LAN load the UI straight from :8080 without Vite.
  // GET / is also TradeStation's OAuth redirect (?code=…), handled in routes —
  // so only a code-less root request gets index.html, and it must be mounted
  // ahead of the router, whose GET / otherwise answers a status JSON.
  // Checked per request, not once at boot: a build made while the server is
  // up (npm run desktop:build) must be served without a restart.
  const distDir = path.resolve(__dirname, '../../frontend/dist');
  const indexHtml = path.join(distDir, 'index.html');
  const hasUi = () => fs.existsSync(indexHtml);
  app.get('/', (req, res, next) => {
    if (req.query.code || !hasUi()) { next(); return; }
    res.sendFile(indexHtml);
  });

  app.use('/', router);
  app.use('/', reportCardRouter);
  app.use('/', ideasRouter);
  app.use('/', shadowRouter);
  app.use('/', actionableRouter);
  app.use('/', dojiCoilRouter);
  app.use('/', groupsRouter);
  app.use('/', jackRouter);
  app.use('/', factorsRouter);
  app.use('/', volRouter);
  app.use('/', stretchRouter);
  app.use('/', crashRiskRouter);
  app.use('/', bottomWatchRouter);
  app.use('/', tweetFeedRouter);
  app.use('/', dailyFiveRouter);
  app.use('/', taxRouter);
  app.use('/', playbookRouter);
  app.use('/', playbookChartsRouter);
  app.use('/', playbookNightlyRouter);
  app.use('/', checklistRouter);
  app.use('/', backupRouter);
  app.use('/', researchRouter);

  // Reuse the existing TradeStation OAuth flow (single-flight refresh handled
  // inside tsGetAccessToken). Runs in 'live' because there is no TS simulated
  // account — sim-api wouldn't recognize the live accounts/token. This tool
  // still places NO orders in any mode: Preview is read-only, Write only emits a
  // .txt, and execution is the manual Basket Order step. Verify sizing via
  // Preview before ever writing/loading a file.
  app.use('/basket', basketRouter({
    getAccessToken: tsGetAccessToken,
    accountId: env.TS_ACCOUNT_ID,
    environment: 'live',
    tradeListDir: env.TS_TRADELIST_DIR,
  }));

  // Static assets + panel routes go last so every API/basket/doji-coil route
  // above wins first; unknown /api paths still 404 rather than get index.html.
  app.use(express.static(distDir, { index: false }));
  // Pop-out panel windows are client-side routes: /panel/<tab>?group=X
  app.get(/^\/panel\/[^/]*$/, (_req, res, next) => {
    if (!hasUi()) { next(); return; }
    res.sendFile(indexHtml);
  });
  if (hasUi()) console.log('[http]  Serving dashboard UI from frontend/dist');

  // Centralized JSON error handler (malformed JSON bodies, uncaught async route errors).
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) { next(err); return; }
    const status = typeof (err as { status?: unknown })?.status === 'number'
      ? (err as { status: number }).status
      : typeof (err as { statusCode?: unknown })?.statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    if (status >= 500) console.error('[http] Unhandled error:', err);
    res.status(status).json({ error: message });
  });

  return app;
}
