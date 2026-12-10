/**
 * /api/jack — the JACK research terminal (src/jack/). Every read marks JACK
 * as "in use" so the universe quote poller runs only while a window is open.
 */
import { Router, Request, Response } from 'express';
import { chartPayload, Timeframe, TIMEFRAMES } from '../jack/chart';
import { deleteScreen, listScreens, queryEvents, upsertScreen } from '../jack/db';
import { BriefError, dryRunBrief, getNote, listBriefs, runBrief, setNote, skipCheck, spendSummary } from '../jack/brief';
import { runCommand } from '../jack/console';
import { filingPassStatus, refreshFilingEvents } from '../jack/filing-events';
import { morningBriefs, runMorningBriefs } from '../jack/morning-briefs';
import { eventDigest } from '../jack/digest';
import { eventStudyRunning, loadEventStudy } from '../jack/event-study';
import { marketMonitor } from '../jack/market';
import { positionView } from '../jack/position';
import { dayReview, latestTradingDate } from '../jack/review';
import { liveMovers } from '../jack/movers';
import { etfHoldings } from '../jack/holdings';
import { createRule, deleteRule, RuleError, rulesWithStatus, updateRule } from '../jack/alert-rules';
import { createPriceAlert, deletePriceAlert, listPriceAlerts, PriceAlertError } from '../jack/price-alerts';
import { deleteTheme, factorBaskets, listThemes, saveTheme, ThemeError } from '../jack/factors';
import { parseTickerText } from '../ideas/universe';
import { trackedSymbols } from '../jack/universe';
import { etToday } from '../util/market-hours';
import { filingDocuments, filingHtml, filingsFor, SecAccessError, secUserAgent, validFilingRef } from '../jack/filings';
import { FORMULA_VOCABULARY } from '../jack/formula';
import { newsFor } from '../jack/news';
import { getPipelineProgress, runJackPipeline } from '../jack/pipeline';
import { touchJack } from '../jack/quotes';
import { compileScreen } from '../jack/screens';
import {
  addTracked, availableLists, filterList, jackStatus, removeTracked, rowsFor, symbolEarnings, symbolHeader,
} from '../jack/service';
import { nextEarnings } from '../jack/earnings';
import { flowFor, recentFlowLines } from '../jack/flow';
import { NoChain, optionsView, OptionsUnavailable } from '../jack/options';
import { deleteLayout, LayoutError, listLayouts, saveLayout } from '../jack/layouts';
import { macroStrip } from '../jack/macro';
import { ScreenDef } from '../jack/types';
import { CheckInputError, preTradeCheck, type CheckKind } from '../jack/precheck';
import { winnersView } from '../jack/winners';
import { futuresView } from '../jack/futures';
import { futuresContext } from '../jack/futures-context';
import { cotTick, startCotRefresh } from '../jack/cot';
import { computeHeat } from '../risk/heat';
import { getDashboardSnapshot } from '../engine/portfolio';

export const jackRouter = Router();

const SYMBOL_RE = /^[A-Z0-9.\-^/$]{1,15}$/;

function sym(req: Request): string | null {
  const s = String(req.params.symbol ?? '').trim().toUpperCase();
  return SYMBOL_RE.test(s) ? s : null;
}

