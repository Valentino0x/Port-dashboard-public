import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Playbook Phase 5 (contract §4.10): the ranking (pure), the whole Playbook's
// breakdowns and the routes. Scratch database and no phone relay before any
// src/ import — static imports are hoisted, so every src/ module is loaded in
// `before`. Fills go in through applyTradeSync (the brokers' own payloads); no
// marks, no network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-analytics-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { RankRow, RankingResponse } from '../src/playbook/analytics-types';
import type { SetupStatsSummary, StatsObservation } from '../src/playbook/stats-types';
import type { TradeSummary } from '../src/playbook/trade-types';

const TS_R = '10000001';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let R: typeof import('../src/playbook/ranking');
let S: typeof import('../src/playbook/stats');
let D: typeof import('../src/playbook/decay');
let SD: typeof import('../src/playbook/stats-data');
let AD: typeof import('../src/playbook/analytics-data');
let AT: typeof import('../src/playbook/analytics-types');
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  R = await import('../src/playbook/ranking');
  S = await import('../src/playbook/stats');
  D = await import('../src/playbook/decay');
  SD = await import('../src/playbook/stats-data');
  AD = await import('../src/playbook/analytics-data');
  AT = await import('../src/playbook/analytics-types');
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  // Never the dashboard snapshot (it calls Coinbase and wallets when their keys are set).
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
const near = (a: number | null | undefined, b: number, msg?: string) =>
  assert.ok(a != null && Math.abs(a - b) < 1e-9, `${msg ?? 'value'}: expected ${b}, got ${a}`);

// ── Pure: the ranking ──

test('1. rankEnd: a trading day is its own end; a weekend or a holiday ends on the session before', () => {
  assert.equal(R.rankEnd('2026-11-22'), '2026-11-20');
  assert.equal(R.rankEnd('2026-11-26'), '2026-11-25', 'Thanksgiving');
  assert.equal(R.rankEnd('2026-11-23'), '2026-11-23');
});

test('2. sessionsBack counts the end as the first session', () => {
  assert.equal(R.sessionsBack('2026-11-20', 1), '2026-11-20');
  assert.equal(R.sessionsBack('2026-11-20', 63), '2026-08-25');
  assert.equal(R.sessionsBack('2026-11-20', 126), '2026-05-26');
});

test('3. sessionsBetween counts trading days, both ends included; none for a weekend or a reversed range', () => {
  assert.equal(R.sessionsBetween('2026-11-02', '2026-11-20'), 15);
  assert.equal(R.sessionsBetween('2026-11-23', '2026-11-27'), 4);
  assert.equal(R.sessionsBetween('2026-01-02', '2026-11-20'), 224);
  assert.equal(R.sessionsBetween('2026-11-22', '2026-11-22'), 0);
  assert.equal(R.sessionsBetween('2026-11-20', '2026-11-02'), 0);
});

test('4. windowOf: the nominal start, or the first observation when later; all = the first observation', () => {
  assert.deepEqual(R.windowOf('63', '2026-11-20', '2026-11-02'),
    { key: '63', from: '2026-11-02', to: '2026-11-20', sessions: 15, starts_at_first: true });
  assert.deepEqual(R.windowOf('63', '2026-11-20', '2026-01-02'),
    { key: '63', from: '2026-08-25', to: '2026-11-20', sessions: 63, starts_at_first: false });
  assert.deepEqual(R.windowOf('all', '2026-11-20', '2026-01-02'),
    { key: 'all', from: '2026-01-02', to: '2026-11-20', sessions: 224, starts_at_first: true });
  assert.deepEqual(R.windowOf('126', '2026-11-20', null),
    { key: '126', from: null, to: '2026-11-20', sessions: null, starts_at_first: false });
});

test('5. meanSe: the sample standard deviation over √n; none under 2 values', () => {
  const a = R.meanSe([1, 2, -1, 1, 0.5, -0.5]);
  near(a.mean, 0.5);
  near(a.se, 0.4472135955);
  assert.deepEqual(R.meanSe([3]), { mean: 3, se: null });
  assert.deepEqual(R.meanSe([]), { mean: null, se: null });
});

// Literal observations (the stats test's ob()), closing on the trading days 11-02 … 11-20.
const NOV = ['02', '03', '04', '05', '06', '09', '10', '11', '12', '13', '16', '17', '18', '19', '20'].map((d) => `2026-11-${d}`);
let nextId = 0;
const ob = (o: Partial<StatsObservation>): StatsObservation => ({
  id: o.id ?? `o${String(nextId++).padStart(5, '0')}`, source: 'trade', setup_id: 1, ticker: 'AAA', display: 'AAA', direction: 'long',
  timeframe: 'intraday', session: o.close_session ?? '2026-11-23', close_session: '2026-11-23', net: null, r: null, hold_minutes: null,
  grade: null, regime: null, spy_trend: null, entry_bucket: null, weekday: null, entry_uid: null, ...o,
});
/** Observations closing on the given sessions, in close order. */
const series = (setupId: number, vals: { net?: number | null; r?: number | null }[], days: string[]): StatsObservation[] =>
  vals.map((v, i) => ob({ setup_id: setupId, net: v.net ?? null, r: v.r ?? null, close_session: days[i] }));

