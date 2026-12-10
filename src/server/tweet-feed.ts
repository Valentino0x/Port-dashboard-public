/**
 * /tweet-feed — the tweet feed module (src/tweet-feed/). Paths follow the
 * module spec rather than the dashboard's usual /api prefix.
 *
 * Admin
 *   POST /tweet-feed/poll                    one tick over every public source now (409 while one runs)
 *   POST /tweet-feed/poll/:handle            one source now; a browser source is handed to the desktop reader
 *   POST /tweet-feed/reparse[?handle=]       re-run the parser over stored tweets, rebuild flow_alerts
 *   GET  /tweet-feed/health                  poller + reader status and every source's health
 * Sources
 *   GET    /tweet-feed/api/sources           with health and counts
 *   POST   /tweet-feed/api/sources           { handle, display_name?, parser_profile?, poll_priority?, access? }
 *   PUT    /tweet-feed/api/sources/:id       { display_name?, parser_profile?, enabled?, poll_priority?, access? }
 *   DELETE /tweet-feed/api/sources/:id       disable; ?purge=1 deletes the source and its tweets/flows
 *   GET    /tweet-feed/api/parser-profiles
 * Desktop X reader (electron/x-reader.cjs)
 *   GET  /tweet-feed/api/reader/targets      handles to read, poll interval, one-shot login/read requests
 *   POST /tweet-feed/api/reader/status       { loggedIn, error?, machine? }
 *   POST /tweet-feed/api/reader/login        ask the reader to open the X login window
 *   POST /tweet-feed/api/ingest              { handle, payload } (captured timeline) or { handle, error }
 * Panel (Phase 4)
 *   GET  /tweet-feed/api/flows?source=&ticker=&right=&side=&min_premium=&from=&to=&limit=&offset=
 *   GET  /tweet-feed/api/tweets?source=&kind=&from=&to=&limit=&offset=
 *   GET  /tweet-feed/api/stream?source=      SSE: `tweet` events as posts arrive
 *   GET  /tweet-feed/api/context             watchlist + position symbols, reader status, relay configured
 * Alerts (Phase 5)
 *   GET    /tweet-feed/api/rules             the alert rules
 *   POST   /tweet-feed/api/rules             { kind, value?, source_id?, push?, enabled?, name? }
 *   PUT    /tweet-feed/api/rules/:id         any of those fields
 *   DELETE /tweet-feed/api/rules/:id
 *   GET    /tweet-feed/api/alerts?limit=     the delivery log, newest first
 * News extraction (Phase 7)
 *   GET  /tweet-feed/api/news-tickers?hours=  tickers in the news over the trailing hours, with counts and the latest summary
 *   GET  /tweet-feed/api/news/status         whether extraction runs, the model, counts, the last sweep
 *   POST /tweet-feed/extract[?limit=]        extract pending news / chart posts now (409 while a sweep runs)
 * X API login (the second reader for protected accounts, xauth.ts)
 *   GET  /tweet-feed/api/x/status            configured / connected / who, the callback URL to register
 *   GET  /tweet-feed/x/login                 redirect to X's authorize page (open it in the browser)
 *   GET  /tweet-feed/x/callback              X's redirect back; trades the code for tokens
 *   POST /tweet-feed/api/x/disconnect        revoke (best effort) and forget the token
 * Trades taken on flows (Phase 7)
 *   GET  /tweet-feed/api/traded              round trips the trade journal links to a flow line, with the real-money tally
 * Performance (Phase 6)
 *   GET  /tweet-feed/api/performance?source=&basis=&returns=&exclude_hedge=&from=&to=&rank=&top=
 *   GET  /tweet-feed/api/outcomes/status     the nightly job's last run, next run, coverage counts
 *   POST /tweet-feed/outcomes/run[?force=1]  fill flow_outcomes now (409 while a run is in progress)
 */
