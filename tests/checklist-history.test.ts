import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Playbook Phase 5 (contract §4.10): the checklist's history (the bias calls
// and their accuracy) and the week review. Scratch database and no phone relay
// before any src/ import — static imports are hoisted, so every src/ module is
// loaded in `before`, history.ts first (the import-cycle check). Fills go in
// through applyTradeSync; no marks, no network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-checklist-history-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';
import type { CallRow, PairRow } from '../src/checklist/accuracy';
import type { PostCloseAuto } from '../src/playbook/run-types';
import type { TradeSummary } from '../src/playbook/trade-types';

const TS_R = '10000001';
const SC_M = '20000002';

let H: typeof import('../src/checklist/history');
let A: typeof import('../src/checklist/accuracy');
let W: typeof import('../src/checklist/week-review');
let RT: typeof import('../src/checklist/review-types');
let CS: typeof import('../src/checklist/sessions');
let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let PlaybookError: typeof import('../src/playbook/types').PlaybookError;
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let server: http.Server;
let base = '';

before(async () => {
  // history.ts first: its imports (trades-data, stats-data, sessions) must load cleanly from it.
  H = await import('../src/checklist/history');
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  CS = await import('../src/checklist/sessions');
  A = await import('../src/checklist/accuracy');
  W = await import('../src/checklist/week-review');
  RT = await import('../src/checklist/review-types');
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  ({ PlaybookError } = await import('../src/playbook/types'));
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  // Never the dashboard snapshot (it calls Coinbase and wallets when their keys are set).
  T.setMarksLoader(async () => null);
  const { checklistRouter } = await import('../src/server/checklist');
  const { playbookRouter } = await import('../src/server/playbook');
  const app = express();
  app.use(express.json());
  app.use('/', checklistRouter);
  app.use('/', playbookRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  CS?.setChecklistClock(null);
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
const SUN_0700 = new Date('2026-11-22T12:00:00Z');
const SUN_1830 = new Date('2026-11-22T23:30:00Z');

function assertPlaybookError(fn: () => unknown, status: number, message: string) {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof PlaybookError, `a PlaybookError, got ${String(e)}`);
    assert.equal(e.status, status);
    assert.equal(e.message, message);
    return true;
  });
}

// ── Pure: accuracy and the week's frame ──

test('22. accuracyLine: scored = recorded, in time and answered; open, late and ignored counted apart', () => {
  const rows: CallRow[] = [
    { bias: 'risk_on', call: 'yes', timing: 'in_time' },
    { bias: 'neutral', call: 'partly', timing: 'in_time' },
    { bias: 'risk_off', call: 'no', timing: 'in_time' },
    { bias: 'risk_on', call: null, timing: 'in_time' },
    { bias: 'neutral', call: null, timing: 'pending' },
    { bias: 'risk_on', call: 'yes', timing: 'late' },
    { bias: 'risk_off', call: null, timing: 'late' },
    { bias: null, call: 'yes', timing: null },
  ];
  const l = A.accuracyLine(rows);
  assert.deepEqual([l.answered, l.yes, l.partly, l.no, l.score, l.open, l.late, l.ignored, l.small_sample], [3, 1, 1, 1, 0.5, 2, 2, 1, true]);
  near(l.yes_rate, 1 / 3, 'yes_rate');
  const pending = A.accuracyLine([{ bias: 'neutral', call: 'yes', timing: 'pending' }]);
  assert.deepEqual([pending.open, pending.answered, pending.score], [1, 0, null]);
  const empty = A.accuracyLine([]);
  assert.deepEqual(empty, { answered: 0, yes: 0, partly: 0, no: 0, score: null, yes_rate: null, open: 0, ignored: 0, late: 0, small_sample: true });
  const thirty = A.accuracyLine(Array.from({ length: 30 }, (): CallRow => ({ bias: 'risk_on', call: 'yes', timing: 'in_time' })));
  assert.deepEqual([thirty.score, thirty.small_sample], [1, false]);
});

test('22a. timing: the 10:00 ET cutoff (EST and EDT); at the cutoff counts; a weekly is timed on its first session', () => {
  const c = A.callCutoffMs('2026-11-23');
  assert.equal(c, Date.parse('2026-11-23T15:00:00Z'));
  assert.equal(A.callCutoffMs('2026-07-06'), Date.parse('2026-07-06T14:00:00Z'));
  const any = new Date('2026-11-24T00:00:00Z');
  assert.equal(A.callTiming('2026-11-23T15:00:00.000Z', c, any), 'in_time');
  assert.equal(A.callTiming('2026-11-23T15:00:01.000Z', c, any), 'late');
  assert.equal(A.callTiming(null, c, new Date('2026-11-23T14:59:00Z')), 'pending');
  assert.equal(A.callTiming(null, c, new Date('2026-11-23T15:00:01Z')), 'late');
  assert.equal(W.weekCutoffDay('2026-11-16'), '2026-11-16');
  assert.equal(W.weekCutoffDay('2027-01-18'), '2027-01-19', 'MLK Day');
  assert.equal(RT.CALL_CUTOFF_HHMM, '10:00');
});

