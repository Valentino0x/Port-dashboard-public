import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import (dotenv never
// overrides a variable that is already set, even to '').
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-trade-sync-window-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';

const TS_R = '10000001';
const TS_M = '10000002';
const SC_4K = '20000001';
const SC_M = '20000002';

type Side = 'Buy' | 'Sell' | 'SellShort' | 'BuyToCover';
const ts = (id: string, account: string, symbol: string, oc: 'Open' | 'Close', side: Side, qty: number, price: number, time: string, fee = 0): TSOrder => ({
  OrderID: id, AccountID: account, Symbol: symbol, Description: `${side} ${symbol}`, AssetType: 'STOCK',
  Quantity: String(qty), FilledQuantity: String(qty), FilledPrice: String(price), Status: 'FLL', CommissionFee: String(fee),
  OpenedDateTime: time, ClosedDateTime: time, OrderType: 'Market', Side: side, TimeInForce: 'DAY',
  Legs: [{ Symbol: symbol, ExecQuantity: String(qty), ExecutionPrice: String(price), AssetType: 'STOCK', OpenOrClose: oc, BuyOrSell: side }],
});
// Schwab: amount signed (+ bought), cost = cash (− paid), fees = |netAmount − cost|, times "+0000".
const sc = (id: number, account: string, symbol: string, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string, fee = 0): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price - fee, description: `${symbol} trade`, accountNumber: account,
  transferItems: [{ instrument: { symbol, assetType: 'EQUITY' }, positionEffect: effect, amount, cost: -amount * price, price }],
});

interface Pull { today?: string; ts?: TSOrder[]; tsFrom?: string; tsComplete?: string[]; sc?: SchwabTransaction[]; scFrom?: string; scComplete?: string[] }
const input = (p: Pull) => ({
  today: p.today ?? '2026-11-20',
  tradestation: { windowStart: p.tsFrom ?? '2026-01-01', orders: p.ts ?? [], completeAccounts: p.tsComplete ?? [TS_R, TS_M] },
  schwab: { windowStart: p.scFrom ?? '2026-01-01', txns: p.sc ?? [], completeAccounts: p.scComplete ?? [SC_4K, SC_M] },
});

async function fresh() {
  const { getDb } = await import('../src/db/schema');
  const db = getDb();
  db.exec('DELETE FROM fills; DELETE FROM closed_trades;');
  const { applyTradeSync } = await import('../src/history/trade-sync');
  const run = (p: Pull) => applyTradeSync(input(p));
  const trades = () => db.prepare(
    'SELECT id, trade_id, account_id, symbol, quantity, open_date, close_date, cost_basis, proceeds, realized_pnl, side FROM closed_trades ORDER BY trade_id',
  ).all() as any[];
  const fills = () => db.prepare('SELECT * FROM fills ORDER BY fill_id').all() as any[];
  const fillIds = () => fills().map((f) => f.fill_id as string);
  const trade = (sym: string) => trades().filter((t) => t.symbol === sym);
  return { db, run, trades, fills, fillIds, trade };
}

test('window: a year back, never before January 1 of last year, clamped to the broker', async () => {
  const { syncWindowStart, FILL_HISTORY_START, HISTORY_DAYS } = await import('../src/history/trade-sync');
  assert.equal(syncWindowStart('2026-11-20', 365), '2025-11-20');
  assert.equal(syncWindowStart('2027-01-05', 365), '2026-01-05', 'a January sync still sees December');
  assert.equal(syncWindowStart('2027-01-05', 90), '2026-10-07', 'clamped to a 90-day broker');
  assert.equal(syncWindowStart('2025-01-01', 365), '2024-01-02', 'leap year: a year back is the later bound');
  assert.equal(syncWindowStart('2028-01-01', 365), '2027-01-01');
  // Never before the first day fills were kept: 2026 fetches exactly what it did.
  assert.equal(syncWindowStart('2026-11-20', 365, FILL_HISTORY_START), '2026-01-01');
  assert.equal(syncWindowStart('2027-01-01', 365, FILL_HISTORY_START), '2026-01-01');
  assert.equal(syncWindowStart('2027-01-05', 365, FILL_HISTORY_START), '2026-01-05');
  // Schwab stays inside a year even counting the UTC-midnight start; still reaches December.
  assert.ok(HISTORY_DAYS.schwab <= 363);
  assert.equal(syncWindowStart('2027-03-10', HISTORY_DAYS.schwab, FILL_HISTORY_START), '2026-03-15');
  assert.ok(syncWindowStart('2027-01-05', HISTORY_DAYS.schwab, FILL_HISTORY_START) < '2026-12-01');
});