const summary = (id: number, name: string, obs: StatsObservation[], active: 0 | 1 = 1): SetupStatsSummary => ({
  setup_id: id, name, active, timeframe: null, jack_screen: null, stats: S.statsLine(obs), open: 0, excluded: 0,
  decay: D.decayOf(obs), spark: S.sparkOf(obs),
});

function fixtureSix() {
  const a = series(1, [1, 2, -1, 1, 0.5, -0.5].map((r, i) => ({ r, net: [100, 200, -100, 100, 50, -50][i] })),
    [NOV[0], NOV[2], NOV[4], NOV[6], NOV[8], NOV[10]]);
  const b = series(2, [...Array(4).fill({ net: 500, r: 2 }), ...Array(6).fill({ net: -100 })],
    [NOV[1], NOV[3], NOV[5], NOV[7], NOV[9], NOV[11], NOV[12], NOV[13], NOV[14], NOV[14]]);
  const c = series(3, [{ r: 3, net: 300 }, { r: 3, net: 300 }, { r: 3, net: 300 }], [NOV[3], NOV[8], NOV[12]]);
  const e = series(5, Array(5).fill({ net: 100 }), ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-14']);
  const bySetup = new Map<number, StatsObservation[]>([[1, a], [2, b], [3, c], [5, e]]);
  const setups = [summary(1, 'A', a), summary(2, 'B', b), summary(3, 'C', c), summary(4, 'D', []), summary(5, 'E', e, 0)];
  return { setups, bySetup };
}
const rank = (setups: SetupStatsSummary[], bySetup: Map<number, StatsObservation[]>, o: { basis?: 'r' | 'usd' | null; window?: '63' | '126' | '252' | 'all'; today?: string } = {}): RankingResponse =>
  R.rankSetups({ setups, bySetup, window: o.window ?? 'all', basis: o.basis ?? null, today: o.today ?? '2026-11-20', now: new Date('2026-11-20T22:00:00Z') });
const byNameOf = (rows: RankRow[], name: string) => rows.find((r) => r.name === name)!;

test('6. rankSetups, the default basis: $ when a setup with 5+ trades lacks an R on enough of them', () => {
  const { setups, bySetup } = fixtureSix();
  const out = rank(setups, bySetup);
  assert.deepEqual(out.window, { key: 'all', from: '2026-11-02', to: '2026-11-20', sessions: 15, starts_at_first: true });
  assert.equal(out.basis, 'usd');
  assert.equal(out.basis_chosen, false);
  assert.equal(out.basis_note, "Ranked on $: 1 of 2 setups with 5+ trades in the window has too few trades with an R (ranking on R needs an R on 5 of a setup's trades and on at least half; a trade has an R once it has a stop or a risk $).");
  assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['B', 1], ['A', 2]]);
  const b = out.ranked[0];
  near(b.score_usd, 1960, 'B score_usd');
  near(b.per_month, 14, 'B per_month');
  near(b.expectancy_usd, 140, 'B expectancy_usd');
  // 97.97958971 to the contract's 8 places; ±1e-9 needs the exact √(96000 / 10) = √9600.
  near(b.se_usd, Math.sqrt(9600), 'B se_usd');
  assert.ok(Math.abs(b.se_usd! - 97.97958971) < 1e-8);
  assert.equal(b.score_r, null);
  near(b.best_share, 0.25, 'B best_share');
  near(b.exp_ex_best, 100, 'B exp_ex_best');
  const a = out.ranked[1];
  near(a.score_usd, 420, 'A score_usd');
  near(a.score_r, 4.2, 'A score_r');
  near(a.per_month, 8.4, 'A per_month');
  near(a.se_r, 0.4472135955, 'A se_r');
  near(a.se_usd, 44.72135955, 'A se_usd');
  near(a.best_share, 0.4444444444, 'A best_share');
  near(a.exp_ex_best, 20, 'A exp_ex_best');
  assert.equal(a.reason, null);
  assert.deepEqual(out.few.map((r) => [r.name, r.reason, r.rank]), [['C', '3 trades in the window: 5 needed', null]]);
  near(out.few[0].best_share, 0.3333333333, 'C best_share');
  near(out.few[0].exp_ex_best, 300, 'C exp_ex_best');
  assert.deepEqual(out.retired.map((r) => [r.name, r.reason, r.rank]), [['E', 'retired', null]]);
  near(out.retired[0].best_share, 0.2, 'E best_share');
  assert.deepEqual(out.idle, [{ setup_id: 4, name: 'D' }]);
  assert.equal(out.note, null);
  for (const r of [...out.ranked, ...out.few, ...out.retired]) assert.equal(r.small_sample, true, `${r.name} small sample`);
  assert.equal(out.method, AT.RANK_METHOD);
  assert.equal(out.label, 'context, not a test');
  assert.deepEqual([a.first, a.last], ['2026-11-02', '2026-11-16']);
  assert.equal(a.decay.status, 'insufficient', 'the lifetime decay, as Phase 4 computes it');
});

