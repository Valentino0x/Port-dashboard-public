import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import (dotenv never overrides a variable that is already set).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-history-io-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

test('history export v4: fills and prior-year 1256 figures round-trip; closed trades rebuilt from the merged fills', async () => {
  const { getDb } = await import('../src/db/schema');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const { exportHistory, importHistory, HISTORY_VERSION } = await import('../src/db/history-io');
  const db = getDb();
  assert.ok(db.name.startsWith(dir), 'scratch database');

  const fill = (raw: string, time: string, effect: 'open' | 'close', side: 'buy' | 'sell', price: number, fees: number | null) => ({
    fillId: `tradestation-${raw}`, broker: 'tradestation', accountId: 'A1', accountTag: 'TS-M', symbol: 'AAA', assetType: 'equity',
    effect, side, quantity: 100, price, multiplier: 1, time, etDate: time.slice(0, 10), fees, description: 'AAA common',
  });
  replaceBrokerFills('tradestation', [
    fill('o1', '2026-03-02T15:00:00.000Z', 'open', 'buy', 10, 1),
    fill('c1', '2026-03-05T15:00:00.000Z', 'close', 'sell', 12, 1),
  ]);
  db.prepare(`INSERT INTO tax_prior_1256 (year, net, capital_gain_net, source, note, updated_at) VALUES
    (2024, -5000, 40000, 'manual', 'CPA', '2026-11-20 10:00:00'),
    (2025, 73263, NULL, 'analyzer', 'SC-F', '2026-11-20 09:00:00')`).run();
  db.prepare(`INSERT INTO cash_flows (date, amount, note, account_tag) VALUES ('2026-03-03', -5000, 'wire', 'TS-R')`).run();
  db.prepare(`INSERT INTO portfolio_snapshots (date, total_value, equity_value, option_value, futures_value, cash_value, day_pnl, open_pnl, ytd_realized_pnl, ytd_unrealized_pnl)
              VALUES ('2026-03-05', 100000, 0, 0, 0, 0, 0, 0, 0, 0)`).run();

  const exp = exportHistory();
  assert.equal(exp.version, HISTORY_VERSION);
  assert.equal(exp.version, 4);
  assert.deepEqual(exp.fills!.map((f) => [f.fillId, f.seq, f.fees]), [['tradestation-o1', 1, 1], ['tradestation-c1', 2, 1]]);
  assert.deepEqual(exp.taxPrior1256!.map((t) => [t.year, t.net, t.capitalGainNet, t.source]), [[2024, -5000, 40000, 'manual'], [2025, 73263, null, 'analyzer']]);
  assert.equal(exp.cashFlows![0].accountTag, 'TS-R');
  const file = JSON.parse(JSON.stringify(exp));

  // The other machine: none of it.
  for (const t of ['fills', 'closed_trades', 'tax_prior_1256', 'cash_flows', 'portfolio_snapshots']) db.prepare(`DELETE FROM ${t}`).run();
  let r = importHistory(file);
  assert.deepEqual([r.added, r.cashFlowsAdded, r.fillsAdded, r.fillConflicts, r.taxPriorAdded, r.taxPriorUpdated], [1, 1, 2, 0, 2, 0]);
  assert.deepEqual(r.closedTradesRebuilt, ['tradestation']);
  const lot = db.prepare('SELECT trade_id, realized_pnl FROM closed_trades').get() as { trade_id: string; realized_pnl: number };
  assert.deepEqual(lot, { trade_id: 'tradestation-o1-c1', realized_pnl: 198 }, '(12 − 10) × 100 less $2 of fees');
  assert.equal((db.prepare('SELECT account_tag FROM cash_flows').get() as { account_tag: string }).account_tag, 'TS-R');
  const again = exportHistory();
  assert.deepEqual(again.fills, exp.fills, 'fills come back as they left');
  assert.deepEqual(again.taxPrior1256, exp.taxPrior1256, 'prior-year rows come back as they left');

  // Importing the same file twice adds nothing and rebuilds nothing.
  r = importHistory(file);
  assert.deepEqual([r.fillsAdded, r.fillsEnriched, r.fillConflicts, r.taxPriorAdded, r.taxPriorUpdated, r.taxPriorConflicts.length, r.closedTradesRebuilt.length], [0, 0, 0, 0, 0, 0, 0]);

  // A fill stored without fees (before 2026-11-20) takes the file's; a differing fill is kept local.
  db.prepare(`UPDATE fills SET fees = NULL WHERE fill_id = 'tradestation-o1'`).run();
  const changed = JSON.parse(JSON.stringify(file));
  changed.fills[1].price = 13;
  r = importHistory(changed);
  assert.deepEqual([r.fillsEnriched, r.fillConflicts], [1, 1]);
  assert.equal((db.prepare(`SELECT price FROM fills WHERE fill_id = 'tradestation-c1'`).get() as { price: number }).price, 12);
  r = importHistory(changed, { overwrite: true });
  assert.equal((db.prepare(`SELECT price FROM fills WHERE fill_id = 'tradestation-c1'`).get() as { price: number }).price, 13);
  assert.equal((db.prepare('SELECT realized_pnl FROM closed_trades').get() as { realized_pnl: number }).realized_pnl, 298, 'rebuilt at the new price');

  // A fill missing here inside this machine's own history for the account is a bust its sync removed
  // (no tombstone): never resurrected unless `overwrite`. Older history and other accounts still come in.
  db.prepare(`DELETE FROM fills WHERE fill_id = 'tradestation-c1'`).run();
  const older = JSON.parse(JSON.stringify(file));
  older.fills.push(
    { ...older.fills[0], fillId: 'tradestation-p0', time: '2026-02-02T15:00:00.000Z', etDate: '2026-02-02', seq: 3 },
    { ...older.fills[0], fillId: 'tradestation-x1', accountId: 'A2', accountTag: 'TS-R', seq: 4 },
  );
  r = importHistory(older);
  assert.deepEqual([r.fillsAdded, r.fillsSkipped, r.fillConflicts], [2, 1, 0], 'p0 predates A1\'s first stored fill; A2 has none here; c1 (3/5) is inside A1\'s history');
  assert.equal(db.prepare(`SELECT COUNT(*) FROM fills WHERE fill_id = 'tradestation-c1'`).pluck().get(), 0, 'the bust stays removed');
  r = importHistory(older, { overwrite: true });
  assert.deepEqual([r.fillsAdded, r.fillsSkipped], [1, 0], 'overwrite takes the file\'s fill');

  // Prior-year figures: typed in by hand outranks the analyzer's; a hand-typed row is never replaced by the analyzer's.
  const tax = JSON.parse(JSON.stringify(file));
  tax.taxPrior1256 = [
    { year: 2024, net: -4000, capitalGainNet: 40000, source: 'analyzer', note: null, updatedAt: null },
    { year: 2025, net: 70000, capitalGainNet: 90000, source: 'manual', note: 'amended', updatedAt: '2026-11-21 08:00:00' },
  ];
  tax.fills = [];
  r = importHistory(tax);
  assert.deepEqual([r.taxPriorUpdated, r.taxPriorConflicts], [1, [2024]]);
  const rows = () => db.prepare('SELECT year, net, capital_gain_net, source FROM tax_prior_1256 ORDER BY year').all();
  assert.deepEqual(rows(), [
    { year: 2024, net: -5000, capital_gain_net: 40000, source: 'manual' },
    { year: 2025, net: 70000, capital_gain_net: 90000, source: 'manual' },
  ]);
  r = importHistory(tax, { overwrite: true });
  assert.equal(r.taxPriorUpdated, 1);
  assert.deepEqual((rows()[0] as { net: number }).net, -4000);

  // A v3 file (no fills, no tax rows) still imports.
  const v3 = { format: file.format, version: 3, exportedAt: file.exportedAt, snapshots: file.snapshots };
  r = importHistory(v3);
  assert.deepEqual([r.unchanged, r.fillsAdded, r.taxPriorAdded], [1, 0, 0]);
  // Malformed rows are skipped, never written.
  r = importHistory({ ...file, fills: [{ fillId: 'x', broker: 'tradestation' }, null], taxPrior1256: [{ year: 'soon', net: 1, source: 'manual' }, { year: 2023, net: 5, source: 'cpa' }] });
  assert.deepEqual([r.fillsAdded, r.taxPriorAdded], [0, 0]);
});