test('removals reach back only BUST_WINDOW_DAYS, and never into the window edge', async () => {
  const { removalFrom, BUST_WINDOW_DAYS, WINDOW_EDGE_DAYS } = await import('../src/history/trade-sync');
  assert.equal(BUST_WINDOW_DAYS, 30);
  assert.equal(removalFrom('2026-01-01', '2026-11-20'), '2026-10-21');
  assert.equal(removalFrom('2026-01-01', '2026-01-20'), `2026-01-0${1 + WINDOW_EDGE_DAYS}`);
  assert.equal(removalFrom('2026-01-05', '2027-01-05'), '2026-12-06');
});

test('New Year: fills and trades older than the fetch window survive a re-sync', async () => {
  const { run, trade, fillIds } = await fresh();
  // December 2026: the broker still serves all of 2026.
  run({ today: '2026-12-30', tsFrom: '2026-01-01', ts: [
    ts('1', TS_R, 'AAA', 'Open', 'Buy', 100, 10, '2026-02-10T15:00:00Z', 1),
    ts('2', TS_R, 'AAA', 'Close', 'Sell', 100, 12, '2026-02-12T15:00:00Z', 1),
    ts('3', TS_R, 'BBB', 'Open', 'Buy', 10, 50, '2026-12-01T15:00:00Z'),
    ts('4', TS_R, 'CCC', 'Open', 'Buy', 10, 20, '2026-12-28T15:00:00Z'), // busted a week later
    ts('6', TS_R, 'DDD', 'Open', 'Buy', 10, 20, '2026-11-02T15:00:00Z'), // a month later, no longer served
  ] });
  assert.equal(trade('AAA').length, 1);
  assert.equal(trade('AAA')[0].realized_pnl, 198);

  // January 2027, a broker whose window now starts in June: February is gone
  // from the fetch, CCC was busted, DDD isn't served any more, BBB closed.
  run({ today: '2027-01-05', tsFrom: '2026-06-01', ts: [
    ts('3', TS_R, 'BBB', 'Open', 'Buy', 10, 50, '2026-12-01T15:00:00Z'),
    ts('5', TS_R, 'BBB', 'Close', 'Sell', 10, 55, '2027-01-04T15:00:00Z'),
  ] });
  const aaa = trade('AAA');
  assert.equal(aaa.length, 1, 'the February round trip is still in the book');
  assert.equal(aaa[0].realized_pnl, 198, 'with its fees');
  assert.equal(aaa[0].close_date, '2026-02-12');
  assert.ok(fillIds().includes('tradestation-1-0'), 'the February open fill is still stored');
  assert.ok(!fillIds().includes('tradestation-4-0'), 'a recent fill the broker no longer reports is dropped (a bust)');
  assert.ok(fillIds().includes('tradestation-6-0'), 'an older one is kept: busts are recent, short answers are not busts');
  assert.equal(trade('BBB')[0].realized_pnl, 50);
});

test('year boundary: a December 31 open matches its January 2 close', async () => {
  const { syncWindowStart } = await import('../src/history/trade-sync');
  const { run, trade } = await fresh();
  // TradeStation: the January sync's window (a year back) still reaches December.
  run({ today: '2027-01-02', tsFrom: syncWindowStart('2027-01-02', 365), ts: [
    ts('10', TS_M, 'MMM', 'Open', 'Buy', 50, 100, '2026-12-31T15:00:00Z', 0.5),
    ts('11', TS_M, 'MMM', 'Close', 'Sell', 50, 104, '2027-01-02T15:00:00Z', 0.5),
  ] });
  const m = trade('MMM');
  assert.equal(m.length, 1);
  assert.deepEqual([m[0].open_date, m[0].close_date, m[0].realized_pnl], ['2026-12-31', '2027-01-02', 199]);

  // Schwab: the open was stored by the December sync; January's fetch (a
  // short window) returns only the close. The stored open still pairs.
  run({ today: '2026-12-31', scFrom: '2026-12-01', sc: [sc(900, SC_M, 'NNN', 'OPENING', -20, 30, '2026-12-31T20:59:00+0000')] });
  run({ today: '2027-01-02', scFrom: '2027-01-01', sc: [sc(901, SC_M, 'NNN', 'CLOSING', 20, 25, '2027-01-02T15:00:00+0000', 1.3)] });
  const n = trade('NNN');
  assert.equal(n.length, 1);
  assert.deepEqual([n[0].side, n[0].open_date, n[0].close_date], ['short', '2026-12-31', '2027-01-02']);
  assert.ok(Math.abs(n[0].realized_pnl - (100 - 1.3)) < 1e-9);
});

