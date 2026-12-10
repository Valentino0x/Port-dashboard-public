import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-reviews-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';
import type { Trade, TradeSummary } from '../src/playbook/trade-types';

const TS_R = '10000001';
const TS_M = '10000002';
const SC_4K = '20000001';
const SC_M = '20000002';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let setMarksLoader: typeof import('../src/playbook/trades-data').setMarksLoader;
let fillTimelineMarkdown: typeof import('../src/playbook/trades').fillTimelineMarkdown;
let etDateOf: typeof import('../src/util/market-hours').etDateOf;
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  ({ setMarksLoader } = await import('../src/playbook/trades-data'));
  ({ fillTimelineMarkdown } = await import('../src/playbook/trades'));
  ({ etDateOf } = await import('../src/util/market-hours'));
  // Never the dashboard snapshot (it calls Coinbase and wallets when their keys are set).
  setMarksLoader(async () => null);
  const { actionableRouter } = await import('../src/server/actionable');
  const { reportCardRouter } = await import('../src/server/reportcard');
  const { playbookRouter } = await import('../src/server/playbook');
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/', actionableRouter);
  app.use('/', reportCardRouter);
  app.use('/', playbookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // META closed in the money on its expiry: the 9 calls held into it were exercised.
  getDb().prepare("INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES ('META', '2026-04-27', 675, 680, 670, 678.62, 1)").run();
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

// ── Broker payloads (as the brokers send them; applyTradeSync stores them) ──

type Side = 'Buy' | 'Sell' | 'SellShort' | 'BuyToCover';
interface Leg { sym: string; option?: boolean; oc: 'Open' | 'Close'; side: Side; qty: number; px: number }
const tso = (id: string, account: string, time: string, legs: Leg[], fee = 0): TSOrder => ({
  OrderID: id, AccountID: account, Symbol: legs[0].sym, Description: `${legs[0].side} ${legs[0].sym}`,
  AssetType: legs[0].option ? 'STOCKOPTION' : 'STOCK', Quantity: String(legs[0].qty), FilledQuantity: String(legs[0].qty),
  FilledPrice: String(legs[0].px), Status: 'FLL', CommissionFee: String(fee), OpenedDateTime: time, ClosedDateTime: time,
  OrderType: 'Limit', Side: legs[0].side, TimeInForce: 'DAY',
  Legs: legs.map((l) => ({
    Symbol: l.sym, ExecQuantity: String(l.qty), ExecutionPrice: String(l.px), AssetType: l.option ? 'STOCKOPTION' : 'STOCK',
    OpenOrClose: l.oc, BuyOrSell: l.side,
  })),
});
const opt = (l: Omit<Leg, 'option'>): Leg => ({ ...l, option: true });

function tsOrders(o: { ddogOpen?: string; snowJoin?: boolean } = {}): TSOrder[] {
  return [
    tso('2001', TS_R, '2026-11-05T15:00:00Z', [{ sym: 'AAPL', oc: 'Open', side: 'Buy', qty: 100, px: 200 }]),
    tso('2002', TS_R, '2026-11-05T19:00:00Z', [{ sym: 'AAPL', oc: 'Close', side: 'Sell', qty: 100, px: 202 }]),
    tso('3001', TS_R, '2026-11-12T14:41:00Z', [{ sym: 'NVDA', oc: 'Open', side: 'Buy', qty: 200, px: 145.2 }], 1),
    tso('3002', TS_R, '2026-11-12T15:05:00Z', [{ sym: 'NVDA', oc: 'Close', side: 'Sell', qty: 200, px: 147.1 }], 1.1),
    // A vertical: one order opens both legs, one closes them; a third leg is added by another order.
    tso('1324150541', TS_R, '2026-11-12T15:00:00Z', [
      opt({ sym: 'NBIS 271217C180', oc: 'Open', side: 'Buy', qty: 2, px: 12 }),
      opt({ sym: 'NBIS 271217C230', oc: 'Open', side: 'Sell', qty: 2, px: 5 })], 2.6),
    tso('1324150700', TS_R, '2026-11-13T15:00:00Z', [opt({ sym: 'NBIS 271217C250', oc: 'Open', side: 'Sell', qty: 1, px: 3 })]),
    tso('1324150600', TS_R, '2026-11-14T15:00:00Z', [
      opt({ sym: 'NBIS 271217C180', oc: 'Close', side: 'Sell', qty: 2, px: 14 }),
      opt({ sym: 'NBIS 271217C230', oc: 'Close', side: 'Buy', qty: 2, px: 6 })], 2.6),
    tso('1324150800', TS_R, '2026-11-14T15:30:00Z', [opt({ sym: 'NBIS 271217C250', oc: 'Close', side: 'Buy', qty: 1, px: 2 })]),
    // 15 META calls, 6 sold, 9 held into an in-the-money expiry; the 900 shares sold the next day.
    tso('1259000001', TS_R, '2026-04-24T14:00:00Z', [opt({ sym: 'META 260427C675', oc: 'Open', side: 'Buy', qty: 15, px: 8 })], 9.75),
    tso('1259000002', TS_R, '2026-04-24T18:00:00Z', [opt({ sym: 'META 260427C675', oc: 'Close', side: 'Sell', qty: 6, px: 9.5 })], 3.9),
    tso('1259110377', TS_R, '2026-04-28T14:30:00Z', [{ sym: 'META', oc: 'Close', side: 'Sell', qty: 900, px: 672.77 }]),
    tso('6001', TS_R, '2026-11-17T15:00:00Z', [{ sym: 'MU', oc: 'Open', side: 'Buy', qty: 100, px: 100 }]),
    tso(o.ddogOpen ?? '8001', TS_R, '2026-11-18T15:00:00Z', [{ sym: 'DDOG', oc: 'Open', side: 'Buy', qty: 50, px: 150 }]),
    tso('8002', TS_R, '2026-11-18T16:00:00Z', [{ sym: 'DDOG', oc: 'Close', side: 'Sell', qty: 50, px: 152 }]),
    // Two open option trades in TS-M that a later opening order joins.
    tso('7001', TS_M, '2026-11-17T15:00:00Z', [opt({ sym: 'SNOW 271217C200', oc: 'Open', side: 'Buy', qty: 1, px: 20 })]),
    tso('7002', TS_M, '2026-11-18T15:00:00Z', [opt({ sym: 'SNOW 271217C250', oc: 'Open', side: 'Sell', qty: 1, px: 8 })]),
    ...(o.snowJoin ? [tso('7003', TS_M, '2026-11-19T15:00:00Z', [
      opt({ sym: 'SNOW 271217C200', oc: 'Open', side: 'Buy', qty: 1, px: 21 }),
      opt({ sym: 'SNOW 271217C250', oc: 'Open', side: 'Sell', qty: 1, px: 8.5 })])] : []),
  ];
}

// Schwab: amount signed (+ bought), cost = cash (− paid), fees = |netAmount − cost|, times "+0000", one leg per transaction.
const sct = (id: number, symbol: string, assetType: string, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string, orderId: number, mult = 1): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price * mult, description: `${symbol} trade`, accountNumber: SC_M, orderId,
  transferItems: [{ instrument: { symbol, assetType }, positionEffect: effect, amount, cost: -amount * price * mult, price }],
});
const scTxns = (): SchwabTransaction[] => [
  sct(4001, 'AMD', 'EQUITY', 'OPENING', 100, 100, '2026-11-13T15:00:00+0000', 900001),
  sct(4002, 'AMD', 'EQUITY', 'CLOSING', -100, 101, '2026-11-13T16:00:00+0000', 900002),
  sct(5001, '/NQZ26', 'FUTURE', 'OPENING', 1, 21000, '2026-11-16T15:00:00+0000', 900003, 20),
  sct(5002, '/NQZ26', 'FUTURE', 'CLOSING', -1, 21050, '2026-11-16T16:00:00+0000', 900004, 20),
];