import { Router, Request, Response } from 'express';
import { relaysToWebhook } from '../alerts/engine';
import { flowTrades } from '../db/round-trips';
import { ALERT_KIND, alertLog, createRule, deleteRule, getRule, listRules, RULE_KIND_HELP, RULE_KINDS, updateRule } from '../tweet-feed/alerts';
import { tweetFeedConfig } from '../tweet-feed/config';
import { highlightContext } from '../tweet-feed/context';
import { newsStatus, sweepNews, tickersInNews } from '../tweet-feed/news';
import { isOutcomesRunning, outcomesStatus, runOutcomes } from '../tweet-feed/outcomes';
import { parsePerfFilters, performance } from '../tweet-feed/performance';
import { disableSource, getSource, getSourceByHandle, purgeSource, updateSource } from '../tweet-feed/db';
import { PROFILE_NAMES } from '../tweet-feed/parser';
import {
  addSource, ingestBrowserPayload, isPolling, parseHandle, parseSourcePatch, pollAll, pollSource, readerTargets,
  recordBrowserFailure, requestReaderLogin, requestReaderRead, setReaderStatus, SourceError, sourceHealth, tweetFeedStatus,
} from '../tweet-feed/poller';
import { parseFlowFilters, parseTweetFilters, queryFlows, queryTweets } from '../tweet-feed/queries';
import { reparseTweets } from '../tweet-feed/reparse';
import { sseHandler, streamStatus } from '../tweet-feed/stream';
import { beginLogin, completeLogin, disconnectX, xAuthConfigured, xUserStatus } from '../tweet-feed/xauth';

export const tweetFeedRouter = Router();

