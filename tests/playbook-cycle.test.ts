import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The A1 import cycle (round-trips → playbook/rollup → trades-data → trades →
// discipline/ledger, db/trip-context → round-trips) loaded from its other
// risky end: discipline/ledger first, then db/trip-context, before any other
// src/ module. None of them may call an import while loading; if one did, an
// import below would throw. Scratch database, no relay, no network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-cycle-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';

const TS_R = '10000001';

let closeDb: typeof import('../src/db/schema').closeDb;

before(async () => {
  await import('../src/discipline/ledger');
  await import('../src/db/trip-context');
  const { getDb } = await import('../src/db/schema');
  ({ closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  const { setMarksLoader } = await import('../src/playbook/trades-data');
  setMarksLoader(async () => null);
});

after(() => {
  closeDb?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

const tso = (id: string, time: string, oc: 'Open' | 'Close', px: number): TSOrder => ({
  OrderID: id, AccountID: TS_R, Symbol: 'CYC', Description: 'CYC', AssetType: 'STOCK', Quantity: '100', FilledQuantity: '100',
  FilledPrice: String(px), Status: 'FLL', CommissionFee: '0', OpenedDateTime: time, ClosedDateTime: time, OrderType: 'Limit',
  Side: oc === 'Open' ? 'Buy' : 'Sell', TimeInForce: 'DAY',
  Legs: [{ Symbol: 'CYC', ExecQuantity: '100', ExecutionPrice: String(px), AssetType: 'STOCK', OpenOrClose: oc, BuyOrSell: oc === 'Open' ? 'Buy' : 'Sell' }],
});

test('loaded ledger-first, the round trips, the trade book and the Playbook labels all answer', async () => {
  const { applyTradeSync } = await import('../src/history/trade-sync');
  applyTradeSync({
    today: '2026-11-24',
    tradestation: { windowStart: '2026-01-01', orders: [tso('6001', '2026-11-16T15:00:00Z', 'Open', 10), tso('6002', '2026-11-16T16:00:00Z', 'Close', 11)], completeAccounts: [TS_R] },
    schwab: { windowStart: '2026-01-01', txns: [], completeAccounts: [] },
  });
  const { getRoundTrips } = await import('../src/db/round-trips');
  const { listTrades } = await import('../src/playbook/trades-data');
  const { playbookTripLabels } = await import('../src/playbook/rollup');
  const trips = getRoundTrips({ year: 2026 }).trips;
  assert.equal(trips.length, 1);
  const trades = listTrades({}).trades;
  assert.equal(trades.length, 1);
  assert.deepEqual(trips[0].playbookKeys, [trades[0].key]);
  assert.deepEqual(playbookTripLabels().get(trips[0].key), { setup: null, grade: null, mixed: false, keys: [trades[0].key] });
});
