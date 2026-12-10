import { Router, Request, Response } from 'express';
import { getDashboardSnapshot, getAllPositions, getManualFuturesPositions, invalidateCaches } from '../engine/portfolio';
import {
  getAllManualFutures, addManualFuture, updateManualFuture, deleteManualFuture,
  getAllFuturesConfig, upsertFuturesConfig, getAuditLog,
} from '../db/manual-futures-db';
import { groupByAssetClass } from '../engine/grouper';
import { aggregateGreeks } from '../engine/greeks';
import { computeAllocation, buildAccountSummaries } from '../engine/allocation';
import {
  getYtdRealizedPnL, getEquityCurve, getClosedTrades, getStatementPnL,
} from '../db/queries';
import { calculateYtdPnL } from '../history/ytd-calculator';
import { syncClosedTradesShared, tradeSyncInFlight } from '../history/trade-sync';
import { runSnapshot, getLastAttempt } from '../history/snapshot-scheduler';
import { getLatestSnapshot } from '../db/snapshots';
import { exportHistory, importHistory } from '../db/history-io';
import { listCashFlows, insertCashFlow, deleteCashFlow } from '../db/cash-flows';
import { scanStatementDirectory } from '../history/statement-import';
import { ACCOUNTS } from '../config/accounts';
import { getAllBalances } from '../engine/portfolio';
import { pushSnapshot } from './ws';
import * as tsAuth from '../brokers/tradestation/auth';
import * as schwabAuth from '../brokers/schwab/auth';
import { env } from '../config/env';
import { getItems, saveItem, removeItem, createLinkToken, exchangePublicToken, getAccountBalances, getTransactions } from '../plaid/data';
import { getMarketCurves } from '../markets/curves';
import { computeStir } from '../macro/stir';
import { computeInflation } from '../macro/inflation';
import { computeCorrelation } from '../risk/correlation';
import * as ibkrConnection from '../brokers/ibkr/connection';
import { computeVaR } from '../risk/var';
import { computeLiveWhatIf } from '../risk/whatif-live';
import { calendarRouter } from './calendar';
import { computeRegimes } from '../macro/regimes';
import { Cache } from '../engine/cache';
import * as hf from '../services/hedgeFund';
import { buildCacheKey, getCachedRun, saveCachedRun, listRecentRuns } from '../services/hedgeFundCache';
import { getQuotes } from '../services/quotes';
import { sizerLookup } from '../services/sizer';
import { FUTURES_MULTIPLIERS } from '../config/constants';
import { getWatchlist, addWatchlistTicker, removeWatchlistTicker, clearWatchlist } from '../db/watchlist';

/** Invalidate caches and push a fresh snapshot over WebSocket. */
async function refreshAndPush(): Promise<void> {
  invalidateCaches();
  try {
    const snapshot = await getDashboardSnapshot();
    pushSnapshot(snapshot);
    console.log('[admin] Pushed fresh snapshot via WS');
  } catch (err) {
    console.warn('[admin] refreshAndPush failed:', String(err));
  }
}

export const router = Router();

// ── Dashboard ──

router.get('/api/dashboard', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch dashboard', detail: String(err) });
  }
});

// ── Positions ──

router.get('/api/positions', async (req: Request, res: Response) => {
  try {
    let positions = await getAllPositions();

    const { assetType, accountTag } = req.query;
    if (assetType) {
      positions = positions.filter((p) => p.assetType === assetType);
    }
    if (accountTag) {
      positions = positions.filter((p) => p.accountTag === accountTag);
    }

    res.json(positions);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch positions', detail: String(err) });
  }
});

// ── Allocation ──

router.get('/api/allocation', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(snapshot.allocation);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch allocation', detail: String(err) });
  }
});

// ── Greeks ──

router.get('/api/greeks', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(snapshot.greeks);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch greeks', detail: String(err) });
  }
});

// ── Quotes (ticker strip) ──

const quotesCache = new Cache<object>();

router.get('/api/quotes', async (req: Request, res: Response) => {
  try {
    const parse = (v: unknown) => String(v ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    const equity = parse(req.query.equity);
    const crypto = parse(req.query.crypto);
    const key = `q|${equity.join(',')}|${crypto.join(',')}`;
    const cached = quotesCache.get(key);
    if (cached) { res.json(cached); return; }
    const data = await getQuotes(equity, crypto);
    quotesCache.set(key, data, 10_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch quotes', detail: String(err) });
  }
});

// ── Accounts ──

router.get('/api/accounts', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(snapshot.accounts);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch accounts', detail: String(err) });
  }
});