function fail(res: Response, err: unknown, status = 500): void {
  if (err instanceof SourceError) status = err.status;
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

function sourceId(req: Request): number | null {
  const n = Number(req.params.id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

const body = (req: Request): Record<string, unknown> => (typeof req.body === 'object' && req.body !== null ? req.body : {});

// ── Admin ──────────────────────────────────────────────────────────────────

tweetFeedRouter.post('/tweet-feed/poll', async (_req, res) => {
  try {
    if (isPolling()) { fail(res, new Error('a poll is already running'), 409); return; }
    const out = await pollAll({ force: true });
    if (!out) { fail(res, new Error('a poll is already running'), 409); return; }
    res.json(out);
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.post('/tweet-feed/poll/:handle', async (req, res) => {
  try {
    const source = getSourceByHandle(parseHandle(req.params.handle));
    if (!source) { fail(res, new Error(`no source @${req.params.handle}`), 404); return; }
    if (source.access === 'browser') {
      requestReaderRead();
      res.json({ handle: source.handle, access: 'browser', requested: 'desktop reader', note: 'read by the desktop app\'s X reader; it was asked to read now' });
      return;
    }
    const result = await pollSource(source, { force: true });
    if (result.notPolled === 'busy') { fail(res, new Error(`@${source.handle} is being polled already`), 409); return; }
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.post('/tweet-feed/reparse', (req, res) => {
  try {
    const raw = req.query.handle;
    const handle = typeof raw === 'string' && raw.trim() ? parseHandle(raw) : undefined;
    if (handle && !getSourceByHandle(handle)) { fail(res, new Error(`no source @${handle}`), 404); return; }
    const out = reparseTweets(handle);
    // Rebuilt flow rows have new ids, so their outcomes went with them (ON DELETE CASCADE); recompute in the background.
    if (out.flows > 0 || out.tweets > 0) void runOutcomes({ trigger: 'reparse' });
    res.json(out);
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/health', (_req, res) => {
  try { res.json(tweetFeedStatus()); } catch (err) { fail(res, err); }
});

// ── Sources ────────────────────────────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/sources', (_req, res) => {
  try { res.json({ sources: sourceHealth() }); } catch (err) { fail(res, err); }
});

tweetFeedRouter.post('/tweet-feed/api/sources', async (req, res) => {
  try {
    const b = body(req);
    const out = await addSource({
      handle: b.handle, display_name: b.display_name, parser_profile: b.parser_profile, poll_priority: b.poll_priority, access: b.access,
    });
    const withHealth = sourceHealth().find((s) => s.id === out.source.id) ?? out.source;
    res.status(201).json({ source: withHealth, initial: out.initial });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.put('/tweet-feed/api/sources/:id', (req, res) => {
  try {
    const id = sourceId(req);
    if (id === null || !getSource(id)) { fail(res, new Error('no such source'), 404); return; }
    const patch = parseSourcePatch(req.body);
    updateSource(id, patch);
    res.json({ source: sourceHealth().find((s) => s.id === id) });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.delete('/tweet-feed/api/sources/:id', (req, res) => {
  try {
    const id = sourceId(req);
    const source = id === null ? null : getSource(id);
    if (!source) { fail(res, new Error('no such source'), 404); return; }
    const purge = req.query.purge === '1' || req.query.purge === 'true';
    if (purge) {
      const removed = purgeSource(source.id);
      res.json({ handle: source.handle, purged: true, ...removed });
    } else {
      disableSource(source.id);
      res.json({ handle: source.handle, purged: false, enabled: 0 });
    }
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/parser-profiles', (_req, res) => {
  res.json({ profiles: PROFILE_NAMES });
});

// ── Desktop X reader ───────────────────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/reader/targets', (_req, res) => {
  try { res.json(readerTargets()); } catch (err) { fail(res, err); }
});

tweetFeedRouter.post('/tweet-feed/api/reader/status', (req, res) => {
  try {
    const b = body(req);
    const status = setReaderStatus({
      loggedIn: typeof b.loggedIn === 'boolean' ? b.loggedIn : undefined,
      lastError: typeof b.error === 'string' ? b.error : b.error === null ? null : undefined,
      machine: typeof b.machine === 'string' ? b.machine : undefined,
    });
    res.json({ reader: status });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.post('/tweet-feed/api/reader/login', (_req, res) => {
  requestReaderLogin();
  res.json({ requested: true, note: 'the desktop app opens the X login window on its next check-in (within ~15 s while it is running)' });
});

tweetFeedRouter.post('/tweet-feed/api/ingest', (req, res) => {
  try {
    const b = body(req);
    const handle = parseHandle(b.handle);
    if (typeof b.error === 'string' && b.error) {
      if (!recordBrowserFailure(handle, b.error)) { fail(res, new Error(`no source @${handle}`), 404); return; }
      res.json({ handle, recorded: 'error' });
      return;
    }
    if (b.payload === undefined) { fail(res, new Error('payload (the captured timeline JSON) or error is required'), 400); return; }
    const result = ingestBrowserPayload(handle, b.payload);
    if (!result) { fail(res, new Error(`no source @${handle}`), 404); return; }
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

// ── Panel ──────────────────────────────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/flows', async (req, res) => {
  try {
    const filters = parseFlowFilters(req.query as Record<string, unknown>);
    const ctx = await highlightContext();
    const out = queryFlows(filters, ctx);
    res.json({ ...out, limit: filters.limit, offset: filters.offset });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/tweets', (req, res) => {
  try {
    const filters = parseTweetFilters(req.query as Record<string, unknown>);
    const out = queryTweets(filters);
    res.json({ ...out, limit: filters.limit, offset: filters.offset });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/stream', sseHandler);

tweetFeedRouter.get('/tweet-feed/api/context', async (_req, res) => {
  try {
    const ctx = await highlightContext();
    const status = tweetFeedStatus();
    res.json({
      pollSec: status.pollSec,
      reader: status.reader,
      watchlist: [...ctx.watchlist].sort(),
      positions: [...ctx.positions].sort(),
      alertRelay: tweetFeedConfig.alertWebhookUrl !== '',
      /** Whether the module's alert kind passes ALERT_WEBHOOK_KINDS, i.e. a push would reach the phone. */
      alertKindRelayed: relaysToWebhook(ALERT_KIND),
      profiles: PROFILE_NAMES,
      stream: streamStatus(),
      news: newsStatus(),
    });
  } catch (err) {
    fail(res, err);
  }
});

// ── Alerts ─────────────────────────────────────────────────────────────────

function ruleId(req: Request): number | null {
  const n = Number(req.params.id);
  return Number.isInteger(n) && n > 0 ? n : null;
}

tweetFeedRouter.get('/tweet-feed/api/rules', (_req, res) => {
  try {
    res.json({ rules: listRules(), kinds: RULE_KINDS, help: RULE_KIND_HELP, relayed: relaysToWebhook(ALERT_KIND), relayConfigured: tweetFeedConfig.alertWebhookUrl !== '' });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.post('/tweet-feed/api/rules', (req, res) => {
  try { res.status(201).json({ rule: createRule(body(req)) }); } catch (err) { fail(res, err); }
});

tweetFeedRouter.put('/tweet-feed/api/rules/:id', (req, res) => {
  try {
    const id = ruleId(req);
    if (id === null || !getRule(id)) { fail(res, new Error('no such rule'), 404); return; }
    res.json({ rule: updateRule(id, body(req)) });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.delete('/tweet-feed/api/rules/:id', (req, res) => {
  try {
    const id = ruleId(req);
    if (id === null || !deleteRule(id)) { fail(res, new Error('no such rule'), 404); return; }
    res.json({ deleted: id });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/alerts', (req, res) => {
  try {
    const raw = typeof req.query.limit === 'string' ? Number(req.query.limit) : 100;
    if (!Number.isInteger(raw) || raw < 1) { fail(res, new Error('limit must be a positive whole number'), 400); return; }
    res.json({ alerts: alertLog(raw) });
  } catch (err) {
    fail(res, err);
  }
});

// ── News extraction (Phase 7) ──────────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/news-tickers', (req, res) => {
  try {
    const raw = typeof req.query.hours === 'string' ? Number(req.query.hours) : 24;
    if (!Number.isFinite(raw) || raw <= 0 || raw > 24 * 30) { fail(res, new Error('hours must be a number between 0 and 720'), 400); return; }
    res.json({ hours: raw, tickers: tickersInNews(raw) });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/news/status', (_req, res) => {
  try { res.json(newsStatus()); } catch (err) { fail(res, err); }
});

tweetFeedRouter.post('/tweet-feed/extract', async (req, res) => {
  try {
    const raw = typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined;
    if (raw !== undefined && (!Number.isInteger(raw) || raw < 1 || raw > 500)) { fail(res, new Error('limit must be a whole number from 1 to 500'), 400); return; }
    const out = await sweepNews(raw);
    if (!out) { fail(res, new Error('a news sweep is already running'), 409); return; }
    res.json(out);
  } catch (err) {
    fail(res, err);
  }
});

// ── X API login ────────────────────────────────────────────────────────────

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] ?? c));

tweetFeedRouter.get('/tweet-feed/api/x/status', (_req, res) => {
  try { res.json(xUserStatus()); } catch (err) { fail(res, err); }
});

tweetFeedRouter.get('/tweet-feed/x/login', (_req, res) => {
  try {
    if (!xAuthConfigured()) { fail(res, new Error('X_CLIENT_ID is not set — create an X app and put its client id (and secret) in .env'), 400); return; }
    res.redirect(beginLogin().url);
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/x/callback', async (req, res) => {
  const q = req.query as Record<string, unknown>;
  if (typeof q.error === 'string') {
    res.status(400).type('html').send(`<p>X login failed: ${esc(q.error)}${typeof q.error_description === 'string' ? ` — ${esc(q.error_description)}` : ''}</p>`);
    return;
  }
  try {
    const user = await completeLogin(typeof q.code === 'string' ? q.code : '', typeof q.state === 'string' ? q.state : '');
    res.type('html').send(`<p>X API connected as @${esc(user.username)}. You can close this tab and return to the dashboard; sources set to access = xapi are read on the next poll.</p>`);
  } catch (err) {
    res.status(400).type('html').send(`<p>X login failed: ${esc(err instanceof Error ? err.message : String(err))}</p>`);
  }
});

tweetFeedRouter.post('/tweet-feed/api/x/disconnect', async (_req, res) => {
  try {
    await disconnectX();
    res.json({ disconnected: true, status: xUserStatus() });
  } catch (err) {
    fail(res, err);
  }
});

// ── Trades taken on flows (Phase 7) ────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/traded', (_req, res) => {
  try { res.json(flowTrades()); } catch (err) { fail(res, err); }
});

// ── Performance (Phase 6) ──────────────────────────────────────────────────

tweetFeedRouter.get('/tweet-feed/api/performance', (req, res) => {
  try {
    const filters = parsePerfFilters(req.query as Record<string, unknown>);
    res.json({ ...performance(filters), job: outcomesStatus() });
  } catch (err) {
    fail(res, err);
  }
});

tweetFeedRouter.get('/tweet-feed/api/outcomes/status', (_req, res) => {
  try { res.json(outcomesStatus()); } catch (err) { fail(res, err); }
});

tweetFeedRouter.post('/tweet-feed/outcomes/run', async (req, res) => {
  try {
    if (isOutcomesRunning()) { fail(res, new Error('an outcomes run is already in progress'), 409); return; }
    const force = req.query.force === '1' || req.query.force === 'true';
    const out = await runOutcomes({ trigger: 'manual', force });
    if (!out) { fail(res, new Error('an outcomes run is already in progress'), 409); return; }
    res.json(out);
  } catch (err) {
    fail(res, err);
  }
});