function fail(res: Response, err: unknown, status = 500): void {
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

jackRouter.get('/api/jack/status', (_req, res) => {
  touchJack();
  res.json(jackStatus());
});

jackRouter.get('/api/jack/lists', async (_req, res) => {
  try {
    res.json(await availableLists());
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/rows', async (req, res) => {
  touchJack();
  try {
    const list = String(req.query.list ?? 'tracked');
    res.json({ list, rows: await rowsFor(list), at: new Date().toISOString() });
  } catch (err) { fail(res, err); }
});

jackRouter.post('/api/jack/filter', async (req, res) => {
  const formula = String(req.body?.formula ?? '').trim();
  const list = String(req.body?.list ?? 'tracked');
  if (!formula) { res.status(400).json({ ok: false, error: 'empty formula', pos: 0 }); return; }
  if (formula.length > 2000) { res.status(400).json({ ok: false, error: 'formula too long', pos: 0 }); return; }
  try {
    res.json(await filterList(formula, list));
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/formula-help', (_req, res) => {
  res.json(FORMULA_VOCABULARY);
});

jackRouter.get('/api/jack/symbol/:symbol', async (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(await symbolHeader(s));
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/chart/:symbol', async (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  const TF_ALIASES: Record<string, Timeframe> = { '15M': '15', '1H': '60', '4H': '240', '1D': 'D', '1W': 'W', '1M': 'M' };
  const tfRaw = String(req.query.tf ?? 'D').toUpperCase();
  const tf: Timeframe = TF_ALIASES[tfRaw] ?? ((TIMEFRAMES as string[]).includes(tfRaw) ? (tfRaw as Timeframe) : 'D');
  try {
    const payload = await chartPayload(s, tf);
    if (!payload) { res.status(404).json({ error: `no bars for ${s}` }); return; }
    res.json(payload);
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/events', (req, res) => {
  touchJack();
  const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;
  const minSeverity = Number(req.query.minSev ?? 0) || 0;
  const limit = Number(req.query.limit ?? 300) || 300;
  const since = req.query.since ? String(req.query.since) : null;
  try {
    res.json(queryEvents({ symbol, minSeverity, limit, since }));
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/options/:symbol', async (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  const expiry = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.expiry ?? '')) ? String(req.query.expiry) : null;
  try {
    res.json(await optionsView(s, expiry));
  } catch (err) {
    if (err instanceof NoChain) { fail(res, err, 404); return; }
    if (err instanceof OptionsUnavailable) { fail(res, err, 503); return; }
    fail(res, err);
  }
});

const numParam = (v: unknown): number | null => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(String(v).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? n : null;
};

/**
 * Pre-trade check: would this entry break your rules? Read-only; never an order.
 * right=call|put names an option ticket's type (and implies kind=option): only
 * a call bought can wash a stock loss.
 */
jackRouter.get('/api/jack/precheck', async (req, res) => {
  touchJack();
  const q = req.query;
  const r = String(q.right ?? '').toLowerCase();
  const right = r === 'call' || r === 'c' ? 'call' : r === 'put' || r === 'p' ? 'put' : null;
  const kind = ['stock', 'option', 'future'].includes(String(q.kind)) ? (String(q.kind) as CheckKind) : right ? 'option' : undefined;
  try {
    res.json(await preTradeCheck({
      symbol: String(q.symbol ?? ''),
      side: q.side === 'short' ? 'short' : 'buy',
      kind,
      right,
      quantity: numParam(q.quantity),
      dollars: numParam(q.dollars),
      stop: numParam(q.stop),
    }));
  } catch (err) {
    fail(res, err, err instanceof CheckInputError ? 400 : 500);
  }
});

/** Held positions vs same-volatility peers since entry. */
jackRouter.get('/api/jack/winners', async (_req, res) => {
  touchJack();
  try { res.json(await winnersView()); } catch (err) { fail(res, err); }
});

/** CME / CBOT / COMEX continuous futures with sizing math and what's held. */
jackRouter.get('/api/jack/futures', async (_req, res) => {
  touchJack();
  try {
    const heat = await computeHeat(await getDashboardSnapshot()).catch(() => null);
    res.json(await futuresView(heat));
  } catch (err) { fail(res, err); }
});

/**
 * Trend (1/3/12-month, ATR-scaled) and CFTC positioning per listed future —
 * context, no tested edge. Reads stored bars and cot_weekly only; a COT
 * fetch starts in the background if one is due (cot.ts decides).
 */
jackRouter.get('/api/jack/futures-context', (_req, res) => {
  touchJack();
  void cotTick('panel');
  try { res.json(futuresContext()); } catch (err) { fail(res, err); }
});

// The weekly COT refresh (Friday 3:30 PM ET, Monday on for a holiday week, a
// startup catch-up) starts with this router rather than from src/index.ts or
// startJack(); its timers are unref'd and it does nothing under node:test.
startCotRefresh();

jackRouter.get('/api/jack/macro', async (_req, res) => {
  try {
    res.json(await macroStrip());
  } catch (err) { fail(res, err); }
});

// ── Saved layouts ──

jackRouter.get('/api/jack/layouts', (_req, res) => {
  try {
    res.json(listLayouts());
  } catch (err) { fail(res, err); }
});

jackRouter.put('/api/jack/layouts/:name', (req, res) => {
  try {
    res.json(saveLayout(req.params.name, req.body?.layout));
  } catch (err) { fail(res, err, err instanceof LayoutError ? 400 : 500); }
});

jackRouter.delete('/api/jack/layouts/:name', (req, res) => {
  try {
    res.json({ deleted: deleteLayout(req.params.name) });
  } catch (err) { fail(res, err, err instanceof LayoutError ? 400 : 500); }
});

// ── Formula alert rules (edge-triggered; see src/jack/alert-rules.ts) ──

jackRouter.get('/api/jack/alert-rules', (_req, res) => {
  res.json(rulesWithStatus());
});

jackRouter.post('/api/jack/alert-rules', (req, res) => {
  const b = req.body ?? {};
  try {
    res.json(createRule({ name: String(b.name ?? ''), formula: String(b.formula ?? ''), list: b.list ? String(b.list) : undefined, severity: b.severity ? String(b.severity) : undefined }));
  } catch (err) { fail(res, err, err instanceof RuleError ? 400 : 500); }
});

jackRouter.put('/api/jack/alert-rules/:id', (req, res) => {
  const b = req.body ?? {};
  try {
    res.json(updateRule(Number(req.params.id), {
      name: b.name === undefined ? undefined : String(b.name),
      formula: b.formula === undefined ? undefined : String(b.formula),
      list: b.list === undefined ? undefined : String(b.list),
      severity: b.severity === undefined ? undefined : String(b.severity),
      enabled: b.enabled === undefined ? undefined : !!b.enabled,
    }));
  } catch (err) { fail(res, err, err instanceof RuleError ? 400 : 500); }
});

jackRouter.delete('/api/jack/alert-rules/:id', (req, res) => {
  res.json({ ok: deleteRule(Number(req.params.id)) });
});

/** Price alerts set from the chart — all symbols, or ?symbol=X. */
jackRouter.get('/api/jack/price-alerts', (req, res) => {
  const s = req.query.symbol === undefined ? null : String(req.query.symbol).trim().toUpperCase();
  if (s !== null && !SYMBOL_RE.test(s)) { res.status(400).json({ error: 'bad symbol' }); return; }
  res.json(listPriceAlerts(s ?? undefined));
});

jackRouter.post('/api/jack/price-alerts', async (req, res) => {
  const b = req.body ?? {};
  const s = String(b.symbol ?? '').trim().toUpperCase();
  if (!SYMBOL_RE.test(s)) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(await createPriceAlert(s, Number(b.price)));
  } catch (err) { fail(res, err, err instanceof PriceAlertError ? 400 : 500); }
});

jackRouter.delete('/api/jack/price-alerts/:id', (req, res) => {
  res.json({ ok: deletePriceAlert(Number(req.params.id)) });
});

// ── Factor + theme baskets (src/jack/factors.ts) ──

jackRouter.get('/api/jack/factors', (_req, res) => {
  touchJack();
  try {
    res.json(factorBaskets());
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/themes', (_req, res) => {
  res.json(listThemes());
});

/** Create (no id) or edit a theme. Members JACK doesn't track yet join the universe so the basket has history. */
async function saveThemeRoute(req: Request, res: Response, id?: number): Promise<void> {
  const b = req.body ?? {};
  const symbols = parseTickerText(String(b.symbols ?? ''));
  try {
    const theme = saveTheme({ id, name: String(b.name ?? ''), symbols });
    const tracked = new Set(trackedSymbols());
    const untracked = symbols.filter((s) => !tracked.has(s));
    const added = untracked.length ? await addTracked(untracked.join(' '), `auto: theme ${theme.name}`) : null;
    res.json({ theme, added: added?.added ?? [], failed: added?.failed ?? [] });
  } catch (err) { fail(res, err, err instanceof ThemeError ? 400 : 500); }
}

jackRouter.post('/api/jack/themes', (req, res) => { void saveThemeRoute(req, res); });
jackRouter.put('/api/jack/themes/:id', (req, res) => { void saveThemeRoute(req, res, Number(req.params.id)); });
jackRouter.delete('/api/jack/themes/:id', (req, res) => {
  res.json({ ok: deleteTheme(Number(req.params.id)) });
});

/** Live movers across the tracked universe from the polled quotes. */
jackRouter.get('/api/jack/movers', async (_req, res) => {
  touchJack();
  try {
    res.json(await liveMovers());
  } catch (err) { fail(res, err); }
});

/** End-of-day review: round trips closed on a session with their fills (default: the newest session you traded). */
jackRouter.get('/api/jack/review', (req, res) => {
  touchJack();
  const asked = req.query.date ? String(req.query.date) : null;
  if (asked && !/^\d{4}-\d{2}-\d{2}$/.test(asked)) { res.status(400).json({ error: 'date must be YYYY-MM-DD' }); return; }
  try {
    const date = asked ?? latestTradingDate(etToday());
    if (!date) { res.json({ date: null, trips: [], summary: null }); return; }
    res.json(dayReview(date));
  } catch (err) { fail(res, err); }
});

/** Your position in a symbol (stop / risk / R) and your real trading history in it. */
jackRouter.get('/api/jack/position/:symbol', async (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(await positionView(s));
  } catch (err) { fail(res, err); }
});

/** Next earnings report for several symbols at once (the Positions panel's ER column). */
jackRouter.get('/api/jack/earnings', (req, res) => {
  const syms = [...new Set(String(req.query.symbols ?? '').toUpperCase().split(',').map((s) => s.trim()).filter((s) => SYMBOL_RE.test(s)))].slice(0, 300);
  try {
    res.json(Object.fromEntries(syms.map((s) => [s, nextEarnings(s)])));
  } catch (err) { fail(res, err); }
});

/** Next report and the reaction to each past one (Profile panel). */
jackRouter.get('/api/jack/earnings/:symbol', (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(symbolEarnings(s));
  } catch (err) { fail(res, err); }
});

/** The newest options flow lines across every ticker (Flow panel, "all" mode). */
jackRouter.get('/api/jack/flow', (req, res) => {
  touchJack();
  const hours = Math.max(1, Math.min(24 * 30, Number(req.query.hours ?? 72) || 72));
  const limit = Math.max(1, Math.min(1000, Number(req.query.limit ?? 300) || 300));
  try {
    res.json({ lines: recentFlowLines({ since: new Date(Date.now() - hours * 3_600_000).toISOString(), limit }) });
  } catch (err) { fail(res, err); }
});

/** One ticker's options flow lines with outcomes, and its track record. */
jackRouter.get('/api/jack/flow/:symbol', (req, res) => {
  touchJack();
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(flowFor(s));
  } catch (err) { fail(res, err); }
});

/** Indexes, futures, vol/rates, sectors and universe breadth for the Market panel. */
jackRouter.get('/api/jack/market', async (_req, res) => {
  touchJack();
  try {
    res.json(await marketMonitor());
  } catch (err) { fail(res, err); }
});

/** A sector ETF's top holdings (issuer file) with today's move and contribution per name. */
jackRouter.get('/api/jack/holdings/:etf', async (req, res) => {
  touchJack();
  const etf = String(req.params.etf ?? '').toUpperCase();
  if (!/^[A-Z]{1,5}$/.test(etf)) { res.status(400).json({ error: 'bad symbol' }); return; }
  const top = Number(req.query.top ?? 10);
  try {
    res.json(await etfHoldings(etf, Number.isFinite(top) ? top : 10));
  } catch (err) { fail(res, err); }
});

/** One scored row per symbol for a session (default: the newest) — the "top of today" view. */
jackRouter.get('/api/jack/digest', async (req, res) => {
  touchJack();
  const date = req.query.date ? String(req.query.date) : null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'date must be YYYY-MM-DD' }); return; }
  try {
    res.json(await eventDigest({ date, limit: Number(req.query.limit ?? 15) || 15 }));
  } catch (err) { fail(res, err); }
});