test('23. headToHead: only sessions where both sides are recorded, answered and in time', () => {
  const p = (o: Partial<PairRow>): PairRow => ({
    user_bias: 'risk_on', ai_bias: 'risk_off', bias_correct: 'yes', ai_correct: 'no', user_timing: 'in_time', ai_timing: 'in_time', ...o,
  });
  const rows: PairRow[] = [
    p({ bias_correct: 'yes', ai_correct: 'no' }),
    p({ bias_correct: 'partly', ai_correct: 'partly', ai_bias: 'risk_on' }),
    p({ bias_correct: 'no', ai_correct: 'yes' }),
    p({ bias_correct: 'yes', ai_correct: null }),
    p({ bias_correct: 'yes', ai_correct: 'yes', ai_bias: null }),
    p({ bias_correct: 'yes', ai_correct: 'no', user_timing: 'late' }),
  ];
  assert.deepEqual(A.headToHead(rows), { sessions: 3, user_score: 0.5, ai_score: 0.5, user_better: 1, ai_better: 1, same: 1, agreed: 1 });
  assert.deepEqual(A.headToHead([]), { sessions: 0, user_score: null, ai_score: null, user_better: 0, ai_better: 0, same: 0, agreed: 0 });
});

test('24. byBias: every bias, in order, each counting only its own', () => {
  const b = A.byBias([
    { bias: 'risk_on', call: 'yes', timing: 'in_time' },
    { bias: 'risk_on', call: 'no', timing: 'in_time' },
    { bias: 'risk_off', call: 'partly', timing: 'in_time' },
  ]);
  assert.deepEqual(Object.keys(b), ['risk_on', 'neutral', 'risk_off']);
  assert.deepEqual([b.risk_on.answered, b.risk_on.score, b.neutral.answered, b.risk_off.answered, b.risk_off.score], [2, 0.5, 0, 1, 0.5]);
});

test('25. spyMoveOf: close to close, the gap and open to close; the earlier bar must be the session before', () => {
  const bars = [{ date: '2026-11-20', open: 99, close: 100 }, { date: '2026-11-23', open: 100.5, close: 101 }];
  const m = A.spyMoveOf(bars, '2026-11-23');
  near(m.pct, 1.0, 'pct'); near(m.gap_pct, 0.5, 'gap'); near(m.oc_pct, 0.4975124378, 'oc');
  assert.deepEqual(A.spyMoveOf(bars, '2026-11-24'), { pct: null, gap_pct: null, oc_pct: null });
  const f = A.spyMoveOf(bars, '2026-11-20');
  assert.deepEqual([f.pct, f.gap_pct], [null, null], 'no 11-19 bar');
  near(f.oc_pct, 1.0101010101, 'oc on 11-20');
  const gap = A.spyMoveOf([{ date: '2026-11-19', open: 99, close: 100 }, { date: '2026-11-23', open: 100.5, close: 101 }], '2026-11-23');
  assert.deepEqual([gap.pct, gap.gap_pct], [null, null], '11-20 is missing: never a two-day move');
  near(gap.oc_pct, 0.4975124378, 'oc without the previous bar');
  const zeroClose = A.spyMoveOf([{ date: '2026-11-20', open: 99, close: 0 }, { date: '2026-11-23', open: 100.5, close: 101 }], '2026-11-23');
  assert.deepEqual([zeroClose.pct, zeroClose.gap_pct], [null, null]);
  assert.equal(A.spyMoveOf([{ date: '2026-11-20', open: 99, close: 100 }, { date: '2026-11-23', open: 0, close: 101 }], '2026-11-23').oc_pct, null);
});