test('7. rankSetups on R, as chosen: a setup without an R on 5 and on half is too few, with its reason', () => {
  const { setups, bySetup } = fixtureSix();
  const out = rank(setups, bySetup, { basis: 'r' });
  assert.equal(out.basis, 'r');
  assert.equal(out.basis_chosen, true);
  assert.equal(out.basis_note, 'Ranked on R, as chosen: a setup needs an R on 5 of its trades in the window and on at least half of them.');
  assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['A', 1]]);
  near(out.ranked[0].score_r, 4.2);
  near(out.ranked[0].best_share, 0.4444444444, 'A best_share on R');
  near(out.ranked[0].exp_ex_best, 0.2, 'A exp_ex_best on R');
  assert.deepEqual(out.few.map((r) => [r.name, r.reason]), [
    ['B', 'R on 4 of 10: needs R on 5 and on at least half'],
    ['C', '3 trades in the window: 5 needed'],
  ]);
  near(out.few[0].best_share, 0.25, 'B best_share on its four R of 2');
});

test('8. rankSetups on $, as chosen', () => {
  const { setups, bySetup } = fixtureSix();
  const out = rank(setups, bySetup, { basis: 'usd' });
  assert.equal(out.basis_note, 'Ranked on $, as chosen.');
  assert.equal(out.basis_chosen, true);
  assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['B', 1], ['A', 2]]);
});

test('9. ties: an equal score goes by n, then by name; identical results have a standard error of 0', () => {
  const days = (n: number) => [NOV[0], ...NOV.slice(14 - (n - 2), 15)].slice(0, n);
  const mk = (id: number, n: number) => series(id, Array(n).fill({ net: 100 }), days(n));
  const hotel = mk(1, 5);
  const golf = mk(2, 5);
  const alpha = mk(3, 6);
  const bySetup = new Map([[1, hotel], [2, golf], [3, alpha]]);
  const out = rank([summary(3, 'Alpha', alpha), summary(2, 'Golf', golf), summary(1, 'Hotel', hotel)], bySetup);
  assert.equal(out.window.sessions, 15);
  assert.equal(out.basis, 'usd', 'no setup has an R');
  assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['Alpha', 1], ['Golf', 2], ['Hotel', 3]]);
  near(byNameOf(out.ranked, 'Alpha').score_usd, 840);
  near(byNameOf(out.ranked, 'Golf').score_usd, 700);
  near(byNameOf(out.ranked, 'Hotel').score_usd, 700);
  for (const r of out.ranked) assert.equal(r.se_usd, 0, `${r.name} se 0`);
});

test('9a. one trade carries a setup: the order stands and the row carries the facts', () => {
  const outlier = series(1, [50, -1, -1, -1, -1].map((r, i) => ({ r, net: [5000, -100, -100, -100, -100][i] })),
    [NOV[0], NOV[3], NOV[6], NOV[9], NOV[12]]);
  const steady = series(2, Array.from({ length: 10 }, (_, i) => (i % 2 ? { r: -0.5, net: -50 } : { r: 1, net: 100 })), NOV.slice(5, 15));
  const bySetup = new Map([[1, outlier], [2, steady]]);
  const out = rank([summary(1, 'Outlier', outlier), summary(2, 'Steady', steady)], bySetup, { basis: 'r' });
  assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['Outlier', 1], ['Steady', 2]]);
  const [o, s] = out.ranked;
  near(o.expectancy_r, 9.2); near(o.se_r, 10.2); near(o.per_month, 7); near(o.score_r, 64.4); near(o.best_share, 1); near(o.exp_ex_best, -1);
  near(s.expectancy_r, 0.25); near(s.se_r, 0.25); near(s.per_month, 14); near(s.score_r, 3.5); near(s.best_share, 0.2); near(s.exp_ex_best, 0.1666666667);
});