/** What each event type did next, vs the same day's stocks of similar volatility. */
jackRouter.get('/api/jack/event-study', (_req, res) => {
  touchJack();
  try {
    res.json({ study: loadEventStudy(), running: eventStudyRunning() });
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/news', async (req, res) => {
  touchJack();
  const symbol = req.query.symbol ? String(req.query.symbol).toUpperCase() : null;
  if (symbol && !SYMBOL_RE.test(symbol)) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    res.json(await newsFor(symbol, Number(req.query.limit ?? 60) || 60));
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/filings/:symbol', async (req, res) => {
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    const r = await filingsFor(s, Number(req.query.limit ?? 200) || 200);
    res.json({ symbol: s, ...r, documentsEnabled: secUserAgent() !== null });
  } catch (err) { fail(res, err); }
});

jackRouter.get('/api/jack/filing-docs', async (req, res) => {
  const cik = Number(req.query.cik);
  const acc = String(req.query.acc ?? '');
  if (!validFilingRef(cik, acc)) { res.status(400).json({ error: 'bad filing reference' }); return; }
  try {
    res.json(await filingDocuments(cik, acc));
  } catch (err) { fail(res, err, err instanceof SecAccessError ? 503 : 500); }
});

const viewerMessage = (msg: string) =>
  `<!doctype html><html><body style="background:#000;color:#fca5a5;font:13px ui-monospace,Consolas,monospace;padding:16px">${msg.replace(/</g, '&lt;')}</body></html>`;