test('26. isMonday and weekSessions (Thanksgiving week has four)', () => {
  assert.deepEqual(['2026-11-16', '2026-11-17', '2026-02-30', 'abc'].map(W.isMonday), [true, false, false, false]);
  assert.deepEqual(W.weekSessions('2026-11-23'), ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27']);
});

test('27. dayStatusOf: today until 17:20 ET, then done; a later day is ahead', () => {
  const at1719 = new Date('2026-11-18T22:19:00Z');
  const at1720 = new Date('2026-11-18T22:20:00Z');
  assert.equal(W.dayStatusOf('2026-11-18', at1719), 'today');
  assert.equal(W.dayStatusOf('2026-11-18', at1720), 'done');
  assert.equal(W.dayStatusOf('2026-11-19', at1720), 'ahead');
  assert.equal(W.dayStatusOf('2026-11-17', at1720), 'done');
});

test('27a. realizedBySessionOf: each lot on its closing fill\'s session (a futures sale by its Globex session); null when the lots miss the net', () => {
  const fills = [
    { fill_id: 'o1', effect: 'open' as const, session: '2026-11-06' },
    { fill_id: 'c1', effect: 'close' as const, session: '2026-11-10' },
    // An evening futures close: its ET date (the lot's `sold`) is 11-16, its Globex session 11-17.
    { fill_id: 'c2', effect: 'close' as const, session: '2026-11-17' },
    { fill_id: null, effect: 'close' as const, session: '2026-11-20' },
  ];
  const lots = new Map([['o1', [
    { closeFillId: 'c1', sold: '2026-11-10', pnl: 500 },
    { closeFillId: 'c2', sold: '2026-11-16', pnl: 1000 },
    { closeFillId: null, sold: '2026-11-20', pnl: -25 },   // an assumed expiry: on its date
  ]]]);
  const m = W.realizedBySessionOf([{ net: 1475, fills }], lots);
  assert.deepEqual(m && [...m], [['2026-11-10', 500], ['2026-11-17', 1000], ['2026-11-20', -25]]);
  assert.equal(W.realizedBySessionOf([{ net: 1500, fills }], lots), null, "the lots don't add up to the leg's net");
  assert.deepEqual([...W.realizedBySessionOf([{ net: 0, fills: [] }], lots)!], [], 'no opens, nothing realized');
});

// ── The shared fixture (contract §4.10) ──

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
// Schwab: amount signed (+ bought), cost = cash (− paid), times "+0000", one leg per transaction (tests/playbook-nightly.test.ts).
const sct = (id: number, symbol: string, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string, orderId: number, mult: number): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price * mult, description: `${symbol} trade`, accountNumber: SC_M, orderId,
  transferItems: [{ instrument: { symbol, assetType: 'FUTURE' }, positionEffect: effect, amount, cost: -amount * price * mult, price }],
});
let txns: SchwabTransaction[] = [];
const sync = () => applyTradeSync({
  today: '2026-11-24',
  tradestation: { windowStart: '2026-01-01', orders, completeAccounts: [TS_R] },
  schwab: { windowStart: '2026-01-01', txns, completeAccounts: txns.length ? [SC_M] : [] },
});

const tradeOf = (symbol: string): TradeSummary => {
  const t = T.listTrades({ limit: 2000 }).trades.find((x) => x.symbol === symbol);
  assert.ok(t, `no trade in ${symbol}`);
  return t;
};
const key = (symbol: string) => tradeOf(symbol).key;

/** A full PostCloseAuto v 1 (run-types.ts), every frozen field, with the rule parts given. */
function auto(o: {
  session: string; net: number; as_of: string; rules_followed: boolean | null;
  max_loss: { cap: number | null; measured: boolean; followed: boolean | null };
  giveback: { pct: number | null; followed: boolean | null };
  max_trades: { max: number | null; count: number; followed: boolean | null };
}): string {
  const a: PostCloseAuto = {
    v: 1,
    session: o.session,
    as_of: o.as_of,
    trades: { opened: 1, closed: 2, open_now: 0, closed_since: 0, net_closed: o.net, exercised_left_out: 0 },
    a_list: {
      names: [], a_list_net: 0, others_net: o.net, a_list_trades: 0, other_trades: 2, share_pct: null,
      open: null, share_with_open_pct: null, by_name: [], note: 'no A-list names on the checklist',
    },
    max_loss: {
      cap: o.max_loss.cap, hit_at: null, day_pnl: o.max_loss.measured ? o.net : null, day_pnl_at: o.max_loss.measured ? o.as_of : null,
      measured: o.max_loss.measured, entries_after: [], followed: o.max_loss.followed,
    },
    giveback: {
      pct: o.giveback.pct, min_peak: 2000, peak: null, peak_at: null, last: null, given_back_pct: null, armed: false, hit_at: null,
      measured: false, entries_after: [], followed: o.giveback.followed,
    },
    max_trades: { max: o.max_trades.max, count: o.max_trades.count, alert_at: null, trades: [], followed: o.max_trades.followed },
    rules_followed: o.rules_followed,
    notes: [],
  };
  return JSON.stringify(a);
}

let pullback = 0;
let weeklyId = 0;
const dailyIds = new Map<string, number>();
let snapshot = '';
const sessionsSnapshot = () => JSON.stringify(getDb().prepare('SELECT * FROM checklist_sessions ORDER BY id').all());

function insertSession(kind: 'daily' | 'weekly', date: string, fields: Record<string, unknown>): number {
  const db = getDb();
  const tpl = db.prepare('SELECT id, version FROM checklist_templates WHERE kind = ?').get(kind) as { id: number; version: number };
  const at = '2026-11-16T12:00:00.000Z';
  const cols = Object.keys(fields);
  return Number(db.prepare(`INSERT INTO checklist_sessions (kind, session_date, template_id, template_version, created_by, created_at, updated_at${cols.map((c) => `, ${c}`).join('')})
    VALUES (?, ?, ?, ?, 'cron', ?, ?${cols.map(() => ', ?').join('')})`)
    .run(kind, date, tpl.id, tpl.version, at, at, ...cols.map((c) => fields[c])).lastInsertRowid);
}

