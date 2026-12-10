import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`. Fills go in through
// applyTradeSync (the brokers' own payloads); no marks, no network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-stats-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { StatsObservation } from '../src/playbook/stats-types';
import type { TradeSummary } from '../src/playbook/trade-types';

const TS_R = '10000001';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let S: typeof import('../src/playbook/stats');
let D: typeof import('../src/playbook/decay');
let SD: typeof import('../src/playbook/stats-data');
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  S = await import('../src/playbook/stats');
  D = await import('../src/playbook/decay');
  SD = await import('../src/playbook/stats-data');
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  T.setMarksLoader(async () => null);
  const { playbookRouter } = await import('../src/server/playbook');
  const app = express();
  app.use(express.json());
  app.use('/', playbookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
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

// ── Pure: statsLine, breakdowns, decay ──

const ob = (o: Partial<StatsObservation>): StatsObservation => ({
  id: o.id ?? 'x', source: 'trade', setup_id: 1, ticker: 'AAA', display: 'AAA', direction: 'long', timeframe: 'intraday',
  session: '2026-11-23', close_session: '2026-11-23', net: null, r: null, hold_minutes: null, grade: null, regime: null,
  spy_trend: null, entry_bucket: null, weekday: null, entry_uid: null, ...o,
});

test('statsLine: wins by net, else by R; $ and R expectancy; breakeven counts in n only', () => {
  const nets = [300, -100, 0, 200];
  const rs = [1.5, -0.5, null, 1.0];
  const line = S.statsLine(nets.map((net, i) => ob({ net, r: rs[i], hold_minutes: 30 * (i + 1) })));
  assert.deepEqual(
    [line.n, line.wins, line.losses, line.win_rate, line.net, line.usd_count, line.expectancy_usd, line.avg_win_usd, line.avg_loss_usd, line.profit_factor],
    [4, 2, 1, 0.5, 400, 4, 100, 250, -100, 5],
  );
  assert.equal(line.r_count, 3);
  assert.ok(Math.abs(line.expectancy_r! - 0.6666666667) < 1e-9);
  assert.deepEqual([line.avg_win_r, line.avg_loss_r, line.avg_hold_minutes, line.manual], [1.25, -0.5, 75, 0]);

  const manual = S.statsLine([ob({ source: 'manual', net: null, r: 1 })]);
  assert.deepEqual([manual.n, manual.wins, manual.manual, manual.usd_count, manual.r_count, manual.profit_factor], [1, 1, 1, 0, 1, null]);
  const empty = S.statsLine([]);
  assert.deepEqual([empty.n, empty.win_rate, empty.expectancy_usd, empty.expectancy_r, empty.avg_hold_minutes], [0, null, null, null, null]);
});

test('breakdownsOf: every key in its fixed order; a futures entry at 19:00 ET is after hours, on its Globex session\'s weekday', () => {
  // Monday 2026-11-23 19:00 ET = 2026-11-24T00:00Z: the Globex session is Tuesday's.
  const opened = '2026-11-24T00:00:00.000Z';
  assert.equal(S.entryBucketOf(opened), 'after');
  assert.equal(S.entryBucketOf('2026-11-23'), null, 'a bare date has no time of day');
  assert.equal(S.entryBucketOf('2026-11-23T14:45:00.000Z'), 'open', '09:45 ET');
  assert.deepEqual([S.weekdayOf('2026-11-24'), S.weekdayOf('2026-11-28'), S.weekdayOf(null)], ['Tue', null, null]);
  const fut = ob({ id: 'nq', ticker: '/NQ', session: '2026-11-24', entry_bucket: S.entryBucketOf(opened), weekday: S.weekdayOf('2026-11-24'), net: 500 });
  const b = S.breakdownsOf([fut, ob({ id: 'a', grade: 'A', regime: 'range', spy_trend: 'above', net: -50 })]);
  assert.deepEqual(b.regime.map((x) => x.key), ['uptrend', 'downtrend', 'range', 'volatile', 'none']);
  assert.deepEqual(b.regime.map((x) => x.label), ['Uptrend', 'Downtrend', 'Range', 'Volatile', 'No regime']);
  assert.deepEqual(b.spy_trend.map((x) => x.key), ['above', 'below', 'unknown']);
  assert.deepEqual(b.entry_bucket.map((x) => x.key), ['pre', 'open', 'morning', 'midday', 'afternoon', 'close', 'after', 'unknown']);
  assert.deepEqual(b.entry_bucket.map((x) => x.label), [
    'Pre-market', 'Open (9:30–10)', 'Morning (10–11:30)', 'Midday (11:30–2)', 'Afternoon (2–3:30)', 'Close (3:30–4)', 'After hours', 'Unknown',
  ]);
  assert.deepEqual(b.weekday.map((x) => x.key), ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']);
  assert.deepEqual(b.grade.map((x) => [x.key, x.label]), [['A', 'Grade A'], ['B', 'Grade B'], ['C', 'Grade C'], ['none', 'Ungraded']]);
  const n = (list: { key: string; stats: { n: number } }[], key: string) => list.find((x) => x.key === key)!.stats.n;
  assert.deepEqual([n(b.entry_bucket, 'after'), n(b.entry_bucket, 'unknown'), n(b.weekday, 'Tue'), n(b.weekday, 'Mon')], [1, 1, 1, 0]);
  assert.deepEqual([n(b.grade, 'none'), n(b.grade, 'A'), n(b.regime, 'none'), n(b.regime, 'range'), n(b.spy_trend, 'unknown')], [1, 1, 1, 1, 1]);
  assert.equal(b.regime.find((x) => x.key === 'volatile')!.stats.n, 0, 'an empty bucket is listed, n 0');
});

const rObs = (rs: number[]) => rs.map((r, i) => ob({ id: String(i).padStart(4, '0'), r, net: null }));

test('decayOf: below 0, under half of a positive lifetime, ok, insufficient, the $ basis; always labelled', () => {
  const a = D.decayOf(rObs([...Array(5).fill(2), ...Array(20).fill(-0.1)]));
  assert.deepEqual([a.status, a.basis, a.count, a.reason, a.small_sample], ['decay', 'r', 25, 'rolling-20 -0.10R is below 0', true]);
  const b = D.decayOf(rObs([...Array(20).fill(1), ...Array(20).fill(0.3)]));
  assert.equal(b.status, 'decay');
  assert.equal(b.reason, 'rolling-20 +0.30R is under half of lifetime +0.65R');
  assert.equal(b.small_sample, false);
  assert.ok(Math.abs(b.lifetime! - 0.65) < 1e-9 && Math.abs(b.rolling20! - 0.3) < 1e-9);
  const c = D.decayOf(rObs([...Array(20).fill(1), ...Array(20).fill(0.4)]));
  assert.deepEqual([c.status, c.reason], ['ok', null], '0.40 is not under half of 0.70');
  const d = D.decayOf(rObs([...Array(20).fill(-0.3), ...Array(20).fill(-0.1)]));
  assert.deepEqual([d.status, d.reason], ['decay', 'rolling-20 -0.10R is below 0'], 'a negative lifetime: below 0 still flags');
  const e = D.decayOf(rObs(Array(19).fill(1)));
  assert.deepEqual([e.status, e.basis, e.rolling20, e.reason], ['insufficient', null, null, null]);
  // 10 R's and 25 nets: the $ basis.
  const usd = Array.from({ length: 25 }, (_, i) => ob({ id: String(i).padStart(4, '0'), net: i < 5 ? 1000 : 50, r: i < 10 ? 1 : null }));
  const f = D.decayOf(usd);
  assert.deepEqual([f.status, f.basis, f.count], ['decay', 'usd', 25]);
  assert.equal(f.reason, 'rolling-20 +$50 is under half of lifetime +$240');
  for (const x of [a, b, c, d, e, f]) assert.equal(x.label, 'context, not a test');
  assert.deepEqual(D.rollingMeans([1, 2, 3], 2), [null, 1.5, 2.5]);
});

test('performance: 2,000 observations through statsLine, breakdownsOf, sparkOf and decayOf in under 100 ms', () => {
  const grades = ['A', 'B', 'C', null] as const;
  const obs = Array.from({ length: 2000 }, (_, i) => ob({
    id: `t${i}`, net: ((i * 37) % 200) - 90, r: i % 3 ? ((i % 7) - 3) / 2 : null, hold_minutes: i % 400,
    close_session: `2026-${String(1 + (i % 11)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`,
    grade: grades[i % 4], regime: i % 5 ? 'range' : null, entry_bucket: 'morning', weekday: 'Wed',
  }));
  S.statsLine(obs);
  const t0 = performance.now();
  S.statsLine(obs);
  S.breakdownsOf(obs);
  const spark = S.sparkOf(obs);
  D.decayOf([...obs].sort(S.closeOrder));
  const ms = performance.now() - t0;
  assert.equal(spark.length, 2000);
  assert.ok(ms < 100, `took ${ms.toFixed(1)} ms`);
});

// ── Data: the observations, the memo and the routes ──

type Side = 'Buy' | 'Sell' | 'SellShort' | 'BuyToCover';
interface Leg { sym: string; option?: boolean; oc: 'Open' | 'Close'; side: Side; qty: number; px: number }
const tso = (id: string, time: string, legs: Leg[]): TSOrder => ({
  OrderID: id, AccountID: TS_R, Symbol: legs[0].sym, Description: `${legs[0].side} ${legs[0].sym}`,
  AssetType: legs[0].option ? 'STOCKOPTION' : 'STOCK', Quantity: String(legs[0].qty), FilledQuantity: String(legs[0].qty),
  FilledPrice: String(legs[0].px), Status: 'FLL', CommissionFee: '0', OpenedDateTime: time, ClosedDateTime: time,
  OrderType: 'Limit', Side: legs[0].side, TimeInForce: 'DAY',
  Legs: legs.map((l) => ({
    Symbol: l.sym, ExecQuantity: String(l.qty), ExecutionPrice: String(l.px), AssetType: l.option ? 'STOCKOPTION' : 'STOCK',
    OpenOrClose: l.oc, BuyOrSell: l.side,
  })),
});
// 10:00 ET = 15:00Z, 11:00 ET = 16:00Z (EST).
const buy = (id: string, sym: string, day: string, px: number, o: { option?: boolean; qty?: number } = {}) =>
  tso(id, `${day}T15:00:00Z`, [{ sym, option: o.option, oc: 'Open', side: 'Buy', qty: o.qty ?? 100, px }]);
const sell = (id: string, sym: string, day: string, px: number) =>
  tso(id, `${day}T16:00:00Z`, [{ sym, oc: 'Close', side: 'Sell', qty: 100, px }]);

const orders: TSOrder[] = [
  buy('9001', 'AAA', '2026-11-16', 100), sell('9002', 'AAA', '2026-11-16', 103),   // +300, Pullback A (then promoted)
  buy('9003', 'BBB', '2026-11-17', 50), sell('9004', 'BBB', '2026-11-17', 49),     // −100, Pullback B
  buy('9005', 'CCC', '2026-11-18', 20),                                            // open, Pullback
  buy('9006', 'XYZ 260417C50', '2026-04-10', 2, { option: true, qty: 1 }),          // exercised (XYZ 60 on its expiry), Pullback
  buy('9007', 'DDD', '2026-11-19', 10), sell('9008', 'DDD', '2026-11-19', 10.5),   // +50, dismissed with Pullback
  buy('9009', 'EEE', '2026-11-19', 30), sell('9010', 'EEE', '2026-11-19', 31),     // reviewed, no setup
  buy('9011', 'FFF', '2026-11-20', 30), sell('9012', 'FFF', '2026-11-20', 29),     // no review
];
const sync = () => applyTradeSync({
  today: '2026-11-24',
  tradestation: { windowStart: '2026-01-01', orders, completeAccounts: [TS_R] },
  schwab: { windowStart: '2026-01-01', txns: [], completeAccounts: [] },
});

let pullback = 0;
let breakout = 0;
const tradeOf = (symbol: string): TradeSummary => {
  const t = T.listTrades({ limit: 2000 }).trades.find((x) => x.symbol === symbol);
  assert.ok(t, `no trade in ${symbol}`);
  return t;
};

/** Weekdays from `from` to `to`, inclusive. */
function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T12:00:00Z`); t <= Date.parse(`${to}T12:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

test('routes before any setup: no setups, the note and the label; an unknown setup is a 404', async () => {
  const r = await req('GET', '/api/playbook/stats');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.setups, []);
  assert.equal(r.json.note, 'No setups yet: stats appear once a reviewed trade names one.');
  assert.equal(r.json.label, 'context, not a test');
  assert.equal((await req('GET', '/api/playbook/stats/999')).status, 404);
  assert.equal((await req('GET', '/api/playbook/stats/abc')).status, 400);
});

test('observations: every reviewed trade naming the setup (dismissed too) and unlinked manual entries; open, exercised and untagged apart', async () => {
  const db = getDb();
  // XYZ closed at 60 on its 2026-04-17 expiry: the call held into it was exercised.
  db.prepare("INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES ('XYZ', '2026-04-17', 59, 61, 58, 60, 1)").run();
  // SPY rising into Monday 11-16, then a crash on Tuesday: above its 50-day for entries on 11-16 / 11-17, below after.
  const ins = db.prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  weekdays('2026-03-02', '2026-11-20').forEach((d, i) => {
    const c = d <= '2026-11-16' ? 100 + i : 50;
    ins.run('SPY', d, c, c + 1, c - 1, c, 1e7);
  });
  sync();
  pullback = (await req('POST', '/api/playbook/setups', { name: 'Pullback' })).json.id;
  breakout = (await req('POST', '/api/playbook/setups', { name: 'Breakout' })).json.id;
  RV.upsertReview(tradeOf('AAA').key, { setup_id: pullback, grade: 'A' });
  RV.upsertReview(tradeOf('BBB').key, { setup_id: pullback, grade: 'B' });
  RV.upsertReview(tradeOf('CCC').key, { setup_id: pullback });
  const xyz = tradeOf('XYZ 260417C50');
  assert.ok(xyz.flags.includes('exercised') && xyz.status === 'closed', 'the option was exercised');
  RV.upsertReview(xyz.key, { setup_id: pullback });
  RV.upsertReview(tradeOf('DDD').key, { setup_id: pullback, status: 'dismissed' });
  RV.upsertReview(tradeOf('EEE').key, { grade: 'C' });
  // A linked entry counts through its trade only; an unlinked one with manual numbers counts as 'manual'.
  assert.equal((await req('POST', `/api/playbook/trades/${enc(tradeOf('AAA').key)}/promote`, {})).status, 201);
  const manual = await req('POST', '/api/playbook/entries', {
    title: 'Manual win', setup_id: pullback, manual_symbol: 'MMM', manual_direction: 'long', session_date: '2026-11-18',
    manual_opened_on: '2026-11-18', manual_closed_on: '2026-11-20', manual_net_pnl: 200,
  });
  assert.equal(manual.status, 201);
  // An unlinked entry under the setup with no numbers is not an observation.
  assert.equal((await req('POST', '/api/playbook/entries', { title: 'No numbers', setup_id: pullback })).status, 201);

  const o = SD.statsOverview();
  assert.deepEqual(o.setups.map((s) => s.name), ['Breakout', 'Pullback'], 'active setups by name');
  assert.equal(o.note, null);
  const p = o.setups.find((s) => s.setup_id === pullback)!;
  assert.deepEqual([p.stats.n, p.stats.wins, p.stats.losses, p.stats.net, p.stats.manual, p.open, p.excluded], [4, 3, 1, 450, 1, 1, 1]);
  assert.equal(o.setups.find((s) => s.setup_id === breakout)!.stats.n, 0);
  assert.equal(o.setups.reduce((s, x) => s + x.stats.n, 0), 4, 'the untagged trades (a review with no setup, no review) are in no setup');
  assert.equal(p.decay.status, 'insufficient');
  assert.equal(p.spark.length, 4);
  assert.equal(p.spark[p.spark.length - 1].cum_usd, 450);

  const d = SD.setupStatsDetail(pullback)!;
  const byId = new Map(d.observations.map((x) => [x.id, x]));
  const m = d.observations.find((x) => x.source === 'manual')!;
  assert.deepEqual([m.net, m.hold_minutes, m.session, m.close_session, m.weekday, m.entry_bucket], [200, 2 * 1440, '2026-11-18', '2026-11-20', 'Wed', null]);
  assert.deepEqual(d.observations.map((x) => x.close_session), ['2026-11-20', '2026-11-19', '2026-11-17', '2026-11-16'], 'newest first');
  const aaa = byId.get(tradeOf('AAA').key)!;
  assert.deepEqual([aaa.net, aaa.grade, aaa.entry_bucket, aaa.weekday, aaa.hold_minutes, aaa.spy_trend], [300, 'A', 'morning', 'Mon', 60, 'above']);
  assert.ok(aaa.entry_uid, 'the promoted entry is named on the trade, not counted again');
  assert.equal(byId.get(tradeOf('DDD').key)!.spy_trend, 'below', 'SPY at the last close before 11-19');
  const sp = (k: string) => d.breakdowns.spy_trend.find((x) => x.key === k)!.stats.n;
  assert.deepEqual([sp('above'), sp('below'), sp('unknown')], [2, 2, 0]);
  const gr = (k: string) => d.breakdowns.grade.find((x) => x.key === k)!.stats.n;
  assert.deepEqual([gr('A'), gr('B'), gr('C'), gr('none')], [1, 1, 0, 2]);
  assert.equal(d.curve.length, 4);
  assert.ok(d.curve.every((c) => c.rolling20 === null), 'no basis yet: no rolling mean');
});

test('the memo: a grade change shows; nothing changed is the same object with no rebuild; a sync alone moves it', () => {
  const d1 = SD.setupStatsDetail(pullback)!;
  const v = T.tradeBookVersion();
  assert.equal(SD.setupStatsDetail(pullback), d1, 'the same object');
  assert.equal(T.tradeBookVersion(), v, 'no trade-book rebuild');

  RV.upsertReview(tradeOf('BBB').key, { grade: 'C' });
  const d2 = SD.setupStatsDetail(pullback)!;
  assert.notEqual(d2, d1);
  assert.deepEqual(['B', 'C'].map((g) => d2.breakdowns.grade.find((x) => x.key === g)!.stats.n), [0, 1]);

  // A review waiting for a trade the next sync brings (the key is the opening fill's): nothing counts until it lands.
  const key = `E|${TS_R}|GGG|long|tradestation-9013-0`;
  getDb().prepare(`INSERT INTO playbook_reviews (trade_key, status, setup_id, created_at, updated_at) VALUES (?, 'reviewed', ?, ?, ?)`)
    .run(key, pullback, '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z');
  const before = SD.statsOverview().setups.find((s) => s.setup_id === pullback)!.stats.n;
  orders.push(buy('9013', 'GGG', '2026-11-20', 40), sell('9014', 'GGG', '2026-11-20', 42));
  sync();
  // No other read in between: the stats' own memo key rebuilds the trade book.
  const after = SD.statsOverview().setups.find((s) => s.setup_id === pullback)!;
  assert.equal(after.stats.n, before + 1);
  assert.equal(after.stats.net, 650);
});

test('the memo follows R\'s other sources: a Stocks in Play stop set before the entry, an observed stop', () => {
  const db = getDb();
  const rOf = (symbol: string) => SD.setupStatsDetail(pullback)!.observations.find((x) => x.id === tradeOf(symbol).key)!.r;
  assert.equal(rOf('AAA'), null);
  const at = '2026-11-16T12:00:00.000Z';
  const tpl = Number(db.prepare("INSERT INTO checklist_templates (kind, version, created_at, updated_at) VALUES ('daily', 1, ?, ?)").run(at, at).lastInsertRowid);
  const sid = Number(db.prepare(`INSERT INTO checklist_sessions (kind, session_date, template_id, template_version, created_by, created_at, updated_at)
    VALUES ('daily', '2026-11-16', ?, 1, 'cron', ?, ?)`).run(tpl, at, at).lastInsertRowid);
  db.prepare(`INSERT INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, sort_order, status, source, a_list, direction, stop, stop_set_at, targets_json, created_at, updated_at)
    VALUES ('sip-aaa', ?, 'daily', '2026-11-16', 'AAA', 10, 'active', 'user', 1, 'long', 98, '2026-11-16T13:00:00.000Z', '[]', ?, ?)`).run(sid, at, at);
  assert.equal(rOf('AAA'), 1.5, '+$300 on a 2-point stop × 100');

  assert.equal(rOf('BBB'), null);
  const bbb = tradeOf('BBB');
  db.prepare(`INSERT INTO playbook_observed_stops (leg_key, account_id, symbol, stop, source, quantity, seen_at)
    VALUES (?, ?, 'BBB', 49.5, 'broker', 100, '2026-11-17T15:01:00.000Z')`).run(bbb.key, TS_R);
  assert.equal(rOf('BBB'), -2, '−$100 on a half-point observed stop × 100');
});

test('routes: a summary and a detail carry exactly the frozen fields', async () => {
  const o = await req('GET', '/api/playbook/stats');
  assert.deepEqual(Object.keys(o.json).sort(), ['as_of', 'label', 'note', 'setups']);
  const summaryKeys = ['decay', 'excluded', 'jack_screen', 'name', 'active', 'open', 'setup_id', 'spark', 'stats', 'timeframe'].sort();
  for (const s of o.json.setups) assert.deepEqual(Object.keys(s).sort(), summaryKeys);
  const statsKeys = [
    'n', 'wins', 'losses', 'win_rate', 'usd_count', 'net', 'expectancy_usd', 'avg_win_usd', 'avg_loss_usd', 'profit_factor',
    'r_count', 'expectancy_r', 'avg_win_r', 'avg_loss_r', 'avg_hold_minutes', 'manual',
  ].sort();
  assert.deepEqual(Object.keys(o.json.setups[0].stats).sort(), statsKeys);
  assert.deepEqual(Object.keys(o.json.setups[0].decay).sort(), ['basis', 'count', 'label', 'lifetime', 'reason', 'rolling20', 'small_sample', 'status']);
  const d = await req('GET', `/api/playbook/stats/${pullback}`);
  assert.equal(d.status, 200);
  assert.deepEqual(Object.keys(d.json).sort(), [...summaryKeys, 'breakdowns', 'curve', 'observations'].sort());
  assert.deepEqual(Object.keys(d.json.breakdowns).sort(), ['entry_bucket', 'grade', 'regime', 'spy_trend', 'weekday']);
  assert.deepEqual(Object.keys(d.json.curve[0]).sort(), ['cum_r', 'cum_usd', 'rolling20', 't']);
  assert.deepEqual(Object.keys(d.json.observations[0]).sort(), [
    'close_session', 'direction', 'display', 'entry_bucket', 'entry_uid', 'grade', 'hold_minutes', 'id', 'net', 'r', 'regime',
    'session', 'setup_id', 'source', 'spy_trend', 'ticker', 'timeframe', 'weekday',
  ]);
  assert.deepEqual(Object.keys(d.json.breakdowns.grade[0]).sort(), ['key', 'label', 'stats']);

  // A retired setup with observations stays listed, after the active ones.
  assert.equal((await req('DELETE', `/api/playbook/setups/${pullback}`)).status, 200);
  const after = (await req('GET', '/api/playbook/stats')).json;
  assert.deepEqual(after.setups.map((s: { name: string; active: number }) => [s.name, s.active]), [['Breakout', 1], ['Pullback', 0]]);
  await req('DELETE', `/api/playbook/setups/${breakout}`);
  const none = (await req('GET', '/api/playbook/stats')).json;
  assert.deepEqual(none.setups.map((s: { name: string }) => s.name), ['Pullback'], 'a retired setup without observations is left out');
  assert.equal(none.note, 'No setups yet: stats appear once a reviewed trade names one.');
});