/** A filing document, sanitized, for the viewer's sandboxed iframe. */
jackRouter.get('/api/jack/filing-doc', async (req, res) => {
  const cik = Number(req.query.cik);
  const acc = String(req.query.acc ?? '');
  const doc = String(req.query.doc ?? '');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // Belt and braces with the iframe sandbox: no scripts, no plugins.
  res.setHeader('Content-Security-Policy', "script-src 'none'; object-src 'none'");
  if (!validFilingRef(cik, acc, doc)) { res.status(400).send(viewerMessage('bad filing reference')); return; }
  try {
    res.send(await filingHtml(cik, acc, doc));
  } catch (err) {
    res.status(err instanceof SecAccessError ? 503 : 502).send(viewerMessage(err instanceof Error ? err.message : String(err)));
  }
});

jackRouter.get('/api/jack/brief/:symbol', (req, res) => {
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  const history = listBriefs(s, 20);
  res.json({
    symbol: s,
    latest: history[0] ?? null,
    history: history.map((b) => ({ id: b.id, createdAt: b.createdAt, verdict: b.verdict, score: b.score, costUsd: b.costUsd, model: b.model })),
    skip: skipCheck(s),
    note: getNote(s),
    spend: spendSummary(),
  });
});

jackRouter.get('/api/jack/brief-by-id/:id', (req, res) => {
  const s = String(req.query.symbol ?? '').toUpperCase();
  const b = listBriefs(s, 50).find((x) => x.id === Number(req.params.id));
  if (!b) { res.status(404).json({ error: 'not found' }); return; }
  res.json(b);
});

