/**
 * Tax desk routes (History tab → Tax). Facts for the owner's CPA, never advice;
 * every number is to be reconciled to the 1099-Bs. Read-only, except the
 * prior years' Section 1256 figures typed in for the carryback sheet.
 *
 *   GET /api/tax/summary?year=&mfs=1   realized by treatment and account, wash effect, 1256 net, FIFO vs LIFO
 *   GET /api/tax/wash?year=&strength=&location=&rule=&limit=   wash-sale matches and totals
 *   GET /api/tax/harvest           taxable open losses and their clean sale dates
 *   GET /api/tax/1256?year=&mfs=1  Section 1256 (open positions marked today) and the §1212(c) carryback sheet
 *   PUT /api/tax/1256/:year {net, capitalGainNet, note}   a prior year's net 1256 and capital gain net income, entered by hand
 *
 * mfs=1: married filing separately, so the §1211(b) allowance is $1,500, not $3,000.
 */
import { Router, type Request, type Response } from 'express';
import { getDashboardSnapshot } from '../engine/portfolio';
import { setPrior1256, taxModel } from '../tax/data';
import { buildSummary, harvestList, washRows, type TaxPosition } from '../tax/summary';
import { washEffect, washTotals, type Strength, type WashLocation } from '../tax/wash';
import { etToday } from '../util/market-hours';

export const taxRouter = Router();

const DISCLAIMER = 'Not tax advice: facts for your CPA. Reconcile every number to your 1099-Bs.';

/** §1211(b): $3,000 against ordinary income, $1,500 married filing separately. */
const allowanceOf = (req: Request) => ({ allowance: req.query.mfs === '1' || req.query.mfs === 'true' ? 1500 : 3000 });

function yearOf(req: Request): number {
  const now = Number(etToday().slice(0, 4));
  const y = Number(req.query.year);
  return Number.isInteger(y) && y >= 2020 && y <= now ? y : now;
}

/** The book's positions as the tax desk reads them; null when they can't be read. */
async function positions(): Promise<TaxPosition[] | null> {
  try {
    const snap = await getDashboardSnapshot();
    return snap.positions.map((p) => ({
      accountId: p.accountId, accountTag: p.accountTag, symbol: p.symbol, assetType: p.assetType, quantity: p.quantity,
      averageCost: p.averageCost, currentPrice: p.currentPrice, marketValue: p.marketValue, openPnL: p.openPnL,
      contractMultiplier: p.contractMultiplier,
    }));
  } catch (err) {
    console.warn('[tax] positions unavailable:', String(err));
    return null;
  }
}

function fail(res: Response, err: unknown) {
  console.error('[tax]', err);
  res.status(500).json({ error: 'tax desk failed', detail: String(err) });
}

taxRouter.get('/api/tax/summary', async (req: Request, res: Response) => {
  try {
    const model = taxModel(yearOf(req));
    const current = model.asOf <= model.yearEnd;
    res.json({ disclaimer: DISCLAIMER, ...buildSummary(model, current ? await positions() : [], allowanceOf(req)) });
  } catch (err) { fail(res, err); }
});

taxRouter.get('/api/tax/wash', (req: Request, res: Response) => {
  try {
    const model = taxModel(yearOf(req));
    const strength = typeof req.query.strength === 'string' && req.query.strength ? req.query.strength.split(',') as Strength[] : null;
    const location = typeof req.query.location === 'string' && req.query.location ? req.query.location.split(',') as WashLocation[] : null;
    const rule = typeof req.query.rule === 'string' && req.query.rule ? req.query.rule.split(',') : null;
    const limit = Math.min(5000, Math.max(1, Number(req.query.limit) || 1000));
    const all = washRows(model);
    const rows = all.filter((m) => (!strength || strength.includes(m.strength)) && (!location || location.includes(m.location)) && (!rule || rule.includes(m.rule)));
    rows.sort((a, b) => b.disallowed - a.disallowed);
    res.json({
      disclaimer: DISCLAIMER,
      year: model.year,
      asOf: model.asOf,
      totals: washTotals(model.wash.matches, model.yearStart, model.yearEnd),
      effect: washEffect(model.wash.matches, model.yearStart, model.yearEnd),
      count: rows.length,
      matches: rows.slice(0, limit),
    });
  } catch (err) { fail(res, err); }
});

taxRouter.get('/api/tax/harvest', async (_req: Request, res: Response) => {
  try {
    const model = taxModel();
    const pos = await positions();
    if (!pos) { res.status(503).json({ error: 'positions unavailable', disclaimer: DISCLAIMER, rows: [] }); return; }
    res.json({ disclaimer: DISCLAIMER, asOf: model.asOf, rows: harvestList(model, pos) });
  } catch (err) { fail(res, err); }
});

taxRouter.get('/api/tax/1256', async (req: Request, res: Response) => {
  try {
    const model = taxModel(yearOf(req));
    const current = model.asOf <= model.yearEnd;
    const s = buildSummary(model, current ? await positions() : [], allowanceOf(req));
    res.json({
      disclaimer: DISCLAIMER, ...s.sheet1256, netCapital: s.netCapital,
      netCapitalParts: { st: s.taxable.st, lt: s.taxable.lt, s1256: s.taxable.s1256, washDefinite: s.wash.effectDefinite, washLikely: s.wash.effect },
    });
  } catch (err) { fail(res, err); }
});

taxRouter.put('/api/tax/1256/:year', (req: Request, res: Response) => {
  try {
    const year = Number(req.params.year);
    const now = Number(etToday().slice(0, 4));
    if (!Number.isInteger(year) || year < 2000 || year >= now) {
      res.status(400).json({ error: `year must be a past year (before ${now})` });
      return;
    }
    const net = Number(req.body?.net);
    if (req.body?.net == null || !Number.isFinite(net)) {
      res.status(400).json({ error: 'net must be a number (the year\'s net Section 1256 gain or loss, Form 6781 line 7)' });
      return;
    }
    const raw = req.body?.capitalGainNet;
    const capitalGainNet = raw == null || raw === '' ? null : Number(raw);
    if (capitalGainNet != null && !Number.isFinite(capitalGainNet)) {
      res.status(400).json({ error: 'capitalGainNet must be a number (that year\'s capital gain net income, Schedule D line 16; 0 for a loss year) or empty' });
      return;
    }
    const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 500) : null;
    res.json(setPrior1256(year, net, note, capitalGainNet));
  } catch (err) { fail(res, err); }
});