function sync(o: { ddogOpen?: string; snowJoin?: boolean } = {}): number {
  return applyTradeSync({
    today: '2026-11-20',
    tradestation: { windowStart: '2026-01-01', orders: tsOrders(o), completeAccounts: [TS_R, TS_M] },
    schwab: { windowStart: '2026-01-01', txns: scTxns(), completeAccounts: [SC_M] },
  });
}

const allTrades = async (q = ''): Promise<TradeSummary[]> => (await req('GET', `/api/playbook/trades?limit=2000${q}`)).json.trades;
async function tradeOf(symbol: string, q = ''): Promise<TradeSummary> {
  const t = (await allTrades(q)).find((x) => x.symbol === symbol);
  assert.ok(t, `no trade in ${symbol}`);
  return t;
}
const getTrade = async (key: string): Promise<Trade> => (await req('GET', `/api/playbook/trades/${enc(key)}`)).json;
const setCutoff = async (d: string) => {
  const r = await req('PUT', '/api/settings', { playbookInboxFrom: d });
  assert.equal(r.status, 200);
  assert.equal(r.json.playbookInboxFrom, d);
};

let goodTag = 0;
let badTag = 0;
let orb = 0;
let vwap = 0;

// ── Import ──

test('import: applyTradeSync twice stores the same fills and builds the same trade keys; every fill has its order id', async () => {
  sync();
  const db = getDb();
  const count = db.prepare('SELECT COUNT(*) FROM fills').pluck().get() as number;
  const keys = (await allTrades()).map((t) => t.key).sort();
  assert.ok(keys.length >= 10, `${keys.length} trades`);
  sync();
  assert.equal(db.prepare('SELECT COUNT(*) FROM fills').pluck().get(), count, 'no duplicates');
  assert.equal(db.prepare('SELECT COUNT(DISTINCT fill_id) FROM fills').pluck().get(), count);
  assert.deepEqual((await allTrades()).map((t) => t.key).sort(), keys);

  const rows = db.prepare('SELECT fill_id, broker, order_id FROM fills').all() as { fill_id: string; broker: string; order_id: string | null }[];
  for (const r of rows) {
    if (r.broker === 'tradestation') assert.equal(r.order_id, /^tradestation-(\d+)-\d+$/.exec(r.fill_id)![1], r.fill_id);
    else assert.match(r.order_id ?? '', /^9000\d\d$/, r.fill_id);
  }
  assert.equal(db.prepare("SELECT order_id FROM fills WHERE fill_id = 'schwab-5001'").pluck().get(), '900003');

  // A row stored before order ids (or a history import) groups the same, and the next sync fills it in.
  db.prepare("UPDATE fills SET order_id = NULL WHERE fill_id IN ('tradestation-1324150541-0', 'tradestation-1324150541-1')").run();
  const spread = await tradeOf('NBIS 271217C180');
  assert.deepEqual([spread.leg_count, spread.grouping, spread.display], [2, 'order', 'NBIS 271217 C180/C230']);
  sync();
  assert.equal(db.prepare("SELECT order_id FROM fills WHERE fill_id = 'tradestation-1324150541-1'").pluck().get(), '1324150541');
  assert.deepEqual((await allTrades()).map((t) => t.key).sort(), keys);
});

test('singleFlight: concurrent runs share one call; it clears on settle, a rejection too', async () => {
  const { singleFlight } = await import('../src/util/single-flight');
  let calls = 0;
  let release: (v: number) => void = () => {};
  const sf = singleFlight(() => { calls++; return new Promise<number>((r) => { release = r; }); });
  const a = sf.run();
  const b = sf.run();
  assert.equal(a, b);
  assert.equal(sf.inFlight(), a);
  release(7);
  assert.deepEqual(await Promise.all([a, b]), [7, 7]);
  assert.equal(calls, 1);
  assert.equal(sf.inFlight(), null);
  const failing = singleFlight(async () => { calls++; throw new Error('broker down'); });
  await assert.rejects(failing.run(), /broker down/);
  assert.equal(failing.inFlight(), null);
  await assert.rejects(failing.run(), /broker down/);
  assert.equal(calls, 3);
});