/** dry: build the prompt + estimate, no API call. Otherwise a paid, capped brief. */
jackRouter.post('/api/jack/brief/:symbol', async (req, res) => {
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  try {
    if (req.body?.dry) { res.json(await dryRunBrief(s)); return; }
    res.json(await runBrief(s, 'manual'));
  } catch (err) {
    fail(res, err, err instanceof BriefError ? 409 : 500);
  }
});

/** Today's (or ?date=) morning briefs, in the order they ran. */
jackRouter.get('/api/jack/morning-briefs', (req, res) => {
  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : undefined;
  res.json({ briefs: morningBriefs(date) });
});

/** Write this morning's briefs now (runs in the background; the AI caps apply). */
jackRouter.post('/api/jack/morning-briefs/run', (_req, res) => {
  void runMorningBriefs('manual');
  res.json({ ok: true, started: true });
});

jackRouter.get('/api/jack/filing-events/status', (_req, res) => {
  res.json(filingPassStatus());
});

/** Read the universe's SEC filings into events now (~8 min in the background). */
jackRouter.post('/api/jack/filing-events/run', (_req, res) => {
  if (filingPassStatus().running) { res.status(409).json({ error: 'already running', status: filingPassStatus() }); return; }
  void refreshFilingEvents('manual');
  res.json({ ok: true, started: true });
});