test('9b. ties in exact arithmetic: the same R\'s closed in another order tie, and the tie goes by n, then name', () => {
  // Summed in close order the two means differ in the last bit (0.34 vs 0.33999999999999997), so an exact
  // comparison put Beta first; the scores are a true tie (0.34 × 5 × 21 / 5 = 7.14) and go by name.
  const vals = [0.1, 0.2, 0.3, 0.4, 0.7];
  const alpha = series(1, vals.map((r) => ({ r, net: r * 100 })), NOV.slice(0, 5));
  const beta = series(2, [...vals].reverse().map((r) => ({ r, net: r * 100 })), NOV.slice(0, 5));
  assert.notEqual(S.statsLine(alpha).expectancy_r, S.statsLine(beta).expectancy_r, 'the probe: the two means differ in the last bit');
  const bySetup = new Map([[1, alpha], [2, beta]]);
  for (const order of [[summary(2, 'Beta', beta), summary(1, 'Alpha', alpha)], [summary(1, 'Alpha', alpha), summary(2, 'Beta', beta)]]) {
    const out = rank(order, bySetup, { basis: 'r', today: '2026-11-06' });
    assert.equal(out.window.sessions, 5);
    assert.deepEqual(out.ranked.map((r) => [r.name, r.rank]), [['Alpha', 1], ['Beta', 2]], `input order ${order.map((s) => s.name)}`);
    for (const r of out.ranked) near(r.score_r, 7.14, `${r.name} score_r`);
  }
  // A real difference still decides: one more trade (n 6, same window) ranks first, and a higher mean beats a lower one.
  const gamma = series(3, [...vals, 0.34].map((r) => ({ r, net: r * 100 })), [...NOV.slice(0, 5), NOV[4]]);
  const out = rank([summary(1, 'Alpha', alpha), summary(2, 'Beta', beta), summary(3, 'Gamma', gamma)],
    new Map([[1, alpha], [2, beta], [3, gamma]]), { basis: 'r', today: '2026-11-06' });
  assert.deepEqual(out.ranked.map((r) => r.name), ['Gamma', 'Alpha', 'Beta']);
  assert.equal(R.scoreSortKey(7.140000000000001), R.scoreSortKey(7.14));
  assert.ok(R.scoreSortKey(7.1400001) > R.scoreSortKey(7.14), 'a difference within 12 significant digits still orders');
});

test('10. no active setup: the note, nothing ranked', () => {
  const { setups, bySetup } = fixtureSix();
  const out = rank(setups.filter((s) => s.name === 'E'), bySetup);
  assert.equal(out.note, AT.RANK_NO_SETUPS);
  assert.deepEqual(out.ranked, []);
  assert.equal(out.basis_note, 'Nothing to rank yet: a setup needs 5 closed trades in the window.');
  assert.deepEqual(out.retired.map((r) => r.name), ['E']);
});

test('11. a Sunday today: the window ends on Friday and a later close is not counted', () => {
  const obs = series(1, [{ net: 100 }, { net: 200 }], ['2026-11-20', '2026-11-23']);
  const out = rank([summary(1, 'Weekend', obs)], new Map([[1, obs]]), { today: '2026-11-22', window: '126' });
  assert.equal(out.window.to, '2026-11-20');
  assert.equal(out.window.from, '2026-11-20');
  assert.equal(out.few[0].n, 1);
  assert.equal(out.few[0].net, 100);
});

test('12. performance: 30 setups × 100 observations in under 50 ms', () => {
  const setups: SetupStatsSummary[] = [];
  const bySetup = new Map<number, StatsObservation[]>();
  for (let s = 1; s <= 30; s++) {
    const obs = Array.from({ length: 100 }, (_, i) => ob({
      setup_id: s, net: ((i * 37 + s) % 200) - 90, r: i % 3 ? ((i % 7) - 3) / 2 : null,
      close_session: `2026-${String(1 + (i % 11)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`,
    })).sort(S.closeOrder);
    bySetup.set(s, obs);
    setups.push(summary(s, `Setup ${String(s).padStart(2, '0')}`, obs));
  }
  rank(setups, bySetup, { window: '126' });
  const t0 = performance.now();
  const out = rank(setups, bySetup, { window: '126' });
  const ms = performance.now() - t0;
  assert.equal(out.ranked.length + out.few.length + out.idle.length, 30);
  assert.ok(ms < 50, `took ${ms.toFixed(1)} ms`);
});

// ── Data and routes: the shared fixture (contract §4.10) ──