test('re-sync is idempotent: same fills, same trades, nothing rewritten', async () => {
  const { run, trades, fills } = await fresh();
  const p: Pull = {
    ts: [
      ts('20', TS_R, 'AAA', 'Open', 'Buy', 100, 10, '2026-03-02T15:00:00Z', 1),
      ts('21', TS_R, 'AAA', 'Open', 'Buy', 50, 11, '2026-03-03T15:00:00Z', 1),
      ts('22', TS_R, 'AAA', 'Close', 'Sell', 120, 12, '2026-03-04T15:00:00Z', 1),
      ts('23', TS_M, 'SSS', 'Open', 'SellShort', 30, 40, '2026-11-01T15:00:00Z'),
      ts('24', TS_M, 'SSS', 'Close', 'BuyToCover', 30, 38, '2026-11-02T15:00:00Z'),
    ],
    sc: [
      sc(100, SC_4K, 'QQQ', 'OPENING', 5, 400, '2026-11-01T14:00:00+0000', 0.1),
      sc(101, SC_4K, 'QQQ', 'CLOSING', -5, 410, '2026-11-02T14:00:00+0000', 0.1),
    ],
  };
  const n1 = run(p);
  const t1 = trades();
  const f1 = fills().map(({ seq, ...f }) => f);
  const n2 = run(p);
  assert.equal(n2, n1);
  assert.deepEqual(trades(), t1, 'same rows, same ids: nothing deleted and re-inserted');
  assert.deepEqual(fills().map(({ seq, ...f }) => f), f1);
  assert.equal(t1.length, 4); // AAA: 50 + 70 (LIFO), SSS, QQQ
});

test('a broker that returns nothing changes nothing', async () => {
  const { run, trades, fills } = await fresh();
  run({
    ts: [ts('30', TS_R, 'AAA', 'Open', 'Buy', 1, 10, '2026-11-01T15:00:00Z'), ts('31', TS_R, 'AAA', 'Close', 'Sell', 1, 11, '2026-11-02T15:00:00Z')],
    sc: [sc(200, SC_M, 'XYZ', 'OPENING', 1, 10, '2026-11-01T15:00:00+0000'), sc(201, SC_M, 'XYZ', 'CLOSING', -1, 9, '2026-11-02T15:00:00+0000')],
  });
  const t = trades();
  const f = fills();
  assert.equal(t.length, 2);
  run({}); // both brokers empty, every account "complete"
  assert.deepEqual(trades(), t);
  assert.deepEqual(fills(), f);
});

test('an account whose fetch failed keeps its fills; a complete one drops busts', async () => {
  const { run, fillIds, trade } = await fresh();
  run({ today: '2026-07-02', ts: [
    ts('40', TS_R, 'AAA', 'Open', 'Buy', 1, 10, '2026-07-01T15:00:00Z'),
    ts('41', TS_R, 'AAA', 'Close', 'Sell', 1, 12, '2026-07-02T15:00:00Z'),
    ts('42', TS_M, 'BBB', 'Open', 'Buy', 1, 10, '2026-07-01T15:00:00Z'),
    ts('43', TS_M, 'BBB', 'Close', 'Sell', 1, 13, '2026-07-02T15:00:00Z'),
  ] });
  // TS-M's history request failed (only today's order came back); TS-R was
  // complete and its 07-02 close was busted.
  run({ today: '2026-07-06', tsComplete: [TS_R], ts: [
    ts('40', TS_R, 'AAA', 'Open', 'Buy', 1, 10, '2026-07-01T15:00:00Z'),
    ts('44', TS_M, 'BBB', 'Open', 'Buy', 1, 10, '2026-07-06T15:00:00Z'),
  ] });
  const ids = fillIds();
  assert.ok(ids.includes('tradestation-42-0') && ids.includes('tradestation-43-0'), 'TS-M kept what it had');
  assert.ok(ids.includes('tradestation-44-0'), 'and gained what came back');
  assert.ok(!ids.includes('tradestation-41-0'), 'the busted TS-R close is gone');
  assert.equal(trade('BBB').length, 1);
  assert.equal(trade('AAA').length, 0);
});