test('the fixture: fills, setups, reviews, entries, three dailies, a weekly and SPY bars', async () => {
  sync();
  pullback = (await req('POST', '/api/playbook/setups', { name: 'Pullback' })).json.id;
  assert.ok((await req('POST', '/api/playbook/setups', { name: 'Breakout' })).json.id > 0);
  RV.upsertReview(key('AAA'), { setup_id: pullback, grade: 'A', planned_risk_usd: 150, status: 'reviewed' });
  assert.equal((await req('POST', `/api/playbook/trades/${enc(key('AAA'))}/promote`, {})).status, 201);
  RV.upsertReview(key('BBB'), { setup_id: pullback, grade: 'B', planned_risk_usd: 200, status: 'reviewed' });
  RV.upsertReview(key('CCC'), { setup_id: pullback, status: 'reviewed' });
  RV.upsertReview(key('DDD'), { setup_id: pullback, status: 'dismissed' });
  RV.upsertReview(key('EEE'), { grade: 'C', status: 'reviewed' });
  assert.equal((await req('POST', '/api/playbook/entries', {
    title: 'Manual win', setup_id: pullback, manual_symbol: 'MMM', manual_direction: 'long', session_date: '2026-11-18',
    manual_opened_on: '2026-11-18', manual_closed_on: '2026-11-20', manual_net_pnl: 200,
  })).status, 201);
  assert.equal((await req('POST', '/api/playbook/entries', {
    title: 'Manual loss', manual_symbol: 'LLL', manual_direction: 'long', session_date: '2026-11-19',
    manual_opened_on: '2026-11-19', manual_closed_on: '2026-11-19', manual_net_pnl: -80, manual_r: -0.4,
  })).status, 201);

  // The templates come from the seed; never INSERT one (checklist_templates.kind is UNIQUE).
  (await import('../src/checklist/templates')).ensureChecklistSeeded();
  dailyIds.set('2026-11-16', insertSession('daily', '2026-11-16', {
    user_bias: 'risk_on', locked_at: '2026-11-16T14:45:00.000Z', review_bias_correct: 'yes',
    ai_bias: 'risk_off', ai_conviction: 2, ai_at: '2026-11-16T14:25:00.000Z', review_ai_correct: 'no', review_lesson: 'Waited for the pullback',
    review_auto_json: auto({
      session: '2026-11-16', net: 400, as_of: '2026-11-16T22:20:00.000Z', rules_followed: true,
      max_loss: { cap: 15000, measured: true, followed: true }, giveback: { pct: null, followed: null }, max_trades: { max: 10, count: 2, followed: true },
    }),
  }));
  dailyIds.set('2026-11-17', insertSession('daily', '2026-11-17', {
    user_bias: 'neutral', locked_at: '2026-11-17T14:50:00.000Z', review_bias_correct: 'partly',
    review_auto_json: auto({
      session: '2026-11-17', net: -100, as_of: '2026-11-17T22:20:00.000Z', rules_followed: false,
      max_loss: { cap: 15000, measured: false, followed: null }, giveback: { pct: null, followed: null }, max_trades: { max: 1, count: 2, followed: false },
    }),
  }));
  dailyIds.set('2026-11-19', insertSession('daily', '2026-11-19', {}));
  weeklyId = insertSession('weekly', '2026-11-16', {
    user_bias: 'risk_on', locked_at: '2026-11-16T14:00:00.000Z', review_lesson: 'Size down after a red day',
  });
  const ins = getDb().prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  ins.run('SPY', '2026-11-13', 99, 101, 98, 100, 1e7);
  ins.run('SPY', '2026-11-16', 100.5, 102, 100, 101, 1e7);
  ins.run('SPY', '2026-11-17', 101.5, 102, 99, 99.99, 1e7);
  assert.equal(tradeOf('AAA').r, 2);
  assert.equal(tradeOf('BBB').r, -0.5);
  snapshot = sessionsSnapshot();
});