type Side = 'Buy' | 'Sell';
const tso = (id: string, time: string, sym: string, oc: 'Open' | 'Close', side: Side, px: number): TSOrder => ({
  OrderID: id, AccountID: TS_R, Symbol: sym, Description: `${side} ${sym}`, AssetType: 'STOCK', Quantity: '100', FilledQuantity: '100',
  FilledPrice: String(px), Status: 'FLL', CommissionFee: '0', OpenedDateTime: time, ClosedDateTime: time,
  OrderType: 'Limit', Side: side, TimeInForce: 'DAY',
  Legs: [{ Symbol: sym, ExecQuantity: '100', ExecutionPrice: String(px), AssetType: 'STOCK', OpenOrClose: oc, BuyOrSell: side }],
});
// 10:00 ET = 15:00Z, 11:00 ET = 16:00Z (EST).
const buy = (id: string, sym: string, day: string, px: number) => tso(id, `${day}T15:00:00Z`, sym, 'Open', 'Buy', px);
const sell = (id: string, sym: string, day: string, px: number) => tso(id, `${day}T16:00:00Z`, sym, 'Close', 'Sell', px);

const orders: TSOrder[] = [
  buy('9101', 'GGG', '2026-11-13', 40), sell('9102', 'GGG', '2026-11-16', 41),     // +100, no review (history)
  buy('9103', 'HHH', '2026-11-13', 25),                                            // open, carried into the week
  buy('9001', 'AAA', '2026-11-16', 100), sell('9002', 'AAA', '2026-11-16', 103),   // +300, Pullback A, R +2, reviewed then promoted
  buy('9003', 'BBB', '2026-11-17', 50), sell('9004', 'BBB', '2026-11-17', 49),     // −100, Pullback B, R −0.5, reviewed
  buy('9005', 'CCC', '2026-11-18', 20),                                            // open, Pullback, reviewed
  buy('9007', 'DDD', '2026-11-19', 10), sell('9008', 'DDD', '2026-11-19', 10.5),   // +50, Pullback, dismissed
  buy('9009', 'EEE', '2026-11-19', 30), sell('9010', 'EEE', '2026-11-19', 31),     // +100, grade C, reviewed, no setup
  buy('9011', 'FFF', '2026-11-20', 30), sell('9012', 'FFF', '2026-11-20', 29),     // −100, no review (history)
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
const bucketN = (list: { key: string; stats: { n: number } }[], key: string) => list.find((x) => x.key === key)!.stats.n;

test('13. before the fixture: empty breakdowns with the scope\'s note, every bucket n 0; the ranking\'s no-setups note', async () => {
  const r = await req('GET', '/api/playbook/analytics/breakdowns');
  assert.equal(r.status, 200);
  assert.equal(r.json.stats.n, 0);
  assert.equal(r.json.scope, 'reviewed');
  assert.equal(r.json.note, AT.BREAKDOWN_EMPTY.reviewed);
  for (const list of Object.values(r.json.breakdowns) as { stats: { n: number } }[][]) {
    assert.ok(list.length > 0);
    for (const b of list) assert.equal(b.stats.n, 0);
  }
  const s = await req('GET', '/api/playbook/analytics/breakdowns?scope=setups');
  assert.equal(s.json.note, AT.BREAKDOWN_EMPTY.setups);
  assert.equal(s.json.scope_text, AT.SCOPE_TEXT.setups);
  const k = await req('GET', '/api/playbook/analytics/ranking');
  assert.equal(k.status, 200);
  assert.equal(k.json.note, AT.RANK_NO_SETUPS);
  assert.equal(k.json.window.key, '126');
});

test('14. the reviewed scope: reviewed or promoted trades, a setup or not, plus unlinked entries\' typed numbers', async () => {
  sync();
  pullback = (await req('POST', '/api/playbook/setups', { name: 'Pullback' })).json.id;
  breakout = (await req('POST', '/api/playbook/setups', { name: 'Breakout' })).json.id;
  assert.ok(pullback > 0 && breakout > 0);
  RV.upsertReview(tradeOf('AAA').key, { setup_id: pullback, grade: 'A', planned_risk_usd: 150, status: 'reviewed' });
  assert.equal((await req('POST', `/api/playbook/trades/${enc(tradeOf('AAA').key)}/promote`, {})).status, 201);
  RV.upsertReview(tradeOf('BBB').key, { setup_id: pullback, grade: 'B', planned_risk_usd: 200, status: 'reviewed' });
  RV.upsertReview(tradeOf('CCC').key, { setup_id: pullback, status: 'reviewed' });
  RV.upsertReview(tradeOf('DDD').key, { setup_id: pullback, status: 'dismissed' });
  RV.upsertReview(tradeOf('EEE').key, { grade: 'C', status: 'reviewed' });
  const win = await req('POST', '/api/playbook/entries', {
    title: 'Manual win', setup_id: pullback, manual_symbol: 'MMM', manual_direction: 'long', session_date: '2026-11-18',
    manual_opened_on: '2026-11-18', manual_closed_on: '2026-11-20', manual_net_pnl: 200,
  });
  assert.equal(win.status, 201);
  const loss = await req('POST', '/api/playbook/entries', {
    title: 'Manual loss', manual_symbol: 'LLL', manual_direction: 'long', session_date: '2026-11-19',
    manual_opened_on: '2026-11-19', manual_closed_on: '2026-11-19', manual_net_pnl: -80, manual_r: -0.4,
  });
  assert.equal(loss.status, 201);
  assert.equal(tradeOf('AAA').r, 2);
  assert.equal(tradeOf('BBB').r, -0.5);

  const r = (await req('GET', '/api/playbook/analytics/breakdowns')).json;
  const st = r.stats;
  assert.deepEqual([st.n, st.wins, st.losses, st.net, st.usd_count, st.expectancy_usd, st.r_count, st.manual], [5, 3, 2, 420, 5, 84, 3, 2]);
  near(st.expectancy_r, 0.3666666667, 'expectancy_r');
  assert.deepEqual([r.open, r.excluded, r.note, r.from, r.to], [1, 0, null, null, null]);
  const b = r.breakdowns;
  assert.deepEqual(['A', 'B', 'C', 'none'].map((k) => bucketN(b.grade, k)), [1, 1, 1, 2]);
  assert.deepEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].map((k) => bucketN(b.weekday, k)), [1, 1, 1, 2, 0]);
  assert.deepEqual([bucketN(b.entry_bucket, 'morning'), bucketN(b.entry_bucket, 'unknown')], [3, 2]);
  assert.equal(bucketN(b.regime, 'none'), 5);
  assert.equal(bucketN(b.spy_trend, 'unknown'), 5);
  assert.equal(r.observations[0].display, 'Manual win');
  assert.equal(r.observations[r.observations.length - 1].id, tradeOf('AAA').key);
  const ids = new Set(r.observations.map((o: { id: string }) => o.id));
  for (const sym of ['GGG', 'DDD', 'FFF', 'CCC', 'HHH']) assert.ok(!ids.has(tradeOf(sym).key), `${sym} is not in the reviewed scope`);
  const byId = new Map(r.observations.map((o: { id: string }) => [o.id, o]));
  const eee = byId.get(tradeOf('EEE').key) as { setup_id: number | null; setup_name: string | null; review_status: string };
  assert.deepEqual([eee.setup_id, eee.setup_name, eee.review_status], [null, null, 'reviewed']);
  const aaa = byId.get(tradeOf('AAA').key) as { setup_id: number; setup_name: string; review_status: string };
  assert.deepEqual([aaa.setup_id, aaa.setup_name, aaa.review_status], [pullback, 'Pullback', 'promoted']);
  const manualLoss = r.observations.find((o: { display: string }) => o.display === 'Manual loss');
  assert.deepEqual([manualLoss.source, manualLoss.setup_id, manualLoss.review_status], ['manual', null, null]);
  assert.equal(r.scope_text, AT.SCOPE_TEXT.reviewed);
  assert.equal(r.label, 'context, not a test');
});

