/**
 * Calendar routes (mounted from routes.ts):
 *   GET  /api/calendar/econ?from&to[&us=1][&min=1|2|3]  stored economic events (default: today … +14 days)
 *   GET  /api/calendar/release-ranges                    release-day ranges + $ on the current futures size
 *   GET  /api/calendar/mechanics?from&to                  OPEX / quad / VIX / rebalance / Russell / holidays + held contracts' FND / LTD
 *   GET  /api/calendar/overview                           the Risk → Calendar view in one payload
 *   GET  /api/calendar/status                             econ fetch / backfill progress
 *   POST /api/calendar/econ/run                           refetch the forward window now (Nasdaq, ~35 s)
 */
import { Router, Request, Response } from 'express';
import { getDashboardSnapshot } from '../engine/portfolio';
import { Cache } from '../engine/cache';
import { etToday } from '../util/market-hours';
import {
  RANGE_FAMILIES, dollarsOnSize, econEvents, econStatus, familySizes, getReleaseRanges, refreshEcon,
} from '../calendar/econ';
import { addDays, mechanicsEvents } from '../calendar/mechanics';
import { heldContracts } from '../calendar/alerts';
import { calendarOverview } from '../calendar/overview';

export const calendarRouter = Router();

const cache = new Cache<object>();
const isDate = (s: unknown): s is string => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

calendarRouter.get('/api/calendar/econ', (req: Request, res: Response) => {
  try {
    const today = etToday();
    const from = isDate(req.query.from) ? req.query.from : today;
    const to = isDate(req.query.to) ? req.query.to : addDays(from, 14);
    if (to < from || to > addDays(from, 400)) { res.status(400).json({ error: 'from/to must be ordered and at most 400 days apart' }); return; }
    const usOnly = req.query.us === '1' || req.query.us === 'true';
    const min = Number(req.query.min);
    res.json({ from, to, events: econEvents(from, to, { usOnly, minImportance: Number.isFinite(min) && min > 0 ? min : undefined }), status: econStatus() });
  } catch (err) {
    res.status(500).json({ error: 'Failed to read the economic calendar', detail: String(err) });
  }
});

calendarRouter.get('/api/calendar/release-ranges', async (_req: Request, res: Response) => {
  try {
    const hit = cache.get('ranges');
    if (hit) { res.json(hit); return; }
    const snapshot = await getDashboardSnapshot();
    const table = getReleaseRanges();
    const sizes = familySizes(snapshot.positions);
    const onSize = table.releases.map((r) => ({
      release: r.release,
      label: r.label,
      dollars: Object.fromEntries(RANGE_FAMILIES.map((f) => [f.family, dollarsOnSize(table, r.release, f.family, sizes[f.family]?.pointValue ?? 0) ?? 0])),
    }));
    const body = { ...table, sizes, onSize };
    cache.set('ranges', body, 60_000);
    res.json(body);
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute release ranges', detail: String(err) });
  }
});

calendarRouter.get('/api/calendar/mechanics', async (req: Request, res: Response) => {
  try {
    const today = etToday();
    const from = isDate(req.query.from) ? req.query.from : today;
    const to = isDate(req.query.to) ? req.query.to : addDays(from, 90);
    if (to < from || to > addDays(from, 800)) { res.status(400).json({ error: 'from/to must be ordered and at most 800 days apart' }); return; }
    const snapshot = await getDashboardSnapshot();
    res.json({ from, to, events: mechanicsEvents(from, to), contracts: heldContracts(snapshot.positions, Number(today.slice(0, 4))) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to build the mechanics calendar', detail: String(err) });
  }
});

calendarRouter.get('/api/calendar/overview', async (_req: Request, res: Response) => {
  try {
    const hit = cache.get('overview');
    if (hit) { res.json(hit); return; }
    const snapshot = await getDashboardSnapshot();
    const body = calendarOverview(snapshot.positions);
    cache.set('overview', body, 30_000);
    res.json(body);
  } catch (err) {
    res.status(500).json({ error: 'Failed to build the calendar', detail: String(err) });
  }
});

calendarRouter.get('/api/calendar/status', (_req: Request, res: Response) => {
  res.json(econStatus());
});

calendarRouter.post('/api/calendar/econ/run', (_req: Request, res: Response) => {
  const s = econStatus();
  if (s.running) { res.status(409).json({ error: 'A fetch is already running', status: s }); return; }
  void refreshEcon({ today: etToday(), forwardOnly: true })
    .then(() => { cache.delete('overview'); })
    .catch((err) => console.warn('[calendar] manual econ run failed:', String(err)));
  res.status(202).json({ started: true });
});
