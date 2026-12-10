import { getDb } from './schema';
import { MANUAL_FUTURES, FUTURES_CASH_ALLOCATION } from '../config/manual-positions';

export interface ManualFutureRow {
  id: number;
  account_id: string;
  symbol: string;
  quantity: number;
  average_cost: number;
  created_at: string;
  updated_at: string;
}

export interface FuturesConfigRow {
  account_id: string;
  cash_allocation: number;
  calibrated_at: string;
}

export interface FuturesAuditRow {
  id: number;
  action: string;
  account_id: string | null;
  symbol: string | null;
  details: string | null;
  timestamp: string;
}

// ── CRUD: Manual Futures ──

export function getAllManualFutures(): ManualFutureRow[] {
  return getDb().prepare('SELECT * FROM manual_futures ORDER BY account_id, symbol').all() as ManualFutureRow[];
}

export function addManualFuture(accountId: string, symbol: string, quantity: number, averageCost: number): ManualFutureRow {
  const db = getDb();
  const normalizedSymbol = symbol.toUpperCase();
  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO manual_futures (account_id, symbol, quantity, average_cost) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id, symbol) DO UPDATE SET quantity = excluded.quantity, average_cost = excluded.average_cost, updated_at = datetime('now')`
    ).run(accountId, normalizedSymbol, quantity, averageCost);

    logAuditEntry('add', accountId, normalizedSymbol, { quantity, averageCost });

    return db.prepare('SELECT * FROM manual_futures WHERE account_id = ? AND symbol = ?').get(accountId, normalizedSymbol) as ManualFutureRow;
  });
  return run();
}

export function updateManualFuture(id: number, updates: { quantity?: number; averageCost?: number }): ManualFutureRow | null {
  const db = getDb();
  const run = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM manual_futures WHERE id = ?').get(id) as ManualFutureRow | undefined;
    if (!existing) return null;

    const newQty = updates.quantity ?? existing.quantity;
    const newCost = updates.averageCost ?? existing.average_cost;

    db.prepare(
      "UPDATE manual_futures SET quantity = ?, average_cost = ?, updated_at = datetime('now') WHERE id = ?"
    ).run(newQty, newCost, id);

    logAuditEntry('update', existing.account_id, existing.symbol, {
      before: { quantity: existing.quantity, averageCost: existing.average_cost },
      after: { quantity: newQty, averageCost: newCost },
    });

    return db.prepare('SELECT * FROM manual_futures WHERE id = ?').get(id) as ManualFutureRow;
  });
  return run();
}

export function deleteManualFuture(id: number): boolean {
  const db = getDb();
  const run = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM manual_futures WHERE id = ?').get(id) as ManualFutureRow | undefined;
    if (!existing) return false;

    db.prepare('DELETE FROM manual_futures WHERE id = ?').run(id);

    logAuditEntry('delete', existing.account_id, existing.symbol, {
      quantity: existing.quantity,
      averageCost: existing.average_cost,
    });

    return true;
  });
  return run();
}

// ── Futures Config ──

export function getAllFuturesConfig(): FuturesConfigRow[] {
  return getDb().prepare('SELECT * FROM futures_config ORDER BY account_id').all() as FuturesConfigRow[];
}

export function upsertFuturesConfig(accountId: string, cashAllocation: number): FuturesConfigRow {
  const db = getDb();
  const run = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM futures_config WHERE account_id = ?').get(accountId) as FuturesConfigRow | undefined;

    db.prepare(
      "INSERT INTO futures_config (account_id, cash_allocation, calibrated_at) VALUES (?, ?, datetime('now')) " +
      "ON CONFLICT(account_id) DO UPDATE SET cash_allocation = excluded.cash_allocation, calibrated_at = excluded.calibrated_at"
    ).run(accountId, cashAllocation);

    logAuditEntry('calibrate', accountId, null, {
      before: existing ? { cashAllocation: existing.cash_allocation } : null,
      after: { cashAllocation },
    });

    return db.prepare('SELECT * FROM futures_config WHERE account_id = ?').get(accountId) as FuturesConfigRow;
  });
  return run();
}

// ── Audit Log ──

function logAuditEntry(action: string, accountId: string | null, symbol: string | null, details: unknown): void {
  getDb().prepare(
    'INSERT INTO futures_audit_log (action, account_id, symbol, details) VALUES (?, ?, ?, ?)'
  ).run(action, accountId, symbol, JSON.stringify(details));
}

export function getAuditLog(limit = 50): FuturesAuditRow[] {
  return getDb().prepare('SELECT * FROM futures_audit_log ORDER BY timestamp DESC LIMIT ?').all(limit) as FuturesAuditRow[];
}

// ── Seed from config ──

let seeded = false;

export function seedFromConfig(): void {
  if (seeded) return;
  seeded = true;

  const db = getDb();
  // Only seed if both tables are empty (first run); once any mutation has occurred, skip
  const posCount = (db.prepare('SELECT COUNT(*) as n FROM manual_futures').get() as { n: number }).n;
  const auditCount = (db.prepare('SELECT COUNT(*) as n FROM futures_audit_log').get() as { n: number }).n;
  if (posCount > 0 || auditCount > 0) return;

  const run = db.transaction(() => {
    for (const f of MANUAL_FUTURES) {
      db.prepare(
        'INSERT OR IGNORE INTO manual_futures (account_id, symbol, quantity, average_cost) VALUES (?, ?, ?, ?)'
      ).run(f.accountId, f.symbol, f.quantity, f.averageCost);
    }

    for (const [accountId, cashAllocation] of Object.entries(FUTURES_CASH_ALLOCATION)) {
      db.prepare(
        'INSERT OR IGNORE INTO futures_config (account_id, cash_allocation) VALUES (?, ?)'
      ).run(accountId, cashAllocation);
    }

    logAuditEntry('seed', null, null, {
      positions: MANUAL_FUTURES.length,
      configs: Object.keys(FUTURES_CASH_ALLOCATION).length,
    });
  });
  run();

  console.log(`[manual-futures-db] Seeded ${MANUAL_FUTURES.length} positions and ${Object.keys(FUTURES_CASH_ALLOCATION).length} configs from manual-positions.ts`);
}

// ── Query helpers ──

export function getLatestCalibratedAt(): string | null {
  const row = getDb().prepare(
    'SELECT calibrated_at FROM futures_config ORDER BY calibrated_at DESC LIMIT 1'
  ).get() as { calibrated_at: string } | undefined;
  return row?.calibrated_at ?? null;
}
