/**
 * Factor Monitor API — factor z20s, regime scores from config/regimes.json,
 * and the trader's agree/disagree on the regime call.
 *
 *   GET  /api/factors                            -> snapshot + saved views for its session
 *   POST /api/factors/view {date, regime, myView} -> saves the view with the probability
 *        the snapshot gave that regime; 409 when the session has rolled since the page loaded
 */
import { Router, Request, Response } from 'express';
import { regimeViewsOn, upsertRegimeView } from '../db/regime-views';
import { getFactorSnapshot } from '../factors/monitor';

export const factorsRouter = Router();

factorsRouter.get('/api/factors', (_req: Request, res: Response) => {
  try {
    const snap = getFactorSnapshot();
    res.json({ ...snap, views: snap.asOf ? regimeViewsOn(snap.asOf) : [] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to compute factor monitor', detail: String(err) });
  }
});

factorsRouter.post('/api/factors/view', (req: Request, res: Response) => {
  const { date, regime, myView } = (req.body ?? {}) as { date?: unknown; regime?: unknown; myView?: unknown };
  if (myView !== 'agree' && myView !== 'disagree') {
    res.status(400).json({ error: 'myView must be "agree" or "disagree"' });
    return;
  }
  try {
    const snap = getFactorSnapshot();
    if (!snap.asOf || date !== snap.asOf) {
      res.status(409).json({ error: `The reading has moved to ${snap.asOf} — reload and try again` });
      return;
    }
    const scored = snap.regimes.find((r) => r.name === regime);
    if (!scored || scored.probability === null) {
      res.status(404).json({ error: `No scored regime named "${String(regime)}"` });
      return;
    }
    res.json({ view: upsertRegimeView(snap.asOf, scored.name, scored.probability, myView) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save view', detail: String(err) });
  }
});