test('28. weekReview of a complete week (Sunday 07:00 ET)', () => {
  const w = H.weekReview('2026-11-16', SUN_0700);
  assert.deepEqual(w.sessions, ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20']);
  assert.deepEqual([w.monday, w.last_session, w.state, w.through], ['2026-11-16', '2026-11-20', 'complete', '2026-11-20']);
  const t = w.trades;
  assert.deepEqual(
    [t.opened, t.closed, t.net, t.exercised_left_out, t.wins, t.losses, t.r_sum, t.r_count, t.reviewed, t.unreviewed, t.dismissed, t.open_now],
    [6, 6, 350, 0, 4, 2, 1.5, 2, 3, 2, 1, 1],
  );
  assert.deepEqual(w.top.map((x) => x.key), [key('AAA'), key('GGG'), key('EEE')], 'GGG before EEE: the same +$100, the earlier close');
  assert.deepEqual(w.bottom.map((x) => x.key), [key('BBB'), key('FFF')]);
  assert.deepEqual([w.top[0].setup_name, w.top[0].grade, w.top[0].review_state, w.top[0].r], ['Pullback', 'A', 'promoted', 2]);
  assert.deepEqual([w.top[1].setup_name, w.top[1].review_state], [null, 'history']);

  const [d16, d17, d18, d19, d20] = w.days;
  assert.deepEqual([d16.date, d16.opened, d16.closed, d16.net, d16.r_sum, d16.r_count], ['2026-11-16', 1, 2, 400, 2, 1]);
  assert.equal(d16.session_id, dailyIds.get('2026-11-16'));
  assert.deepEqual([d16.user_bias, d16.ai_bias, d16.bias_correct, d16.ai_correct, d16.user_timing, d16.ai_timing, d16.lesson],
    ['risk_on', 'risk_off', 'yes', 'no', 'in_time', 'in_time', 'Waited for the pullback']);
  assert.deepEqual(d16.rules, {
    recorded: true, as_of: '2026-11-16T22:20:00.000Z', max_loss: true, giveback: null, max_trades: true,
    max_loss_set: true, giveback_set: false, max_trades_set: true, rules_followed: true,
  });
  assert.deepEqual([d17.net, d17.user_timing, d17.ai_timing, d17.rules.rules_followed, d17.rules.max_loss, d17.rules.max_loss_set, d17.rules.max_trades],
    [-100, 'in_time', null, false, null, true, false]);
  assert.deepEqual([d18.session_id, d18.opened, d18.closed, d18.r_sum, d18.user_timing, d18.ai_timing], [null, 1, 0, null, null, null]);
  assert.deepEqual([d18.rules.max_loss_set, d18.rules.giveback_set, d18.rules.max_trades_set, d18.rules.recorded], [false, false, false, false]);
  assert.deepEqual([d19.session_id, d19.rules.recorded, d19.closed, d19.net], [dailyIds.get('2026-11-19'), false, 2, 150]);
  assert.deepEqual([d20.session_id, d20.net], [null, -100]);
  assert.ok(w.days.every((d) => d.status === 'done'));

  assert.deepEqual(w.rules, {
    days_recorded: 2, days_followed: 1, days_broken: 1, days_unmeasured: 0, days_no_limits: 0,
    max_loss: { followed: 1, broken: 0, not_measured: 1, no_limit: 0 },
    giveback: { followed: 0, broken: 0, not_measured: 0, no_limit: 2 },
    max_trades: { followed: 1, broken: 1, not_measured: 0, no_limit: 0 },
  });
  assert.deepEqual([w.bias.user.answered, w.bias.user.score, w.bias.user.yes_rate, w.bias.user.late], [2, 0.75, 0.5, 0]);
  assert.deepEqual([w.bias.ai.answered, w.bias.ai.no, w.bias.ai.score], [1, 1, 0]);
  assert.deepEqual(w.weekly, {
    session_id: weeklyId, user_bias: 'risk_on', ai_bias: null, user_timing: 'in_time', ai_timing: null,
    bias_correct: null, ai_correct: null, lesson: 'Size down after a red day', game_plan: null,
  });
  assert.deepEqual(w.lessons, [{ date: '2026-11-16', lesson: 'Waited for the pullback' }]);
  assert.equal(w.setups.length, 1, 'Breakout has nothing: absent');
  const s = w.setups[0];
  assert.deepEqual([s.name, s.setup_id, s.week.n, s.week.net], ['Pullback', pullback, 4, 450]);
  assert.deepEqual(s.before, { n: 0, r_count: 0, expectancy_r: null, expectancy_usd: null, decay: 'insufficient' });
  assert.deepEqual(s.after, { n: 4, r_count: 2, expectancy_r: 0.75, expectancy_usd: 112.5, decay: 'insufficient' });
  assert.equal(s.decay_changed, false);
  assert.deepEqual(w.notes, [
    'no daily checklist for 2026-11-18',
    'rules not recorded for 2026-11-19: no post-close run wrote them',
    'no daily checklist for 2026-11-20',
  ]);
  assert.equal(w.label, RT.WEEK_LABEL);
  assert.equal(w.as_of, SUN_0700.toISOString());
});

test('29. a week in progress (Wednesday 15:00 ET)', () => {
  const w = H.weekReview('2026-11-16', new Date('2026-11-18T20:00:00Z'));
  assert.deepEqual([w.state, w.through], ['in_progress', '2026-11-18']);
  assert.deepEqual(w.days.map((d) => d.status), ['done', 'done', 'today', 'ahead', 'ahead']);
  assert.deepEqual(w.notes, ['no daily checklist for 2026-11-18', 'the week is still running: through 2026-11-18']);
});

test('30. a week not started (Sunday 18:30 ET, the coming week)', () => {
  const w = H.weekReview('2026-11-23', SUN_1830);
  assert.deepEqual([w.state, w.through, w.sessions.length], ['not_started', null, 4]);
  assert.ok(w.days.every((d) => d.status === 'ahead'));
  assert.deepEqual(w.notes, [
    "the week hasn't started: its review fills in as its sessions close",
    "no weekly checklist for the week of 2026-11-23: its own call and lesson can't be saved",
  ]);
  assert.equal(w.weekly, null);
});

test('31. errors: a week not yet open, not a Monday; the route answers 400', async () => {
  assertPlaybookError(() => H.weekReview('2026-11-30', SUN_1830), 400, "that week hasn't opened yet (the current weekly is the week of 2026-11-23)");
  assertPlaybookError(() => H.weekReview('2026-11-30', SUN_0700), 400, "that week hasn't opened yet (the current weekly is the week of 2026-11-16)");
  assertPlaybookError(() => H.weekReview('2026-11-17'), 400, 'monday: a Monday as YYYY-MM-DD');
  const r = await req('GET', '/api/checklist/weeks/abc/review');
  assert.equal(r.status, 400);
  assert.deepEqual(r.json, { error: 'monday: a Monday as YYYY-MM-DD' });
});

test('32. biasHistory: the days, the weekly, the accuracy lines and SPY as a fact', () => {
  const h = H.biasHistory({}, SUN_0700);
  assert.deepEqual(h.days.map((d) => d.date), ['2026-11-16', '2026-11-17', '2026-11-19']);
  const [d16, d17, d19] = h.days;
  assert.deepEqual([d16.agree, d16.locked_at, d16.ai_at, d16.user_timing, d16.ai_timing, d16.rules_followed, d16.net_closed],
    [false, '2026-11-16T14:45:00.000Z', '2026-11-16T14:25:00.000Z', 'in_time', 'in_time', true, 400]);
  near(d16.spy_pct, 1.0, '11-16 pct'); near(d16.spy_gap_pct, 0.5, '11-16 gap'); near(d16.spy_oc_pct, 0.4975124378, '11-16 oc');
  near(d17.spy_pct, -1.0, '11-17 pct'); near(d17.spy_gap_pct, 0.4950495050, '11-17 gap'); near(d17.spy_oc_pct, -1.4876847291, '11-17 oc');
  assert.deepEqual([d17.user_timing, d17.ai_timing, d17.rules_followed, d17.agree], ['in_time', null, false, null]);
  assert.deepEqual([d19.user_bias, d19.ai_bias, d19.bias_correct, d19.ai_correct, d19.user_timing, d19.ai_timing],
    [null, null, null, null, null, null]);
  assert.deepEqual([d19.spy_pct, d19.spy_gap_pct, d19.spy_oc_pct, d19.rules_followed, d19.net_closed], [null, null, null, null, null]);
  assert.equal(h.weeks.length, 1);
  assert.deepEqual([h.weeks[0].monday, h.weeks[0].user_bias, h.weeks[0].user_timing, h.weeks[0].ai_timing, h.weeks[0].lesson, h.weeks[0].session_id],
    ['2026-11-16', 'risk_on', 'in_time', null, 'Size down after a red day', weeklyId]);
  assert.deepEqual([h.daily.user.answered, h.daily.user.score, h.daily.user.late], [2, 0.75, 0]);
  assert.deepEqual([h.daily.ai.answered, h.daily.ai.score], [1, 0]);
  assert.deepEqual(h.daily.both, { sessions: 1, user_score: 1, ai_score: 0, user_better: 1, ai_better: 0, same: 0, agreed: 0 });
  assert.deepEqual([h.daily.by_bias.user.risk_on.answered, h.daily.by_bias.user.risk_on.score], [1, 1]);
  assert.deepEqual([h.daily.by_bias.user.neutral.answered, h.daily.by_bias.user.neutral.score], [1, 0.5]);
  assert.equal(h.daily.by_bias.user.risk_off.answered, 0);
  assert.deepEqual([h.weekly.user.answered, h.weekly.user.open, h.weekly.user.late], [0, 1, 0]);
  assert.deepEqual([h.note, h.label, h.from, h.to], [null, RT.ACCURACY_LABEL, null, null]);
  assert.deepEqual(Object.keys(h).sort(), ['as_of', 'daily', 'days', 'from', 'label', 'note', 'to', 'weekly', 'weeks']);
});

test('33. ranges: a week overlapping the range is included; an unanswered range has the note; bad ranges are 400', async () => {
  CS.setChecklistClock(() => SUN_0700);
  try {
    const a = (await req('GET', '/api/checklist/bias-history?from=2026-11-17')).json;
    assert.equal(a.days.length, 2);
    assert.deepEqual(a.weeks.map((w: { monday: string }) => w.monday), ['2026-11-16'], 'the week overlaps the range');
    assert.deepEqual([a.daily.user.answered, a.daily.user.score], [1, 0.5]);
    const b = (await req('GET', '/api/checklist/bias-history?from=2026-11-19&to=2026-11-19')).json;
    assert.equal(b.days.length, 1);
    assert.equal(b.weeks.length, 1);
    assert.equal(b.note, RT.BIAS_HISTORY_EMPTY, 'the overlapping week has no answer either');
    const c = await req('GET', '/api/checklist/bias-history?from=2026-11-20&to=2026-11-19');
    assert.deepEqual([c.status, c.json], [400, { error: 'from: after to' }]);
    const d = await req('GET', '/api/checklist/bias-history?from=bad');
    assert.deepEqual([d.status, d.json], [400, { error: 'from: must be YYYY-MM-DD' }]);
    const e = await req('GET', '/api/checklist/weeks/2026-11-16/review');
    assert.equal(e.status, 200);
    assert.equal(e.json.state, 'complete');
  } finally {
    CS.setChecklistClock(null);
  }
});

test('34. read only: every checklist_sessions row is as it was before the reads', () => {
  assert.equal(sessionsSnapshot(), snapshot);
});

test('35. late calls are counted, never scored', async () => {
  insertSession('daily', '2026-11-18', { user_bias: 'neutral', review_bias_correct: 'no' });
  insertSession('daily', '2026-11-20', {
    user_bias: 'risk_off', locked_at: '2026-11-20T15:40:00.000Z', review_bias_correct: 'yes',
    ai_bias: 'neutral', ai_conviction: 2, ai_at: '2026-11-20T19:00:00.000Z', review_ai_correct: 'yes',
  });
  getDb().prepare("UPDATE checklist_sessions SET locked_at = '2026-11-21T15:00:00.000Z', review_bias_correct = 'yes' WHERE id = ?").run(weeklyId);

  const h = H.biasHistory({}, SUN_0700);
  assert.equal(h.days.length, 5);
  const d18 = h.days.find((d) => d.date === '2026-11-18')!;
  const d20 = h.days.find((d) => d.date === '2026-11-20')!;
  assert.deepEqual([d18.user_timing, d18.locked_at], ['late', null]);
  assert.deepEqual([d20.user_timing, d20.ai_timing], ['late', 'late']);
  assert.deepEqual([h.daily.user.answered, h.daily.user.score, h.daily.user.late], [2, 0.75, 2]);
  assert.deepEqual([h.daily.ai.answered, h.daily.ai.score, h.daily.ai.late], [1, 0, 1]);
  assert.equal(h.daily.both.sessions, 1, '11-20 is out: both late');
  assert.deepEqual([h.weekly.user.answered, h.weekly.user.open, h.weekly.user.late], [0, 0, 1]);
  assert.equal(h.note, null);

  const w = H.weekReview('2026-11-16', SUN_0700);
  assert.deepEqual([w.bias.user.answered, w.bias.user.late], [2, 2]);
  assert.deepEqual([w.bias.ai.answered, w.bias.ai.late], [1, 1]);
  assert.equal(w.weekly!.user_timing, 'late');

  CS.setChecklistClock(() => SUN_0700);
  try {
    const r = (await req('GET', '/api/checklist/bias-history?from=2026-11-20&to=2026-11-20')).json;
    assert.equal(r.note, null, '11-20 has answers, though none is scored');
    assert.deepEqual([r.daily.user.answered, r.daily.user.late], [0, 1]);
  } finally {
    CS.setChecklistClock(null);
  }
});

test('36. a Sunday-evening futures entry is Monday\'s (D12)', () => {
  txns = [
    sct(2001, '/MNQZ26', 'OPENING', 1, 21000, '2026-11-16T00:00:00+0000', 900001, 2),   // Sun 11-15 19:00 ET: Monday's Globex session
    sct(2002, '/MNQZ26', 'CLOSING', -1, 21010, '2026-11-16T15:00:00+0000', 900002, 2),  // Mon 10:00 ET: +$20
  ];
  sync();
  const mnq = T.listTrades({ limit: 2000 }).trades.find((t) => t.symbol.startsWith('/MNQ'));
  assert.ok(mnq, 'the futures trade');
  assert.deepEqual([mnq.session, mnq.close_session, mnq.net], ['2026-11-16', '2026-11-16', 20]);
  const w = H.weekReview('2026-11-16', SUN_0700);
  assert.deepEqual([w.days[0].opened, w.days[0].closed, w.days[0].net], [2, 3, 420]);
  assert.deepEqual([w.trades.opened, w.trades.closed, w.trades.net, w.trades.wins, w.trades.losses, w.trades.unreviewed], [7, 7, 370, 5, 2, 3]);
  assert.deepEqual(w.top.map((x) => x.key), [key('AAA'), key('GGG'), key('EEE')]);
});

test('37. a holiday week completes at 17:20 ET on its last session', () => {
  const w = H.weekReview('2026-12-21', new Date('2026-12-24T22:20:00Z'));
  assert.deepEqual(w.sessions, ['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24']);
  assert.deepEqual([w.last_session, w.state], ['2026-12-24', 'complete']);
  const early = H.weekReview('2026-12-21', new Date('2026-12-24T22:19:00Z'));
  assert.deepEqual([early.state, early.through, early.days[3].date, early.days[3].status], ['in_progress', '2026-12-24', '2026-12-24', 'today']);
});

test('38. the weekend states the weekly\'s top card reads', () => {
  for (const t of ['2026-11-20T23:00:00Z', '2026-11-21T15:00:00Z', '2026-11-22T22:59:00Z']) {
    assert.equal(H.weekReview('2026-11-16', new Date(t)).state, 'complete', t);
  }
  assert.equal(H.weekReview('2026-11-23', new Date('2026-11-22T23:01:00Z')).state, 'not_started');
  const mon = H.weekReview('2026-11-23', new Date('2026-11-23T13:00:00Z'));
  assert.deepEqual([mon.state, mon.through], ['in_progress', '2026-11-23']);
  assertPlaybookError(() => H.weekReview('2026-11-23', new Date('2026-11-21T15:00:00Z')), 400,
    "that week hasn't opened yet (the current weekly is the week of 2026-11-16)");
});

test('39. a trade closed in pieces across the week\'s edge: net counts it whole, realized books each sale on its session, and the notes say so', () => {
  // 200-share orders: PPP bought the week before, half sold 11-10 (+500), the rest 11-17 (+1000), so flat in the week
  // at +1,500 of which +500 came before it; RRR half sold 11-18 (−100), still open; SSS half sold 11-19 (+100), flat
  // 11-23, after the week. Every earlier trade sold whole inside the week.
  const q = (o: TSOrder, n: number): TSOrder => ({ ...o, Quantity: String(n), FilledQuantity: String(n), Legs: o.Legs!.map((l) => ({ ...l, ExecQuantity: String(n) })) });
  orders.push(
    q(buy('9201', 'PPP', '2026-11-06', 50), 200), q(sell('9202', 'PPP', '2026-11-10', 55), 100), q(sell('9203', 'PPP', '2026-11-17', 60), 100),
    q(buy('9204', 'RRR', '2026-11-16', 20), 200), q(sell('9205', 'RRR', '2026-11-18', 19), 100),
    q(buy('9206', 'SSS', '2026-11-18', 10), 200), q(sell('9207', 'SSS', '2026-11-19', 11), 100), q(sell('9208', 'SSS', '2026-11-23', 12), 100),
  );
  sync();
  assert.deepEqual([tradeOf('PPP').net, tradeOf('PPP').close_session, tradeOf('RRR').status, tradeOf('SSS').close_session],
    [1500, '2026-11-17', 'open', '2026-11-23']);
  const MON_2200 = new Date('2026-11-24T03:00:00Z');   // Mon 11-23 22:00 ET: SSS is flat, the week of 11-16 complete
  const w = H.weekReview('2026-11-16', MON_2200);
  assert.deepEqual([w.trades.opened, w.trades.closed, w.trades.net, w.trades.wins, w.trades.open_now], [9, 8, 1870, 6, 2]);
  assert.equal(w.trades.realized, 1370, '370 from the trades sold whole, +1,000 PPP, −100 RRR, +100 SSS');
  assert.deepEqual(w.days.map((d) => [d.date, d.net, d.realized]), [
    ['2026-11-16', 420, 420], ['2026-11-17', 1400, 900], ['2026-11-18', 0, -100], ['2026-11-19', 150, 250], ['2026-11-20', -100, -100],
  ]);
  assert.deepEqual(w.notes.slice(0, 3), [
    'rules not recorded for 2026-11-18: no post-close run wrote them',
    'rules not recorded for 2026-11-19: no post-close run wrote them',
    'rules not recorded for 2026-11-20: no post-close run wrote them',
  ], "the contract's notes come first, unchanged");
  assert.deepEqual(w.notes.slice(3), [
    "the week's sales realized +$1,370, each on its own session (FIFO lots, fees in); net (+$1,870) counts each trade that went flat this week whole, on that session",
    'PPP (TS-R): +$500 of its +$1,500 was realized before the week (2026-11-10)',
    'RRR (TS-R): -$100 was realized this week by partial exits; the trade is still open, so net leaves it out',
    'SSS (TS-R): +$100 was realized this week by partial exits; it went flat on 2026-11-23, after the week, so net leaves it out',
  ]);
  // The week before holds PPP's first sale in its realized, and in no net (PPP went flat later).
  const prev = H.weekReview('2026-11-09', MON_2200);
  assert.deepEqual([prev.trades.net, prev.trades.realized], [0, 500]);
  assert.equal(prev.notes.at(-1), 'PPP (TS-R): +$500 was realized this week by partial exits; it went flat on 2026-11-17, after the week, so net leaves it out');

  // The pure function without the lots: no field, no realized notes; with a trade unreadable: null and one note.
  const trades = T.listTrades({ from: '2026-11-16', to: '2026-11-20', sort: 'oldest', limit: 2000 }, { marks: null }).trades;
  const base = { monday: '2026-11-16', now: MON_2200, dailies: [], weekly: null, trades, setups: [] };
  const bare = W.weekReviewOf(base);
  assert.equal('realized' in bare.trades, false);
  assert.equal('realized' in bare.days[0], false);
  assert.equal(bare.notes.some((n) => n.includes('realized')), false);
  const unread = W.weekReviewOf({ ...base, realized: new Map() });
  assert.deepEqual([unread.trades.realized, unread.days[1].realized], [null, null]);
  assert.equal(unread.notes.at(-1), "the week's sales couldn't be read lot by lot (a sync was running): net counts each trade that went flat this week whole");
});