test('15. the setups scope ties out to the setup stats', async () => {
  const r = (await req('GET', '/api/playbook/analytics/breakdowns?scope=setups')).json;
  const st = r.stats;
  assert.deepEqual([st.n, st.net, st.wins, st.losses, st.r_count, st.manual, r.open], [4, 450, 3, 1, 2, 1, 1]);
  near(st.expectancy_r, 0.75);
  const ids = r.observations.map((o: { id: string }) => o.id);
  assert.ok(ids.includes(tradeOf('DDD').key), 'a dismissed trade naming a setup counts');
  const ddd = r.observations.find((o: { id: string }) => o.id === tradeOf('DDD').key);
  assert.deepEqual([ddd.setup_name, ddd.review_status], ['Pullback', 'dismissed']);
  // The invariant (§4.2).
  const o = SD.statsOverview();
  assert.equal(SD.bookObservations('setups').observations.length, o.setups.reduce((s, x) => s + x.stats.n, 0));
  assert.equal(SD.bookObservations('setups').open, o.setups.reduce((s, x) => s + x.open, 0));
  assert.equal(r.open, o.setups.reduce((s, x) => s + x.open, 0));
});

test('16. a range on close session; an empty range has its own note', async () => {
  const r = (await req('GET', '/api/playbook/analytics/breakdowns?from=2026-11-19')).json;
  assert.deepEqual([r.stats.n, r.stats.net, r.from, r.to], [3, 220, '2026-11-19', null]);
  assert.deepEqual(r.observations.map((o: { display: string }) => o.display).sort(), ['EEE', 'Manual loss', 'Manual win']);
  const e = (await req('GET', '/api/playbook/analytics/breakdowns?from=2026-12-01')).json;
  assert.equal(e.stats.n, 0);
  assert.equal(e.note, AT.BREAKDOWN_EMPTY_RANGE);
  const t = (await req('GET', '/api/playbook/analytics/breakdowns?to=2026-11-17')).json;
  assert.equal(t.stats.n, 2, 'AAA and BBB');
});

