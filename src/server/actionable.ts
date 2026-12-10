/**
 * Routes for the "actionable" layer: settings (risk limits / loss caps),
 * alerts, and the behavioral analytics (holding-period P&L). Self-contained
 * router mounted in app.ts, same pattern as ideas.ts / shadow.ts.
 */
import { Router, Request, Response } from 'express';
import { getAllSettings, applySettingsPatch } from '../db/settings';
import { listAlerts, acknowledgeAlert, acknowledgeAll, emitAlert, relayStatus } from '../alerts/engine';
import { buildDisciplineReport } from '../discipline/monitor';
import { ruleLedger } from '../discipline/data';
import { getHoldingPeriodStats } from '../db/holding-period';
import { getDashboardSnapshot } from '../engine/portfolio';
import { computeHeat } from '../risk/heat';
import { upsertPlan, deletePlan } from '../db/position-plans';
import { invalidateWorkingOrders } from '../brokers/working-orders';
import { getRoundTrips, upsertJournal, getSetupStats } from '../db/round-trips';
import { attachContexts } from '../db/trip-context';
import { getEdgeReport, EdgeFilter } from '../db/edge';
import { getExitReview } from '../db/exit-review';
import { getContribution } from '../db/contribution';

export const actionableRouter = Router();

// ── Settings ──

actionableRouter.get('/api/settings', (_req: Request, res: Response) => {
  res.json(getAllSettings());
});

actionableRouter.put('/api/settings', (req: Request, res: Response) => {
  try {
    const patch = (req.body ?? {}) as Record<string, unknown>;
    res.json(applySettingsPatch(patch));
  } catch (err) {
    res.status(400).json({ error: 'Invalid settings', detail: String(err) });
  }
});

// ── Alerts ──

actionableRouter.get('/api/alerts', (req: Request, res: Response) => {
  const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
  const unacked = req.query.unacked === '1' || req.query.unacked === 'true';
  res.json(listAlerts(Number.isFinite(limit) ? limit : 50, unacked));
});

actionableRouter.post('/api/alerts/:id/ack', (req: Request, res: Response) => {
  const id = parseInt(req.params.id as string, 10);
  if (!Number.isFinite(id)) { res.status(400).json({ error: 'bad id' }); return; }
  res.json({ ok: acknowledgeAlert(id) });
});

actionableRouter.post('/api/alerts/ack-all', (_req: Request, res: Response) => {
  res.json({ acknowledged: acknowledgeAll() });
});

// ── Holding-period P&L (intraday vs swing) ──

actionableRouter.get('/api/history/holding-period', (req: Request, res: Response) => {
  try {
    const year = req.query.year ? parseInt(req.query.year as string, 10) : undefined;
    res.json(getHoldingPeriodStats(year));
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute holding-period stats', detail: String(err) });
  }
});

/** Fire a synthetic alert end-to-end (toast + browser notification + webhook relay). */
actionableRouter.post('/api/alerts/test', (_req: Request, res: Response) => {
  const row = emitAlert({
    kind: 'test',
    severity: 'info',
    title: 'Test alert from Portfolio Command Center',
    body: 'If you can read this on your phone, the ALERT_WEBHOOK_URL relay works.',
  });
  res.json(row);
});

/** Phone relay: configured?, which kinds, last success / failure. */
actionableRouter.get('/api/alerts/relay', (_req: Request, res: Response) => {
  res.json(relayStatus());
});

// ── Discipline: the strategy review's rules against the live book ──

actionableRouter.get('/api/discipline', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(buildDisciplineReport(snapshot));
  } catch (err) {
    res.status(500).json({ error: 'Failed to build the discipline report', detail: String(err) });
  }
});

/**
 * The rule ledger: one ET year (default the current one, ?year=2026) replayed
 * through every discipline rule, each flag joined to its round trip by fill
 * id, with the money and whether it alerted. items=1 adds every flag
 * (otherwise the worst five per rule).
 */
actionableRouter.get('/api/discipline/ledger', (req: Request, res: Response) => {
  let year: number | undefined;
  if (req.query.year !== undefined && req.query.year !== '') {
    year = Number(req.query.year);
    if (!Number.isInteger(year)) { res.status(400).json({ error: 'year must be a four-digit year' }); return; }
  }
  try {
    const ledger = ruleLedger({ year });
    const items = req.query.items === '1' || req.query.items === 'true';
    res.json(items ? ledger : { ...ledger, rules: ledger.rules.map(({ items: _items, ...r }) => r) });
  } catch (err) {
    res.status(err instanceof RangeError ? 400 : 500).json({ error: 'Failed to build the rule ledger', detail: String(err) });
  }
});

// ── Portfolio heat: per-position stop / risk / R, limits, breaches ──

actionableRouter.get('/api/risk/heat', async (_req: Request, res: Response) => {
  try {
    const snapshot = await getDashboardSnapshot();
    res.json(await computeHeat(snapshot));
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute heat', detail: String(err) });
  }
});

