import { getDb } from './schema';
import type { UnifiedPosition } from '../brokers/types';
import { etToday } from '../util/market-hours';

export interface PositionPlan {
  accountId: string;
  symbol: string;
  stopPrice: number | null;
  targetPrice: number | null;
  note: string | null;
  setup: string | null;
  updatedAt: string;
}

interface PlanRow {
  account_id: string; symbol: string; stop_price: number | null; target_price: number | null;
  note: string | null; setup: string | null; updated_at: string;
}

const toPlan = (r: PlanRow): PositionPlan => ({
  accountId: r.account_id, symbol: r.symbol, stopPrice: r.stop_price, targetPrice: r.target_price,
  note: r.note, setup: r.setup, updatedAt: r.updated_at,
});

export function getAllPlans(): Map<string, PositionPlan> {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM position_plans').all() as PlanRow[];
  return new Map(rows.map((r) => [`${r.account_id}-${r.symbol}`, toPlan(r)]));
}

export function upsertPlan(input: {
  accountId: string; symbol: string;
  stopPrice?: number | null; targetPrice?: number | null; note?: string | null; setup?: string | null;
}): PositionPlan {
  const db = getDb();
  const existing = db.prepare('SELECT * FROM position_plans WHERE account_id = ? AND symbol = ?')
    .get(input.accountId, input.symbol) as PlanRow | undefined;
  const merged = {
    stop: input.stopPrice !== undefined ? input.stopPrice : (existing?.stop_price ?? null),
    target: input.targetPrice !== undefined ? input.targetPrice : (existing?.target_price ?? null),
    note: input.note !== undefined ? input.note : (existing?.note ?? null),
    setup: input.setup !== undefined ? input.setup : (existing?.setup ?? null),
  };
  db.prepare(`
    INSERT INTO position_plans (account_id, symbol, stop_price, target_price, note, setup, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(account_id, symbol) DO UPDATE SET
      stop_price = excluded.stop_price, target_price = excluded.target_price,
      note = excluded.note, setup = excluded.setup, updated_at = excluded.updated_at
  `).run(input.accountId, input.symbol, merged.stop, merged.target, merged.note, merged.setup);
  const row = db.prepare('SELECT * FROM position_plans WHERE account_id = ? AND symbol = ?')
    .get(input.accountId, input.symbol) as PlanRow;
  return toPlan(row);
}

export function deletePlan(accountId: string, symbol: string): boolean {
  const db = getDb();
  return db.prepare('DELETE FROM position_plans WHERE account_id = ? AND symbol = ?').run(accountId, symbol).changes > 0;
}

// ── First-seen ledger ──

let lastTouch = 0;

/** Record today's sighting of every open position (throttled to once/minute). */
export function touchPositionsSeen(positions: UnifiedPosition[], force = false): void {
  const now = Date.now();
  if (!force && now - lastTouch < 60_000) return;
  lastTouch = now;
  const db = getDb();
  const today = etToday();
  const stmt = db.prepare(`
    INSERT INTO position_first_seen (account_id, symbol, first_seen, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id, symbol) DO UPDATE SET last_seen = excluded.last_seen
  `);
  const tx = db.transaction(() => {
    for (const p of positions) {
      if (p.assetType === 'crypto') continue;
      stmt.run(p.accountId, p.symbol, today, today);
    }
  });
  tx();
}

/**
 * First-seen date per position key. A position that was flat for a while and
 * re-entered keeps its old first_seen unless the gap is visible in last_seen:
 * if last_seen is older than 3 calendar days the row is reset on next touch.
 */
export function getFirstSeen(): Map<string, { firstSeen: string; lastSeen: string }> {
  const db = getDb();
  const rows = db.prepare('SELECT account_id, symbol, first_seen, last_seen FROM position_first_seen')
    .all() as { account_id: string; symbol: string; first_seen: string; last_seen: string }[];
  return new Map(rows.map((r) => [`${r.account_id}-${r.symbol}`, { firstSeen: r.first_seen, lastSeen: r.last_seen }]));
}

/** Reset rows whose last sighting is stale (position was closed, then reopened). */
export function resetStaleFirstSeen(currentKeys: Set<string>): void {
  const db = getDb();
  const today = etToday();
  const rows = db.prepare('SELECT account_id, symbol, last_seen FROM position_first_seen')
    .all() as { account_id: string; symbol: string; last_seen: string }[];
  const del = db.prepare('DELETE FROM position_first_seen WHERE account_id = ? AND symbol = ?');
  const tx = db.transaction(() => {
    for (const r of rows) {
      const key = `${r.account_id}-${r.symbol}`;
      const gapDays = (Date.parse(today) - Date.parse(r.last_seen)) / 86_400_000;
      // Currently open and seen within 3 days → keep. Otherwise it went flat; drop
      // so a re-entry starts a fresh clock.
      if (currentKeys.has(key) && gapDays <= 3) continue;
      if (!currentKeys.has(key) && gapDays > 3) del.run(r.account_id, r.symbol);
      if (currentKeys.has(key) && gapDays > 3) del.run(r.account_id, r.symbol);
    }
  });
  tx();
}
