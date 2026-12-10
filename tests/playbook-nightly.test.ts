import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`. No test here
// touches the network: the nightly's outside calls go through setNightlyDeps,
// the checklist's readers through setChecklistReaders, the candidates' sources
// through setSuggestDeps / setSourceDeps, and fills come from applyTradeSync
// over fixture broker payloads.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-nightly-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';
import type { emitAlert as EmitAlert } from '../src/alerts/engine';
import type { CaptureResult } from '../src/playbook/chart-types';
import type { MarkIndex } from '../src/playbook/trade-types';
import type { StatsOverview } from '../src/playbook/stats-types';
import type {
  InboxStepSummary, NightlyRun, PostCloseAuto, PostCloseStepSummary, StatsStepSummary, SummaryStepSummary, SyncStepSummary, BarsStepSummary,
  CandidateList, MtmNote,
} from '../src/playbook/run-types';
import type { SummaryInput } from '../src/playbook/summary';

const TS_R = '10000001';
const TS_M = '10000002';
const SC_M = '20000002';
const S = '2026-11-23'; // a Monday
const S2 = '2026-11-24';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let applyTradeSync: typeof import('../src/history/trade-sync').applyTradeSync;
let setMarksLoader: typeof import('../src/playbook/trades-data').setMarksLoader;
let listTrades: typeof import('../src/playbook/trades-data').listTrades;
let contractKey: typeof import('../src/tax/instruments').contractKey;
let etWallToUtcMs: typeof import('../src/util/et-wall').etWallToUtcMs;
let emitAlert: typeof EmitAlert;
let setSetting: typeof import('../src/db/settings').setSetting;
let writePeak: typeof import('../src/discipline/peak').writePeak;
let ensurePeakTable: typeof import('../src/discipline/peak').ensurePeakTable;
let buildDisciplineReport: typeof import('../src/discipline/monitor').buildDisciplineReport;
let upsertReview: typeof import('../src/playbook/reviews').upsertReview;
let PlaybookError: typeof import('../src/playbook/types').PlaybookError;
let statsOverview: typeof import('../src/playbook/stats-data').statsOverview;
let N: typeof import('../src/playbook/nightly');
let R: typeof import('../src/playbook/runs');
let SUM: typeof import('../src/playbook/summary');
let CS: typeof import('../src/checklist/sessions');
let server: http.Server;
let base = '';
let pullbackId = 0;

// ── Broker payloads (as the brokers send them; the fake sync stores them) ──

const tso = (id: string, account: string, time: string, sym: string, oc: 'Open' | 'Close', side: 'Buy' | 'Sell', qty: number, px: number): TSOrder => ({
  OrderID: id, AccountID: account, Symbol: sym, Description: `${side} ${sym}`, AssetType: 'STOCK', Quantity: String(qty), FilledQuantity: String(qty),
  FilledPrice: String(px), Status: 'FLL', CommissionFee: '0', OpenedDateTime: time, ClosedDateTime: time, OrderType: 'Limit', Side: side, TimeInForce: 'DAY',
  Legs: [{ Symbol: sym, ExecQuantity: String(qty), ExecutionPrice: String(px), AssetType: 'STOCK', OpenOrClose: oc, BuyOrSell: side }],
});
// Schwab: amount signed (+ bought), cost = cash (− paid), times "+0000", one leg per transaction.
const sct = (id: number, symbol: string, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string, orderId: number, mult: number): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price * mult, description: `${symbol} trade`, accountNumber: SC_M, orderId,
  transferItems: [{ instrument: { symbol, assetType: 'FUTURE' }, positionEffect: effect, amount, cost: -amount * price * mult, price }],
});

/** Monday 11-23: NVDA +$500 and AMD +$100 closed (TS-R), a /MNQ trade 09:40 → 16:45 ET (+$100, SC-M), an MSFT swing opened Friday (TS-M). */
const dayOrders = (): TSOrder[] => [
  tso('1001', TS_R, '2026-11-23T15:00:00Z', 'NVDA', 'Open', 'Buy', 100, 145),
  tso('1002', TS_R, '2026-11-23T16:00:00Z', 'NVDA', 'Close', 'Sell', 100, 150),
  tso('1003', TS_R, '2026-11-23T17:00:00Z', 'AMD', 'Open', 'Buy', 50, 100),
  tso('1004', TS_R, '2026-11-23T18:00:00Z', 'AMD', 'Close', 'Sell', 50, 102),
  tso('1005', TS_M, '2026-11-20T15:00:00Z', 'MSFT', 'Open', 'Buy', 10, 400),
];
const dayTxns = (): SchwabTransaction[] => [
  sct(2001, '/MNQZ26', 'OPENING', 1, 21000, '2026-11-23T14:40:00+0000', 900001, 2),
  sct(2002, '/MNQZ26', 'CLOSING', -1, 21050, '2026-11-23T21:45:00+0000', 900002, 2),
];
/** Tuesday 11-24: a TSLA round trip. */
const tuesdayOrders = (): TSOrder[] => [
  tso('1101', TS_R, '2026-11-24T15:00:00Z', 'TSLA', 'Open', 'Buy', 10, 300),
  tso('1102', TS_R, '2026-11-24T16:00:00Z', 'TSLA', 'Close', 'Sell', 10, 301),
];

let orders: TSOrder[] = [];
let txns: SchwabTransaction[] = [];
function storeFills(): number {
  return applyTradeSync({
    today: '2026-11-25',
    tradestation: { windowStart: '2026-01-01', orders, completeAccounts: [TS_R, TS_M] },
    schwab: { windowStart: '2026-01-01', txns, completeAccounts: [SC_M] },
  });
}

// ── Fake outside calls ──

const at = (ymd: string, hhmm: string): Date => new Date(etWallToUtcMs(ymd, hhmm));
const iso = (ymd: string, hhmm: string): string => at(ymd, hhmm).toISOString();

const calls = { sync: 0, capture: [] as string[], sleep: [] as number[], log: [] as string[], emits: [] as Parameters<typeof EmitAlert>[0][] };
let tsAuthed = true;
let schwabAuthed = true;
let ready: string | null = null;
let relay: string | null = null;
let syncThrows: Error | null = null;
let captureThrows: Error | null = null;
let msftMark = { price: 410, at: '2026-11-23T22:20:00.000Z' };
/** Holds the capture (and so the run) until opened: a request made meanwhile meets the run in progress. */
let gate: Promise<void> | null = null;
/** An Idea Engine scan or a JACK pipeline run in progress. */
let upstream = false;
/** Replaces statsOverview for one test (null: B's real one). */
let statsFake: ((now: Date) => StatsOverview) | null = null;

function useFakes(): void {
  N.setNightlyDeps({
    sync: async () => {
      calls.sync++;
      calls.log.push('sync');
      if (syncThrows) throw syncThrows;
      return storeFills();
    },
    captureInFlight: () => null,
    capture: async (session): Promise<CaptureResult> => {
      calls.capture.push(session);
      calls.log.push('capture');
      if (captureThrows) throw captureThrows;
      if (gate) await gate;
      return { session, started_at: '2026-11-23T22:20:00.000Z', finished_at: '2026-11-23T22:20:01.000Z', targets: 4, fetched: 1, cached: 1, failed: [], skipped: null };
    },
    marks: async (): Promise<MarkIndex> => new Map([[`${TS_M}|${contractKey('MSFT', 'equity')}`, msftMark]]),
    tsAuthed: () => tsAuthed,
    schwabAuthed: () => schwabAuthed,
    readySession: () => ready,
    upstreamRunning: () => upstream,
    dailyFiveBuilding: () => false,
    stats: (now) => (statsFake ?? statsOverview)(now),
    emit: (input) => { calls.emits.push(input); return emitAlert(input); },
    phoneRelay: () => relay,
    sleep: async (ms) => { calls.sleep.push(ms); calls.log.push(`sleep ${ms}`); },
    waits: { captureMs: 50, dailyFiveMs: 50, pollMs: 5 },
  });
}

/** A clean slate: no runs, alerts, fills, reviews, checklist sessions or day peaks; the fakes back to their defaults. */
function reset(): void {
  const db = getDb();
  ensurePeakTable();
  for (const t of ['playbook_runs', 'alerts', 'fills', 'closed_trades', 'playbook_trade_tags', 'playbook_reviews', 'stocks_in_play',
    'checklist_responses', 'checklist_sessions', 'discipline_day_peak']) db.prepare(`DELETE FROM ${t}`).run();
  setSetting('dailyLossCap', null);
  setSetting('givebackPct', 30);
  setSetting('maxTradesPerDay', null);
  Object.assign(calls, { sync: 0, capture: [], sleep: [], log: [], emits: [] });
  tsAuthed = true; schwabAuthed = true; ready = null; relay = null; syncThrows = null; captureThrows = null; gate = null;
  upstream = false; statsFake = null;
  msftMark = { price: 410, at: iso(S, '17:20') };
  orders = dayOrders();
  txns = dayTxns();
}

/** S's daily checklist (fake readers), with NVDA active on the A-list. */
async function checklistFor(session: string, aList: string[] = ['NVDA']): Promise<number> {
  const { view } = await CS.createSession('daily', session, { createdBy: 'manual', now: at(session, '08:00'), wait: true });
  const ins = getDb().prepare(`INSERT INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, status, source, a_list, sort_order, created_at, updated_at)
                               VALUES (?, ?, 'daily', ?, ?, 'active', 'user', 1, ?, ?, ?)`);
  aList.forEach((t, i) => ins.run(`sip-${session}-${t}`, view.id, session, t, 10 * (i + 1), iso(session, '08:05'), iso(session, '08:05')));
  return view.id;
}

const peakRow = (session: string, peak: number, last: number) => ({
  peak, peakAt: iso(session, '11:00'), prev: last, prevAt: iso(session, '15:58'), last, lastAt: iso(session, '15:59'),
});

const stepOf = <T>(run: NightlyRun, name: string): { status: string; summary: T; error: string | null } => {
  const s = run.steps.find((x) => x.step === name);
  assert.ok(s, `step ${name}`);
  return s as unknown as { status: string; summary: T; error: string | null };
};
const alertsFor = (key: string) => getDb().prepare('SELECT * FROM alerts WHERE dedupe_key = ?').all(key) as { kind: string; severity: string; title: string; body: string }[];
const autoOf = (session: string): PostCloseAuto | null => {
  const r = getDb().prepare(`SELECT review_auto_json FROM checklist_sessions WHERE kind = 'daily' AND session_date = ?`).get(session) as { review_auto_json: string | null } | undefined;
  return r?.review_auto_json ? JSON.parse(r.review_auto_json) as PostCloseAuto : null;
};
/** The summary text the run's own step summaries give. */
function textOf(run: NightlyRun, caughtUp: boolean): { title: string; body: string } {
  const st = (n: string) => run.steps.find((x) => x.step === n)!;
  const ok = (n: string) => st(n).status !== 'failed';
  const input: SummaryInput = {
    session: run.run_date, caughtUp,
    sync: ok('sync') ? st('sync').summary as SyncStepSummary : null, syncError: st('sync').error,
    inbox: ok('inbox') ? st('inbox').summary as InboxStepSummary : null, inboxError: st('inbox').error,
    stats: ok('stats') ? st('stats').summary as StatsStepSummary : null,
    postClose: ok('post-close') ? (st('post-close').summary as PostCloseStepSummary).auto : null, postCloseError: st('post-close').error,
  };
  return SUM.nightlySummaryText(input);
}

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  ({ applyTradeSync } = await import('../src/history/trade-sync'));
  ({ setMarksLoader, listTrades } = await import('../src/playbook/trades-data'));
  // Never the dashboard snapshot.
  setMarksLoader(async () => null);
  ({ contractKey } = await import('../src/tax/instruments'));
  ({ etWallToUtcMs } = await import('../src/util/et-wall'));
  ({ emitAlert } = await import('../src/alerts/engine'));
  ({ setSetting } = await import('../src/db/settings'));
  ({ writePeak, ensurePeakTable } = await import('../src/discipline/peak'));
  ({ buildDisciplineReport } = await import('../src/discipline/monitor'));
  ({ upsertReview } = await import('../src/playbook/reviews'));
  ({ PlaybookError } = await import('../src/playbook/types'));
  ({ statsOverview } = await import('../src/playbook/stats-data'));
  N = await import('../src/playbook/nightly');
  R = await import('../src/playbook/runs');
  SUM = await import('../src/playbook/summary');
  CS = await import('../src/checklist/sessions');
  CS.setChecklistReaders({
    sources: async (keys, ctx) => new Map(keys.map((k) => [k, { asOf: ctx.now.toISOString(), error: 'offline in tests' }])),
    suggest: async () => [],
    sipAuto: async () => new Map(),
  });
  const G = await import('../src/checklist/suggest');
  G.setSuggestDeps({
    refreshQuotes: async () => { throw new Error('no quotes in tests'); },
    getQuote: () => null, dailyFive: () => null, hitsBefore: () => [], bookStats: () => [], earningsInto: () => [], flowLines: () => [],
  });
  const SRC = await import('../src/checklist/sources');
  SRC.setSourceDeps({ tsAuthed: () => false, trackedSymbols: () => [], buildRows: () => ({ rows: [], bars: new Map() }), watchlist: () => [] });
  useFakes();
  // The one active setup: B's statsOverview counts the AMD trade reviewed under it.
  pullbackId = Number(getDb().prepare(`INSERT INTO rc_setups (name, active, origin, created_at, updated_at) VALUES ('Pullback', 1, 'user', ?, ?)`)
    .run('2026-11-22T12:00:00.000Z', '2026-11-22T12:00:00.000Z').lastInsertRowid);

  const { playbookNightlyRouter } = await import('../src/server/playbook-nightly');
  const app = express();
  app.use(express.json());
  app.use('/', playbookNightlyRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await N?.nightlySettled();
  await CS?.checklistSettled();
  N?.setNightlyDeps(null);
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

// ── Pure time logic ──

test('postCloseDue: today only from 17:20 ET, back over trading days to the floor, at most 10, holidays and weekends skipped', () => {
  const due = (ymd: string, hhmm: string, done: string[] = [], floor = '2026-11-23') => N.postCloseDue(at(ymd, hhmm), new Set(done), floor);
  assert.deepEqual(due('2026-11-23', '17:19'), { sessions: [], latest: null }, 'floor: 11-20 is below it');
  assert.deepEqual(due('2026-11-23', '17:20'), { sessions: ['2026-11-23'], latest: '2026-11-23' });
  assert.deepEqual(due('2026-11-24', '08:00'), { sessions: ['2026-11-23'], latest: '2026-11-23' });
  assert.deepEqual(due('2026-11-25', '17:30'), { sessions: ['2026-11-23', '2026-11-24', '2026-11-25'], latest: '2026-11-25' });
  assert.deepEqual(due('2026-11-26', '18:00'), { sessions: ['2026-11-23', '2026-11-24', '2026-11-25'], latest: '2026-11-25' }, 'Thanksgiving');
  // The early close (11-27, 1 PM) is still a session: its run comes at 17:20 like any other.
  assert.deepEqual(due('2026-11-27', '17:19'), { sessions: ['2026-11-23', '2026-11-24', '2026-11-25'], latest: '2026-11-25' });
  assert.deepEqual(due('2026-11-28', '12:00'), { sessions: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27'], latest: '2026-11-27' });
  assert.deepEqual(due('2026-11-29', '23:00'), { sessions: ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27'], latest: '2026-11-27' }, 'Sunday');
  assert.deepEqual(due('2026-11-23', '17:30', [], '2026-11-02'), {
    sessions: ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23'],
    latest: '2026-11-23',
  }, 'at most 10');
  assert.deepEqual(due('2026-11-25', '17:30', ['2026-11-23', '2026-11-24']), { sessions: ['2026-11-25'], latest: '2026-11-25' });
  assert.deepEqual(due('2026-11-25', '17:30', ['2026-11-25']), { sessions: ['2026-11-23', '2026-11-24'], latest: null }, 'the latest done: none is the latest');
  // Daylight saving: 17:20 ET is 22:20Z in November and 21:20Z in March.
  assert.deepEqual(due('2026-11-02', '17:19', [], '2026-11-02'), { sessions: [], latest: null });
  assert.deepEqual(due('2026-11-02', '17:20', [], '2026-11-02'), { sessions: ['2026-11-02'], latest: '2026-11-02' });
  assert.equal(at('2027-03-15', '17:20').toISOString(), '2027-03-15T21:20:00.000Z');
  assert.deepEqual(N.postCloseDue(new Date('2027-03-15T21:19:00Z'), new Set(), '2027-03-15'), { sessions: [], latest: null });
  assert.deepEqual(N.postCloseDue(new Date('2027-03-15T21:20:00Z'), new Set(), '2027-03-15'), { sessions: ['2027-03-15'], latest: '2027-03-15' });
});

test('nightlyPlan: the cron keeps 17:20–17:25, the evening run only while its candidates are ahead, nothing while a run is going', () => {
  const state = (o: Partial<import('../src/playbook/nightly').NightlyState> = {}) => ({
    postCloseDone: new Set<string>(), eveningDone: new Set<string>(), readySession: null, floor: '2026-11-23', running: false, ...o,
  });
  assert.deepEqual(N.nightlyPlan(at(S, '17:22'), state()), [], "the cron's window");
  assert.deepEqual(N.nightlyPlan(at(S, '17:24'), state()), []);
  assert.deepEqual(N.nightlyPlan(at(S, '17:25'), state()), [{ job: 'post-close', session: S, latest: true }]);
  assert.deepEqual(N.nightlyPlan(at(S, '17:26'), state()), [{ job: 'post-close', session: S, latest: true }]);
  assert.deepEqual(N.nightlyPlan(at(S, '17:26'), state({ running: true })), []);
  // The cron's window keeps only today's: an older session still due runs.
  assert.deepEqual(N.nightlyPlan(at(S2, '17:22'), state()), [{ job: 'post-close', session: S, latest: false }]);
  const done = { postCloseDone: new Set([S]), readySession: S };
  assert.deepEqual(N.nightlyPlan(at(S, '20:20'), state(done)), [{ job: 'evening', session: S }]);
  assert.deepEqual(N.nightlyPlan(at(S2, '08:00'), state(done)), [{ job: 'evening', session: S }], 'its for_date, 11-24, is today: still ahead');
  assert.deepEqual(N.nightlyPlan(at('2026-11-25', '08:00'), state({ ...done, postCloseDone: new Set([S, S2]) })), [], '11-24 has passed');
  assert.deepEqual(N.nightlyPlan(at(S, '20:20'), state({ ...done, eveningDone: new Set([S]) })), []);
  assert.deepEqual(N.nightlyPlan(at(S, '20:20'), state({ postCloseDone: new Set([S]), readySession: '2026-11-20' })), [], 'below the floor');
  // Post-close first, then the evening run.
  assert.deepEqual(N.nightlyPlan(at(S, '20:20'), state({ readySession: S })), [{ job: 'post-close', session: S, latest: true }, { job: 'evening', session: S }]);
});

test('sessionAsOf and quiet hours', () => {
  assert.equal(N.sessionAsOf(S, at(S, '13:00')).toISOString(), iso(S, '13:00'), 'its own day before 17:20: the run\'s clock');
  assert.equal(N.sessionAsOf(S, at(S, '17:20')).toISOString(), iso(S, '17:20'));
  assert.equal(N.sessionAsOf(S, at(S, '20:15')).toISOString(), iso(S, '17:20'), 'the same evening: 17:20 ET, never the next Globex session');
  assert.equal(N.sessionAsOf(S, at(S2, '08:00')).toISOString(), iso(S, '17:20'), 'the next morning: 17:20 ET on it');
  assert.equal(N.sessionAsOf('2027-03-15', new Date('2027-03-16T12:00:00Z')).toISOString(), '2027-03-15T21:20:00.000Z', 'EDT');
  assert.equal(N.sessionAsOf('2026-11-02', new Date('2026-11-03T12:00:00Z')).toISOString(), '2026-11-02T22:20:00.000Z', 'EST');
  const q = (ymd: string, hhmm: string) => N.inQuietHours(at(ymd, hhmm));
  assert.deepEqual([q(S, '22:59'), q(S, '23:00'), q(S2, '00:30'), q(S2, '06:59'), q(S2, '07:00')], [false, true, true, true, false]);
  // Across both changes of clock.
  assert.deepEqual([q('2026-11-01', '06:59'), q('2026-11-01', '07:00'), q('2027-03-14', '06:59'), q('2027-03-14', '07:00')], [true, false, true, false]);
});

// ── A simulated trading day, end to end ──

let dayRun: NightlyRun | null = null;

test('a trading day end to end: fills → inbox → stats → section H → one alert; a second run sends nothing', async () => {
  reset();
  storeFills();
  const amd = listTrades({ ticker: 'AMD' }).trades[0];
  upsertReview(amd.key, { grade: 'B', setup_id: pullbackId });
  const sessionId = await checklistFor(S);
  writePeak(S, peakRow(S, 3000, 2600));

  const run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  dayRun = run;
  assert.deepEqual(run.steps.map((s) => [s.step, s.status]), [
    ['sync', 'ok'], ['bars', 'ok'], ['inbox', 'ok'], ['stats', 'ok'], ['post-close', 'ok'], ['summary', 'ok'],
  ]);
  assert.equal(run.status, 'ok');
  assert.equal(run.trigger, 'cron');
  assert.ok(run.finished_at);

  const sync = stepOf<SyncStepSummary>(run, 'sync').summary;
  assert.deepEqual(sync.session_fills, { tradestation: 4, schwab: 2 }, 'the /MNQ fills under 11-23');
  assert.equal(sync.fills_after, 7);
  assert.deepEqual(sync.warnings, []);
  assert.equal(sync.reused, false);
  assert.equal(sync.last_fill_at.schwab, '2026-11-23T21:45:00.000Z');

  const bars = stepOf<BarsStepSummary>(run, 'bars').summary;
  assert.deepEqual([bars.targets, bars.fetched, bars.cached, bars.deferred], [4, 1, 1, 2]);

  const inbox = stepOf<InboxStepSummary>(run, 'inbox').summary;
  assert.deepEqual([inbox.trades, inbox.opened, inbox.closed, inbox.net], [3, 3, 3, 700], 'NVDA, AMD and the 16:45 /MNQ close');
  const closedKeys = listTrades({ from: S, to: S }).trades.filter((t) => t.status === 'closed').map((t) => t.ticker).sort();
  assert.deepEqual(closedKeys, ['/MNQ', 'AMD', 'NVDA']);
  assert.equal(inbox.need_review, listTrades({ from: S, to: S }).trades.filter((t) => t.status === 'closed' && t.review_state === 'inbox').length);
  assert.equal(inbox.open, 1);
  assert.equal(inbox.open_unrealized, 100);
  assert.equal(inbox.open_marks.length, 1);
  const msft = inbox.open_marks[0];
  assert.deepEqual([msft.ticker, msft.mark_price, msft.unrealized, msft.change, msft.sessions_held, msft.opened_session, msft.note],
    ['MSFT', 410, 100, null, 2, '2026-11-20', null]);

  assert.equal(stepOf<StatsStepSummary>(run, 'stats').summary.setups, 1);

  const post = stepOf<PostCloseStepSummary>(run, 'post-close').summary;
  assert.deepEqual([post.written, post.checklist_session_id], [true, sessionId]);
  const auto = autoOf(S)!;
  assert.equal(auto.v, 1);
  assert.deepEqual(auto.a_list.names, ['NVDA']);
  assert.equal(auto.a_list.a_list_net, 500);
  assert.equal(auto.a_list.others_net, 200);
  assert.equal(auto.a_list.share_pct, 71.4);
  assert.deepEqual(auto.a_list.open, { a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, unknown: 1 }, 'MSFT: opened before 11-23, no earlier note');
  assert.deepEqual(auto.a_list.by_name.map((b) => [b.ticker, b.a_list, b.net, b.open, b.open_trades]),
    [['NVDA', true, 500, null, 0], ['/NQ', false, 100, null, 0], ['AMD', false, 100, null, 0], ['MSFT', false, 0, null, 1]]);
  const report = buildDisciplineReport(null, at(S, '17:20'));
  assert.equal(auto.max_trades.count, report.day.trades.count);
  assert.equal(auto.max_trades.count, 3);
  assert.equal(auto.max_loss.measured, true);
  assert.equal(auto.giveback.measured, true);
  assert.deepEqual([auto.giveback.peak, auto.giveback.armed], [3000, true]);
  assert.equal(auto.trades.net_closed, 700);

  const alerts = alertsFor(`playbook-nightly:${S}`);
  assert.equal(alerts.length, 1);
  assert.deepEqual([alerts[0].kind, alerts[0].severity], ['playbook-nightly', 'info']);
  const text = textOf(run, false);
  assert.equal(alerts[0].title, text.title);
  assert.equal(alerts[0].body, text.body);
  assert.ok(!alerts[0].title.startsWith('(caught up)'), alerts[0].title);
  assert.match(alerts[0].title, /^Playbook Mon 11-23: 3 trades · \d+ needs? review · net \+\$700/);
  const summary = stepOf<SummaryStepSummary>(run, 'summary').summary;
  assert.deepEqual([summary.sent, summary.relay, summary.relay_note, summary.reason], [true, true, null, null]);
  assert.equal(calls.emits.length, 1);
  assert.ok(!('relay' in calls.emits[0]), 'the engine\'s own rule decides');
  assert.equal(calls.emits[0].tags, 'clipboard');
  // A row (and a WS message) per step.
  assert.equal((getDb().prepare('SELECT COUNT(*) AS n FROM playbook_runs WHERE run_uid = ?').get(run.run_uid) as { n: number }).n, 6);

  const again = await N.runPostClose(S, { trigger: 'catch-up', latest: true, now: at(S, '18:00') });
  const s2 = stepOf<SummaryStepSummary>(again, 'summary');
  assert.equal(s2.status, 'skipped');
  assert.deepEqual([s2.summary.sent, s2.summary.reason, s2.summary.relay, s2.summary.relay_note], [false, 'already sent', null, null]);
  assert.equal(alertsFor(`playbook-nightly:${S}`).length, 1);
  assert.deepEqual(N.postCloseDue(at(S, '18:00'), R.doneSessions('post-close'), '2026-11-23').sessions, []);
});

test('the stats step runs through statsOverview: with_observations 1 (needs builder B\'s stats-data)', () => {
  assert.ok(dayRun, 'the end-to-end test ran first');
  assert.equal(stepOf<StatsStepSummary>(dayRun!, 'stats').summary.with_observations, 1);
});

test('a same-evening catch-up reads as a normal run: no "(caught up)"', async () => {
  reset();
  const run = await N.runPostClose(S, { trigger: 'catch-up', latest: true, now: at(S, '18:40') });
  const title = alertsFor(`playbook-nightly:${S}`)[0].title;
  assert.ok(title.startsWith('Playbook Mon 11-23: '), title);
  assert.equal(stepOf<SummaryStepSummary>(run, 'summary').summary.relay, true);
  assert.equal(stepOf<PostCloseStepSummary>(run, 'post-close').status, 'skipped', 'no daily checklist for 11-23');
  assert.equal(stepOf<PostCloseStepSummary>(run, 'post-close').summary.auto.a_list.note, 'no daily checklist for 2026-11-23');
});

test('no day P&L readings: the stop and the giveback read "not measured", never ✓', async () => {
  reset();
  setSetting('dailyLossCap', 15000);
  setSetting('maxTradesPerDay', 5);
  await checklistFor(S);
  const run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const auto = autoOf(S)!;
  assert.deepEqual([auto.max_loss.cap, auto.max_loss.measured, auto.max_loss.followed], [15000, false, null]);
  assert.deepEqual([auto.giveback.pct, auto.giveback.measured, auto.giveback.followed], [30, false, null]);
  assert.deepEqual([auto.max_trades.count, auto.max_trades.max, auto.max_trades.followed], [3, 5, true]);
  assert.equal(auto.rules_followed, true, 'from max trades alone');
  assert.ok(auto.notes.includes('daily stop not measured: no P&L readings for 2026-11-23'), auto.notes.join(' | '));
  assert.ok(auto.notes.includes('giveback not measured: no realized P&L readings for 2026-11-23'));
  const body = stepOf<SummaryStepSummary>(run, 'summary').summary.body;
  assert.match(body, /Rules: daily stop not measured \(no readings\) · giveback not measured \(no readings\) · 3 of 5 trades\./);
});

test('fills incomplete: Schwab not connected → the warning names its newest stored fill, the title and body say so', async () => {
  reset();
  schwabAuthed = false;
  const run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const sync = stepOf<SyncStepSummary>(run, 'sync').summary;
  assert.equal(sync.schwab_authed, false);
  assert.deepEqual(sync.warnings, ['Schwab not connected: fills since its newest stored one (Mon 11-23 4:45 PM ET) may be missing']);
  const a = alertsFor(`playbook-nightly:${S}`)[0];
  assert.ok(a.title.startsWith('(fills incomplete) Playbook Mon 11-23: '), a.title);
  assert.equal(a.body.split('\n')[0], 'Fills: Schwab not connected: fills since its newest stored one (Mon 11-23 4:45 PM ET) may be missing.');
});

test('a failed step never blocks the next: bars throws, then sync throws', async () => {
  reset();
  captureThrows = new Error('TradeStation bars exploded');
  let run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  assert.deepEqual(run.steps.map((s) => [s.step, s.status]), [
    ['sync', 'ok'], ['bars', 'failed'], ['inbox', 'ok'], ['stats', 'ok'], ['post-close', 'skipped'], ['summary', 'ok'],
  ]);
  assert.equal(stepOf(run, 'bars').error, 'TradeStation bars exploded');
  assert.equal(run.status, 'partial');
  assert.equal(alertsFor(`playbook-nightly:${S}`).length, 1);

  reset();
  storeFills();
  syncThrows = new Error('broker outage');
  run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  assert.deepEqual(run.steps.map((s) => s.status), ['failed', 'ok', 'ok', 'ok', 'skipped', 'ok']);
  assert.equal(stepOf<InboxStepSummary>(run, 'inbox').summary.closed, 3, 'counted from the stored fills');
  const a = alertsFor(`playbook-nightly:${S}`)[0];
  assert.ok(a.title.startsWith('(fills incomplete) '), a.title);
  assert.equal(a.body.split('\n')[0], 'Fills: sync failed (broker outage); counted from the fills stored before it.');
});

test('a catch-up over two missed sessions: oldest first, one sync, one phone alert (the latest)', async () => {
  reset();
  orders = [...dayOrders(), ...tuesdayOrders()];
  await N.runTick(at('2026-11-25', '08:00'));
  const runs = R.listRuns({ job: 'post-close' });
  assert.deepEqual(runs.map((r) => [r.run_date, r.trigger]), [[S2, 'catch-up'], [S, 'catch-up']], 'newest first: 11-23 ran first');
  assert.ok(runs[1].started_at <= runs[0].started_at);
  assert.equal(calls.sync, 1, 'one sync for the pass');
  const first = stepOf<SyncStepSummary>(runs[1], 'sync').summary;
  const second = stepOf<SyncStepSummary>(runs[0], 'sync').summary;
  assert.equal(first.reused, false);
  assert.equal(second.reused, true);
  assert.deepEqual(first.session_fills, { tradestation: 4, schwab: 2 });
  assert.deepEqual(second.session_fills, { tradestation: 2, schwab: 0 }, "11-24's own fills");
  assert.equal(second.closed_trades, first.closed_trades);
  assert.deepEqual(calls.emits.map((e) => [e.dedupeKey, e.relay]), [[`playbook-nightly:${S}`, false], [`playbook-nightly:${S2}`, undefined]]);
  const sum1 = stepOf<SummaryStepSummary>(runs[1], 'summary').summary;
  const sum2 = stepOf<SummaryStepSummary>(runs[0], 'summary').summary;
  assert.deepEqual([sum1.relay, sum1.relay_note], [false, 'caught up: not the latest session']);
  assert.deepEqual([sum2.relay, sum2.relay_note], [true, null]);
  assert.ok(sum1.title.startsWith('(caught up) Playbook Mon 11-23'), sum1.title);
  assert.ok(sum2.title.startsWith('(caught up) Playbook Tue 11-24'), sum2.title);
  // Only the latest is marked.
  assert.deepEqual(stepOf<InboxStepSummary>(runs[1], 'inbox').summary.open_marks, []);
  assert.equal(stepOf<InboxStepSummary>(runs[1], 'inbox').summary.note, 'open trades not marked: caught up after the session');
  assert.equal(stepOf<InboxStepSummary>(runs[0], 'inbox').summary.open_marks.length, 1);

  await N.runTick(at('2026-11-25', '08:05'));
  assert.equal(R.listRuns().length, 2, 'a second tick does nothing');
  assert.equal(calls.sync, 1);
});

test('quiet hours: a catch-up from 23:00 to 07:00 ET keeps its alert in-app', async () => {
  reset();
  await N.runTick(at(S2, '00:30'));
  const [run] = R.listRuns();
  assert.equal(run.run_date, S);
  assert.deepEqual(calls.emits.map((e) => e.relay), [false]);
  const s = stepOf<SummaryStepSummary>(run, 'summary').summary;
  assert.deepEqual([s.sent, s.relay, s.relay_note], [true, false, 'quiet hours (11 PM–7 AM ET)']);
  assert.ok(s.title.startsWith('(caught up) '), 'after midnight 11-23 has passed');
});

test('not relayed: the kind missing from ALERT_WEBHOOK_KINDS is said, relay is not claimed', async () => {
  reset();
  relay = 'playbook-nightly is not in ALERT_WEBHOOK_KINDS';
  const run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  assert.ok(!('relay' in calls.emits[0]));
  const s = stepOf<SummaryStepSummary>(run, 'summary').summary;
  assert.deepEqual([s.sent, s.relay, s.relay_note], [true, false, 'playbook-nightly is not in ALERT_WEBHOOK_KINDS']);
});

test('interrupted runs: marked failed at start and run again, the last step included', () => {
  reset();
  const db = getDb();
  const row = db.prepare(`INSERT INTO playbook_runs (run_uid, job, run_date, trigger, step, status, started_at, finished_at, summary_json, error)
                          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`);
  const T = '2026-11-23T22:20:00.000Z';
  const state = () => ({ postCloseDone: R.doneSessions('post-close'), eveningDone: R.doneSessions('evening'), readySession: S, floor: '2026-11-23', running: false });

  // Cut off in a middle step.
  row.run('old-1', 'post-close', S, 'cron', 'sync', 'ok', T, T);
  row.run('old-1', 'post-close', S, 'cron', 'bars', 'ok', T, T);
  row.run('old-1', 'post-close', S, 'cron', 'inbox', 'running', T, null);
  assert.equal(R.listRuns()[0].status, 'running');
  assert.equal(R.markInterruptedRuns(), 1);
  const cut = db.prepare("SELECT status, error FROM playbook_runs WHERE run_uid = 'old-1' AND step = 'inbox'").get() as { status: string; error: string };
  assert.equal(cut.status, 'failed');
  assert.match(cut.error, /^interrupted:/);
  assert.equal(R.listRuns()[0].status, 'partial');
  assert.ok(!R.doneSessions('post-close').has(S));
  assert.deepEqual(N.nightlyPlan(at(S, '17:30'), state())[0], { job: 'post-close', session: S, latest: true });

  // Cut off in its last step: the five before it ok.
  db.prepare('DELETE FROM playbook_runs').run();
  for (const st of ['sync', 'bars', 'inbox', 'stats', 'post-close']) row.run('old-2', 'post-close', S, 'cron', st, 'ok', T, T);
  row.run('old-2', 'post-close', S, 'cron', 'summary', 'running', T, null);
  row.run('old-3', 'evening', S, 'pipeline', 'bars', 'ok', T, T);
  row.run('old-3', 'evening', S, 'pipeline', 'post-close', 'ok', T, T);
  row.run('old-3', 'evening', S, 'pipeline', 'candidates', 'running', T, null);
  assert.equal(R.markInterruptedRuns(), 2);
  assert.ok(!R.doneSessions('post-close').has(S));
  assert.ok(!R.doneSessions('evening').has(S));
  assert.deepEqual(N.nightlyPlan(at(S, '20:30'), state()), [{ job: 'post-close', session: S, latest: true }, { job: 'evening', session: S }]);

  // A run whose last step finished (failed included) is done; a manual one never is.
  row.run('new-1', 'post-close', S, 'catch-up', 'summary', 'failed', T, T);
  row.run('new-2', 'evening', S2, 'manual', 'candidates', 'ok', T, T);
  assert.ok(R.doneSessions('post-close').has(S));
  assert.ok(!R.doneSessions('evening').has(S2));
});

test('the evening refresh describes its own session, even when run the next morning', async () => {
  reset();
  // A /MNQ entry at 03:00 ET on Tuesday: 11-24's, never 11-23's.
  txns = [...dayTxns(), sct(2003, '/MNQZ26', 'OPENING', 1, 21100, '2026-11-24T08:00:00+0000', 900003, 2)];
  await checklistFor(S);
  writePeak(S, peakRow(S, 3000, 2600));
  writePeak(S2, peakRow(S2, 5000, 4900));
  await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const before = autoOf(S)!;
  assert.equal(before.max_trades.count, 3);

  const run = await N.runEvening(S, { trigger: 'catch-up', now: at(S2, '08:00') });
  assert.deepEqual(run.steps.map((s) => [s.step, s.status]), [['bars', 'ok'], ['post-close', 'ok'], ['candidates', 'ok']]);
  const auto = autoOf(S)!;
  assert.equal(auto.session, S);
  assert.equal(auto.as_of, iso(S2, '08:00'), 'computed at the run');
  assert.equal(auto.max_trades.count, 3, "11-23's count, not 11-24's");
  assert.deepEqual([auto.giveback.peak, auto.giveback.last], [3000, 2600], "11-23's peak");
  assert.ok(auto.a_list.open, 'the 17:20 run\'s marks');
  assert.equal(buildDisciplineReport(null, at(S2, '08:00')).day.trades.count, 1, 'what the run\'s own clock would have read');
  const list = stepOf<CandidateList>(run, 'candidates').summary;
  assert.deepEqual([list.for_date, list.data_session, list.computed_at], [S2, S, iso(S2, '08:00')]);
  assert.deepEqual(calls.sleep, [], 'not its own day: no wait for the equity minutes');
});

test('the same evening: a futures entry after 18:00 is the next session\'s, never one of the day\'s entries after the giveback or the stop', async () => {
  reset();
  setSetting('dailyLossCap', 15000);
  // A /MNQ entry at 19:00 ET on Monday: Tuesday's Globex session (D12).
  txns = [...dayTxns(), sct(2003, '/MNQZ26', 'OPENING', 1, 21100, '2026-11-24T00:00:00+0000', 900003, 2)];
  await checklistFor(S);
  writePeak(S, peakRow(S, 3000, 2600));
  // alerts.created_at is SQLite UTC text; both fired after every one of Monday's entries.
  const fired = (key: string, hhmm: string) => getDb().prepare("INSERT INTO alerts (kind, dedupe_key, severity, title, created_at) VALUES ('discipline', ?, 'critical', ?, ?)")
    .run(key, key, iso(S, hhmm).slice(0, 19).replace('T', ' '));
  fired(`giveback:${S}`, '13:30');
  await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  assert.deepEqual([autoOf(S)!.giveback.entries_after, autoOf(S)!.giveback.followed], [[], true]);

  // The evening refresh at 20:15: the run's own clock would read Tuesday's session for futures.
  assert.equal(buildDisciplineReport(null, at(S, '20:15')).day.entriesAfterGiveback.length, 1, 'the trap: the run\'s clock counts the 19:00 entry');
  await N.runEvening(S, { trigger: 'pipeline', now: at(S, '20:15') });
  let auto = autoOf(S)!;
  assert.equal(auto.as_of, iso(S, '20:15'));
  assert.deepEqual([auto.giveback.entries_after, auto.giveback.followed, auto.rules_followed], [[], true, true]);
  assert.equal(auto.max_trades.count, 3, "Monday's trades only");

  // The stop too, and a same-evening catch-up of the post-close run after a restart.
  fired(`daily-loss-cap:${S}`, '14:00');
  const run = await N.runPostClose(S, { trigger: 'catch-up', latest: true, now: at(S, '19:30') });
  auto = autoOf(S)!;
  assert.deepEqual([auto.max_loss.entries_after, auto.max_loss.followed, auto.giveback.entries_after, auto.rules_followed], [[], true, [], true]);
  assert.match(stepOf<SummaryStepSummary>(run, 'summary').summary.body,
    /Rules: daily stop hit 2:00\sPM, nothing opened after · giveback hit 1:30\sPM, nothing opened after · 3 trades \(no limit\)\./);
  // Tuesday's own run counts it as Tuesday's.
  assert.equal(buildDisciplineReport(null, at(S2, '17:20')).day.trades.count, 1);
});

test('the evening bars step waits for 20:06 ET on its own day, and only then', async () => {
  reset();
  await N.runEvening(S, { trigger: 'pipeline', now: at(S, '20:01') });
  assert.deepEqual(calls.sleep, [300_000]);
  assert.deepEqual(calls.log, ['sleep 300000', 'capture'], 'before the capture');
  const [run] = R.listRuns({ job: 'evening' });
  assert.equal(stepOf<BarsStepSummary>(run, 'bars').summary.waited_ms, 300_000);
  calls.sleep = [];
  await N.runEvening(S, { trigger: 'pipeline', now: at(S, '20:15') });
  assert.deepEqual(calls.sleep, []);
});

test('manual runs: 202 at once, 409 while one runs, never an alert, never the session\'s run; any trading day from 2026-01-01', async () => {
  reset();
  const now = at(S, '18:00');
  const started = N.startManualRun({ job: 'post-close', session: S }, now);
  assert.equal(typeof started.run_uid, 'string');
  assert.deepEqual([started.job, started.run_date], ['post-close', S]);
  assert.throws(() => N.startManualRun({ job: 'post-close', session: S }, now), (err: unknown) => {
    assert.ok(err instanceof PlaybookError);
    assert.equal((err as InstanceType<typeof PlaybookError>).status, 409);
    assert.equal((err as InstanceType<typeof PlaybookError>).extra?.run_uid, started.run_uid);
    return true;
  });
  await N.nightlySettled();
  const run = R.getRun(started.run_uid)!;
  assert.equal(run.trigger, 'manual');
  const s = stepOf<SummaryStepSummary>(run, 'summary');
  assert.equal(s.status, 'skipped');
  assert.deepEqual([s.summary.sent, s.summary.reason, s.summary.relay], [false, 'manual run', null]);
  assert.deepEqual(calls.emits, []);
  assert.ok(!R.doneSessions('post-close').has(S));
  assert.equal(stepOf<InboxStepSummary>(run, 'inbox').summary.open_marks.length, 1, 'the default session is the latest: marked');

  // Below the floor is fine by hand; a Saturday, a future date or one before the fill store isn't.
  const old = N.startManualRun({ session: '2026-11-20' }, now);
  assert.deepEqual([old.job, old.run_date], ['post-close', '2026-11-20']);
  await N.nightlySettled();
  for (const session of ['2026-11-21', S2, '2025-12-31']) {
    assert.throws(() => N.startManualRun({ session }, now), (err: unknown) => (err as { status?: number }).status === 400, session);
  }
  // Evening: up to the ready session only.
  ready = null;
  assert.throws(() => N.startManualRun({ job: 'evening' }, now), (err: unknown) => (err as { status?: number }).status === 409);
  ready = S;
  assert.throws(() => N.startManualRun({ job: 'evening', session: S2 }, now), (err: unknown) => (err as { status?: number }).status === 409);
  const ev = N.startManualRun({ job: 'evening' }, now);
  assert.deepEqual([ev.job, ev.run_date], ['evening', S]);
  await N.nightlySettled();
  assert.ok(!R.doneSessions('evening').has(S));
  assert.equal(R.candidatesFor(S2)?.data_session, S, 'a manual list is still read in the morning');
});

test('a manual post-close run for today before 17:20 marks the open trades: the session is live, not caught up', async () => {
  reset();
  const now = at(S2, '11:00');
  assert.equal(N.postCloseDue(now, new Set(), N.nightlyFloor()).latest, S, 'the default session is Monday\'s');
  const started = N.startManualRun({ job: 'post-close', session: S2 }, now);
  await N.nightlySettled();
  const inbox = stepOf<InboxStepSummary>(R.getRun(started.run_uid)!, 'inbox').summary;
  assert.deepEqual([inbox.open, inbox.open_marks.length, inbox.note], [1, 1, null]);
  assert.equal(inbox.open_marks[0].unrealized, 100);
  assert.deepEqual(calls.emits, [], 'still never an alert');
});

test('routes: runs, status, a trade\'s marks session by session, candidates', async () => {
  reset();
  let r = await req('GET', '/api/playbook/runs');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['runs', 'status']);
  assert.deepEqual(r.json.runs, []);
  assert.deepEqual(Object.keys(r.json.status).sort(), ['due', 'floor', 'next_post_close', 'ready_session', 'running', 'schedule', 'started']);

  // Two post-close runs on consecutive sessions: the second's note carries the change since the first.
  await checklistFor(S);
  await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  msftMark = { price: 415, at: iso(S2, '17:20') };
  await N.runPostClose(S2, { trigger: 'cron', latest: true, now: at(S2, '17:20') });
  const msftKey = listTrades({ ticker: 'MSFT' }).trades[0].key;
  r = await req('GET', `/api/playbook/trades/${encodeURIComponent(msftKey)}/marks`);
  assert.equal(r.status, 200);
  assert.equal(r.json.trade_key, msftKey);
  const marks = r.json.marks as (MtmNote & { session: string })[];
  assert.deepEqual(marks.map((m) => [m.session, m.unrealized, m.change, m.sessions_held]), [[S, 100, null, 2], [S2, 150, 50, 3]]);
  r = await req('GET', '/api/playbook/trades/nope/marks');
  assert.deepEqual(r.json, { trade_key: 'nope', marks: [] });

  r = await req('GET', '/api/playbook/runs?limit=5');
  assert.equal(r.json.runs.length, 2);
  for (const run of r.json.runs) {
    assert.deepEqual(Object.keys(run).sort(), ['finished_at', 'job', 'run_date', 'run_uid', 'started_at', 'status', 'steps', 'trigger']);
    for (const s of run.steps) assert.deepEqual(Object.keys(s).sort(), ['error', 'finished_at', 'ms', 'started_at', 'status', 'step', 'summary']);
  }
  assert.deepEqual(r.json.runs.map((x: NightlyRun) => x.run_date), [S2, S]);
  r = await req('GET', '/api/playbook/runs?job=evening');
  assert.deepEqual(r.json.runs, []);
  for (const bad of ['limit=0', 'limit=201', 'job=nightly', 'from=11-23']) assert.equal((await req('GET', `/api/playbook/runs?${bad}`)).status, 400, bad);

  r = await req('GET', '/api/playbook/nightly/status');
  assert.equal(r.status, 200);
  assert.equal(r.json.started, false, 'never started in tests');
  assert.deepEqual(r.json.schedule, [...N.NIGHTLY_SCHEDULE]);
  assert.equal(r.json.floor, '2026-11-23');
  const st = N.nightlyStatus(at(S, '13:00'));
  assert.equal(st.next_post_close, '2026-11-23T22:20:00.000Z');
  assert.equal(N.nightlyStatus(at(S, '17:20')).next_post_close, '2026-11-24T22:20:00.000Z');
  assert.equal(N.nightlyStatus(at('2026-11-25', '18:00')).next_post_close, '2026-11-27T22:20:00.000Z', 'over Thanksgiving');

  r = await req('GET', `/api/playbook/candidates?for=${S2}`);
  assert.equal(r.status, 404);
  assert.equal((await req('GET', '/api/playbook/candidates')).status, 400);
  await N.runEvening(S, { trigger: 'pipeline', now: at(S, '20:15') });
  r = await req('GET', `/api/playbook/candidates?for=${S2}`);
  assert.equal(r.status, 200);
  assert.deepEqual([r.json.for_date, r.json.data_session], [S2, S]);

  r = await req('POST', '/api/playbook/nightly/run', { session: 'Monday' });
  assert.equal(r.status, 400);
  let open!: () => void;
  gate = new Promise<void>((resolve) => { open = resolve; });
  r = await req('POST', '/api/playbook/nightly/run', { job: 'post-close', session: S });
  assert.equal(r.status, 202);
  assert.deepEqual(Object.keys(r.json).sort(), ['job', 'run_date', 'run_uid']);
  const second = await req('POST', '/api/playbook/nightly/run', { job: 'post-close', session: S });
  assert.equal(second.status, 409);
  assert.equal(second.json.run_uid, r.json.run_uid);
  assert.equal(second.json.error, 'a nightly run is in progress');
  open();
  await N.nightlySettled();
  assert.equal(R.getRun(r.json.run_uid)!.trigger, 'manual');
});

// ── Round 2 ──

test('a manual re-run the next morning never displaces the scheduled run\'s marks: the change, the history and section H stay the session\'s', async () => {
  reset();
  await checklistFor(S);
  // Friday's run marks MSFT at 405 (+$50); Monday's 17:20 run at 410 (+$100, +$50 on the day).
  msftMark = { price: 405, at: iso('2026-11-20', '17:20') };
  await N.runPostClose('2026-11-20', { trigger: 'cron', latest: true, now: at('2026-11-20', '17:20') });
  msftMark = { price: 410, at: iso(S, '17:20') };
  await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const msftKey = listTrades({ ticker: 'MSFT' }).trades[0].key;
  const mondayOpen = { a_list_net: 0, others_net: 50, a_list_trades: 0, other_trades: 1, unknown: 0 };
  assert.deepEqual(autoOf(S)!.a_list.open, mondayOpen);

  // Tuesday 10:00: Runs → Run again on Monday's run. Monday is still the default session, so it marks, at 420.
  msftMark = { price: 420, at: iso(S2, '10:00') };
  assert.equal(N.postCloseDue(at(S2, '10:00'), new Set(), N.nightlyFloor()).latest, S);
  const again = N.startManualRun({ job: 'post-close', session: S }, at(S2, '10:00'));
  await N.nightlySettled();
  const own = stepOf<InboxStepSummary>(R.getRun(again.run_uid)!, 'inbox').summary.open_marks.find((n) => n.trade_key === msftKey)!;
  assert.deepEqual([own.unrealized, own.note], [200, 'marked 10:00 ET, after the session'], 'its own record, labelled');
  assert.deepEqual(autoOf(S)!.a_list.open, mondayOpen, "section H keeps Monday's close");
  assert.equal(R.sessionMarks(S)!.find((n) => n.trade_key === msftKey)!.unrealized, 100);

  // Tuesday's 17:20 run at 415: +$50 since Monday's close, not −$50 since Tuesday morning.
  msftMark = { price: 415, at: iso(S2, '17:20') };
  const tue = await N.runPostClose(S2, { trigger: 'cron', latest: true, now: at(S2, '17:20') });
  assert.equal(stepOf<InboxStepSummary>(tue, 'inbox').summary.open_marks.find((n) => n.trade_key === msftKey)!.change, 50);
  assert.deepEqual(R.marksFor(msftKey).marks.map((m) => [m.session, m.unrealized]), [['2026-11-20', 50], [S, 100], [S2, 150]]);
});

test('a session\'s open trades are its own: an evening futures entry is the next session\'s; an older session counts none opened since', async () => {
  reset();
  // A /MNQ entry at 18:30 ET on Monday: Tuesday's Globex session (D12). A same-evening catch-up at 19:00.
  txns = [...dayTxns(), sct(2004, '/MNQZ26', 'OPENING', 1, 21000, '2026-11-23T23:30:00+0000', 900004, 2)];
  const run = await N.runPostClose(S, { trigger: 'catch-up', latest: true, now: at(S, '19:00') });
  const inbox = stepOf<InboxStepSummary>(run, 'inbox').summary;
  assert.deepEqual([inbox.open, inbox.open_unrealized, inbox.open_marks.map((n) => n.ticker)], [1, 100, ['MSFT']]);
  assert.match(stepOf<SummaryStepSummary>(run, 'summary').summary.body, /^Open 1: \+\$100 unrealized \(MSFT[^,)]*\)\.$/m);

  // Tuesday's own run has it, with no change measured from before its session.
  const tue = await N.runPostClose(S2, { trigger: 'cron', latest: true, now: at(S2, '17:20') });
  const t2 = stepOf<InboxStepSummary>(tue, 'inbox').summary;
  assert.equal(t2.open, 2);
  const mnq = t2.open_marks.find((n) => n.ticker === '/MNQ')!;
  assert.deepEqual([mnq.opened_session, mnq.sessions_held, mnq.change], [S2, 1, null]);

  // A run for an earlier session never counts a trade opened after it.
  const old = await N.runPostClose('2026-11-19', { trigger: 'manual', latest: false, now: at(S2, '17:40') });
  assert.equal(stepOf<InboxStepSummary>(old, 'inbox').summary.open, 0);
  assert.equal(stepOf<InboxStepSummary>(old, 'inbox').summary.note, null, 'no open trade, so no "not marked" note');
  assert.equal(stepOf<PostCloseStepSummary>(old, 'post-close').summary.auto.trades.open_now, 0);
});

test("a past session's section H counts a trade opened by it and closed after it as open at its close, its part not known", async () => {
  reset();
  // SLV bought Friday 11-20, sold Monday 11-23 (TS-M); MSFT bought Friday and still open.
  orders = [...dayOrders(),
    tso('1201', TS_M, '2026-11-20T16:00:00Z', 'SLV', 'Open', 'Buy', 20, 35),
    tso('1202', TS_M, '2026-11-23T16:30:00Z', 'SLV', 'Close', 'Sell', 20, 36)];
  await checklistFor('2026-11-20', ['SLV']);
  const fri = await N.runPostClose('2026-11-20', { trigger: 'manual', latest: false, now: at(S, '17:40') });
  const auto = stepOf<PostCloseStepSummary>(fri, 'post-close').summary.auto;
  assert.deepEqual([auto.trades.opened, auto.trades.closed, auto.trades.open_now, auto.trades.closed_since], [2, 0, 2, 1]);
  assert.equal(auto.a_list.open, null, 'no marks for 11-20: the open part is not known, never a number');
  assert.deepEqual(auto.a_list.by_name.map((b) => [b.ticker, b.a_list, b.net, b.trades, b.open, b.open_trades]),
    [['SLV', true, 0, 0, null, 1], ['MSFT', false, 0, 0, null, 1]], "SLV's later +$20 is never 11-20's");

  // The session it closed in counts it as closed there, not open.
  const mon = await N.runPostClose(S, { trigger: 'manual', latest: true, now: at(S, '17:45') });
  const m = stepOf<PostCloseStepSummary>(mon, 'post-close').summary.auto;
  assert.deepEqual([m.trades.closed, m.trades.open_now, m.trades.closed_since], [4, 1, 0]);
});

test('a manual evening run names a trading day: a weekend, a holiday or a date before the fill store is a 400, never a list', async () => {
  reset();
  ready = S;
  for (const session of ['2026-11-21', '2026-11-22', '2026-11-26', '2025-12-31']) {
    assert.throws(() => N.startManualRun({ job: 'evening', session }, at(S, '21:00')), (err: unknown) => (err as { status?: number }).status === 400, session);
  }
  assert.deepEqual(R.listRuns({ job: 'evening' }), []);
  const fri = N.startManualRun({ job: 'evening', session: '2026-11-20' }, at(S, '21:00'));
  await N.nightlySettled();
  assert.equal(R.getRun(fri.run_uid)!.run_date, '2026-11-20');
});

test('the evening run waits while a scan or a JACK pipeline runs, so the Daily Five has begun building first', async () => {
  reset();
  await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  // After a restart's catch-up pipeline, readySession names today the moment tonight's scan finishes.
  ready = S;
  upstream = true;
  await N.runTick(at(S, '20:09'));
  assert.deepEqual(R.listRuns({ job: 'evening' }), [], 'the post-scan pipeline is still running');
  upstream = false;
  await N.runTick(at(S, '20:14'));
  const [ev] = R.listRuns({ job: 'evening' });
  assert.deepEqual([ev?.run_date, ev?.trigger], [S, 'catch-up']);
});

test('the stats step flags only setups in use: a retired setup in decay never reaches the alert', async () => {
  reset();
  const decayed = { status: 'decay', basis: 'r', count: 25, lifetime: 0.4, rolling20: -0.3, small_sample: true, reason: 'rolling-20 -0.30R is below 0', label: 'decay' };
  const fine = { ...decayed, status: 'ok', reason: null, label: 'ok' };
  const setup = (setup_id: number, name: string, active: 0 | 1, n: number, decay: object) =>
    ({ setup_id, name, active, timeframe: null, jack_screen: null, stats: { n }, open: 0, excluded: 0, decay, spark: [] });
  const overview = (setups: object[]) => (now: Date) => ({ as_of: now.toISOString(), label: 'x', note: null, setups } as unknown as StatsOverview);

  statsFake = overview([setup(pullbackId, 'Pullback', 1, 0, fine), setup(9999, 'Old breakout', 0, 25, decayed)]);
  const mon = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const st = stepOf<StatsStepSummary>(mon, 'stats').summary;
  assert.deepEqual([st.setups, st.with_observations, st.decay], [1, 0, []]);
  assert.doesNotMatch(stepOf<SummaryStepSummary>(mon, 'summary').summary.title, /decay/);

  // The same reading on a setup in use is flagged.
  statsFake = overview([setup(pullbackId, 'Pullback', 1, 25, decayed), setup(9999, 'Old breakout', 0, 25, decayed)]);
  const tue = await N.runPostClose(S2, { trigger: 'cron', latest: true, now: at(S2, '17:20') });
  const st2 = stepOf<StatsStepSummary>(tue, 'stats').summary;
  assert.deepEqual([st2.with_observations, st2.decay.map((d) => [d.name, d.new])], [1, [['Pullback', true]]]);
  assert.match(stepOf<SummaryStepSummary>(tue, 'summary').summary.title, / · "Pullback" decay$/);
});

test('the daily stop\'s alert measures the stop, never the giveback: a session without a day-peak row reads "not measured"', async () => {
  reset();
  setSetting('dailyLossCap', 15000);
  await checklistFor(S);
  // The stop fired (as on every session before peak tracking began), no discipline_day_peak row.
  const key = `daily-loss-cap:${S}`;
  getDb().prepare("INSERT INTO alerts (kind, dedupe_key, severity, title, created_at) VALUES ('daily-loss-cap', ?, 'critical', ?, ?)")
    .run(key, key, iso(S, '14:00').slice(0, 19).replace('T', ' '));
  const run = await N.runPostClose(S, { trigger: 'cron', latest: true, now: at(S, '17:20') });
  const auto = autoOf(S)!;
  assert.deepEqual([auto.max_loss.measured, auto.max_loss.followed], [true, true]);
  assert.deepEqual([auto.giveback.peak, auto.giveback.measured, auto.giveback.followed], [null, false, null]);
  assert.ok(auto.notes.includes('giveback not measured: no realized P&L readings for 2026-11-23'), auto.notes.join(' | '));
  assert.ok(!auto.notes.some((n) => n.startsWith('daily stop not measured')));
  assert.match(stepOf<SummaryStepSummary>(run, 'summary').summary.body,
    /Rules: daily stop hit 2:00\sPM, nothing opened after · giveback not measured \(no readings\) · 3 trades \(no limit\)\./);
});

// ── The alert's text ──

function inboxFix(o: Partial<InboxStepSummary> = {}): InboxStepSummary {
  return {
    session: S, trades: 0, opened: 0, closed: 0, need_review: 0, inbox_total: 0, net: 0, exercised_left_out: 0, r_sum: null, r_count: 0,
    open: 0, open_unrealized: null, open_marks: [], unpaired: 0, orphan_reviews: 0, note: null, ...o,
  };
}
const mark = (display: string, unrealized: number): MtmNote => ({
  trade_key: `E|${display}`, display, account_tag: 'TS-R', ticker: display.split(' ')[0], direction: 'long', timeframe: 'swing', opened_session: S,
  sessions_held: 1, open_qty: 1, avg_entry: 1, mark_price: 1, unrealized, r: null, marked_at: iso(S, '17:20'), change: null, note: null,
});
function autoFix(o: { max_loss?: Partial<PostCloseAuto['max_loss']>; giveback?: Partial<PostCloseAuto['giveback']>; max_trades?: Partial<PostCloseAuto['max_trades']>; a_list?: Partial<PostCloseAuto['a_list']> } = {}): PostCloseAuto {
  return {
    v: 1, session: S, as_of: iso(S, '17:20'),
    trades: { opened: 0, closed: 0, open_now: 0, net_closed: 0, exercised_left_out: 0 },
    a_list: {
      names: [], a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, share_pct: null, open: null, share_with_open_pct: null, by_name: [],
      note: 'no A-list names on the checklist', ...o.a_list,
    },
    max_loss: { cap: 15000, hit_at: null, day_pnl: 1200, day_pnl_at: iso(S, '15:59'), measured: true, entries_after: [], followed: true, ...o.max_loss },
    giveback: {
      pct: 30, min_peak: 2000, peak: 6780, peak_at: iso(S, '10:30'), last: 4000, given_back_pct: 41, armed: true,
      hit_at: '2026-11-23T16:07:50.000Z', measured: true, entries_after: [], followed: true, ...o.giveback,
    },
    max_trades: { max: null, count: 6, alert_at: null, trades: [], followed: null, ...o.max_trades },
    rules_followed: true, notes: [],
  };
}
const syncFix = (warnings: string[] = []): SyncStepSummary => ({
  closed_trades: 100, fills_before: 10, fills_after: 12, session_fills: { tradestation: 10, schwab: 2 }, last_fill_at: { tradestation: null, schwab: null },
  ts_authed: true, schwab_authed: warnings.length === 0, reused: false, warnings,
});
const noStats: StatsStepSummary = { setups: 0, with_observations: 0, decay: [], note: 'no setups yet' };

test('nightlySummaryText: the Monday example, word for word', () => {
  const t = SUM.nightlySummaryText({
    session: S, caughtUp: false, sync: syncFix(), syncError: null,
    inbox: inboxFix({
      trades: 8, opened: 6, closed: 7, need_review: 7, inbox_total: 7, net: 4601.25, r_sum: 0.73, r_count: 1, open: 2, open_unrealized: -664,
      open_marks: [mark('COST 261218P1000', -700), mark('MP 280121C50', 36)],
    }),
    inboxError: null, stats: noStats, postClose: autoFix(),
  });
  assert.equal(t.title, 'Playbook Mon 11-23: 8 trades · 7 need review · net +$4,601 (+0.7R on 1/7)');
  assert.equal(t.body, [
    'Closed 7: net +$4,601; R on 1 of 7 (+0.7R). Opened 6.',
    'Open 2: -$664 unrealized (COST 261218P1000, MP 280121C50).',
    'Rules: daily stop not hit · giveback hit 11:07 AM, nothing opened after · 6 trades (no limit).',
    'A-list: none on the checklist.',
    'Setups: none yet.',
    'Inbox: 7 to review (Playbook → Inbox).',
  ].join('\n'));
});

test('nightlySummaryText: a no-trade day', () => {
  const t = SUM.nightlySummaryText({
    session: S2, caughtUp: false, sync: syncFix(), syncError: null, inbox: inboxFix({ session: S2 }), inboxError: null, stats: noStats,
    postClose: autoFix({ giveback: { hit_at: null, armed: false, peak: null, given_back_pct: null }, max_trades: { count: 0 }, a_list: { note: `no daily checklist for ${S2}` } }),
  });
  assert.equal(t.title, 'Playbook Tue 11-24: no trades · 0 need review · net +$0');
  assert.equal(t.body, [
    'Closed 0: net +$0; R on 0 of 0. Opened 0.',
    'Rules: daily stop not hit · giveback not armed · 0 trades (no limit).',
    'A-list: no daily checklist.',
    'Setups: none yet.',
    'Inbox: 0 to review (Playbook → Inbox).',
  ].join('\n'));
});

test('nightlySummaryText: caught up, with a small-sample $-basis decay flag; then with the stats step failed', () => {
  const base: SummaryInput = {
    session: S, caughtUp: true, sync: syncFix(), syncError: null,
    inbox: inboxFix({ trades: 2, opened: 1, closed: 2, need_review: 1, inbox_total: 3, net: -45.6, exercised_left_out: 1 }),
    inboxError: null,
    stats: { setups: 2, with_observations: 2, decay: [{ setup_id: 1, name: 'Pullback', reason: 'rolling-20 -$45 is below 0', small_sample: true, basis: 'usd', new: true }], note: null },
    postClose: autoFix({
      max_loss: { hit_at: '2026-11-23T18:30:00.000Z', entries_after: [{ accountTag: 'TS-R', symbol: 'NVDA', side: 'buy', time: '2026-11-23T19:00:00.000Z' }], followed: false },
      giveback: { hit_at: null, given_back_pct: 12.4 },
      max_trades: { max: 1, count: 2, followed: false },
      a_list: {
        names: ['NVDA'], note: null, a_list_net: -100, others_net: 54.4, a_list_trades: 1, other_trades: 1,
        open: { a_list_net: 20, others_net: 0, a_list_trades: 1, other_trades: 0, unknown: 1 },
      },
    }),
  };
  let t = SUM.nightlySummaryText(base);
  assert.equal(t.title, '(caught up) Playbook Mon 11-23: 2 trades · 1 needs review · net -$46 · "Pullback" decay');
  assert.equal(t.body, [
    'Closed 2: net -$46 (1 exercised left out); R on 0 of 2. Opened 1.',
    'Rules: daily stop hit 1:30 PM, 1 entry after it · giveback held (12% of 30%) · 2 of 1 trades (over).',
    'A-list -$100 (1) · others +$54 (1) · open today: A-list +$20 (1) · others +$0 (0) (1 not known).',
    'Decay: "Pullback" rolling-20 -$45 is below 0 (small sample) ($ basis) (new); context, not a test.',
    'Inbox: 3 to review (Playbook → Inbox).',
  ].join('\n'));
  t = SUM.nightlySummaryText({ ...base, stats: null });
  assert.equal(t.title, '(caught up) Playbook Mon 11-23: 2 trades · 1 needs review · net -$46');
  assert.ok(t.body.includes('\nSetups: stats failed.\n'), t.body);
});

test('nightlySummaryText: the A-list share is rounded once from the dollars (14.496% reads 14%, as section H); an open part with nothing known has no amounts', () => {
  const input = (a: Partial<PostCloseAuto['a_list']>): SummaryInput => ({
    session: S, caughtUp: false, sync: syncFix(), syncError: null,
    inbox: inboxFix({ trades: 7, closed: 7, need_review: 7, inbox_total: 7, net: 4601.25 }), inboxError: null, stats: noStats,
    postClose: autoFix({ a_list: { names: ['NVDA'], note: null, a_list_net: 667.01, others_net: 3934.24, a_list_trades: 1, other_trades: 6, share_pct: 14.5, ...a } }),
  });
  const aLine = (t: { body: string }) => t.body.split('\n').find((l) => l.startsWith('A-list'));
  assert.equal(aLine(SUM.nightlySummaryText(input({}))), 'A-list +$667 (1) · others +$3,934 (6) · 14% from the A-list.');
  assert.equal(aLine(SUM.nightlySummaryText(input({ open: { a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, unknown: 2 } }))),
    'A-list +$667 (1) · others +$3,934 (6) · 14% from the A-list · open today: 2 not known.');
  assert.equal(aLine(SUM.nightlySummaryText(input({ open: { a_list_net: 0, others_net: 120, a_list_trades: 0, other_trades: 1, unknown: 1 } }))),
    'A-list +$667 (1) · others +$3,934 (6) · 14% from the A-list · open today: A-list +$0 (0) · others +$120 (1) (1 not known).');
  // The null rule: no share when the server gives none (the A-list lost).
  assert.equal(aLine(SUM.nightlySummaryText(input({ a_list_net: -100, share_pct: null }))), 'A-list -$100 (1) · others +$3,934 (6).');
});

test('nightlySummaryText: a Schwab warning makes the fills incomplete; a failed inbox and post-close say so', () => {
  const w = 'Schwab not connected: fills since its newest stored one (Fri 11-20 3:58 PM ET) may be missing';
  let t = SUM.nightlySummaryText({
    session: S, caughtUp: false, sync: syncFix([w]), syncError: null, inbox: inboxFix({ trades: 1, opened: 1, closed: 1, need_review: 1, inbox_total: 1, net: 500, r_sum: 1.04, r_count: 1 }),
    inboxError: null, stats: noStats, postClose: autoFix(),
  });
  assert.equal(t.title, '(fills incomplete) Playbook Mon 11-23: 1 trade · 1 needs review · net +$500 (+1.0R on 1/1)');
  assert.equal(t.body.split('\n')[0], `Fills: ${w}.`);
  t = SUM.nightlySummaryText({
    session: S, caughtUp: false, sync: null, syncError: 'broker outage', inbox: null, inboxError: 'database is locked', stats: noStats,
    postClose: null, postCloseError: 'no such table',
  });
  assert.equal(t.title, '(fills incomplete) Playbook Mon 11-23: trades unavailable (inbox step failed)');
  assert.equal(t.body, [
    'Fills: sync failed (broker outage); counted from the fills stored before it.',
    'Inbox: failed (database is locked).',
    'Post-close: failed (no such table).',
    'Setups: none yet.',
  ].join('\n'));
});

test('nightlySummaryText: the body stays within 900 characters, the decay lines cut first', () => {
  const decay = Array.from({ length: 3 }, (_, i) => ({ setup_id: i + 1, name: `Setup ${'x'.repeat(150)} ${i}`, reason: 'rolling-20 -0.31R is below 0', small_sample: false, basis: 'r' as const, new: false }));
  const t = SUM.nightlySummaryText({
    session: S, caughtUp: false, sync: syncFix(['TradeStation not connected: its fills may be missing'.repeat(4)]), syncError: null,
    inbox: inboxFix({ trades: 1, closed: 1, inbox_total: 1 }), inboxError: null, stats: { setups: 3, with_observations: 3, decay, note: null }, postClose: autoFix(),
  });
  assert.ok(t.body.length <= 900, String(t.body.length));
  assert.ok(t.body.endsWith('Inbox: 1 to review (Playbook → Inbox).'), 'the inbox line kept');
  assert.ok(t.body.split('\n').filter((l) => l.startsWith('Decay:')).length < 3);
});