test('a short answer marked complete removes nothing', async () => {
  const { run, fillIds, trades } = await fresh();
  // Nine round trips Feb–Oct and three in the last month.
  const history: TSOrder[] = [];
  for (let m = 2; m <= 10; m++) {
    const mm = String(m).padStart(2, '0');
    history.push(ts(`h${m}o`, TS_R, `S${m}`, 'Open', 'Buy', 1, 10, `2026-${mm}-10T15:00:00Z`));
    history.push(ts(`h${m}c`, TS_R, `S${m}`, 'Close', 'Sell', 1, 11, `2026-${mm}-12T15:00:00Z`));
  }
  for (const d of ['02', '05', '09']) {
    history.push(ts(`r${d}o`, TS_R, `R${d}`, 'Open', 'Buy', 1, 10, `2026-11-${d}T15:00:00Z`));
    history.push(ts(`r${d}c`, TS_R, `R${d}`, 'Close', 'Sell', 1, 12, `2026-11-${d}T16:00:00Z`));
  }
  run({ ts: history });
  const before = { fills: fillIds(), trades: trades() };
  assert.equal(before.trades.length, 12);
  // TradeStation's history came back empty (no error, so "complete"), and
  // today's endpoint returned one order.
  run({ ts: [ts('t1', TS_R, 'NEW', 'Open', 'Buy', 1, 10, '2026-11-20T15:00:00Z')] });
  assert.deepEqual(fillIds().filter((id) => id !== 'tradestation-t1-0'), before.fills, 'no stored fill removed');
  assert.deepEqual(trades(), before.trades, 'no closed trade removed');
});

test('fills near the window start are never removed', async () => {
  const { WINDOW_EDGE_DAYS } = await import('../src/history/trade-sync');
  const { run, fillIds } = await fresh();
  run({ today: '2026-06-20', tsFrom: '2026-01-01', ts: [ts('50', TS_R, 'EDG', 'Open', 'Buy', 1, 10, '2026-06-03T15:00:00Z'), ts('51', TS_R, 'ZZZ', 'Open', 'Buy', 1, 10, '2026-06-15T15:00:00Z')] });
  assert.ok(WINDOW_EDGE_DAYS >= 2);
  // A fetch starting 06-01 that doesn't return the 06-03 fill (date filters
  // disagree at the edge): kept, though it's well inside BUST_WINDOW_DAYS.
  run({ today: '2026-06-20', tsFrom: '2026-06-01', ts: [ts('51', TS_R, 'ZZZ', 'Open', 'Buy', 1, 10, '2026-06-15T15:00:00Z')] });
  assert.ok(fillIds().includes('tradestation-50-0'));
});

