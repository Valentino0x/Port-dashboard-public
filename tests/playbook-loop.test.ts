import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`, the first of them
// src/db/round-trips: the A1 import cycle's risky order (round-trips →
// playbook/rollup → trades-data → trades → round-trips). Fills go in through
// applyTradeSync; no marks, no network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-loop-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';
import type { PositionPlan } from '../src/db/position-plans';
import type { HeatData, PositionHeat } from '../src/risk/heat';
import type { TradeSummary } from '../src/playbook/trade-types';

const TS_R = '10000001';
const TS_M = '10000002';
const SC_M = '20000002';

let RT: typeof import('../src/db/round-trips');
let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let OS: typeof import('../src/playbook/observed-stops');
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let server: http.Server;
let base = '';

before(async () => {
  RT = await import('../src/db/round-trips');
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  OS = await import('../src/playbook/observed-stops');
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  T.setMarksLoader(async () => null);
  const { reportCardRouter } = await import('../src/server/reportcard');
  const { playbookRouter } = await import('../src/server/playbook');
  const app = express();
  app.use(express.json());
  app.use('/', reportCardRouter);
  app.use('/', playbookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  sync('2026-11-24');
  seedChecklist();
  pullback = (await req('POST', '/api/playbook/setups', { name: 'Pullback' })).json.id;
  breakout = (await req('POST', '/api/playbook/setups', { name: 'Breakout' })).json.id;
  respected = Number((await req('POST', '/api/reportcard/tags', { name: 'respected stop', kind: 'good' })).json.id);
});

after(() => {
  server?.close();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const enc = encodeURIComponent;

// ── Broker payloads ──

type Side = 'Buy' | 'Sell' | 'SellShort' | 'BuyToCover';
interface Leg { sym: string; option?: boolean; oc: 'Open' | 'Close'; side: Side; qty: number; px: number }
const tso = (id: string, account: string, time: string, legs: Leg[]): TSOrder => ({
  OrderID: id, AccountID: account, Symbol: legs[0].sym, Description: `${legs[0].side} ${legs[0].sym}`,
  AssetType: legs[0].option ? 'STOCKOPTION' : 'STOCK', Quantity: String(legs[0].qty), FilledQuantity: String(legs[0].qty),
  FilledPrice: String(legs[0].px), Status: 'FLL', CommissionFee: '0', OpenedDateTime: time, ClosedDateTime: time,
  OrderType: 'Limit', Side: legs[0].side, TimeInForce: 'DAY',
  Legs: legs.map((l) => ({
    Symbol: l.sym, ExecQuantity: String(l.qty), ExecutionPrice: String(l.px), AssetType: l.option ? 'STOCKOPTION' : 'STOCK',
    OpenOrClose: l.oc, BuyOrSell: l.side,
  })),
});
let oid = 7000;
/** One TS-R stock order, `hhmm` UTC, 100 shares unless `qty`. */
const order = (sym: string, day: string, hhmm: string, oc: 'Open' | 'Close', px: number, qty = 100, account = TS_R) =>
  tso(String(++oid), account, `${day}T${hhmm}:00Z`, [{ sym, oc, side: oc === 'Open' ? 'Buy' : 'Sell', qty, px }]);
/** Bought 10:00 ET, sold 11:00 ET (EST: 15:00Z, 16:00Z). */
const roundTrip = (sym: string, day: string, open: number, close: number) =>
  [order(sym, day, '15:00', 'Open', open), order(sym, day, '16:00', 'Close', close)];

const orders: TSOrder[] = [
  // Observed stops: an open TS-M leg, an open option leg.
  order('OPN', '2026-11-20', '15:00', 'Open', 30, 100, TS_M),
  tso(String(++oid), TS_M, '2026-11-20T15:05:00Z', [{ sym: 'OPT 261218C50', option: true, oc: 'Open', side: 'Buy', qty: 1, px: 2 }]),
  // The stop order.
  ...roundTrip('OBS1', '2026-11-16', 50, 52),
  ...roundTrip('OBS2', '2026-11-17', 50, 52),
  order('OBS3', '2026-11-18', '15:00', 'Open', 50), order('OBS3', '2026-11-20', '16:00', 'Close', 52),
  tso('8100', TS_R, '2026-11-18T15:00:00Z', [
    { sym: 'SPRD 261218C100', option: true, oc: 'Open', side: 'Buy', qty: 1, px: 5 },
    { sym: 'SPRD 261218C110', option: true, oc: 'Open', side: 'Sell', qty: 1, px: 2 },
  ]),
  ...roundTrip('NOROW', '2026-11-16', 20, 21),
  // A plan saved for October's PLN position, still on file when PLN is bought again in November.
  order('PLN', '2026-10-01', '14:00', 'Open', 100, 100, TS_M), order('PLN', '2026-10-02', '14:00', 'Close', 101, 100, TS_M),
  order('PLN', '2026-11-18', '15:00', 'Open', 180, 100, TS_M),
  // C3.
  ...roundTrip('SIPC', '2026-11-17', 40, 41),
  ...roundTrip('TG1', '2026-11-16', 10, 11),
  ...roundTrip('TG2', '2026-11-17', 10, 9),
  ...roundTrip('TG3', '2026-11-18', 10, 12),
  // A1: two Playbook trades in one round trip (flat at 11:00 ET, in again at 12:00), and a control on a rising chart.
  ...roundTrip('RTP', '2026-11-16', 10, 11),
  order('RTP', '2026-11-16', '17:00', 'Open', 10.5), order('RTP', '2026-11-16', '18:00', 'Close', 11.5),
  ...roundTrip('CTL', '2026-11-16', 10, 11),
];
// Schwab sends OCC option symbols padded with spaces; one transaction per execution, amount signed (+ bought).
const OCC = 'MSFT  261218P00490000';
const txns: SchwabTransaction[] = [];
const scOpt = (id: number, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price * 100, description: `${OCC} trade`, accountNumber: SC_M, orderId: id,
  transferItems: [{ instrument: { symbol: OCC, assetType: 'OPTION' }, positionEffect: effect, amount, cost: -amount * price * 100, price }],
});
const sync = (today: string) => applyTradeSync({
  today,
  tradestation: { windowStart: '2026-01-01', orders, completeAccounts: [TS_R, TS_M] },
  schwab: { windowStart: '2026-01-01', txns, completeAccounts: [] },
});

let pullback = 0;
let breakout = 0;
let respected = 0;
const tradeOf = (symbol: string): TradeSummary => {
  const t = T.listTrades({ limit: 2000 }).trades.find((x) => x.symbol === symbol);
  assert.ok(t, `no trade in ${symbol}`);
  return t;
};

// ── The checklist rows the plan stop and C3 read ──

const AT = '2026-11-16T12:00:00.000Z';
const sessions = new Map<string, number>();
let sipId = 0;
function seedChecklist(): void {
  const db = getDb();
  const tpl = Number(db.prepare("INSERT INTO checklist_templates (kind, version, created_at, updated_at) VALUES ('daily', 1, ?, ?)").run(AT, AT).lastInsertRowid);
  for (const d of ['2026-11-16', '2026-11-17', '2026-11-18']) {
    sessions.set(d, Number(db.prepare(`INSERT INTO checklist_sessions (kind, session_date, template_id, template_version, created_by, created_at, updated_at)
      VALUES ('daily', ?, ?, 1, 'cron', ?, ?)`).run(d, tpl, AT, AT).lastInsertRowid));
  }
}
function sip(date: string, ticker: string, o: Record<string, unknown>): void {
  const cols = { status: 'active', source: 'user', a_list: 0, targets_json: '[]', ...o } as Record<string, unknown>;
  const keys = Object.keys(cols);
  getDb().prepare(`INSERT INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, sort_order, created_at, updated_at, ${keys.join(', ')})
    VALUES (?, ?, 'daily', ?, ?, ?, ?, ?, ${keys.map(() => '?').join(', ')})`)
    .run(`sip-${++sipId}`, sessions.get(date)!, date, ticker, sipId * 10, AT, AT, ...keys.map((k) => cols[k] as never));
}
function observe(legKey: string, symbol: string, stop: number, seenAt: string, account = TS_R): void {
  getDb().prepare(`INSERT INTO playbook_observed_stops (leg_key, account_id, symbol, stop, source, quantity, seen_at)
    VALUES (?, ?, ?, ?, 'broker', 100, ?)`).run(legKey, account, symbol, stop, seenAt);
}

// ── D15: recording ──

const pos = (o: Partial<PositionHeat>): PositionHeat => ({
  id: o.symbol ?? 'x', accountId: TS_M, accountTag: 'TS-M', symbol: 'OPN', underlying: 'OPN', assetType: 'equity', side: 'long',
  quantity: 100, currentPrice: 30, averageCost: 30, multiplier: 1, exposure: 3000, exposurePct: 1, stop: null, stopSource: null,
  stopCoveredQty: null, target: null, targetSource: null, riskIfStopped: null, riskPct: null, initialRisk: null, rNow: null,
  rToTarget: null, daysHeld: 0, daysHeldApprox: false, openPnL: 0, dayPnL: 0, plan: null, breaches: [], ...o,
});
const heatOf = (positions: PositionHeat[]) => ({ positions } as unknown as HeatData);
const rowsOf = (symbol: string) => getDb().prepare('SELECT leg_key, stop, source, seen_at FROM playbook_observed_stops WHERE symbol = ?').all(symbol) as
  { leg_key: string; stop: number; source: string; seen_at: string }[];

test('observed stops: the first stop seen on an open leg is kept; a plan stop on an option and a position with no open leg are not', () => {
  const now = new Date('2026-11-20T15:30:00.000Z');
  assert.equal(OS.recordObservedStops(heatOf([pos({ stop: 28, stopSource: 'broker' })]), now), 1);
  assert.equal(OS.recordObservedStops(heatOf([pos({ stop: 27.5, stopSource: 'broker' })]), new Date('2026-11-20T16:30:00.000Z')), 0);
  const [row] = rowsOf('OPN');
  assert.deepEqual([row.leg_key, row.stop, row.source, row.seen_at], [tradeOf('OPN').key, 28, 'broker', now.toISOString()], 'the first one stays');

  const opt = { symbol: 'OPT 261218C50', underlying: 'OPT', assetType: 'option' as const };
  assert.equal(OS.recordObservedStops(heatOf([pos({ ...opt, stop: 48, stopSource: 'plan' })]), now), 0, "a plan stop on an option may be the underlying's price");
  assert.equal(OS.recordObservedStops(heatOf([pos({ symbol: 'NOLEG', underlying: 'NOLEG', stop: 9, stopSource: 'broker' })]), now), 0);
  assert.equal(OS.recordObservedStops(heatOf([pos({ stop: 28, stopSource: 'premium' }), pos({ side: 'short', stop: 32, stopSource: 'broker' })]), now), 0,
    'a premium "stop" and the wrong side never count');
  assert.equal(OS.recordObservedStops(heatOf([pos({ ...opt, stop: 1.2, stopSource: 'broker' })]), now), 1, "a broker stop on the option is the contract's own");
  assert.equal(OS.recordObservedStops(heatOf([])), 0);
});

// ── D15: the stop order R reads ──

const tradeGet = async (key: string) => (await req('GET', `/api/playbook/trades/${enc(key)}`)).json as TradeSummary;

test('stop order: observed alone gives R; a review stop then wins; a Stocks in Play stop wins over both', async () => {
  const k1 = tradeOf('OBS1').key;
  observe(k1, 'OBS1', 49, '2026-11-16T15:01:00.000Z');
  let t = await tradeGet(k1);
  assert.deepEqual([t.stop_source, t.planned_stop, t.risk_usd, t.r], ['observed', 49, 100, 2]);
  assert.deepEqual(t.observed_stop, { stop: 49, source: 'broker', seen_at: '2026-11-16T15:01:00.000Z', used: true, why_unused: null });

  RV.upsertReview(k1, { planned_stop: 49.5 });
  t = await tradeGet(k1);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r], ['review', 49.5, 4]);
  assert.deepEqual([t.observed_stop!.used, t.observed_stop!.why_unused], [false, "the review's stop comes first"]);

  const k2 = tradeOf('OBS2').key;
  sip('2026-11-17', 'OBS2', { direction: 'long', stop: 48, stop_set_at: '2026-11-17T13:00:00.000Z' });
  observe(k2, 'OBS2', 49, '2026-11-17T15:01:00.000Z');
  t = await tradeGet(k2);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r], ['sip', 48, 1]);
  assert.deepEqual([t.observed_stop!.used, t.observed_stop!.why_unused], [false, 'the Stocks in Play stop comes first']);
});

test('stop order: a stop first seen after the entry session is not used; a multi-leg trade shows its row unused; no row is null', async () => {
  const k3 = tradeOf('OBS3').key;
  observe(k3, 'OBS3', 49, '2026-11-19T15:00:00.000Z');
  let t = await tradeGet(k3);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r, t.risk_note], [null, null, null, 'no_stop']);
  assert.deepEqual([t.observed_stop!.used, t.observed_stop!.why_unused], [false, 'first seen 2026-11-19, after the entry session']);

  const spread = T.listTrades({ limit: 2000 }).trades.find((x) => x.leg_count === 2);
  assert.ok(spread, 'the two legs one order opened are one trade');
  observe(spread.key, spread.symbol, 4, '2026-11-18T15:01:00.000Z');
  t = await tradeGet(spread.key);
  assert.equal(t.stop_source, null);
  assert.deepEqual([t.observed_stop!.stop, t.observed_stop!.used, t.observed_stop!.why_unused], [4, false, 'a multi-leg trade takes a typed risk $']);

  t = await tradeGet(tradeOf('NOROW').key);
  assert.equal(t.observed_stop, null);
});

test('observed stops: a plan saved for an earlier position in the symbol is not the new one\'s stop; saved again since it opened, it is', async () => {
  const plan = (updatedAt: string, stopPrice: number): PositionPlan => ({
    accountId: TS_M, symbol: 'PLN', stopPrice, targetPrice: null, note: null, setup: null, updatedAt,
  });
  const pln = (p: PositionPlan) => pos({ symbol: 'PLN', underlying: 'PLN', currentPrice: 181, averageCost: 180, stop: p.stopPrice, stopSource: 'plan', plan: p });
  const key = tradeOf('PLN').key;
  assert.equal(tradeOf('PLN').opened_at, '2026-11-18T15:00:00.000Z', 'the November position');
  // October's plan (SQLite UTC text, as upsertPlan writes it): position_plans keeps it after that position closed.
  assert.equal(OS.recordObservedStops(heatOf([pln(plan('2026-10-01 15:00:00', 95))]), new Date('2026-11-18T15:01:00.000Z')), 0);
  assert.equal(rowsOf('PLN').length, 0);
  let t = await tradeGet(key);
  assert.deepEqual([t.observed_stop, t.stop_source, t.planned_stop, t.risk_usd], [null, null, null, null], 'no R from a stale plan');

  // Saved again for this position.
  assert.equal(OS.recordObservedStops(heatOf([pln(plan('2026-11-18 15:00:30', 175))]), new Date('2026-11-18T15:02:00.000Z')), 1);
  assert.deepEqual(rowsOf('PLN').map((r) => [r.leg_key, r.stop, r.source]), [[key, 175, 'plan']]);
  t = await tradeGet(key);
  assert.deepEqual([t.stop_source, t.planned_stop, t.observed_stop!.source, t.observed_stop!.used], ['observed', 175, 'plan', true]);
});

test('observed stops: a stop seen after its trade closed (the book a sync behind) is never that trade\'s; the new position gets its own', async () => {
  // STL bought 10:00 ET and synced; sold 10:30 and bought again 10:31 with a resting stop, not synced yet.
  orders.push(order('STL', '2026-11-23', '15:00', 'Open', 50));
  sync('2026-11-24');
  const stl = pos({ accountId: TS_R, accountTag: 'TS-R', symbol: 'STL', underlying: 'STL', currentPrice: 52.2, averageCost: 52.2, stop: 51.5, stopSource: 'broker' });
  assert.equal(OS.recordObservedStops(heatOf([stl]), new Date('2026-11-23T15:31:30.000Z')), 1, 'the book still shows the 10:00 leg open');
  orders.push(order('STL', '2026-11-23', '15:30', 'Close', 52), order('STL', '2026-11-23', '15:31', 'Open', 52.2));
  sync('2026-11-24');
  const [first, second] = T.listTrades({ ticker: 'STL', sort: 'oldest' }).trades;
  assert.deepEqual([first.status, first.closed_at, second.status], ['closed', '2026-11-23T15:30:00.000Z', 'open']);
  assert.deepEqual(rowsOf('STL').map((r) => r.leg_key), [first.key], 'recorded on the old leg');

  let t = await tradeGet(first.key);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r, t.risk_note], [null, null, null, 'no_stop'], "its R doesn't come from the next position's stop");
  assert.deepEqual([t.observed_stop!.stop, t.observed_stop!.used, t.observed_stop!.why_unused], [51.5, false, 'first seen after the trade closed']);

  // The next pass, after the sync: the new position's own row.
  assert.equal((await tradeGet(second.key)).observed_stop, null);
  assert.equal(OS.recordObservedStops(heatOf([stl]), new Date('2026-11-23T15:33:00.000Z')), 1);
  t = await tradeGet(second.key);
  assert.deepEqual([t.stop_source, t.planned_stop, t.observed_stop!.used], ['observed', 51.5, true]);
});

test('observed stops: one first seen long after the entry (a restart mid-session, an evening futures entry seen next morning) is never R\'s stop', async () => {
  // In the regular session a stop placed with the entry is seen within minutes (fills sync every 2 min); outside
  // it the sync runs every 30 min, so up to 35 min counts.
  orders.push(
    order('LATE', '2026-11-19', '15:00', 'Open', 50), order('LATE', '2026-11-19', '20:00', 'Close', 52),
    order('SOON', '2026-11-19', '15:00', 'Open', 50), order('SOON', '2026-11-19', '20:00', 'Close', 52),
    order('AH1', '2026-11-19', '22:30', 'Open', 30), order('AH2', '2026-11-19', '22:30', 'Open', 30),
  );
  // /MNQ bought 18:30 ET Monday: Tuesday's Globex session; its stop first seen at Tuesday's 9:00 pass.
  txns.push({
    activityId: 9101, time: '2026-11-23T23:30:00+0000', type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: '2026-11-23T23:30:00+0000',
    netAmount: -42000, description: '/MNQZ26 trade', accountNumber: SC_M, orderId: 9101,
    transferItems: [{ instrument: { symbol: '/MNQZ26', assetType: 'FUTURE' }, positionEffect: 'OPENING', amount: 1, cost: -42000, price: 21000 }],
  });
  sync('2026-11-24');
  const seen = async (symbol: string, at: string, stop: number, account = TS_R) => {
    const key = tradeOf(symbol).key;
    observe(key, symbol, stop, at, account);
    return tradeGet(key);
  };

  let t = await seen('LATE', '2026-11-19T16:44:00.000Z', 49);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r], [null, null, null]);
  assert.deepEqual([t.observed_stop!.used, t.observed_stop!.why_unused], [false, 'first seen 1h 44m after the entry']);
  t = await seen('SOON', '2026-11-19T15:10:00.000Z', 49);
  assert.deepEqual([t.stop_source, t.planned_stop, t.r], ['observed', 49, 2]);

  t = await seen('AH1', '2026-11-19T22:55:00.000Z', 29);
  assert.deepEqual([t.stop_source, t.observed_stop!.used], ['observed', true], 'after hours: 25 min is within the 30-minute sync');
  t = await seen('AH2', '2026-11-19T23:10:00.000Z', 29);
  assert.deepEqual([t.stop_source, t.observed_stop!.why_unused], [null, 'first seen 40 min after the entry']);

  const mnq = T.listTrades({ ticker: '/MNQ' }).trades[0];
  assert.equal(mnq.session, '2026-11-24');
  t = await seen('/MNQZ26', '2026-11-24T14:00:00.000Z', 20950, SC_M);
  assert.equal(t.key, mnq.key);
  assert.deepEqual([t.stop_source, t.planned_stop, t.observed_stop!.why_unused], [null, null, 'first seen 14h 30m after the entry'], 'the same Globex session, hours later');
});

// ── C3: the setup suggestion ──

const reviewsSnapshot = () => JSON.stringify(getDb().prepare('SELECT * FROM playbook_reviews ORDER BY trade_key').all());

test('C3: the session\'s Stocks in Play setup first; then the setup most used with the trade\'s tags; never written', async () => {
  const before = reviewsSnapshot();
  sip('2026-11-17', 'SIPC', { direction: 'long', setup_id: pullback, a_list: 1 });
  let t = tradeOf('SIPC');
  assert.deepEqual(t.setup_suggestion, {
    setup_id: pullback, setup_name: 'Pullback', source: 'sip', detail: 'on the 2026-11-17 Stocks in Play (SIPC, A-list)',
  });
  assert.equal(reviewsSnapshot(), before, 'a suggestion is read, never stored');

  RV.upsertReview(tradeOf('TG1').key, { setup_id: pullback, tag_ids: [respected] });
  RV.upsertReview(tradeOf('TG2').key, { setup_id: pullback, tag_ids: [respected] });
  RV.upsertReview(tradeOf('TG3').key, { tag_ids: [respected] });
  const snap = reviewsSnapshot();
  t = tradeOf('TG3');
  assert.deepEqual(t.setup_suggestion, {
    setup_id: pullback, setup_name: 'Pullback', source: 'tags', detail: '2 of 2 reviewed trades sharing its tags (respected stop) were Pullback',
  });
  const { setSetting } = await import('../src/db/settings');
  setSetting('playbookInboxFrom', '2026-11-16');
  const inbox = (await req('GET', '/api/playbook/inbox')).json;
  assert.equal(inbox.items.find((x: TradeSummary) => x.key === t.key).setup_suggestion.source, 'tags', 'the Inbox card carries it');
  assert.equal(tradeOf('TG1').setup_suggestion, null, 'its review names a setup');
  assert.equal(reviewsSnapshot(), snap);

  // A retired setup is never suggested, from either source.
  assert.equal((await req('DELETE', `/api/playbook/setups/${pullback}`)).status, 200);
  assert.equal(tradeOf('SIPC').setup_suggestion, null);
  assert.equal(tradeOf('TG3').setup_suggestion, null);
  assert.equal((await req('POST', '/api/playbook/setups', { name: 'Pullback' })).json.id, pullback, 'revived');
  RV.upsertReview(tradeOf('SIPC').key, { setup_id: breakout });
  assert.equal(tradeOf('SIPC').setup_suggestion, null, 'the review names one now');
});

// ── A1: the round-trip roll-up ──

const tripOf = (symbol: string, q: Partial<import('../src/db/round-trips').RoundTripQuery> = {}) =>
  RT.getRoundTrips({ year: 2026, pageSize: 10_000, ...q }).trips.find((x) => x.symbol === symbol);

test('A1: two Playbook trades in one round trip roll up; mixed grades read mixed; stats, filters and the trip link follow', async () => {
  const [first, second] = T.listTrades({ ticker: 'RTP', sort: 'oldest' }).trades;
  assert.ok(first && second && first.key !== second.key, 'flat at 11:00, in again at 12:00: two trades');
  RV.upsertReview(first.key, { setup_id: pullback, grade: 'A' });
  RV.upsertReview(second.key, { setup_id: pullback, grade: 'B' });
  const trip = tripOf('RTP')!;
  assert.equal(trip.lots, 2, 'one round trip');
  assert.deepEqual([trip.playbookSetup, trip.playbookGrade, trip.playbookMixed, trip.playbookKeys], ['Pullback', null, true, [first.key, second.key]]);
  assert.deepEqual(first.trip_keys, [trip.key]);

  const stats = RT.getSetupStats(2026);
  assert.ok(stats.bySetup.some((s) => s.key === 'Pullback'));
  const all = RT.getRoundTrips({ year: 2026, pageSize: 10_000 });
  assert.equal(stats.untagged.n, all.trips.filter((x) => !RT.tripSetupOf(x)).length);
  assert.equal(all.untagged, stats.untagged.n);
  assert.ok(RT.getRoundTrips({ year: 2026, setup: 'Pullback', pageSize: 10_000 }).trips.some((x) => x.key === trip.key));
  assert.ok(!RT.getRoundTrips({ year: 2026, untaggedOnly: true, pageSize: 10_000 }).trips.some((x) => x.key === trip.key));

  const linked = (await req('GET', `/api/playbook/trades?trip=${enc(trip.key)}`)).json;
  assert.deepEqual(linked.trades.map((x: TradeSummary) => x.key).sort(), [first.key, second.key].sort());
  assert.equal((await req('GET', `/api/playbook/trades?trip=${enc('nope|NOPE|2026-01-01')}`)).json.total, 0);

  // A journal setup from before Phase 4 still wins.
  RT.upsertJournal({ tripKey: trip.key, setup: 'Breakout' });
  const j = tripOf('RTP')!;
  assert.deepEqual([RT.tripSetupOf(j), j.playbookSetup], ['Breakout', 'Pullback']);
  assert.ok(RT.getRoundTrips({ year: 2026, setup: 'Breakout', pageSize: 10_000 }).trips.some((x) => x.key === trip.key));
  assert.ok(RT.getSetupStats(2026).bySetup.some((s) => s.key === 'Breakout'));
  RT.upsertJournal({ tripKey: trip.key, setup: null });
  assert.equal(RT.tripSetupOf(tripOf('RTP')!), 'Pullback');

  // A single grade rolls up too.
  RV.upsertReview(second.key, { grade: 'A' });
  const one = tripOf('RTP')!;
  assert.deepEqual([one.playbookGrade, one.playbookMixed, RT.tripGradeOf(one)], ['A', false, 'A']);
  assert.ok(RT.getSetupStats(2026).byGrade.some((s) => s.key === 'A'));
});

test('A1: JACK\'s day review still counts untagged by the journal on narrow trip literals', async () => {
  const { summarize } = await import('../src/jack/review');
  const s = summarize([
    { pnl: 678, daytrade: true, journal: null },
    { pnl: -200, daytrade: true, journal: { setup: 'ORB' } as never },
  ]);
  assert.equal(s.untagged, 1);
  const full = summarize([{ pnl: 100, daytrade: true, journal: null, playbookSetup: 'Pullback' } as never]);
  assert.equal(full.untagged, 0, "a full trip's Playbook setup counts");
});

test('A1: trip-context suggests no chart setup for a trip whose Playbook review names one', async () => {
  // RTP and CTL rising into the entry: a breakout on the chart; 'Breakout' is an active setup.
  const ins = getDb().prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  let i = 0;
  for (let t = Date.parse('2026-07-01T12:00:00Z'); t <= Date.parse('2026-11-13T12:00:00Z'); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const c = 100 + i++;
    for (const s of ['RTP', 'CTL']) ins.run(s, d.toISOString().slice(0, 10), c, c + 1, c - 1, c, 1e6);
  }
  const { attachContexts } = await import('../src/db/trip-context');
  const trips = attachContexts(RT.getRoundTrips({ year: 2026, pageSize: 10_000 }).trips, 2026);
  const ctl = trips.find((x) => x.symbol === 'CTL')!;
  assert.equal(ctl.context?.chart?.pattern, 'breakout');
  assert.deepEqual([ctl.suggestedSetup, ctl.suggestedFrom], ['Breakout', 'chart'], 'the control gets the chart suggestion');
  const rtp = trips.find((x) => x.symbol === 'RTP')!;
  assert.equal(rtp.context?.chart?.pattern, 'breakout');
  assert.deepEqual([rtp.playbookSetup, rtp.suggestedSetup, rtp.suggestedFrom], ['Pullback', null, null]);
});

test('A1: a Schwab option trip keeps its OCC symbol\'s padding, and the trip link finds its trades', async () => {
  // Bought 10:00, sold 11:00, bought again 12:00, sold 13:00 ET (EST): one round trip, two Playbook trades.
  txns.push(
    scOpt(5001, 'OPENING', 1, 5, '2026-11-16T15:00:00+0000'), scOpt(5002, 'CLOSING', -1, 6, '2026-11-16T16:00:00+0000'),
    scOpt(5003, 'OPENING', 1, 5.5, '2026-11-16T17:00:00+0000'), scOpt(5004, 'CLOSING', -1, 6.5, '2026-11-16T18:00:00+0000'),
  );
  sync('2026-11-24');
  const trip = tripOf(OCC)!;
  assert.equal(trip.key, `${SC_M}|${OCC}|2026-11-16`, 'two spaces in the key');
  assert.equal(trip.playbookKeys.length, 2);
  assert.deepEqual(T.listTrades({ trip: trip.key }).trades.map((x) => x.key).sort(), [...trip.playbookKeys].sort());
  assert.equal(T.cleanTradeQuery({ trip: ` ${trip.key} ` }).trip, trip.key, 'trimmed, never collapsed');
  const linked = (await req('GET', `/api/playbook/trades?trip=${enc(trip.key)}`)).json;
  assert.deepEqual([linked.total, linked.trades.map((x: TradeSummary) => x.key).sort()], [2, [...trip.playbookKeys].sort()]);
  assert.equal((await req('GET', `/api/playbook/trades?trip=${'x'.repeat(201)}`)).status, 400);
});

test('A1 across New Year: the 2026 view\'s trip carries the trade\'s labels and the trip link finds the trade', async () => {
  // Bought 12-10 and 12-15, half sold 12-30, the rest 01-04: LIFO lots 12-15 → 12-30 and 12-10 → 01-04, one Playbook trade.
  orders.push(
    order('YRB', '2026-12-10', '15:00', 'Open', 20, 50), order('YRB', '2026-12-15', '15:00', 'Open', 21, 50),
    order('YRB', '2026-12-30', '16:00', 'Close', 22, 50), order('YRB', '2027-01-04', '16:00', 'Close', 23, 50),
  );
  sync('2027-01-05');
  const yrb = T.listTrades({ ticker: 'YRB' }).trades;
  assert.equal(yrb.length, 1, 'flat to flat: one trade');
  RV.upsertReview(yrb[0].key, { setup_id: pullback, grade: 'A' });
  assert.deepEqual(yrb[0].trip_keys, [`${TS_R}|YRB|2026-12-10`], 'all years: one trip from 12-10');
  const trip = tripOf('YRB')!;
  assert.equal(trip.key, `${TS_R}|YRB|2026-12-15`, "the 2026 view holds the 12-15 lot only");
  assert.deepEqual([trip.playbookSetup, trip.playbookGrade, trip.playbookKeys], ['Pullback', 'A', [yrb[0].key]]);
  const next = RT.getRoundTrips({ year: 2027, pageSize: 10_000 }).trips.find((x) => x.symbol === 'YRB')!;
  assert.deepEqual([next.key, next.playbookSetup], [`${TS_R}|YRB|2026-12-10`, 'Pullback']);
  for (const k of [trip.key, next.key]) {
    const r = (await req('GET', `/api/playbook/trades?trip=${enc(k)}`)).json;
    assert.deepEqual(r.trades.map((x: TradeSummary) => x.key), [yrb[0].key], k);
  }
});

test('jack_screen: an unknown screen is a 400; a real one is stored and returned; null clears it', async () => {
  getDb().prepare("INSERT INTO jack_screens (name, formula) VALUES ('pullback_leaders', 'close > sma50')").run();
  const bad = await req('POST', '/api/playbook/setups', { name: 'Screened', jack_screen: 'nope' });
  assert.deepEqual([bad.status, bad.json.error], [400, 'jack_screen: no JACK screen named "nope"']);
  const made = await req('POST', '/api/playbook/setups', { name: 'Screened', jack_screen: 'pullback_leaders' });
  assert.equal(made.json.jack_screen, 'pullback_leaders');
  assert.equal((await req('GET', `/api/playbook/setups/${made.json.id}`)).json.setup.jack_screen, 'pullback_leaders');
  assert.equal((await req('PUT', `/api/playbook/setups/${made.json.id}`, { jack_screen: 3 })).status, 400);
  const cleared = await req('PUT', `/api/playbook/setups/${made.json.id}`, { jack_screen: null });
  assert.equal(cleared.json.jack_screen, null);
  assert.equal((await req('PUT', `/api/playbook/setups/${made.json.id}`, { jack_screen: '' })).json.jack_screen, null);
});