// ── Historical: YTD P&L ──

router.get('/api/history/ytd', async (_req: Request, res: Response) => {
  try {
    const positions = await getAllPositions();
    const ytd = calculateYtdPnL(positions);
    res.json(ytd);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch YTD P&L', detail: String(err) });
  }
});

// ── Historical: Equity Curve ──

router.get('/api/history/equity', (req: Request, res: Response) => {
  try {
    const startDate = req.query.startDate as string | undefined;
    const endDate = req.query.endDate as string | undefined;
    const curve = getEquityCurve(startDate, endDate);
    res.json(curve);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch equity curve', detail: String(err) });
  }
});

// ── Historical: Closed Trades ──

router.get('/api/history/trades', (req: Request, res: Response) => {
  try {
    const result = getClosedTrades({
      page: req.query.page ? parseInt(req.query.page as string, 10) : undefined,
      pageSize: req.query.pageSize ? parseInt(req.query.pageSize as string, 10) : undefined,
      accountTag: req.query.accountTag as string | undefined,
      assetType: req.query.assetType as string | undefined,
      startDate: req.query.startDate as string | undefined,
      endDate: req.query.endDate as string | undefined,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch trades', detail: String(err) });
  }
});

// ── Admin: Manual Sync & Snapshot ──

router.post('/api/admin/sync-trades', async (_req: Request, res: Response) => {
  try {
    // joined: a sync was already running (boot or the periodic tick); this request shares it.
    const joined = tradeSyncInFlight() !== null;
    const inserted = await syncClosedTradesShared();
    res.json({ inserted, joined });
  } catch (err) {
    res.status(500).json({ error: 'Trade sync failed', detail: String(err) });
  }
});

// Manual snapshot. Guarded by default (skips on incomplete data); pass
// ?force=true to record anyway. Returns the attempt result.
router.post('/api/admin/snapshot', async (req: Request, res: Response) => {
  try {
    const force = String(req.query.force ?? '') === 'true';
    const result = await runSnapshot(force);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Snapshot failed', detail: String(err) });
  }
});

// Snapshot health: last recorded row (from DB) + last attempt (in-memory).
router.get('/api/history/snapshot-status', (_req: Request, res: Response) => {
  res.json({ lastRecorded: getLatestSnapshot(), lastAttempt: getLastAttempt() });
});

// ── History portability (data/ is gitignored, so the DB never syncs) ──

// Download this machine's full snapshot history as a portable JSON file.
router.get('/api/history/export', (_req: Request, res: Response) => {
  try {
    const data = exportHistory();
    // ET, matching how snapshots are dated — a UTC stamp would name an evening
    // export with tomorrow's date.
    const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    res.setHeader('Content-Disposition', `attachment; filename="history-${stamp}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.send(JSON.stringify(data, null, 2));
  } catch (err) {
    res.status(500).json({ error: 'Export failed', detail: String(err) });
  }
});

// Merge another machine's export into this one. Additive by default: differing
// dates come back as conflicts instead of being overwritten. ?overwrite=true
// takes the incoming values for those dates.
router.post('/api/history/import', (req: Request, res: Response) => {
  try {
    const overwrite = String(req.query.overwrite ?? '') === 'true';
    res.json(importHistory(req.body, { overwrite }));
  } catch (err) {
    // Validation failures are the caller's bad file, not a server fault.
    res.status(400).json({ error: 'Import failed', detail: err instanceof Error ? err.message : String(err) });
  }
});

// ── Historical: Manual Cash Flows (deposits / withdrawals) ──
// External transfers move NAV without being trading P&L; recording them lets the
// History tab exclude them from its NAV-delta curve, calendar, and monthly table.

router.get('/api/history/cash-flows', (_req: Request, res: Response) => {
  try {
    res.json(listCashFlows());
  } catch (err) {
    res.status(500).json({ error: 'Failed to list cash flows', detail: String(err) });
  }
});

router.post('/api/history/cash-flows', (req: Request, res: Response) => {
  try {
    const { date, amount, note, accountTag } = req.body ?? {};
    if (accountTag != null && accountTag !== '' && !ACCOUNTS.some((a) => a.tag === accountTag)) {
      res.status(400).json({ error: `Unknown account tag ${accountTag}` });
      return;
    }
    const flow = insertCashFlow(
      String(date), Number(amount),
      typeof note === 'string' ? note : undefined,
      typeof accountTag === 'string' && accountTag !== '' ? accountTag : undefined,
    );
    res.status(201).json(flow);
  } catch (err) {
    // A bad date/amount is the caller's input, not a server fault.
    res.status(400).json({ error: 'Invalid cash flow', detail: err instanceof Error ? err.message : String(err) });
  }
});

router.delete('/api/history/cash-flows/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid id' });
    const removed = deleteCashFlow(id);
    if (!removed) return res.status(404).json({ error: 'Not found' });
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete cash flow', detail: String(err) });
  }
});

router.post('/api/admin/invalidate-cache', (_req: Request, res: Response) => {
  invalidateCaches();
  res.json({ success: true });
});

router.post('/api/admin/import-statements', async (_req: Request, res: Response) => {
  try {
    const imported = await scanStatementDirectory();
    res.json({ imported });
  } catch (err) {
    res.status(500).json({ error: 'Statement import failed', detail: String(err) });
  }
});

// ── Historical: Statement P&L ──

router.get('/api/history/statement-pnl', (req: Request, res: Response) => {
  try {
    const accountId = req.query.accountId as string | undefined;
    const rows = getStatementPnL(accountId);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch statement P&L', detail: String(err) });
  }
});

// ── OAuth: TradeStation ──

router.get('/auth/ts', (_req: Request, res: Response) => {
  res.redirect(tsAuth.getAuthorizationUrl());
});

router.get('/auth/ts/callback', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  if (!code) {
    res.status(400).json({ error: 'Missing authorization code' });
    return;
  }

  try {
    await tsAuth.exchangeCode(code);
    res.send('TradeStation authenticated! You can close this tab and return to the dashboard.');
  } catch (err) {
    res.status(500).json({ error: 'TradeStation auth failed', detail: String(err) });
  }
});

// ── OAuth: Schwab ──

router.get('/auth/schwab', (_req: Request, res: Response) => {
  res.redirect(schwabAuth.getAuthorizationUrl());
});

router.get('/auth/schwab/callback', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  if (!code) {
    res.status(400).json({ error: 'Missing authorization code' });
    return;
  }

  try {
    await schwabAuth.exchangeCode(code);
    res.send('Schwab authenticated! You can close this tab and return to the dashboard.');
  } catch (err) {
    res.status(500).json({ error: 'Schwab auth failed', detail: String(err) });
  }
});

// ── OAuth: Root callback handler ──
// TradeStation redirects to the root URL with ?code=...
// This must be AFTER all other routes to avoid catching normal requests.

router.get('/', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  if (!code) {
    res.json({ status: 'Portfolio Command Center API is running' });
    return;
  }

  // Root callback is the TradeStation redirect URI — always try TS first
  try {
    await tsAuth.exchangeCode(code);
    res.send('TradeStation authenticated! You can close this tab and return to the dashboard.');
    return;
  } catch {
    // Not a TS code, try Schwab
  }

  try {
    await schwabAuth.exchangeCode(code);
    res.send('Schwab authenticated! You can close this tab and return to the dashboard.');
    return;
  } catch {
    // Both failed
  }

  res.status(400).json({ error: 'Could not exchange authorization code with either broker' });
});

// ── Personal Finance: Plaid ──

router.post('/api/finance/link-token', async (_req: Request, res: Response) => {
  try {
    const linkToken = await createLinkToken();
    res.json({ link_token: linkToken });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create link token', detail: String(err) });
  }
});

router.post('/api/finance/exchange-token', async (req: Request, res: Response) => {
  try {
    const { publicToken, institutionName } = req.body;
    if (!publicToken) { res.status(400).json({ error: 'Missing publicToken' }); return; }
    const { accessToken, itemId } = await exchangePublicToken(publicToken);
    saveItem(accessToken, itemId, institutionName ?? 'Unknown');
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to exchange token', detail: String(err) });
  }
});

router.get('/api/finance/enrollments', (_req: Request, res: Response) => {
  try {
    const items = getItems().map((e) => ({
      id: e.id,
      institution_name: e.institution_name,
      enrolled_at: e.enrolled_at,
      last_synced: e.last_synced,
      active: e.active,
    }));
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch items', detail: String(err) });
  }
});

router.delete('/api/finance/enrollments/:id', (req: Request, res: Response) => {
  try {
    removeItem(parseInt(req.params.id as string, 10));
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove item', detail: String(err) });
  }
});

router.get('/api/finance/balances', async (_req: Request, res: Response) => {
  try {
    const balances = await getAccountBalances();
    res.json(balances);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch balances', detail: String(err) });
  }
});

router.get('/api/finance/transactions/:accountId', async (req: Request, res: Response) => {
  try {
    const count = req.query.count ? parseInt(req.query.count as string, 10) : 50;
    const transactions = await getTransactions(req.params.accountId as string, count);
    res.json(transactions);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch transactions', detail: String(err) });
  }
});

// ── Markets: Term Structure Curves ──

router.get('/api/markets/curves', async (_req: Request, res: Response) => {
  try {
    const curves = await getMarketCurves();
    res.json(curves);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch market curves', detail: String(err) });
  }
});

// ── Admin: Manual Futures (SC-F — invisible to the Schwab API) ──

router.get('/api/admin/futures', (_req: Request, res: Response) => {
  try {
    res.json({ positions: getAllManualFutures(), config: getAllFuturesConfig(), audit: getAuditLog(50) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch futures admin data', detail: String(err) });
  }
});

router.post('/api/admin/futures', (req: Request, res: Response) => {
  try {
    const { accountId, symbol, quantity, averageCost } = req.body;
    if (!accountId || !symbol || quantity == null || averageCost == null) {
      res.status(400).json({ error: 'Missing required fields: accountId, symbol, quantity, averageCost' });
      return;
    }
    if (!ACCOUNTS.some((a) => a.id === accountId)) {
      res.status(400).json({ error: `Unknown account ${accountId} — manual futures must belong to a configured account` });
      return;
    }
    const position = addManualFuture(accountId, symbol, quantity, averageCost);
    refreshAndPush();
    res.json(position);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add futures position', detail: String(err) });
  }
});

router.put('/api/admin/futures/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id as string, 10);
    const { quantity, averageCost } = req.body;
    const updated = updateManualFuture(id, { quantity, averageCost });
    if (!updated) {
      res.status(404).json({ error: 'Position not found' });
      return;
    }
    refreshAndPush();
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: 'Failed to update futures position', detail: String(err) });
  }
});

router.delete('/api/admin/futures/:id', (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id as string, 10);
    if (!deleteManualFuture(id)) {
      res.status(404).json({ error: 'Position not found' });
      return;
    }
    refreshAndPush();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete futures position', detail: String(err) });
  }
});

router.post('/api/admin/futures/recalibrate', async (req: Request, res: Response) => {
  try {
    const { accountId, accountTotal } = req.body;
    if (!accountId || accountTotal == null) {
      res.status(400).json({ error: 'Missing required fields: accountId, accountTotal' });
      return;
    }
    if (!ACCOUNTS.some((a) => a.id === accountId)) {
      res.status(400).json({ error: `Unknown account ${accountId} — recalibrate against a configured account` });
      return;
    }

    // For API-fed accounts the offset is (website total − API liquidation −
    // futures P&L); for a standalone futures account (SC-F) the API value is
    // 0, so the offset is simply cash = website total − open P&L.
    const balances = await getAllBalances();
    const apiLiquidationValue = balances.get(accountId)?.totalValue ?? 0;

    const manualData = await getManualFuturesPositions();
    const manualOpenPnL = manualData.positions
      .filter((p) => p.accountId === accountId)
      .reduce((sum, p) => sum + p.openPnL, 0);

    const offset = Math.round((accountTotal - apiLiquidationValue - manualOpenPnL) * 100) / 100;
    const config = upsertFuturesConfig(accountId, offset);
    refreshAndPush();

    res.json({ accountId, accountTotal, apiLiquidationValue, manualOpenPnL, computedOffset: offset, config });
  } catch (err) {
    res.status(500).json({ error: 'Recalibration failed', detail: String(err) });
  }
});

// ── Position sizer: symbol lookup + futures contract specs ──

router.get('/api/sizer/lookup', async (req: Request, res: Response) => {
  const symbol = String(req.query.symbol ?? '').trim();
  if (!symbol) { res.status(400).json({ error: 'symbol required' }); return; }
  try {
    res.json(await sizerLookup(symbol));
  } catch (err) {
    res.status(500).json({ error: 'Lookup failed', detail: String(err) });
  }
});

router.get('/api/sizer/meta', (_req: Request, res: Response) => {
  res.json({ futures: FUTURES_MULTIPLIERS });
});

// ── Macro: STIR, Inflation, Regimes ──

const stirCache = new Cache<object>();
const inflationCache = new Cache<object>();
const regimeCache = new Cache<object>();

router.get('/api/macro/stir', async (_req: Request, res: Response) => {
  try {
    const cached = stirCache.get('stir');
    if (cached) { res.json(cached); return; }
    const data = await computeStir();
    stirCache.set('stir', data, 5_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute STIR data', detail: String(err) });
  }
});

router.get('/api/macro/inflation', async (_req: Request, res: Response) => {
  try {
    const cached = inflationCache.get('inflation');
    if (cached) { res.json(cached); return; }
    const data = await computeInflation();
    inflationCache.set('inflation', data, 3_600_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute inflation data', detail: String(err) });
  }
});

router.get('/api/macro/regimes', async (req: Request, res: Response) => {
  try {
    const lookback = req.query.lookback ? parseInt(req.query.lookback as string, 10) : 20;
    const vol = req.query.vol ? parseInt(req.query.vol as string, 10) : 21;
    const cacheKey = `regimes:${lookback}:${vol}`;
    const cached = regimeCache.get(cacheKey);
    if (cached) { res.json(cached); return; }
    const data = await computeRegimes(lookback, vol);
    regimeCache.set(cacheKey, data, 60_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute regime data', detail: String(err) });
  }
});

// ── Risk: Correlation & VaR ──

const correlationCache = new Cache<object>();
const varCache = new Cache<object>();

router.get('/api/risk/correlation', async (_req: Request, res: Response) => {
  try {
    const cached = correlationCache.get('corr');
    if (cached) { res.json(cached); return; }
    const positions = await getAllPositions();
    const data = await computeCorrelation(positions);
    correlationCache.set('corr', data, 60_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute correlation', detail: String(err) });
  }
});

router.get('/api/risk/var', async (_req: Request, res: Response) => {
  try {
    const cached = varCache.get('var');
    if (cached) { res.json(cached); return; }
    // The snapshot's positions, not getAllPositions(): only the snapshot adds
    // option greeks (enrichWithGreeks) and the manual futures (SC-M's futures
    // division is invisible to the Schwab API), so the raw list priced options
    // with assumed deltas and left gold futures out of "Commodities −15%".
    const snapshot = await getDashboardSnapshot();
    const nav = snapshot.accounts.reduce((s, a) => s + (Number.isFinite(a.totalValue) ? a.totalValue : 0), 0);
    const data = await computeVaR(snapshot.positions, 90, nav);
    varCache.set('var', data, 30_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute VaR', detail: String(err) });
  }
});

// What-if graph: P&L vs a QQQ or gold move at 4 horizons and 5 IV shifts
// (src/risk/whatif.ts; options fully repriced with Black-76).
const whatIfCache = new Cache<object>();
router.get('/api/risk/whatif', async (_req: Request, res: Response) => {
  try {
    const cached = whatIfCache.get('whatif');
    if (cached) { res.json(cached); return; }
    const snapshot = await getDashboardSnapshot();
    const data = await computeLiveWhatIf(snapshot);
    // A result priced off an old close (quotes down) is kept only briefly, so a recovered quote shows soon.
    const degraded = data.staleUnderlyings.length > 0 || data.hedges.some((h) => h.stale);
    whatIfCache.set('whatif', data, degraded ? 5_000 : 30_000);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute what-if', detail: String(err) });
  }
});

// Economic + mechanics calendar (/api/calendar/*).
router.use(calendarRouter);

// ── AI Hedge Fund (sidecar) ──

const hfAgentsCache = new Cache<object>();
const hfModelsCache = new Cache<object>();

router.get('/api/hedge-fund/ping', async (_req: Request, res: Response) => {
  const ok = await hf.ping();
  res.json({ ok });
});

router.get('/api/hedge-fund/agents', async (_req: Request, res: Response) => {
  try {
    const cached = hfAgentsCache.get('agents');
    if (cached) { res.json(cached); return; }
    const agents = await hf.listAgents();
    hfAgentsCache.set('agents', agents, 60 * 60 * 1000);
    res.json(agents);
  } catch (err) {
    res.status(502).json({ error: 'sidecar unreachable', detail: String(err) });
  }
});

router.get('/api/hedge-fund/models', async (_req: Request, res: Response) => {
  try {
    const cached = hfModelsCache.get('models');
    if (cached) { res.json(cached); return; }
    const models = await hf.listLanguageModels();
    hfModelsCache.set('models', models, 60 * 60 * 1000);
    res.json(models);
  } catch (err) {
    res.status(502).json({ error: 'sidecar unreachable', detail: String(err) });
  }
});

router.get('/api/hedge-fund/runs', (_req: Request, res: Response) => {
  try {
    res.json(listRecentRuns(50));
  } catch (err) {
    res.status(500).json({ error: 'failed to list runs', detail: String(err) });
  }
});

interface RunRequestBody {
  tickers?: string[];
  startDate?: string | null;
  endDate?: string | null;
  selectedAnalysts?: string[];
  modelName?: string;
  modelProvider?: hf.ModelProvider;
  initialCash?: number;
  marginRequirement?: number;
  portfolioPositions?: Array<{ ticker: string; quantity: number; trade_price: number }>;
  apiKeys?: Record<string, string>;
  forceFresh?: boolean;
}

function sseWrite(res: Response, event: object): void {
  const type = (event as { type?: string }).type ?? 'message';
  res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
}

router.post('/api/hedge-fund/run', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as RunRequestBody;
  const tickers = (body.tickers ?? []).map((t) => t.toUpperCase());
  const selectedAnalysts = body.selectedAnalysts ?? [];
  if (tickers.length === 0) { res.status(400).json({ error: 'tickers required' }); return; }
  if (selectedAnalysts.length === 0) { res.status(400).json({ error: 'selectedAnalysts required' }); return; }

  const modelName = body.modelName ?? 'gpt-4.1';
  const modelProvider = body.modelProvider ?? 'OpenAI';
  const startDate = body.startDate ?? null;
  const endDate = body.endDate ?? null;

  const cacheKey = buildCacheKey({ tickers, startDate, endDate, analysts: selectedAnalysts, modelName, modelProvider });

  // SSE response headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  // Flush headers immediately so the client knows we're streaming
  if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
    (res as { flushHeaders: () => void }).flushHeaders();
  }

  // Cache hit: emit start+complete and bail
  if (!body.forceFresh) {
    const cached = getCachedRun(cacheKey);
    if (cached) {
      sseWrite(res, { type: 'start', timestamp: new Date().toISOString() });
      sseWrite(res, { type: 'progress', agent: 'cache', ticker: null, status: 'Loaded from cache', timestamp: new Date().toISOString() });
      sseWrite(res, { type: 'complete', data: cached.result, timestamp: cached.createdAt, fromCache: true });
      res.end();
      return;
    }
  }

  const t0 = Date.now();
  const abort = new AbortController();
  // res.on('close') fires only on actual client disconnect (not on request body end,
  // which is what req.on('close') signals in Express 5). Use res, not req.
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  try {
    const result = await hf.analyze({
      tickers,
      startDate: startDate ?? undefined,
      endDate: endDate ?? undefined,
      selectedAnalysts,
      modelName,
      modelProvider,
      initialCash: body.initialCash,
      marginRequirement: body.marginRequirement,
      portfolioPositions: body.portfolioPositions,
      apiKeys: body.apiKeys,
      signal: abort.signal,
      onEvent: (ev) => { sseWrite(res, ev); },
    });
    saveCachedRun({ tickers, startDate, endDate, analysts: selectedAnalysts, modelName, modelProvider }, result, Date.now() - t0);
    res.end();
  } catch (err) {
    if ((err as Error).name === 'AbortError') { res.end(); return; }
    sseWrite(res, { type: 'error', message: String((err as Error).message ?? err), timestamp: new Date().toISOString() });
    res.end();
  }
});

router.post('/api/hedge-fund/backtest', async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as RunRequestBody & { initialCapital?: number };
  const tickers = (body.tickers ?? []).map((t) => t.toUpperCase());
  const selectedAnalysts = body.selectedAnalysts ?? [];
  if (tickers.length === 0 || !body.startDate || !body.endDate) {
    res.status(400).json({ error: 'tickers, startDate, endDate required' });
    return;
  }
  if (selectedAnalysts.length === 0) { res.status(400).json({ error: 'selectedAnalysts required' }); return; }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (typeof (res as { flushHeaders?: () => void }).flushHeaders === 'function') {
    (res as { flushHeaders: () => void }).flushHeaders();
  }

  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    await hf.backtest({
      tickers,
      startDate: body.startDate!,
      endDate: body.endDate!,
      selectedAnalysts,
      modelName: body.modelName ?? 'gpt-4.1',
      modelProvider: body.modelProvider ?? 'OpenAI',
      initialCapital: body.initialCapital,
      marginRequirement: body.marginRequirement,
      portfolioPositions: body.portfolioPositions,
      apiKeys: body.apiKeys,
      signal: abort.signal,
      onEvent: (ev) => { sseWrite(res, ev); },
    });
    res.end();
  } catch (err) {
    if ((err as Error).name === 'AbortError') { res.end(); return; }
    sseWrite(res, { type: 'error', message: String((err as Error).message ?? err), timestamp: new Date().toISOString() });
    res.end();
  }
});

// Flows CRUD — straight proxy, no cache
router.get('/api/hedge-fund/flows', async (_req: Request, res: Response) => {
  try { res.json(await hf.listFlows()); }
  catch (err) { res.status(502).json({ error: 'sidecar unreachable', detail: String(err) }); }
});

router.get('/api/hedge-fund/flows/:id', async (req: Request, res: Response) => {
  try { res.json(await hf.getFlow(parseInt(String(req.params.id), 10))); }
  catch (err) { res.status(502).json({ error: 'flow fetch failed', detail: String(err) }); }
});

router.post('/api/hedge-fund/flows', async (req: Request, res: Response) => {
  try { res.json(await hf.createFlow(req.body)); }
  catch (err) { res.status(502).json({ error: 'flow create failed', detail: String(err) }); }
});

router.put('/api/hedge-fund/flows/:id', async (req: Request, res: Response) => {
  try { res.json(await hf.updateFlow(parseInt(String(req.params.id), 10), req.body)); }
  catch (err) { res.status(502).json({ error: 'flow update failed', detail: String(err) }); }
});

router.post('/api/hedge-fund/flows/:id/duplicate', async (req: Request, res: Response) => {
  try {
    const name = (req.body ?? {}).name as string | undefined;
    res.json(await hf.duplicateFlow(parseInt(String(req.params.id), 10), name));
  } catch (err) { res.status(502).json({ error: 'flow duplicate failed', detail: String(err) }); }
});

router.delete('/api/hedge-fund/flows/:id', async (req: Request, res: Response) => {
  try { res.json(await hf.deleteFlow(parseInt(String(req.params.id), 10))); }
  catch (err) { res.status(502).json({ error: 'flow delete failed', detail: String(err) }); }
});

// ── Watchlist ──

router.get('/api/watchlist', (_req: Request, res: Response) => {
  try {
    res.json(getWatchlist());
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch watchlist', detail: String(err) });
  }
});

router.post('/api/watchlist', (req: Request, res: Response) => {
  try {
    const { ticker, note } = req.body ?? {};
    if (typeof ticker !== 'string' || !ticker.trim()) {
      res.status(400).json({ error: 'ticker is required' });
      return;
    }
    const entry = addWatchlistTicker(ticker, typeof note === 'string' && note.trim() ? note.trim() : null);
    res.json(entry);
  } catch (err) {
    res.status(500).json({ error: 'Failed to add watchlist ticker', detail: String(err) });
  }
});

router.delete('/api/watchlist', (_req: Request, res: Response) => {
  try {
    const removed = clearWatchlist();
    res.json({ removed });
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear watchlist', detail: String(err) });
  }
});

router.delete('/api/watchlist/:ticker', (req: Request, res: Response) => {
  try {
    const removed = removeWatchlistTicker(String(req.params.ticker));
    res.json({ removed });
  } catch (err) {
    res.status(500).json({ error: 'Failed to remove watchlist ticker', detail: String(err) });
  }
});

// ── Auth Status ──

router.get('/auth/status', (_req: Request, res: Response) => {
  res.json({
    tradestation: tsAuth.isAuthenticated(),
    // isConnectionHealthy (not isAuthenticated) so a token whose 7-day refresh
    // has expired reads as disconnected, prompting re-auth instead of showing
    // green while the dashboard silently serves stale last-good balances.
    schwab: schwabAuth.isConnectionHealthy(),
    ibkr: ibkrConnection.isConnected(),
  });
});