// ── The inbox cutoff ──

test('inbox: nothing closed before playbookInboxFrom is in it (history in /trades); moving the cutoff moves it', async () => {
  const db = getDb();
  goodTag = Number((await req('POST', '/api/reportcard/tags', { name: 'respected stop', kind: 'good' })).json.id);
  badTag = Number((await req('POST', '/api/reportcard/tags', { name: 'chased entry', kind: 'bad' })).json.id);
  orb = (await req('POST', '/api/playbook/setups', { name: 'ORB' })).json.id;
  vwap = (await req('POST', '/api/playbook/setups', { name: 'VWAP reclaim' })).json.id;
  assert.ok(goodTag && badTag && orb && vwap);

  // The ship-day default is 2026-11-23: every fixture trade closed before it.
  const first = (await req('GET', '/api/playbook/inbox')).json;
  assert.equal(first.cutoff, '2026-11-23');
  assert.deepEqual(first.items, []);
  assert.equal((await tradeOf('NVDA')).review_state, 'history');

  await setCutoff('2026-11-10');
  const inbox = (await req('GET', '/api/playbook/inbox')).json;
  assert.deepEqual(inbox.items.map((t: TradeSummary) => t.symbol), ['NVDA', 'AMD', 'NBIS 271217C180', 'NBIS 271217C250', '/NQZ26', 'DDOG']);
  assert.ok(!inbox.items.some((t: TradeSummary) => t.symbol === 'AAPL'));
  assert.deepEqual(inbox.open.map((t: TradeSummary) => t.symbol).sort(), ['MU', 'SNOW 271217C200', 'SNOW 271217C250']);
  assert.deepEqual(inbox.counts, { inbox: 6, history: 2, reviewed_today: 0 });
  assert.equal((await tradeOf('AAPL')).review_state, 'history');
  assert.equal((await tradeOf('NVDA')).review_state, 'inbox');
  assert.deepEqual((await allTrades('&state=history')).map((t) => t.symbol).sort(), ['AAPL', 'META 260427C675']);
  assert.equal((await req('PUT', '/api/settings', { playbookInboxFrom: '2026-02-30' })).status, 400);
  assert.equal((await req('PUT', '/api/settings', { playbookInboxFrom: 20261110 })).status, 400);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'playbookInboxFrom'").pluck().get(), '"2026-11-10"');
});

// ── Reviews ──