test('17. the memo follows a status change', () => {
  const key = tradeOf('EEE').key;
  const n = () => AD.playbookBreakdowns({ scope: 'reviewed', from: null, to: null }).stats.n;
  assert.equal(n(), 5);
  RV.upsertReview(key, { status: 'dismissed' });
  assert.equal(n(), 4);
  RV.upsertReview(key, { status: 'reviewed' });
  assert.equal(n(), 5);
});

test('18. the ranking over the fixture: one setup with too few trades, one idle', () => {
  const out = AD.playbookRanking({ window: '126', basis: null }, new Date('2026-11-24T20:00:00Z'));
  assert.deepEqual(out.window, { key: '126', from: '2026-11-16', to: '2026-11-24', sessions: 7, starts_at_first: true });
  assert.deepEqual(out.few.map((r) => [r.name, r.n, r.reason]), [['Pullback', 4, '4 trades in the window: 5 needed']]);
  near(out.few[0].per_month, 12, 'per_month');
  assert.deepEqual(out.idle, [{ setup_id: breakout, name: 'Breakout' }]);
  assert.deepEqual(out.ranked, []);
  assert.equal(out.basis, 'r');
  assert.equal(out.basis_note, 'Nothing to rank yet: a setup needs 5 closed trades in the window.');
  assert.equal(out.note, null);
});

test('19. route errors: 400 with the contract\'s messages', async () => {
  const cases: [string, string][] = [
    ['/api/playbook/analytics/breakdowns?scope=all', 'scope: must be one of reviewed, setups'],
    ['/api/playbook/analytics/breakdowns?from=11-19', 'from: must be YYYY-MM-DD'],
    ['/api/playbook/analytics/breakdowns?from=2026-11-20&to=2026-11-19', 'from: after to'],
    ['/api/playbook/analytics/ranking?window=90', 'window: must be one of 63, 126, 252, all'],
    ['/api/playbook/analytics/ranking?basis=pct', 'basis: must be one of r, usd'],
    ['/api/playbook/analytics/ranking?window=63&window=126', 'window: must be one of 63, 126, 252, all'],
  ];
  for (const [p, error] of cases) {
    const r = await req('GET', p);
    assert.equal(r.status, 400, p);
    assert.deepEqual(r.json, { error }, p);
  }
  const ok = await req('GET', '/api/playbook/analytics/ranking?window=all&basis=usd');
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.json.window.key, ok.json.basis, ok.json.basis_chosen], ['all', 'usd', true]);
});

test('20. key sets are frozen', async () => {
  const b = (await req('GET', '/api/playbook/analytics/breakdowns')).json;
  assert.deepEqual(Object.keys(b).sort(), ['as_of', 'breakdowns', 'excluded', 'from', 'label', 'note', 'observations', 'open', 'scope', 'scope_text', 'stats', 'to']);
  assert.deepEqual(Object.keys(b.breakdowns).sort(), ['entry_bucket', 'grade', 'regime', 'spy_trend', 'weekday']);
  assert.deepEqual(Object.keys(b.observations[0]).sort(), [
    'close_session', 'direction', 'display', 'entry_bucket', 'entry_uid', 'grade', 'hold_minutes', 'id', 'net', 'r', 'regime',
    'review_status', 'session', 'setup_id', 'setup_name', 'source', 'spy_trend', 'ticker', 'timeframe', 'weekday',
  ]);
  const k = (await req('GET', '/api/playbook/analytics/ranking?window=all')).json;
  assert.deepEqual(Object.keys(k).sort(), ['as_of', 'basis', 'basis_chosen', 'basis_note', 'few', 'idle', 'label', 'method', 'note', 'ranked', 'retired', 'window']);
  assert.deepEqual(Object.keys(k.window).sort(), ['from', 'key', 'sessions', 'starts_at_first', 'to']);
  assert.deepEqual(Object.keys(k.few[0]).sort(), [
    'active', 'best_share', 'decay', 'exp_ex_best', 'expectancy_r', 'expectancy_usd', 'first', 'last', 'losses', 'n', 'name', 'net',
    'open', 'per_month', 'r_count', 'rank', 'reason', 'score_r', 'score_usd', 'se_r', 'se_usd', 'setup_id', 'small_sample',
    'timeframe', 'usd_count', 'wins',
  ]);
  assert.equal(Object.keys(k.few[0]).length, 26);
  assert.deepEqual(Object.keys(k.idle[0]).sort(), ['name', 'setup_id']);
});