actionableRouter.put('/api/positions/plan', (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const accountId = String(b.accountId ?? '');
    const symbol = String(b.symbol ?? '');
    if (!accountId || !symbol) { res.status(400).json({ error: 'accountId and symbol required' }); return; }
    const num = (v: unknown): number | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error('prices must be non-negative numbers');
      return n;
    };
    const plan = upsertPlan({
      accountId, symbol,
      stopPrice: num(b.stopPrice),
      targetPrice: num(b.targetPrice),
      note: b.note === undefined ? undefined : (b.note === null ? null : String(b.note)),
      setup: b.setup === undefined ? undefined : (b.setup === null ? null : String(b.setup)),
    });
    invalidateWorkingOrders();
    res.json(plan);
  } catch (err) {
    res.status(400).json({ error: 'Invalid plan', detail: String(err) });
  }
});

actionableRouter.delete('/api/positions/plan/:accountId/:symbol', (req: Request, res: Response) => {
  const ok = deletePlan(String(req.params.accountId), decodeURIComponent(String(req.params.symbol)));
  res.json({ ok });
});

// ── Round trips + trade journal (real-money expectancy by setup) ──

actionableRouter.get('/api/trades/round-trips', (req: Request, res: Response) => {
  try {
    const q = req.query;
    const year = q.year ? parseInt(String(q.year), 10) : undefined;
    const r = getRoundTrips({
      year,
      accountTag: q.accountTag ? String(q.accountTag) : undefined,
      assetType: q.assetType ? String(q.assetType) : undefined,
      symbol: q.symbol ? String(q.symbol) : undefined,
      setup: q.setup ? String(q.setup) : undefined,
      untaggedOnly: q.untagged === '1' || q.untagged === 'true',
      page: q.page ? parseInt(String(q.page), 10) : undefined,
      pageSize: q.pageSize ? parseInt(String(q.pageSize), 10) : undefined,
    });
    res.json({ ...r, trips: attachContexts(r.trips, year) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to build round trips', detail: String(err) });
  }
});

/** Edge finder: real-money round trips sliced by their automatic context. filters = JSON [{dim, value}]. */
actionableRouter.get('/api/trades/edge', (req: Request, res: Response) => {
  try {
    const q = req.query;
    let filters: EdgeFilter[] = [];
    if (q.filters) {
      const parsed = JSON.parse(String(q.filters)) as unknown;
      if (!Array.isArray(parsed)) throw new Error('filters must be a JSON array');
      filters = parsed.map((f) => ({ dim: String((f as EdgeFilter).dim ?? ''), value: String((f as EdgeFilter).value ?? '') }));
    }
    res.json(getEdgeReport({
      year: q.year ? parseInt(String(q.year), 10) : undefined,
      dim: q.dim ? String(q.dim) : undefined,
      minN: q.minN ? parseInt(String(q.minN), 10) : undefined,
      filters,
    }));
  } catch (err) {
    res.status(400).json({ error: 'Failed to build the edge report', detail: String(err) });
  }
});

/** Exit review: carried round trips' MFE/MAE, giveback, and the move after the exit vs same-volatility peers. rows=1 adds every trip. */
actionableRouter.get('/api/trades/exit-review', (req: Request, res: Response) => {
  try {
    res.json(getExitReview({
      year: req.query.year ? parseInt(String(req.query.year), 10) : undefined,
      rows: req.query.rows === '1' || req.query.rows === 'true',
    }));
  } catch (err) {
    res.status(500).json({ error: 'Failed to build the exit review', detail: String(err) });
  }
});

actionableRouter.put('/api/trades/journal', (req: Request, res: Response) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const tripKey = String(b.tripKey ?? '');
    if (!tripKey) { res.status(400).json({ error: 'tripKey required' }); return; }
    const str = (v: unknown): string | null | undefined => (v === undefined ? undefined : v === null || v === '' ? null : String(v));
    const num = (v: unknown): number | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) throw new Error('riskUsd must be a number');
      return n;
    };
    const tags = b.tags === undefined ? undefined
      : Array.isArray(b.tags) ? (b.tags as unknown[]).map(String).map((s) => s.trim()).filter(Boolean)
        : String(b.tags).split(',').map((s) => s.trim()).filter(Boolean);
    const fr = b.flowRef as Record<string, unknown> | null | undefined;
    const flowRef = fr === undefined ? undefined : fr === null ? null
      : (typeof fr === 'object' ? { tweetId: String(fr.tweetId ?? ''), lineNo: Number(fr.lineNo) } : { tweetId: '', lineNo: NaN });
    res.json(upsertJournal({
      tripKey, setup: str(b.setup), grade: str(b.grade), note: str(b.note), tags, riskUsd: num(b.riskUsd),
      ideaHitId: b.ideaHitId === undefined ? undefined : (b.ideaHitId === null ? null : Number(b.ideaHitId)),
      flowRef,
    }));
  } catch (err) {
    res.status(400).json({ error: 'Invalid journal entry', detail: String(err) });
  }
});

actionableRouter.get('/api/trades/setup-stats', (req: Request, res: Response) => {
  try {
    const year = req.query.year ? parseInt(String(req.query.year), 10) : undefined;
    res.json(getSetupStats(year));
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute setup stats', detail: String(err) });
  }
});

// ── P&L contribution: by name, weekday, account ──

actionableRouter.get('/api/history/contribution', (req: Request, res: Response) => {
  try {
    const year = req.query.year ? parseInt(String(req.query.year), 10) : undefined;
    res.json(getContribution(year));
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute contribution', detail: String(err) });
  }
});