// What the sync before 2026-11-20 left: fills without fees, and lots whose P&L has them.
async function seedLegacy(db: any) {
  const { replaceBrokerFills } = await import('../src/db/fills');
  const base = { broker: 'schwab', accountId: SC_4K, accountTag: 'SC-4k', symbol: 'OLD', assetType: 'equity', quantity: 10, multiplier: 1 };
  replaceBrokerFills('schwab', [
    { ...base, fillId: 'schwab-300', effect: 'open', side: 'buy', price: 10, time: '2026-08-03T14:00:00.000Z', etDate: '2026-08-03' },
    { ...base, fillId: 'schwab-301', effect: 'close', side: 'sell', price: 12, time: '2026-08-04T14:00:00.000Z', etDate: '2026-08-04' },
    { ...base, symbol: 'OPN', fillId: 'schwab-310', effect: 'open', side: 'buy', price: 50, time: '2026-08-05T14:00:00.000Z', etDate: '2026-08-05' },
  ]);
  for (const r of db.prepare('SELECT fill_id FROM fills').all()) assert.equal((db.prepare('SELECT fees FROM fills WHERE fill_id = ?').get(r.fill_id) as any).fees, null);
  db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, side)
    VALUES ('schwab-300-301', ?, 'SC-4k', 'schwab', 'OLD', 'equity', 10, '2026-08-03', '2026-08-04', 120, 100, 19.5, 'long')`).run(SC_4K);
}

test('fills stored before fees were recorded keep their lots\' fees until a fetch brings them', async () => {
  const { db, run, trade } = await fresh();
  await seedLegacy(db);
  // SC-4k's fetch failed part-way; something else came back.
  run({ scComplete: [SC_M], sc: [sc(302, SC_4K, 'NEW', 'OPENING', 1, 5, '2026-11-19T15:00:00+0000')] });
  assert.equal(trade('OLD')[0].realized_pnl, 19.5, 'kept, not rebuilt without fees');

  // A complete fetch brings the fees: rebuilt from them.
  run({ sc: [
    sc(300, SC_4K, 'OLD', 'OPENING', 10, 10, '2026-08-03T14:00:00+0000', 0.25),
    sc(301, SC_4K, 'OLD', 'CLOSING', -10, 12, '2026-08-04T14:00:00+0000', 0.25),
    sc(302, SC_4K, 'NEW', 'OPENING', 1, 5, '2026-11-19T15:00:00+0000'),
  ] });
  assert.equal(trade('OLD')[0].realized_pnl, 19.5);
  assert.equal(trade('OLD')[0].trade_id, 'schwab-300-301');
});

test('an old fill without fees that is never refetched does not freeze its account', async () => {
  const { db, run, trade } = await fresh();
  await seedLegacy(db);
  // Complete fetches that never return the old fills (the broker stopped
  // serving them; too old to be removed): new round trips still land, and a
  // close against the old fee-less open is matched with that open's fee as 0.
  run({ sc: [
    sc(320, SC_4K, 'NEW', 'OPENING', 2, 5, '2026-11-18T15:00:00+0000', 0.1),
    sc(321, SC_4K, 'NEW', 'CLOSING', -2, 6, '2026-11-19T15:00:00+0000', 0.1),
    sc(322, SC_4K, 'OPN', 'CLOSING', -10, 55, '2026-11-19T16:00:00+0000', 0.5),
  ] });
  assert.equal(trade('OLD')[0].realized_pnl, 19.5, 'the old lot keeps its stored P&L');
  assert.ok(Math.abs(trade('NEW')[0].realized_pnl - (2 - 0.2)) < 1e-9, 'a new round trip in the same account lands');
  assert.ok(Math.abs(trade('OPN')[0].realized_pnl - (50 - 0.5)) < 1e-9, 'a new close against an old open lands');
  const n = (db.prepare(`SELECT COUNT(*) FROM fills WHERE fees IS NULL`).pluck().get() as number);
  assert.equal(n, 3, 'the old fills themselves are untouched');
});

test('carryStoredFees: unchanged lot keeps its P&L exactly; a resized one prorates the stored fees', async () => {
  const { carryStoredFees } = await import('../src/db/trades');
  const t = { tradeId: 'x', accountId: SC_4K, accountTag: 'SC-4k', broker: 'schwab', symbol: 'Z', description: null, assetType: 'equity',
    quantity: 10, openDate: '2026-08-03', closeDate: '2026-08-04', proceeds: 120, costBasis: 100, realizedPnL: 20, isShortTerm: null,
    side: 'long' as const, feesUnknown: true };
  const stored = { quantity: 10, cost_basis: 100, proceeds: 120, realized_pnl: 19.1, side: 'long' };
  assert.equal(carryStoredFees(t, stored).trade.realizedPnL, 19.1);
  const half = { ...t, quantity: 5, proceeds: 60, costBasis: 50, realizedPnL: 10 };
  assert.ok(Math.abs(carryStoredFees(half, stored).trade.realizedPnL - (10 - 0.45)) < 1e-9);
  const short = { ...t, side: 'short' as const, proceeds: 100, costBasis: 120 };
  assert.ok(Math.abs(carryStoredFees(short, { ...stored, side: 'short', proceeds: 100, cost_basis: 120, quantity: 20 }).trade.realizedPnL - (20 - 0.45)) < 1e-9);
  assert.equal(carryStoredFees({ ...t, feesUnknown: undefined }, stored).carried, false, 'only fee-less lots');
  assert.equal(carryStoredFees(t, undefined).carried, false);
});

test('same-instant fills match in fetch order, and the stored rebuild equals the direct match', async () => {
  const { run, trade } = await fresh();
  const { matchLifo, parseTSOrders, rebuildClosedTrades } = await import('../src/history/trade-sync');
  const { brokerFills } = await import('../src/db/fills');
  const orders = [
    ts('60', TS_R, 'TIE', 'Open', 'Buy', 10, 10, '2026-09-01T15:00:00Z', 0.3),
    ts('61', TS_R, 'TIE', 'Open', 'Buy', 10, 11, '2026-09-01T15:00:00Z', 0.7),
    ts('62', TS_R, 'TIE', 'Close', 'Sell', 15, 12, '2026-09-02T15:00:00Z', 0.9),
  ];
  run({ ts: orders });
  run({ ts: orders });
  const t = trade('TIE');
  // LIFO: the later-fetched open (61) closes first, then 5 of 60.
  assert.deepEqual(t.map((x) => [x.trade_id, x.quantity]), [['tradestation-60-0-62-0', 5], ['tradestation-61-0-62-0', 10]]);
  const direct = matchLifo(parseTSOrders(orders), 'tradestation');
  assert.deepEqual(rebuildClosedTrades(brokerFills('tradestation'), 'tradestation'), direct);
});

test('Schwab windows: back to back in whole UTC days across DST, at most 60 days, last day included', async () => {
  const { schwabWindows } = await import('../src/brokers/schwab/transactions');
  const day = (s: string) => Date.parse(`${s}T00:00:00Z`) / 86_400_000;
  for (const [start, end] of [['2026-01-06', '2027-01-06'], ['2026-03-07', '2027-03-07'], ['2026-11-13', '2027-11-13'], ['2026-01-01', '2026-03-02']]) {
    const w = schwabWindows(start, end);
    assert.equal(w[0].start, start);
    assert.equal(w[w.length - 1].end, end, `${start}..${end} ends on its last day`);
    for (let i = 0; i < w.length; i++) {
      assert.ok(day(w[i].end) - day(w[i].start) <= 59, 'at most 60 days');
      if (i > 0) assert.equal(day(w[i].start), day(w[i - 1].end) + 1, `no day skipped after ${w[i - 1].end}`);
    }
  }
  assert.deepEqual(schwabWindows('2027-01-01', '2027-01-01'), [{ start: '2027-01-01', end: '2027-01-01' }], 'a one-day range is fetched');
});

test('TradeStation: an Errors entry on either endpoint makes the account incomplete', async () => {
  const { fetchTSFilledOrdersForSync } = await import('../src/brokers/tradestation/orders');
  const order = ts('70', TS_R, 'AAA', 'Open', 'Buy', 1, 10, '2026-11-02T15:00:00Z');
  const fake = (bad: { history?: string; today?: string }) => (async (p: string) => {
    const acct = p.split('/')[3];
    const isHistory = p.endsWith('/historicalorders');
    const errs = (isHistory ? bad.history : bad.today) === acct ? [{ AccountID: acct, Error: 'FAILED', Message: 'x' }] : undefined;
    return { Orders: acct === TS_R && isHistory ? [order] : [], ...(errs ? { Errors: errs } : {}) };
  }) as any;
  const ok = await fetchTSFilledOrdersForSync('2026-01-01', fake({}));
  assert.deepEqual(ok.completeAccounts.sort(), [TS_R, TS_M].sort());
  assert.equal(ok.orders.length, 1);
  assert.deepEqual((await fetchTSFilledOrdersForSync('2026-01-01', fake({ history: TS_M }))).completeAccounts, [TS_R]);
  assert.deepEqual((await fetchTSFilledOrdersForSync('2026-01-01', fake({ today: TS_R }))).completeAccounts, [TS_M]);
});