jackRouter.put('/api/jack/notes/:symbol', (req, res) => {
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  setNote(s, String(req.body?.note ?? ''));
  res.json({ ok: true, note: getNote(s) });
});

jackRouter.post('/api/jack/console', async (req, res) => {
  const line = String(req.body?.line ?? '').slice(0, 2000);
  res.json(await runCommand(line));
});

jackRouter.get('/api/jack/screens', (_req, res) => {
  res.json(listScreens());
});

jackRouter.put('/api/jack/screens/:name', (req, res) => {
  const name = String(req.params.name).trim().toLowerCase();
  if (!/^[a-z0-9_]{2,40}$/.test(name)) { res.status(400).json({ error: 'name: 2–40 chars of a-z, 0-9, _' }); return; }
  const b = req.body ?? {};
  const def: ScreenDef = {
    name,
    description: String(b.description ?? '').slice(0, 200),
    formula: String(b.formula ?? ''),
    rankBy: b.rankBy ? String(b.rankBy) : null,
    rankDesc: b.rankDesc !== false,
    topN: Number.isFinite(Number(b.topN)) && Number(b.topN) > 0 ? Math.round(Number(b.topN)) : null,
    builtin: false,
    enabled: b.enabled !== false,
  };
  const c = compileScreen(def);
  if ('error' in c) { res.status(400).json({ error: c.error }); return; }
  upsertScreen(def);
  res.json({ ok: true, screen: def });
});

jackRouter.delete('/api/jack/screens/:name', (req, res) => {
  deleteScreen(String(req.params.name));
  res.json({ ok: true });
});

jackRouter.post('/api/jack/run', (_req, res) => {
  if (getPipelineProgress().running) { res.status(409).json({ error: 'already running' }); return; }
  runJackPipeline('manual').catch((err) => console.warn('[jack] manual run failed:', String(err)));
  res.json({ ok: true, started: true });
});

jackRouter.post('/api/jack/tickers', async (req, res) => {
  const text = String(req.body?.text ?? '').trim();
  if (!text) { res.status(400).json({ error: 'no tickers' }); return; }
  try {
    res.json(await addTracked(text));
  } catch (err) { fail(res, err); }
});

jackRouter.delete('/api/jack/tickers/:symbol', (req, res) => {
  const s = sym(req);
  if (!s) { res.status(400).json({ error: 'bad symbol' }); return; }
  res.json({ ok: removeTracked(s) });
});