test('review: PUT validates, a leg key is a 409 naming its trade, R from the planned stop', async () => {
  const nvda = await tradeOf('NVDA');
  const put = (key: string, body: unknown) => req('PUT', `/api/playbook/trades/${enc(key)}/review`, body);
  for (const bad of [{ grade: 'D' }, { planned_risk_usd: 0 }, { planned_risk_usd: -5 }, { planned_stop: 'abc' }, { setup_id: 99999 },
    { status: 'promoted' }, { status: 'bogus' }, { tag_ids: 'x' }, { tag_ids: [99999] }, { note: 5 }]) {
    assert.equal((await put(nvda.key, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await put('E|nope', { grade: 'A' })).status, 404);
  const missing = await req('GET', `/api/playbook/trades/${enc('E|nope')}`);
  assert.deepEqual([missing.status, Object.keys(missing.json)], [404, ['error']]);
  for (const q of ['limit=5000', 'limit=0', 'status=gone', 'setup=x', 'linked=maybe', 'from=2026-13-01', 'sort=size']) {
    assert.equal((await req('GET', `/api/playbook/trades?${q}`)).status, 400, q);
  }
  const page = (await req('GET', '/api/playbook/trades?limit=2&offset=1&sort=oldest')).json;
  assert.deepEqual([page.trades.length, page.cutoff], [2, '2026-11-10']);
  assert.ok(page.total > 2);
  const spread = await getTrade((await tradeOf('NBIS 271217C180')).key);
  const leg = spread.legs.find((l) => l.key !== spread.key)!;
  const conflict = await put(leg.key, { grade: 'A' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(Object.keys(conflict.json).sort(), ['error', 'trade_key']);
  assert.equal(conflict.json.trade_key, spread.key);

  const ok = await put(nvda.key, { grade: 'a', planned_stop: 144.2, note: 'held the **VWAP**', tag_ids: [goodTag] });
  assert.equal(ok.status, 200);
  const t: Trade = ok.json;
  assert.deepEqual([t.review!.grade, t.review!.stop_source, t.review!.status, t.review!.note], ['A', 'review', 'inbox', 'held the **VWAP**']);
  assert.deepEqual(t.review!.tags.map((x) => x.name), ['respected stop']);
  assert.ok(Math.abs(t.risk_usd! - 200) < 1e-6);
  assert.ok(Math.abs(t.r! - t.net / t.risk_usd!) < 1e-9);
  assert.ok(Array.isArray(t.legs) && Array.isArray(t.fills));
  const cleared = (await put(nvda.key, { planned_stop: null })).json as Trade;
  assert.deepEqual([cleared.review!.planned_stop, cleared.review!.stop_source, cleared.risk_note, cleared.review!.grade], [null, null, 'no_stop', 'A']);
  const reviewed = (await put(nvda.key, { status: 'reviewed' })).json as Trade;
  assert.equal(reviewed.review_state, 'reviewed');
  assert.ok(reviewed.review!.reviewed_at);
  assert.equal((await req('GET', '/api/playbook/inbox')).json.counts.reviewed_today, 1);
  assert.equal(getDb().prepare('SELECT session FROM playbook_reviews WHERE trade_key = ?').pluck().get(nvda.key), '2026-11-12');
});

test('dismiss: by keys and by closed_before, never over a reviewed trade', async () => {
  const nvda = await tradeOf('NVDA');
  const amd = await tradeOf('AMD');
  assert.equal((await req('POST', '/api/playbook/trades/dismiss', { keys: [amd.key], closed_before: '2026-11-10' })).status, 400);
  assert.equal((await req('POST', '/api/playbook/trades/dismiss', {})).status, 400);
  assert.equal((await req('POST', '/api/playbook/trades/dismiss', { keys: ['E|nope'] })).status, 400);
  const byKeys = await req('POST', '/api/playbook/trades/dismiss', { keys: [amd.key, nvda.key] });
  assert.deepEqual(byKeys.json, { dismissed: 1 });
  assert.equal((await tradeOf('AMD')).review_state, 'dismissed');
  assert.equal((await tradeOf('NVDA')).review_state, 'reviewed');
  const history = await req('POST', '/api/playbook/trades/dismiss', { closed_before: '2026-11-10' });
  assert.deepEqual(history.json, { dismissed: 2 });
  // NVDA reviewed and AMD dismissed out of the inbox count; dismissing history (never in the inbox) doesn't.
  assert.equal((await req('GET', '/api/playbook/inbox')).json.counts.reviewed_today, 2);
  assert.deepEqual((await allTrades('&state=dismissed')).map((t) => t.symbol).sort(), ['AAPL', 'AMD', 'META 260427C675']);
  assert.deepEqual((await req('POST', '/api/playbook/trades/dismiss', { closed_before: '2026-11-10' })).json, { dismissed: 0 });
});

test('promote: an entry with the fill timeline, the review promoted, a second promote 409; grade and setup through the review', async () => {
  const nq = await tradeOf('/NQZ26');
  // A futures key holds '/' and '|': sent encoded, decoded by the router.
  assert.ok(nq.key.includes('/NQZ26'));
  const before = await getTrade(nq.key);
  assert.equal(before.key, nq.key);
  const made = await req('POST', `/api/playbook/trades/${enc(nq.key)}/promote`, {});
  assert.equal(made.status, 201);
  const entry = made.json;
  assert.deepEqual([entry.trade_key, entry.title, entry.session_date, entry.timeframe, entry.symbol, entry.direction],
    [nq.key, '/NQZ26 long 2026-11-16', '2026-11-16', 'intraday', '/NQ', 'long']);
  const after = await getTrade(nq.key);
  assert.equal(entry.trade_management, fillTimelineMarkdown(after));
  assert.match(entry.trade_management, /\| 2026-11-16 10:00 \| \/NQZ26 \| Buy \| 1 \| 21000\.00 \|/);
  assert.deepEqual([after.review!.status, after.review_state, after.entry_uid], ['promoted', 'promoted', entry.uid]);
  assert.equal(entry.trade.key, nq.key);
  assert.equal(entry.trade_missing, false);

  const again = await req('POST', `/api/playbook/trades/${enc(nq.key)}/promote`, {});
  assert.equal(again.status, 409);
  assert.deepEqual(Object.keys(again.json).sort(), ['entry_uid', 'error']);
  assert.equal(again.json.entry_uid, entry.uid);
  // A status can't be set on a trade an entry links.
  assert.equal((await req('PUT', `/api/playbook/trades/${enc(nq.key)}/review`, { status: 'dismissed' })).status, 409);

  // The entry's grade and setup are the review's: written there, read from there.
  const put = await req('PUT', `/api/playbook/entries/${entry.uid}`, { grade: 'B', setup_id: orb, timeframe: 'swing', session_date: '2026-01-01', title: 'NQ opening drive' });
  assert.equal(put.status, 200);
  assert.deepEqual([put.json.grade, put.json.setup_id, put.json.setup_name, put.json.timeframe, put.json.session_date, put.json.title],
    ['B', orb, 'ORB', 'intraday', '2026-11-16', 'NQ opening drive']);
  const cols = getDb().prepare('SELECT grade, setup_id, timeframe, session_date FROM playbook_entries WHERE uid = ?').get(entry.uid);
  assert.deepEqual(cols, { grade: null, setup_id: null, timeframe: 'intraday', session_date: '2026-11-16' });
  const t = await getTrade(nq.key);
  assert.deepEqual([t.review!.grade, t.review!.setup_id, t.review!.setup_name], ['B', orb, 'ORB']);
  assert.deepEqual((await req('GET', `/api/playbook/entries?setup=${orb}&grade=B`)).json.map((e: { uid: string }) => e.uid), [entry.uid]);
  assert.deepEqual((await req('GET', '/api/playbook/entries?ticker=nq')).json.map((e: { uid: string }) => e.uid), [entry.uid]);
  // Its tags are the trade's.
  assert.deepEqual((await req('PUT', `/api/playbook/entries/${entry.uid}/tags`, { tag_ids: [goodTag] })).json.map((x: { id: number }) => x.id), [goodTag]);
  assert.deepEqual((await getTrade(nq.key)).review!.tags.map((x) => x.id), [goodTag]);

  // The setup page lists the trade.
  const page = (await req('GET', `/api/playbook/setups/${orb}`)).json;
  assert.deepEqual(page.trades.map((x: TradeSummary) => x.key), [nq.key]);
  assert.deepEqual([page.setup.trade_count, page.setup.entry_count], [1, 1]);
  assert.equal((await req('GET', '/api/playbook/setups')).json.find((s: { id: number }) => s.id === orb).trade_count, 1);
});

test('tags: one a trade uses can\'t be deleted, and usage_count counts it', async () => {
  const tags = (await req('GET', '/api/reportcard/tags')).json as Array<{ id: number; usage_count: number }>;
  assert.equal(tags.find((t) => t.id === goodTag)!.usage_count, 2); // NVDA and /NQZ26
  const del = await req('DELETE', `/api/reportcard/tags/${goodTag}`);
  assert.equal(del.status, 409);
  assert.match(del.json.error, /Playbook entries or trades/);
});

test('link: a conflict names both values; prefer picks; unlink copies back; deleting a linked entry leaves the trade reviewed', async () => {
  const nvda = await tradeOf('NVDA');
  await req('PUT', `/api/playbook/trades/${enc(nvda.key)}/review`, { setup_id: orb });
  const e = (await req('POST', '/api/playbook/entries', { title: 'NVDA VWAP', grade: 'B', setup_id: vwap, timeframe: 'swing' })).json;
  await req('PUT', `/api/playbook/entries/${e.uid}/tags`, { tag_ids: [badTag] });

  const link = (body: unknown) => req('PUT', `/api/playbook/entries/${e.uid}/trade`, body);
  assert.equal((await link({})).status, 400);
  assert.equal((await link({ trade_key: 'E|nope' })).status, 404);
  const nq = await tradeOf('/NQZ26');
  const taken = await link({ trade_key: nq.key });
  assert.equal(taken.status, 409);
  assert.deepEqual(Object.keys(taken.json).sort(), ['entry_uid', 'error']);

  const c = await link({ trade_key: nvda.key });
  assert.equal(c.status, 409);
  assert.deepEqual(Object.keys(c.json).sort(), ['conflict', 'error']);
  assert.deepEqual(c.json.conflict, { grade: ['B', 'A'], setup_id: [vwap, orb] });
  assert.equal(getDb().prepare('SELECT trade_key FROM playbook_entries WHERE uid = ?').pluck().get(e.uid), null, 'nothing written');

  const linked = await link({ trade_key: nvda.key, prefer: 'entry' });
  assert.equal(linked.status, 200);
  assert.deepEqual([linked.json.trade_key, linked.json.grade, linked.json.setup_id, linked.json.symbol, linked.json.timeframe, linked.json.session_date],
    [nvda.key, 'B', vwap, 'NVDA', 'intraday', '2026-11-12']);
  assert.ok(Math.abs(linked.json.net_pnl - nvda.net) < 1e-9);
  assert.deepEqual(linked.json.tags.map((t: { name: string }) => t.name).sort(), ['chased entry', 'respected stop']);
  const reviewed = await getTrade(nvda.key);
  assert.deepEqual([reviewed.review!.grade, reviewed.review!.setup_id, reviewed.review!.status, reviewed.entry_uid], ['B', vwap, 'promoted', e.uid]);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_entry_tags WHERE entry_uid = ?').pluck().get(e.uid), 0);

  const unlinked = await link({ trade_key: null });
  assert.equal(unlinked.status, 200);
  assert.deepEqual([unlinked.json.trade_key, unlinked.json.grade, unlinked.json.setup_id, unlinked.json.timeframe, unlinked.json.session_date],
    [null, 'B', vwap, 'intraday', '2026-11-12']);
  assert.deepEqual(unlinked.json.tags.map((t: { name: string }) => t.name).sort(), ['chased entry', 'respected stop']);
  assert.equal((await getTrade(nvda.key)).review!.status, 'reviewed');

  // Linked again (now they agree), then the entry deleted: the trade stays reviewed.
  assert.equal((await link({ trade_key: nvda.key })).status, 200);
  assert.equal((await getTrade(nvda.key)).review!.status, 'promoted');
  assert.equal((await req('DELETE', `/api/playbook/entries/${e.uid}`)).status, 200);
  const gone = await getTrade(nvda.key);
  assert.deepEqual([gone.review!.status, gone.entry_uid, gone.review!.grade], ['reviewed', null, 'B']);
});

test('timeframe: an entry promoted from an open intraday trade reads swing once it is held overnight, and the grid filter follows', async () => {
  const db = getDb();
  // An account the syncs here never check for busts (not in completeAccounts), so a hand-inserted fill stays.
  const now = new Date();
  const seq = (db.prepare('SELECT MAX(seq) FROM fills').pluck().get() as number) + 1;
  db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier,
              time, et_date, fees, description, seq, order_id) VALUES ('schwab-990001', 'schwab', ?, 'SC-4k', 'GOOGL', 'equity', 'open', 'buy',
              10, 300, 1, ?, ?, 0, NULL, ?, '990001')`).run(SC_4K, now.toISOString(), etDateOf(now.toISOString()), seq);
  const g = await tradeOf('GOOGL');
  assert.equal(g.status, 'open');
  const sameDay = etDateOf(new Date().toISOString()) === etDateOf(now.toISOString());
  if (sameDay) assert.equal(g.timeframe, 'intraday');
  const entry = (await req('POST', `/api/playbook/trades/${enc(g.key)}/promote`, { title: 'GOOGL' })).json;
  const filter = async (tf: string) => (await req('GET', `/api/playbook/entries?timeframe=${tf}`)).json.map((e: { uid: string }) => e.uid);
  if (sameDay) assert.ok((await filter('intraday')).includes(entry.uid));

  // Held overnight: the same fill, two days earlier (a new seq, as a sync would write it).
  const earlier = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  db.prepare("UPDATE fills SET time = ?, et_date = ?, seq = seq + 1000 WHERE fill_id = 'schwab-990001'").run(earlier, etDateOf(earlier));
  const held = await tradeOf('GOOGL');
  assert.deepEqual([held.key, held.timeframe], [g.key, 'swing']);
  assert.equal((await req('GET', `/api/playbook/entries/${entry.uid}`)).json.timeframe, 'swing');
  assert.ok((await filter('swing')).includes(entry.uid));
  assert.ok(!(await filter('intraday')).includes(entry.uid));
});

test('provisional R: an open trade with a mark (a fixture loader)', async () => {
  const mu = await tradeOf('MU');
  await req('PUT', `/api/playbook/trades/${enc(mu.key)}/review`, { planned_stop: 95 });
  const amd = await tradeOf('AMD');
  let muEntry: string | null = null;
  setMarksLoader(async () => new Map([[`${TS_R}|MU`, { price: 105, at: '2026-11-20T20:00:00.000Z' }]]));
  try {
    const t = await getTrade(mu.key);
    assert.deepEqual(t.mark, { price: 105, unrealized: 500, at: '2026-11-20T20:00:00.000Z' });
    assert.deepEqual([t.risk_usd, t.r, t.r_provisional], [500, 1, true]);
    const listed = await tradeOf('MU');
    assert.deepEqual([listed.r, listed.r_provisional], [1, true]);
    // Another open trade without a mark in the snapshot: no mark, no R.
    assert.equal((await tradeOf('SNOW 271217C200')).mark, null);
    // A review saved on an open trade comes back marked, as GET returns it.
    const saved = (await req('PUT', `/api/playbook/trades/${enc(mu.key)}/review`, { note: 'held into the close' })).json as Trade;
    assert.deepEqual([saved.mark?.unrealized, saved.r, saved.r_provisional], [500, 1, true]);
    // Its setup's page shows it the same way (Open P&L and provisional R).
    await req('PUT', `/api/playbook/trades/${enc(mu.key)}/review`, { setup_id: vwap });
    const page = (await req('GET', `/api/playbook/setups/${vwap}`)).json as { trades: TradeSummary[] };
    const onPage = page.trades.find((x) => x.key === mu.key)!;
    assert.deepEqual([onPage.mark?.unrealized, onPage.r, onPage.r_provisional], [500, 1, true]);
    // Sorted on R, the open trade's provisional R ranks even when the page without marks holds only closed trades.
    await req('PUT', `/api/playbook/trades/${enc(amd.key)}/review`, { planned_stop: 98 });
    const top = (await req('GET', '/api/playbook/trades?sort=r&limit=1')).json as { total: number; trades: TradeSummary[] };
    assert.deepEqual(top.trades.map((x) => [x.key, x.r]), [[mu.key, 1]]);
    // An entry linked to it: the entry header shows its Open P&L too, on every answer the form takes (promote, GET, an autosave).
    const promoted = (await req('POST', `/api/playbook/trades/${enc(mu.key)}/promote`, { title: 'MU' })).json;
    muEntry = promoted.uid;
    for (const e of [promoted, (await req('GET', `/api/playbook/entries/${muEntry}`)).json, (await req('PUT', `/api/playbook/entries/${muEntry}`, { title: 'MU held' })).json]) {
      assert.deepEqual([e.trade?.key, e.trade?.mark?.unrealized, e.trade?.r, e.trade?.r_provisional, 'legs' in e.trade], [mu.key, 500, 1, true, false]);
    }
  } finally {
    if (muEntry) await req('DELETE', `/api/playbook/entries/${muEntry}`);
    setMarksLoader(async () => null);
    await req('PUT', `/api/playbook/trades/${enc(amd.key)}/review`, { planned_stop: null });
    await req('PUT', `/api/playbook/trades/${enc(mu.key)}/review`, { setup_id: null });
  }
  assert.deepEqual([(await getTrade(mu.key)).r, (await getTrade(mu.key)).mark], [null, null]);
});

// ── Hand-made grouping ──

test('merge moves a single review to the merged key (409 { keys } with two); split of the anchor keeps the remainder one trade; reset rehomes; restore dissolves', async () => {
  const spread = await tradeOf('NBIS 271217C180');
  const third = await tradeOf('NBIS 271217C250');
  const A = spread.key;
  const B = (await getTrade(A)).legs.find((l) => l.key !== A)!.key;
  const C = third.key;
  await req('PUT', `/api/playbook/trades/${enc(A)}/review`, { grade: 'A' });
  await req('PUT', `/api/playbook/trades/${enc(C)}/review`, { grade: 'C', note: 'the third leg', tag_ids: [badTag] });

  const two = await req('POST', '/api/playbook/legs/merge', { keys: [A, C] });
  assert.equal(two.status, 409);
  assert.deepEqual(Object.keys(two.json).sort(), ['error', 'keys']);
  assert.deepEqual([...two.json.keys].sort(), [A, C].sort());
  assert.equal((await req('POST', '/api/playbook/legs/merge', { keys: [A] })).status, 400);
  assert.equal((await req('POST', '/api/playbook/legs/merge', { keys: [A, (await tradeOf('NVDA')).key] })).status, 400, 'another underlying');

  assert.equal((await req('DELETE', `/api/playbook/trades/${enc(A)}/review`)).status, 200);
  const merged = await req('POST', '/api/playbook/legs/merge', { keys: [B, C] });
  assert.equal(merged.status, 200);
  const m: Trade = merged.json;
  assert.deepEqual([m.key, m.leg_count, m.grouping, m.review!.grade, m.review!.note], [A, 3, 'manual', 'C', 'the third leg']);
  assert.ok(m.flags.includes('manual_group'));
  assert.deepEqual(m.review!.tags.map((t) => t.id), [badTag]);
  assert.equal((await getTrade(C)).key, A, 'the old key is now a leg of the merged trade');
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_reviews WHERE trade_key = ?').pluck().get(C), 0);

  assert.equal((await req('POST', '/api/playbook/legs/split', { leg_key: (await tradeOf('NVDA')).key })).status, 400);
  const split = await req('POST', '/api/playbook/legs/split', { leg_key: A });
  assert.equal(split.status, 200);
  const [alone, rest] = split.json.trades as Trade[];
  assert.equal(split.json.trades.length, 2);
  assert.deepEqual([alone.key, alone.leg_count, alone.review], [A, 1, null]);
  assert.deepEqual([rest.key, rest.leg_count, rest.review!.grade, rest.grouping], [B, 2, 'C', 'manual']);

  // Reset the split leg: it rejoins through its order, the trade is keyed by it again, and the review follows.
  const reset = await req('POST', '/api/playbook/legs/reset', { leg_key: A });
  assert.equal(reset.status, 200);
  assert.deepEqual([reset.json.trade.key, reset.json.trade.leg_count, reset.json.trade.review.grade], [A, 3, 'C']);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_reviews WHERE trade_key = ?').pluck().get(B), 0);

  // "Restore automatic grouping" (the trade key): the hand merge goes, the order's two legs stay together.
  const restored = await req('POST', '/api/playbook/legs/reset', { leg_key: A });
  assert.deepEqual([restored.json.trade.key, restored.json.trade.leg_count, restored.json.trade.grouping, restored.json.trade.review.grade], [A, 2, 'order', 'C']);
  assert.deepEqual([(await getTrade(C)).key, (await getTrade(C)).leg_count], [C, 1]);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM playbook_leg_links').pluck().get(), 0);
});

/** Schwab option fills in SC-4k, stored by SQL (the syncs here never check that account for busts). */
function insertOptionFills(rows: { id: string; sym: string; side: 'buy' | 'sell'; px: number; t: string; order: string }[]): void {
  const db = getDb();
  let seq = db.prepare('SELECT MAX(seq) FROM fills').pluck().get() as number;
  const ins = db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier,
                          time, et_date, fees, description, seq, order_id) VALUES (?, 'schwab', ?, 'SC-4k', ?, 'option', 'open', ?, 1, ?, 100, ?, ?, 0, NULL, ?, ?)`);
  for (const r of rows) ins.run(`schwab-${r.id}`, SC_4K, r.sym, r.side, r.px, r.t, etDateOf(r.t), ++seq, r.order);
}

test('merge: a leg split out of its spread and merged into an earlier trade leaves its partner, and the partner\'s review, where they are', async () => {
  insertOptionFills([
    { id: '960001', sym: 'PLTR  271217C00250000', side: 'sell', px: 3, t: '2026-11-09T15:00:00.000Z', order: '96001' },
    { id: '960002', sym: 'PLTR  271217C00180000', side: 'buy', px: 12, t: '2026-11-10T15:00:00.000Z', order: '96002' },
    { id: '960003', sym: 'PLTR  271217C00230000', side: 'sell', px: 5, t: '2026-11-10T15:00:00.000Z', order: '96002' },
  ]);
  const D = (await tradeOf('PLTR  271217C00250000')).key;
  const spread = await getTrade((await tradeOf('PLTR  271217C00180000')).key);
  assert.equal(spread.leg_count, 2);
  const A = spread.key;
  const B = spread.legs.find((l) => l.key !== A)!.key;
  await req('PUT', `/api/playbook/trades/${enc(A)}/review`, { note: 'the vertical' });

  const split = (await req('POST', '/api/playbook/legs/split', { leg_key: A })).json as { trades: Trade[] };
  assert.deepEqual(split.trades.map((t) => [t.key, t.review?.note ?? null]), [[A, null], [B, 'the vertical']]);

  const merged = await req('POST', '/api/playbook/legs/merge', { keys: [A, D] });
  assert.equal(merged.status, 200);
  assert.deepEqual([merged.json.key, merged.json.legs.map((l: { key: string }) => l.key).sort()], [D, [A, D].sort()]);
  const partner = await getTrade(B);
  assert.deepEqual([partner.key, partner.leg_count, partner.review?.note], [B, 1, 'the vertical']);
  assert.ok(!(await req('GET', '/api/playbook/inbox')).json.orphans.some((o: { trade_key: string }) => o.trade_key === B), 'not an orphan');
});

test('promote: a default title too long for an entry has its display cut to fit', async () => {
  const expiries = ['270115', '270122', '270129', '270205', '270212', '270219', '270226', '270305', '270312'];
  insertOptionFills(expiries.map((e, i) => ({ id: `95000${i}`, sym: `CRWD  ${e}C00400000`, side: 'buy' as const, px: 10, t: '2026-11-11T15:00:00.000Z', order: '95001' })));
  const t = await getTrade((await tradeOf(`CRWD  ${expiries[0]}C00400000`)).key);
  assert.equal(t.leg_count, 9);
  assert.ok(`${t.display} ${t.direction} ${t.session}`.length > 200);
  const made = await req('POST', `/api/playbook/trades/${enc(t.key)}/promote`, {});
  assert.equal(made.status, 201, JSON.stringify(made.json));
  const title: string = made.json.title;
  assert.ok(title.length <= 200, `${title.length} characters`);
  assert.ok(title.startsWith('CRWD 270115C00400000 + '));
  assert.ok(title.endsWith('… long 2026-11-11'), title);
  // A title typed in is still checked.
  const typed = await req('POST', `/api/playbook/trades/${enc(t.key)}/promote`, { title: 'x'.repeat(201) });
  assert.equal(typed.status, 400);
});

// ── Orphans ──

test('orphan "missing": a busted key fill leaves its review; rekey attaches it with its tags and moves its linked entry', async () => {
  const ddog = await tradeOf('DDOG');
  await req('PUT', `/api/playbook/trades/${enc(ddog.key)}/review`, { grade: 'A', tag_ids: [goodTag], planned_stop: 148 });
  const entry = (await req('POST', `/api/playbook/trades/${enc(ddog.key)}/promote`, {})).json;

  // The broker re-issues the opening fill under another order id.
  sync({ ddogOpen: '8003' });
  const fresh = await tradeOf('DDOG');
  assert.notEqual(fresh.key, ddog.key);
  assert.equal(fresh.review, null);
  const inbox = (await req('GET', '/api/playbook/inbox')).json;
  const orphan = inbox.orphans.find((o: { trade_key: string }) => o.trade_key === ddog.key);
  assert.ok(orphan, 'listed as an orphan');
  assert.deepEqual([orphan.reason, orphan.suggested_key, orphan.session, orphan.entry_uid, orphan.review.grade],
    ['missing', fresh.key, '2026-11-18', entry.uid, 'A']);
  const lost = (await req('GET', `/api/playbook/entries/${entry.uid}`)).json;
  assert.deepEqual([lost.trade_missing, lost.trade, lost.symbol], [true, null, null]);

  const notOrphan = await req('POST', `/api/playbook/reviews/${enc(fresh.key)}/rekey`, { trade_key: ddog.key });
  assert.equal(notOrphan.status, 404, 'no review on the fresh key yet');
  const nvda = await tradeOf('NVDA');
  const current = await req('POST', `/api/playbook/reviews/${enc(nvda.key)}/rekey`, { trade_key: fresh.key });
  assert.equal(current.status, 409);
  assert.deepEqual(Object.keys(current.json).sort(), ['error', 'trade_key']);
  assert.equal((await req('POST', `/api/playbook/reviews/${enc(ddog.key)}/rekey`, { trade_key: nvda.key })).status, 409, 'the target has a review');
  assert.equal((await req('POST', `/api/playbook/reviews/${enc(ddog.key)}/rekey`, { trade_key: 'E|nope' })).status, 404);

  const attached = await req('POST', `/api/playbook/reviews/${enc(ddog.key)}/rekey`, { trade_key: fresh.key });
  assert.equal(attached.status, 200);
  const t: Trade = attached.json;
  assert.deepEqual([t.key, t.review!.grade, t.review!.planned_stop, t.entry_uid, t.review_state], [fresh.key, 'A', 148, entry.uid, 'promoted']);
  assert.deepEqual(t.review!.tags.map((x) => x.id), [goodTag]);
  const back = (await req('GET', `/api/playbook/entries/${entry.uid}`)).json;
  assert.deepEqual([back.trade_key, back.trade_missing, back.symbol], [fresh.key, false, 'DDOG']);
  assert.ok(!(await req('GET', '/api/playbook/inbox')).json.orphans.some((o: { trade_key: string }) => o.trade_key === ddog.key));
});

test('orphan "leg": an opening order joins two open trades, so the later one\'s review sits on a leg; rekey attaches it', async () => {
  const x1 = await tradeOf('SNOW 271217C200');
  const x2 = await tradeOf('SNOW 271217C250');
  await req('PUT', `/api/playbook/trades/${enc(x2.key)}/review`, { grade: 'B' });
  sync({ ddogOpen: '8003', snowJoin: true });
  const joined = await tradeOf('SNOW 271217C200');
  assert.deepEqual([joined.key, joined.leg_count, joined.grouping, joined.review], [x1.key, 2, 'order', null]);
  const orphan = (await req('GET', '/api/playbook/inbox')).json.orphans.find((o: { trade_key: string }) => o.trade_key === x2.key);
  assert.deepEqual([orphan.reason, orphan.suggested_key], ['leg', x1.key]);
  // The review on the leg isn't merged into the trade's own: a PUT there is refused with the trade's key.
  assert.equal((await req('PUT', `/api/playbook/trades/${enc(x2.key)}/review`, { grade: 'A' })).json.trade_key, x1.key);
  const attached = (await req('POST', `/api/playbook/reviews/${enc(x2.key)}/rekey`, { trade_key: x1.key })).json as Trade;
  assert.deepEqual([attached.key, attached.review!.grade], [x1.key, 'B']);
});

test('orphan "missing" after a same-instant close and open arrive in the other order on a later sync', async () => {
  const db = getDb();
  const ins = db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier,
                          time, et_date, fees, description, seq, order_id) VALUES (?, 'schwab', ?, 'SC-4k', 'QQQ', 'equity', ?, ?, 100, ?, 1, ?, ?, 0, NULL, ?, ?)`);
  const top = db.prepare('SELECT MAX(seq) FROM fills').pluck().get() as number;
  ins.run('schwab-970001', SC_4K, 'open', 'buy', 500, '2026-11-19T14:31:00.000Z', '2026-11-19', top + 1, '97001');
  ins.run('schwab-970002', SC_4K, 'close', 'sell', 501, '2026-11-19T15:00:00.000Z', '2026-11-19', top + 2, '97002');
  ins.run('schwab-970003', SC_4K, 'open', 'buy', 501, '2026-11-19T15:00:00.000Z', '2026-11-19', top + 3, '97003');
  ins.run('schwab-970004', SC_4K, 'close', 'sell', 502, '2026-11-19T15:30:00.000Z', '2026-11-19', top + 4, '97004');
  const reentry = `E|${SC_4K}|QQQ|long|schwab-970003`;
  assert.ok((await allTrades('&ticker=QQQ')).some((t) => t.key === reentry));
  await req('PUT', `/api/playbook/trades/${enc(reentry)}/review`, { grade: 'A' });
  // The next fetch numbers the open before the close: the position never goes flat, one trade.
  db.prepare("UPDATE fills SET seq = seq + 1000 WHERE fill_id = 'schwab-970002'").run();
  db.prepare("UPDATE fills SET seq = seq + 1000 WHERE fill_id = 'schwab-970004'").run();
  assert.deepEqual((await allTrades('&ticker=QQQ')).map((t) => t.key), [`E|${SC_4K}|QQQ|long|schwab-970001`]);
  const orphan = (await req('GET', '/api/playbook/inbox')).json.orphans.find((o: { trade_key: string }) => o.trade_key === reentry);
  assert.equal(orphan.reason, 'missing');
});

// ── Closes with no stored opening fill ──

test('unpaired: /trades/unpaired lists the META share sale as the likely exercise delivery; the inbox only from the cutoff', async () => {
  const unpaired = (await req('GET', '/api/playbook/trades/unpaired')).json;
  const meta = unpaired.find((u: { fill_id: string }) => u.fill_id === 'tradestation-1259110377-0');
  const option = await tradeOf('META 260427C675');
  assert.deepEqual([meta.quantity, meta.session, meta.trade_key, meta.likely_exercise.trade_key, meta.likely_exercise.contracts],
    [900, '2026-04-28', null, option.key, 9]);
  assert.deepEqual([option.flags, option.risk_note, option.r], [['exercised'], 'pnl_incomplete', null]);
  assert.deepEqual((await getTrade(option.key)).deliveries.map((d) => d.fill_id), ['tradestation-1259110377-0']);
  assert.ok(!(await req('GET', '/api/playbook/inbox')).json.unpaired.some((u: { fill_id: string }) => u.fill_id === meta.fill_id));
  await setCutoff('2026-04-01');
  assert.ok((await req('GET', '/api/playbook/inbox')).json.unpaired.some((u: { fill_id: string }) => u.fill_id === meta.fill_id));
  await setCutoff('2026-11-23');
  // Sorted on net, the exercised trade comes after every other.
  const byNet = (await allTrades('&sort=net')).map((t) => t.key);
  assert.equal(byNet[byNet.length - 1], option.key);
});
