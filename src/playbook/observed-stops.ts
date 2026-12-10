/**
 * D15: the first stop seen on each open Playbook leg, from the heat pass
 * (contract §5.6). FROZEN exports: recordObservedStops, startObservedStops,
 * stopObservedStops. Never places, changes or cancels an order.
 *
 * The heat pass (src/alerts/engine.ts, at most once a minute) reads each
 * position's stop: a resting broker stop order, else a position plan's stop
 * (only one saved since the leg opened: plans outlive their positions). The
 * first one seen on an open leg is kept for good (INSERT OR IGNORE): a stop
 * moved or cancelled later doesn't change it. trades-data.ts reads it as R's
 * third source (plannedStopOf), and only when it was first seen in the entry
 * session, within minutes of the entry (OBSERVED_WITHIN_MS: a leg open before
 * a restart, or an evening entry first seen the next morning, may carry a
 * trailed stop by then), while the trade was open. A position whose fills aren't synced yet
 * has no open leg: a later pass sees it. The book is as fresh as the last
 * sync, so a position closed and entered again in between still shows the
 * old leg open; a stop seen then lands on it after its close, and is never used.
 */
import { onHeatComputed } from '../alerts/engine';
import { getDb } from '../db/schema';
import type { HeatData } from '../risk/heat';
import { contractKey } from '../tax/instruments';
import { etDateOf } from '../util/market-hours';
import { openLegsByContract } from './trades-data';

const ASSETS = new Set(['equity', 'option', 'future']);

/** position_plans.updated_at is SQLite UTC text ('2026-11-23 15:04:05'); ms, or NaN. */
const planMs = (s: string): number => Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);

/**
 * A plan is kept per account and symbol and never cleared when the position
 * closes, so one saved for an earlier position in the symbol would read as
 * this one's stop: it counts only when it was saved since the leg opened (a
 * bare-date opening, no time of day, by its ET date). An old plan counts once
 * the trader saves it again.
 */
function planIsForLeg(updatedAt: string | null | undefined, openedAt: string): boolean {
  if (!updatedAt) return false;
  const ms = planMs(updatedAt);
  if (!Number.isFinite(ms)) return false;
  if (!openedAt.includes('T')) return (etDateOf(new Date(ms).toISOString()) ?? '') >= openedAt;
  return ms >= Date.parse(openedAt);
}

/** Records the first stop seen per open leg; returns the rows added. */
export function recordObservedStops(heat: HeatData, now: Date = new Date()): number {
  // A plan stop on an option may be its underlying's price (C4): only a broker stop order is the contract's own.
  const stopped = heat.positions.filter((p) => ASSETS.has(p.assetType) && p.stop != null && Number.isFinite(p.stop) && p.stop > 0
    && (p.stopSource === 'broker' || (p.stopSource === 'plan' && p.assetType !== 'option')));
  // Nothing stopped: the trade book isn't read, so a pass with no stops costs nothing.
  if (!stopped.length) return 0;
  const legs = openLegsByContract();
  const db = getDb();
  const insert = db.prepare(`
    INSERT OR IGNORE INTO playbook_observed_stops (leg_key, account_id, symbol, stop, source, quantity, seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const at = now.toISOString();
  let added = 0;
  db.transaction(() => {
    for (const p of stopped) {
      for (const leg of legs.get(`${p.accountId}|${contractKey(p.symbol, p.assetType)}`) ?? []) {
        if (leg.direction !== p.side) continue;
        if (p.stopSource === 'plan' && !planIsForLeg(p.plan?.updatedAt, leg.opened_at)) continue;
        added += insert.run(leg.key, p.accountId, p.symbol, p.stop, p.stopSource, p.quantity, at).changes;
      }
    }
  })();
  return added;
}

let unsubscribe: (() => void) | null = null;

/** Records observed stops on every heat pass from now on. Idempotent. */
export function startObservedStops(): void {
  if (unsubscribe) return;
  unsubscribe = onHeatComputed((heat, now) => {
    const added = recordObservedStops(heat, now);
    if (added) console.log(`[playbook] observed stops: ${added} first seen`);
  });
}

export function stopObservedStops(): void {
  unsubscribe?.();
  unsubscribe = null;
}