test('21. Phase 4 unchanged: the stats routes carry exactly their frozen fields', async () => {
  const o = await req('GET', '/api/playbook/stats');
  assert.deepEqual(Object.keys(o.json).sort(), ['as_of', 'label', 'note', 'setups']);
  const summaryKeys = ['decay', 'excluded', 'jack_screen', 'name', 'active', 'open', 'setup_id', 'spark', 'stats', 'timeframe'].sort();
  for (const s of o.json.setups) assert.deepEqual(Object.keys(s).sort(), summaryKeys);
  const statsKeys = [
    'n', 'wins', 'losses', 'win_rate', 'usd_count', 'net', 'expectancy_usd', 'avg_win_usd', 'avg_loss_usd', 'profit_factor',
    'r_count', 'expectancy_r', 'avg_win_r', 'avg_loss_r', 'avg_hold_minutes', 'manual',
  ].sort();
  assert.deepEqual(Object.keys(o.json.setups[0].stats).sort(), statsKeys);
  const p = o.json.setups.find((s: { setup_id: number }) => s.setup_id === pullback);
  assert.deepEqual([p.stats.n, p.stats.net, p.open, p.excluded], [4, 450, 1, 0]);
  const d = await req('GET', `/api/playbook/stats/${pullback}`);
  assert.equal(d.status, 200);
  assert.deepEqual(Object.keys(d.json).sort(), [...summaryKeys, 'breakdowns', 'curve', 'observations'].sort());
  assert.deepEqual(Object.keys(d.json.observations[0]).sort(), [
    'close_session', 'direction', 'display', 'entry_bucket', 'entry_uid', 'grade', 'hold_minutes', 'id', 'net', 'r', 'regime',
    'session', 'setup_id', 'source', 'spy_trend', 'ticker', 'timeframe', 'weekday',
  ], 'a setup observation carries no Phase 5 field');
  assert.equal((await req('GET', '/api/playbook/stats/abc')).status, 400);
});

test('21a. an exercised trade is left out of both scopes and counted in excluded, by its close session in a range', async () => {
  // The stats test's XYZ call: bought 2026-04-10, held into its 04-17 expiry with XYZ at 60, so it was exercised.
  getDb().prepare("INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES ('XYZ', '2026-04-17', 59, 61, 58, 60, 1)").run();
  orders.push({
    OrderID: '9006', AccountID: TS_R, Symbol: 'XYZ 260417C50', Description: 'Buy XYZ 260417C50', AssetType: 'STOCKOPTION',
    Quantity: '1', FilledQuantity: '1', FilledPrice: '2', Status: 'FLL', CommissionFee: '0',
    OpenedDateTime: '2026-04-10T14:00:00Z', ClosedDateTime: '2026-04-10T14:00:00Z', OrderType: 'Limit', Side: 'Buy', TimeInForce: 'DAY',
    Legs: [{ Symbol: 'XYZ 260417C50', ExecQuantity: '1', ExecutionPrice: '2', AssetType: 'STOCKOPTION', OpenOrClose: 'Open', BuyOrSell: 'Buy' }],
  });
  sync();
  const xyz = tradeOf('XYZ 260417C50');
  assert.ok(xyz.flags.includes('exercised') && xyz.status === 'closed', 'the option was exercised');
  RV.upsertReview(xyz.key, { setup_id: pullback, status: 'reviewed' });
  for (const scope of ['reviewed', 'setups'] as const) {
    const all = (await req('GET', `/api/playbook/analytics/breakdowns?scope=${scope}`)).json;
    assert.equal(all.excluded, 1, `${scope}: counted in excluded`);
    assert.ok(!all.observations.some((o: { id: string }) => o.id === xyz.key), `${scope}: not an observation`);
    assert.equal(all.stats.n, scope === 'reviewed' ? 5 : 4, `${scope}: n unchanged`);
    assert.equal((await req('GET', `/api/playbook/analytics/breakdowns?scope=${scope}&from=2026-11-01`)).json.excluded, 0, `${scope}: out of range`);
    assert.equal((await req('GET', `/api/playbook/analytics/breakdowns?scope=${scope}&to=2026-04-30`)).json.excluded, 1, `${scope}: in range`);
  }
  assert.equal(SD.statsOverview().setups.find((s) => s.setup_id === pullback)!.excluded, 1, 'the setup stats agree');
});
