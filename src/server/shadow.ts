/**
 * Shadow Trade Engine API — book (armed/open/closed + expectancy stats),
 * engine status, and manual close. Self-contained router mounted in app.ts
 * (same pattern as ideas.ts).
 */
import { Router, Request, Response } from 'express';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsIsAuthenticated } from '../brokers/tradestation/auth';
import {
  bookStats,
  recentClosed,
  recentExpired,
  voidedSummary,
  watchRows,
  excursionStats,
  ShadowTradeRow,
} from '../db/shadow-trades';
import { getLastQuote, getShadowEngineStatus, manualClose } from '../shadow/engine';
import { rMultiple, tradePnl, quoteTriggersEntry } from '../shadow/simulator';
import { getRoundTrips, type RoundTrip } from '../db/round-trips';

export const shadowRouter = Router();

/** Open rows get the engine's last polled price and a live unrealized R;
 *  armed rows get a "triggered now" flag and distance to entry. */
function withLive(row: ShadowTradeRow) {
  const last = getLastQuote(row.ticker);
  let unrealizedR: number | null = null;
  let triggered: boolean | null = null;
  let distancePct: number | null = null;
  if (row.status === 'open' && row.fill_price !== null && last !== null) {
    const pnl = tradePnl(row.side, row.quantity, row.fill_price, last);
    unrealizedR = rMultiple(pnl, row.risk_usd);
  }
  if (row.status === 'armed' && last !== null) {
    triggered = quoteTriggersEntry(
      { side: row.side, entryKind: row.entry_kind, entry: row.entry_price, stop: row.stop_price, target: row.target_price },
      last,
    );
    distancePct = row.entry_price > 0 ? ((last - row.entry_price) / row.entry_price) * 100 : null;
  }
  return { ...row, last, unrealizedR, triggered, distancePct };
}

/**
 * Closed shadow rows get the matching REAL round trip, if the trader took the
 * idea: same ticker, opened between the scan night and the shadow exit.
 * This is the shadow-vs-real comparison the Phase 2 gate needs.
 */
function withReal<T extends ShadowTradeRow>(rows: T[]): (T & { real: { tripKey: string; pnl: number; openDate: string; closeDate: string; daysHeld: number } | null })[] {
  let trips: RoundTrip[] = [];
  try {
    trips = getRoundTrips({ page: 1, pageSize: 100_000 }).trips;
  } catch { /* leave empty */ }
  return rows.map((row) => {
    const until = (row.exited_at ?? row.expires_on).slice(0, 10);
    const trip = trips.find((t) => t.underlying === row.ticker && t.openDate >= row.scan_date && t.openDate <= until) ?? null;
    return { ...row, real: trip ? { tripKey: trip.key, pnl: trip.pnl, openDate: trip.openDate, closeDate: trip.closeDate, daysHeld: trip.daysHeld } : null };
  });
}

shadowRouter.get('/api/shadow/book', (_req: Request, res: Response) => {
  const working = watchRows();
  res.json({
    status: getShadowEngineStatus(),
    armed: working.filter((r) => r.status === 'armed').map(withLive),
    open: working.filter((r) => r.status === 'open').map(withLive),
    closed: withReal(recentClosed(200)),
    expired: recentExpired(20),
    stats: bookStats(),
    voided: voidedSummary(),
  });
});

shadowRouter.get('/api/shadow/status', (_req: Request, res: Response) => {
  res.json(getShadowEngineStatus());
});

// Manually flatten an open shadow position at the current market price.
shadowRouter.post('/api/shadow/trades/:id/close', async (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const rows = watchRows();
  const row = rows.find((r) => r.id === id && r.status === 'open');
  if (!row) return res.status(404).json({ error: 'no open shadow trade with that id' });
  try {
    // Prefer a fresh print; fall back to the engine's last polled price.
    let price = getLastQuote(row.ticker);
    if (tsIsAuthenticated()) {
      const quotes = await fetchQuotes([row.ticker]);
      const last = Number(quotes[0]?.Last);
      if (Number.isFinite(last) && last > 0) price = last;
    }
    if (price === null) {
      return res.status(409).json({ error: 'no quote available to price the close' });
    }
    const updated = manualClose(id, price);
    if (!updated) return res.status(409).json({ error: 'trade is no longer open' });
    res.json(updated);
  } catch (e) {
    res.status(500).json({ error: 'manual close failed', detail: String(e) });
  }
});

// MFE/MAE excursion analysis + alternate-exit what-ifs over closed shadow trades.
shadowRouter.get('/api/shadow/excursions', (_req: Request, res: Response) => {
  try {
    res.json(excursionStats());
  } catch (e) {
    res.status(500).json({ error: 'excursion stats failed', detail: String(e) });
  }
});
