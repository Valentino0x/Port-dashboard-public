import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// getDb() reads DB_PATH when src/config/env first loads, so point it at a
// scratch database before any src/ module is imported (they're loaded below
// with dynamic imports) — never the live one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-shadow-void-'));
const dbFile = path.join(dir, 'portfolio.db');
process.env.DB_PATH = dbFile;

/** shadow_trades as it stood before 'void' — mfe/mae arrive later via ALTER, at the end. */
function writeOldSchemaDb(): void {
  const db = new Database(dbFile);
  db.pragma('foreign_keys = OFF');
  db.exec(`
    CREATE TABLE shadow_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hit_id INTEGER REFERENCES idea_hits(id) ON DELETE SET NULL,
      scan_date TEXT NOT NULL, period_id TEXT NOT NULL, ticker TEXT NOT NULL,
      setup_key TEXT NOT NULL, setup_name TEXT NOT NULL, score REAL NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('long','short')),
      entry_kind TEXT NOT NULL CHECK(entry_kind IN ('stop','limit')),
      status TEXT NOT NULL DEFAULT 'armed' CHECK(status IN ('armed','open','closed','expired')),
      entry_price REAL NOT NULL, stop_price REAL NOT NULL, target_price REAL NOT NULL,
      quantity INTEGER NOT NULL, risk_usd REAL NOT NULL, expires_on TEXT NOT NULL,
      armed_at TEXT DEFAULT (datetime('now')), filled_at TEXT, fill_price REAL,
      exited_at TEXT, exit_price REAL,
      exit_reason TEXT CHECK(exit_reason IN ('stop','target','manual') OR exit_reason IS NULL),
      resolved_by TEXT CHECK(resolved_by IN ('quote','bar') OR resolved_by IS NULL),
      pnl_usd REAL, r_multiple REAL,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(ticker, setup_key, period_id)
    );
    ALTER TABLE shadow_trades ADD COLUMN mfe_price REAL;
    ALTER TABLE shadow_trades ADD COLUMN mae_price REAL;
  `);
  const ins = db.prepare(`
    INSERT INTO shadow_trades (id, hit_id, scan_date, period_id, ticker, setup_key, setup_name, score, side,
      entry_kind, status, entry_price, stop_price, target_price, quantity, risk_usd, expires_on,
      fill_price, exit_price, exit_reason, resolved_by, pnl_usd, r_multiple, mfe_price, mae_price)
    VALUES (?, ?, ?, ?, ?, 'ten-ema-tag', '10 EMA Tag', 90, ?, 'stop', ?, ?, ?, ?, 100, 1000, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // closed long (−1R), open long, armed short whose hit is gone (dangling hit_id)
  ins.run(5, null, '2026-10-01', '2026-10-01', 'AAA', 'long', 'closed', 10, 9, 12, '2026-10-02', 10.1, 9, 'stop', 'quote', -1000, -1, 10.4, 8.9);
  ins.run(7, null, '2026-10-15', '2026-10-15', 'BLDR', 'long', 'open', 54.14, 50.67, 61.82, '2026-10-16', 54.18, null, null, 'quote', null, null, 55.81, 52.54);
  ins.run(9, 999, '2026-10-19', '2026-10-19', 'CCC', 'short', 'armed', 20, 21, 17.5, '2026-10-20', null, null, null, null, null, null, null, null);
  db.prepare("UPDATE sqlite_sequence SET seq = 12 WHERE name = 'shadow_trades'").run(); // rows 10-12 were deleted
  db.close();
}

test('an older shadow_trades gains the void status without losing a row, an id or a value', async () => {
  writeOldSchemaDb();
  const { getDb, migrateShadowTradesVoid } = await import('../src/db/schema');
  const db = getDb();

  const sql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'shadow_trades'").get() as { sql: string }).sql;
  assert.ok(sql.includes("'void'"));
  const rows = db.prepare('SELECT * FROM shadow_trades ORDER BY id').all() as Record<string, unknown>[];
  assert.deepEqual(rows.map((r) => r.id), [5, 7, 9]);
  // columns copied by name: the ALTER-added mfe/mae land in the right place
  assert.equal(rows[1].mfe_price, 55.81);
  assert.equal(rows[1].mae_price, 52.54);
  assert.equal(rows[0].r_multiple, -1);
  assert.equal(rows[2].hit_id, 999);
  assert.equal(rows[2].void_reason, null);
  // AUTOINCREMENT high-water mark kept: no id is ever reused
  assert.equal((db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'shadow_trades'").get() as { seq: number }).seq, 12);
  const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'shadow_trades'").all() as { name: string }[]).map((r) => r.name);
  for (const name of ['idx_shadow_trades_status', 'idx_shadow_trades_exited', 'idx_shadow_trades_scan']) assert.ok(indexes.includes(name), name);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

  migrateShadowTradesVoid(db); // already migrated: no-op
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM shadow_trades').get() as { n: number }).n, 3);
});

test('a voided row keeps its record, drops out of the book and stats, and nothing moves it again', async () => {
  const st = await import('../src/db/shadow-trades');
  const { getDb } = await import('../src/db/schema');
  const reason = 'wrong side (test)';
  const scanId = Number(getDb().prepare("INSERT INTO idea_scans (scan_date, status) VALUES ('2026-10-15', 'done')").run().lastInsertRowid);
  const hitId = Number(getDb().prepare(
    "INSERT INTO idea_hits (scan_id, scan_date, ticker, setup_key, setup_name, score, stats_json) VALUES (?, '2026-10-15', 'BLDR', 'ten-ema-tag', '10 EMA Tag', 90, '{}')",
  ).run(scanId).lastInsertRowid);

  assert.equal(st.bookStats().find((s) => s.setup_key === null)?.trades, 1);
  assert.equal(st.voidTrades([5, 7], reason), 2);
  assert.equal(st.voidTrades([5, 7], reason), 0); // idempotent

  const five = st.getShadowTrade(5)!;
  assert.equal(five.status, 'void');
  assert.equal(five.voided_from, 'closed');
  assert.equal(five.r_multiple, -1); // the record itself is untouched
  assert.equal(st.getShadowTrade(7)!.voided_from, 'open');

  assert.deepEqual(st.watchRows().map((r) => r.id), [9]);
  assert.deepEqual(st.pendingReconciliation('2026-10-30').map((r) => r.id), [9]);
  assert.equal(st.bookStats().find((s) => s.setup_key === null), undefined);
  assert.deepEqual(st.recentClosed().map((r) => r.id), []);
  assert.equal(st.excursionStats().overall.n, 0);
  assert.deepEqual(st.voidedSummary(), [{ reason, count: 2, closed: 1, open: 1 }]);

  // every transition is status-guarded
  st.fillTrade(7, 60, 'quote');
  st.closeTrade(7, { exitPrice: 61.82, reason: 'target', pnlUsd: 2000, rMultiple: 2, source: 'quote' });
  st.expireTrade(7);
  st.updateExcursion(7, 'long', 70, 40);
  assert.equal(st.getShadowTrade(7)!.status, 'void');
  assert.equal(st.getShadowTrade(7)!.mfe_price, 55.81);

  // a fresh row takes the next id after the old high-water mark (12)
  st.armTrades([{
    hitId, scanDate: '2026-10-20', periodId: '2026-10-20', ticker: 'DDD', setupKey: 'ten-ema-tag',
    setupName: '10 EMA Tag', score: 80, side: 'long', entryKind: 'stop', entry: 10, stop: 9, target: 12,
    quantity: 100, riskUsd: 100, expiresOn: '2026-10-21',
  }]);
  assert.equal((getDb().prepare("SELECT id FROM shadow_trades WHERE ticker = 'DDD'").get() as { id: number }).id, 13);

  // re-arming the same (ticker, setup, period) leaves the void row alone
  const res = st.armTrades([{
    hitId, scanDate: '2026-10-15', periodId: '2026-10-15', ticker: 'BLDR', setupKey: 'ten-ema-tag',
    setupName: '10 EMA Tag', score: 90, side: 'long', entryKind: 'stop', entry: 54, stop: 50, target: 62,
    quantity: 100, riskUsd: 400, expiresOn: '2026-10-16',
  }]);
  assert.deepEqual(res, { armed: 0, refreshed: 0, untouched: 1 });
  assert.equal(st.getShadowTrade(7)!.status, 'void');
});

test.after(async () => {
  const { closeDb } = await import('../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
