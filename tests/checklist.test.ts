import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-checklist-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type {
  AutoReading, AutoValue, ChecklistReaders, SessionView, SipAuto, SipSuggestion, TemplateItemInput, TemplateView,
} from '../src/checklist/types';
import type { ClaudeJsonOptions, ClaudeJsonResult } from '../src/ideas/anthropic';
import type { AiBiasReply } from '../src/checklist/ai-bias';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let setSetting: typeof import('../src/db/settings').setSetting;
let etWallToUtcMs: typeof import('../src/util/et-wall').etWallToUtcMs;
let S: typeof import('../src/checklist/sessions');
let T: typeof import('../src/checklist/templates');
let J: typeof import('../src/checklist/index');
let AI: typeof import('../src/checklist/ai-bias');
let SRC: typeof import('../src/checklist/sources');
let CT: typeof import('../src/checklist/types');
let server: http.Server;
let base = '';

// ── Fake readers: fixed readings (one an AutoError), a fixed suggestion list, fixed SIP auto columns ──

const calls = { sources: 0, suggest: 0, sipAuto: [] as { ticker: string; levels: boolean }[][], pending: [] as (Partial<Record<string, number>> | undefined)[] };
let stamp = 'v1';
const fakeSources: ChecklistReaders['sources'] = async (keys, ctx) => {
  calls.sources++;
  return new Map(keys.map((k): [string, AutoReading] => [k, k === 'credit'
    ? { asOf: ctx.now.toISOString(), error: 'FRED unavailable' }
    : { asOf: ctx.now.toISOString(), basis: 'settled 2026-11-20 close', lines: [{ label: k.toUpperCase(), value: stamp }], data: { k }, notes: ['a note'], stale: false }]));
};
const BASE_SUGGESTIONS: SipSuggestion[] = [
  { ticker: 'NVDA', source: 'daily_five', reason: 'Daily Five #1: 10 EMA tag', direction: 'long', catalyst: 'Daily Five #1: 10 EMA Tag (Daily)', catalyst_kind: 'technical', entry_plan: 'Buy stop 190.50', stop: 182.25, targets: [205] },
  { ticker: 'PGNY', source: 'earnings', reason: 'Earnings: 11-23 after the close', direction: null, catalyst: 'Earnings: today after the close', catalyst_kind: 'earnings', entry_plan: null, stop: null, targets: [] },
  { ticker: 'XYZ', source: 'gap', reason: 'Gap +4.2% pre-market', direction: 'long', catalyst: 'Gap +4.2% pre-market', catalyst_kind: 'volume', entry_plan: null, stop: null, targets: [] },
];
let suggestions: SipSuggestion[] = [...BASE_SUGGESTIONS];
// Ignores `existing` on purpose: the session must drop tickers it already has, dismissed ones included.
// Ignores the caps too (it returns its whole list): the session holds the 25 in all over its untriaged rows itself.
const fakeSuggest: ChecklistReaders['suggest'] = async (ctx, _existing, pending) => {
  calls.suggest++;
  calls.pending.push(pending ? { ...pending } : undefined);
  return ctx.kind === 'weekly' ? [] : suggestions.map((s) => ({ ...s }));
};
/** Tickers whose auto read comes back empty (quotes unavailable): no last, gap, RVOL or levels. */
const blankAutos = new Set<string>();
const fakeSipAuto: ChecklistReaders['sipAuto'] = async (rows, ctx) => {
  calls.sipAuto.push(rows);
  return new Map(rows.map((r): [string, SipAuto] => [r.ticker, blankAutos.has(r.ticker) ? {
    last: null, gap_pct: null, rvol: null, note: 'no quote · RVOL: not enough history', levels: null, at: ctx.now.toISOString(),
  } : {
    last: 101, gap_pct: 1.5, rvol: 2.1, note: 'gap: pre-market last 08:12 ET vs the 11-20 close · RVOL: prior session',
    levels: r.levels ? { pdh: 105, pdl: 95, pdc: 100, pmh: 103, pml: 99, basis: 'prior session', asOf: ctx.now.toISOString(), notes: [] } : null,
    at: ctx.now.toISOString(),
  }]));
};
const FAKES: ChecklistReaders = { sources: fakeSources, suggest: fakeSuggest, sipAuto: fakeSipAuto };

/** The Claude call must never run for real here. */
let aiCalls = 0;
const noCall = async (): Promise<never> => { aiCalls++; throw new Error('the real Claude call must never run in tests'); };

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  S = await import('../src/checklist/sessions');
  S.setChecklistReaders(FAKES);
  AI = await import('../src/checklist/ai-bias');
  AI.setAiBiasDepsForTests({ call: noCall, hasKey: () => false });
  T = await import('../src/checklist/templates');
  J = await import('../src/checklist/index');
  SRC = await import('../src/checklist/sources');
  CT = await import('../src/checklist/types');
  ({ setSetting } = await import('../src/db/settings'));
  ({ etWallToUtcMs } = await import('../src/util/et-wall'));
  const { actionableRouter } = await import('../src/server/actionable');
  const { checklistRouter } = await import('../src/server/checklist');
  const app = express();
  app.use(express.json({ limit: '25mb' }));
  app.use('/', actionableRouter);
  app.use('/', checklistRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await S?.checklistSettled();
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

/** An instant from ET wall time. */
const et = (ymd: string, hhmm: string): Date => new Date(etWallToUtcMs(ymd, hhmm));
/** Set the checklist's clock to an ET wall time; returns it. */
function at(ymd: string, hhmm: string): Date {
  const d = et(ymd, hhmm);
  S.setChecklistClock(() => d);
  return d;
}
const row = <R>(sql: string, ...p: unknown[]) => getDb().prepare(sql).get(...p) as R;
const rows = <R>(sql: string, ...p: unknown[]) => getDb().prepare(sql).all(...p) as R[];
const count = (sql: string, ...p: unknown[]) => (getDb().prepare(sql).get(...p) as { n: number }).n;
const sessionOf = (kind: string, date: string) => row<{ id: number; created_by: string; refreshed_at: string | null; locked_at: string | null; ai_at: string | null }>(
  'SELECT * FROM checklist_sessions WHERE kind = ? AND session_date = ?', kind, date);
const itemOf = (v: SessionView, key: string) => v.sections.flatMap((s) => s.items).find((i) => i.item_key === key);
const sipOf = (v: SessionView, ticker: string) => v.sip.find((r) => r.ticker === ticker);
const lastRun = () => S.recentRuns()[0];
const autoValue = (r: AutoReading | null | undefined) => r as AutoValue;

// ── Seeding ──

test('seed: a fresh database that never ran the checklist holds no checklist rows', () => {
  for (const t of ['checklist_templates', 'checklist_items', 'checklist_sessions', 'checklist_responses', 'stocks_in_play']) {
    assert.equal(count(`SELECT COUNT(*) AS n FROM ${t}`), 0, t);
  }
});

test('seed: twice gives the same items at version 1; every source key is a SOURCE_INFO key of its kind; the regime item has REGIMES', () => {
  T.ensureChecklistSeeded();
  const first = rows<Record<string, unknown>>('SELECT * FROM checklist_items ORDER BY id');
  // A new connection runs the seed again: it never re-seeds a kind that exists.
  closeDb();
  T.ensureChecklistSeeded(getDb());
  T.ensureChecklistSeeded();
  assert.deepEqual(rows('SELECT * FROM checklist_items ORDER BY id'), first);
  for (const kind of ['daily', 'weekly'] as const) {
    const t = T.getTemplate(kind);
    assert.equal(t.version, 1);
    assert.equal(t.items.length, 21, kind);
    assert.equal(t.items.filter((i) => i.source_key).length, 17, kind);
    assert.deepEqual(t.items.filter((i) => !i.source_key).map((i) => i.item_key).sort(), ['drivers', 'regime', 'street_worries', 'trades_to_avoid']);
    for (const i of t.items) {
      assert.equal(i.origin, 'seed');
      assert.equal(i.item_type === 'manual', i.source_key == null, i.item_key);
      if (i.item_type === 'auto') assert.equal(i.input_kind, 'none', i.item_key);
      if (!i.source_key) continue;
      assert.ok(SRC.SOURCE_KEYS.includes(i.source_key), `${kind} ${i.item_key}: ${i.source_key}`);
      assert.ok(SRC.SOURCE_INFO.find((s) => s.key === i.source_key)!.kinds.includes(kind), `${kind} ${i.item_key}: ${i.source_key} reads for ${kind}`);
    }
    const regime = t.items.find((i) => i.item_key === CT.REGIME_ITEM_KEY)!;
    assert.deepEqual([regime.section, regime.input_kind, regime.options], ['A', 'choice', [...CT.REGIMES]]);
    // sort_order 10, 20, … within each section
    for (const sec of CT.SECTIONS) {
      assert.deepEqual(t.items.filter((i) => i.section === sec).map((i) => i.sort_order), t.items.filter((i) => i.section === sec).map((_i, n) => (n + 1) * 10));
    }
    assert.ok(t.sources.every((s) => s.kinds.includes(kind)));
  }
  assert.equal(T.getTemplate('daily').items.find((i) => i.item_key === 'econ')!.source_key, 'econ_today');
  assert.equal(T.getTemplate('weekly').items.find((i) => i.item_key === 'econ')!.source_key, 'econ_week');
  assert.equal(T.getTemplate('weekly').items.find((i) => i.item_key === 'es_nq_overnight')!.label, 'ES / NQ since the last settle');
  assert.equal(T.getTemplate('weekly').items.find((i) => i.item_key === 'cross_asset')!.label, '10Y, dollar, crude, gold, BTC since the last close');
  assert.equal(T.getTemplate('daily').items.find((i) => i.item_key === 'cross_asset')!.label, '10Y, dollar, crude, gold, BTC overnight');
});

test("seed: a weekly seeded with the daily's cross-asset label is corrected once, untouched only, its updated_at kept", () => {
  T.ensureChecklistSeeded();
  const OLD = '10Y, dollar, crude, gold, BTC overnight';
  const NEW = '10Y, dollar, crude, gold, BTC since the last close';
  const item = (kind: string) => row<{ label: string; origin: string; created_at: string; updated_at: string }>(
    `SELECT label, origin, created_at, updated_at FROM checklist_items WHERE template_kind = ? AND item_key = 'cross_asset'`, kind);
  const reconnect = () => { closeDb(); T.ensureChecklistSeeded(getDb()); };
  // A database seeded before the fix (the owner's, 2026-11-23 08:48).
  getDb().prepare(`UPDATE checklist_items SET label = ? WHERE template_kind = 'weekly' AND item_key = 'cross_asset'`).run(OLD);
  const before = item('weekly');
  const daily = item('daily');
  reconnect();
  // updated_at = created_at stays: the hand-off check (src/transfer/containment.ts) reads a newer updated_at with
  // another label as an edit made here, and this is none.
  assert.deepEqual(item('weekly'), { ...before, label: NEW });
  assert.equal(item('weekly').updated_at, item('weekly').created_at);
  assert.deepEqual(item('daily'), daily, "the daily's label is right as it is");
  reconnect();
  assert.deepEqual(item('weekly'), { ...before, label: NEW }, 'idempotent');
  // An item the owner saved keeps whatever it says, the old text included.
  getDb().prepare(`UPDATE checklist_items SET label = ?, updated_at = ? WHERE template_kind = 'weekly' AND item_key = 'cross_asset'`).run(OLD, '2026-11-23T15:00:00.000Z');
  reconnect();
  assert.equal(item('weekly').label, OLD);
  // As seeded again, for the tests after this one.
  getDb().prepare(`UPDATE checklist_items SET label = ?, updated_at = created_at WHERE template_kind = 'weekly' AND item_key = 'cross_asset'`).run(NEW);
  assert.deepEqual(item('weekly'), { ...before, label: NEW });
});

// ── Time logic (pure) ──

test('weekOf: the week a weekly is dated, across the Sunday 18:00 switch and the DST start', () => {
  const cases: [string, string, { monday: string; due: boolean }][] = [
    ['2026-11-22', '17:59', { monday: '2026-11-16', due: false }],
    ['2026-11-22', '18:00', { monday: '2026-11-23', due: true }],
    ['2026-11-25', '12:00', { monday: '2026-11-23', due: true }],
    ['2026-11-28', '12:00', { monday: '2026-11-23', due: false }],
    ['2027-03-14', '18:00', { monday: '2027-03-15', due: true }],
    ['2026-11-23', '00:01', { monday: '2026-11-23', due: true }],
  ];
  for (const [ymd, hhmm, want] of cases) assert.deepEqual(S.weekOf(et(ymd, hhmm)), want, `${ymd} ${hhmm}`);
});

test('dueSessions: daily on trading days 07:30–20:00 only, never on an NYSE holiday; the weekly from Sunday 18:00', () => {
  const cases: [string, string, string[]][] = [
    ['2026-11-23', '07:29', ['weekly 2026-11-23']],
    ['2026-11-23', '07:30', ['daily 2026-11-23', 'weekly 2026-11-23']],
    ['2026-11-23', '20:00', ['weekly 2026-11-23']],
    ['2026-11-26', '08:00', ['weekly 2026-11-23']], // Thanksgiving
    ['2026-11-22', '17:59', []],
    ['2026-11-22', '18:00', ['weekly 2026-11-23']],
    ['2026-11-25', '12:00', ['daily 2026-11-25', 'weekly 2026-11-23']],
    ['2026-11-28', '12:00', []],
    ['2027-01-17', '18:00', ['weekly 2027-01-18']],
    ['2027-01-18', '08:00', ['weekly 2027-01-18']], // MLK Day
    ['2027-03-14', '18:00', ['weekly 2027-03-15']],
  ];
  for (const [ymd, hhmm, want] of cases) {
    assert.deepEqual(S.dueSessions(et(ymd, hhmm), () => false).map((d) => `${d.kind} ${d.date}`), want, `${ymd} ${hhmm}`);
  }
  assert.deepEqual(S.dueSessions(et('2026-11-25', '12:00'), () => true), []);
});

test('tickPlan: creates first, the 09:25 make-up refresh, then the lock prompt; the cron owns 07:30–07:35', () => {
  const daily = (refreshed: string | null, locked: string | null = null, reading = false) => ({ refreshed_at: refreshed, locked_at: locked, reading });
  /** A weekly read Sunday 18:20. */
  const READ = daily('2026-11-22T23:20:00.000Z');
  const fmt = (a: import('../src/checklist/index').TickAction) => a.action === 'lock-prompt' ? `${a.action} ${a.date}` : `${a.action} ${a.kind} ${a.date}`;
  const cases: [string, string, import('../src/checklist/index').TickState, string[]][] = [
    ['2026-11-23', '07:00', { daily: null, weekly: READ }, []],
    ['2026-11-23', '07:32', { daily: null, weekly: READ }, []],
    ['2026-11-23', '07:36', { daily: null, weekly: READ }, ['create daily 2026-11-23']],
    ['2026-11-23', '09:40', { daily: daily('2026-11-23T12:31:00.000Z'), weekly: READ }, ['refresh daily 2026-11-23', 'lock-prompt 2026-11-23']],
    ['2026-11-23', '09:40', { daily: daily('2026-11-23T14:26:00.000Z'), weekly: READ }, ['lock-prompt 2026-11-23']],
    ['2026-11-23', '09:50', { daily: daily('2026-11-23T12:31:00.000Z'), weekly: READ }, ['lock-prompt 2026-11-23']],
    ['2026-11-23', '09:40', { daily: null, weekly: READ }, ['create daily 2026-11-23']],
    ['2026-11-23', '10:00', { daily: daily('2026-11-23T14:26:00.000Z', '2026-11-23T14:40:00.000Z'), weekly: READ }, []],
    ['2026-11-23', '16:05', { daily: daily('2026-11-23T14:26:00.000Z'), weekly: READ }, []],
    ['2026-11-26', '09:40', { daily: null, weekly: null }, ['create weekly 2026-11-23']],
    ['2026-11-22', '18:10', { daily: null, weekly: null }, ['create weekly 2026-11-23']],
    ['2026-11-23', '09:30', { daily: daily(null), weekly: null }, ['create weekly 2026-11-23', 'refresh daily 2026-11-23', 'lock-prompt 2026-11-23']],
    // A first read lost to a restart (created, never read, no read running): the tick reads it, never while a read runs.
    ['2026-11-23', '01:40', { daily: null, weekly: daily(null) }, ['refresh weekly 2026-11-23']],
    ['2026-11-23', '01:40', { daily: null, weekly: daily(null, null, true) }, []],
    ['2026-11-23', '07:31', { daily: daily(null), weekly: READ }, ['refresh daily 2026-11-23']],
    ['2026-11-23', '07:31', { daily: daily(null, null, true), weekly: READ }, []],
    ['2026-11-23', '12:00', { daily: daily(null), weekly: daily(null) }, ['refresh daily 2026-11-23', 'refresh weekly 2026-11-23', 'lock-prompt 2026-11-23']],
    ['2026-11-23', '12:00', { daily: daily(null, '2026-11-23T14:31:00.000Z'), weekly: daily(null, '2026-11-23T06:45:00.000Z') }, []],
    ['2026-11-23', '20:05', { daily: daily(null), weekly: READ }, []],
    ['2026-11-28', '12:00', { daily: null, weekly: daily(null) }, ['refresh weekly 2026-11-23']],
    // A read running at 09:40 is joined, not doubled.
    ['2026-11-23', '09:40', { daily: daily('2026-11-23T12:31:00.000Z', null, true), weekly: READ }, ['lock-prompt 2026-11-23']],
  ];
  for (const [ymd, hhmm, state, want] of cases) assert.deepEqual(J.tickPlan(et(ymd, hhmm), state).map(fmt), want, `${ymd} ${hhmm}`);
});

// ── Job bodies ──

test('jobs: 07:30 creates the daily on trading days only, and a second run re-reads it', async () => {
  await J.cronDailyCreate(at('2026-11-26', '07:30'));
  assert.equal(count('SELECT COUNT(*) AS n FROM checklist_sessions'), 0);

  const before = calls.sources;
  await J.cronDailyCreate(at('2026-11-23', '07:30'));
  const s = sessionOf('daily', '2026-11-23');
  assert.equal(s.created_by, 'cron');
  assert.equal(s.refreshed_at, et('2026-11-23', '07:30').toISOString());
  assert.equal(calls.sources, before + 1);
  assert.equal(count('SELECT COUNT(*) AS n FROM checklist_responses WHERE session_id = ?', s.id), 21);
  // A source returning an AutoError stores it; the rest populate; the four manual rows have no reading.
  const v = S.getSessionView(s.id)!;
  assert.equal(v.progress.total, 21);
  const items = v.sections.flatMap((x) => x.items);
  assert.ok(CT.isAutoError(itemOf(v, 'credit')!.auto));
  assert.equal((itemOf(v, 'credit')!.auto as { error: string }).error, 'FRED unavailable');
  assert.deepEqual(items.filter((i) => i.auto == null).map((i) => i.item_key).sort(), ['drivers', 'regime', 'street_worries', 'trades_to_avoid']);
  assert.equal(items.filter((i) => i.auto && !CT.isAutoError(i.auto)).length, 16);
  assert.equal(autoValue(itemOf(v, 'vol')!.auto).basis, 'settled 2026-11-20 close');
  assert.deepEqual(v.sip.map((r) => [r.ticker, r.status]), [['NVDA', 'suggested'], ['PGNY', 'suggested'], ['XYZ', 'suggested']]);
  assert.match(lastRun().errors.join(' | '), /credit: FRED unavailable/);

  await J.cronDailyCreate(at('2026-11-23', '07:31'));
  assert.equal(count("SELECT COUNT(*) AS n FROM checklist_sessions WHERE kind = 'daily'"), 1);
  assert.equal(sessionOf('daily', '2026-11-23').refreshed_at, et('2026-11-23', '07:31').toISOString());
  assert.equal(calls.sources, before + 2);
  assert.equal(count('SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ?', s.id), 3);
});

test('jobs: 09:25 creates a missed daily as catch-up with one read and no AI while checklistAutoAiBias is off', async () => {
  const before = calls.sources;
  aiCalls = 0;
  AI.setAiBiasDepsForTests({ call: noCall, hasKey: () => true });
  await J.cronRefresh0925(at('2026-11-24', '09:25'));
  AI.setAiBiasDepsForTests({ hasKey: () => false });
  const s = sessionOf('daily', '2026-11-24');
  assert.equal(s.created_by, 'catch-up');
  assert.equal(calls.sources, before + 1);
  assert.equal(aiCalls, 0);
  assert.equal(s.ai_at, null);
});

test('jobs: Sunday 18:00 creates the coming week\'s weekly; 18:20 re-reads it, and leaves a locked one alone', async () => {
  const suggestCalls = calls.suggest;
  await J.cronWeeklyCreate(at('2026-11-22', '17:59'));
  assert.equal(sessionOf('weekly', '2026-11-23'), undefined);
  await J.cronWeeklyCreate(at('2026-11-22', '18:00'));
  const w = sessionOf('weekly', '2026-11-23');
  assert.equal(w.created_by, 'cron');
  assert.equal(calls.suggest, suggestCalls, 'a weekly has no Stocks in Play');
  assert.equal(count('SELECT COUNT(*) AS n FROM checklist_responses WHERE session_id = ?', w.id), 21);
  await J.cronWeeklyRefresh(at('2026-11-22', '18:20'));
  assert.equal(sessionOf('weekly', '2026-11-23').refreshed_at, et('2026-11-22', '18:20').toISOString());
  at('2026-11-22', '18:25');
  S.lockSession(w.id);
  await J.cronWeeklyRefresh(at('2026-11-22', '18:30'));
  assert.equal(sessionOf('weekly', '2026-11-23').refreshed_at, et('2026-11-22', '18:20').toISOString());
  assert.deepEqual(S.getSessionView(w.id)!.sip, []);
});

test('lock prompt: in-app once a day while today\'s daily is unlocked', () => {
  const first = J.lockPrompt(at('2026-11-23', '09:30'));
  assert.ok(first);
  assert.equal(first.kind, 'checklist');
  assert.equal(first.severity, 'info');
  assert.match(first.body ?? '', /Bias not set, 0 on the A-list/);
  assert.equal(J.lockPrompt(at('2026-11-23', '09:35')), null);
  assert.deepEqual(rows("SELECT kind, dedupe_key FROM alerts WHERE dedupe_key LIKE 'checklist-lock:%'"), [{ kind: 'checklist', dedupe_key: 'checklist-lock:2026-11-23' }]);
  // No daily (a holiday): nothing.
  assert.equal(J.lockPrompt(at('2026-11-26', '09:30')), null);
});

// ── Creation ──

test('create: concurrent calls share one row and one read; a later catch-up finds it; holidays and non-Monday weeklies are refused', async () => {
  const before = calls.sources;
  const now = at('2026-11-25', '08:00');
  const [a, b] = await Promise.all([
    S.createSession('daily', '2026-11-25', { createdBy: 'catch-up', now, wait: true }),
    S.createSession('daily', '2026-11-25', { createdBy: 'catch-up', now, wait: true }),
  ]);
  assert.equal(a.view.id, b.view.id);
  assert.equal(count("SELECT COUNT(*) AS n FROM checklist_sessions WHERE session_date = '2026-11-25'"), 1);
  assert.equal(calls.sources, before + 1);

  const again = await S.createSession('daily', '2026-11-23', { createdBy: 'catch-up', now: at('2026-11-23', '07:40'), wait: true });
  assert.equal(again.created, false);
  assert.equal(again.view.created_by, 'cron');
  assert.equal(calls.sources, before + 1, 'no read for a session that existed');

  at('2026-11-26', '08:00');
  const holiday = await req('POST', '/api/checklist/sessions', { kind: 'daily', session_date: '2026-11-26' });
  assert.equal(holiday.status, 400);
  assert.match(holiday.json.error, /not a trading day/);
  await assert.rejects(S.createSession('daily', '2026-11-26', { createdBy: 'manual' }), (e: { status?: number }) => e.status === 400);
  await assert.rejects(S.createSession('weekly', '2026-11-24', { createdBy: 'manual' }), (e: { status?: number }) => e.status === 400);
  // The route: today's daily only, and the weekly only once it opens.
  at('2026-11-25', '08:00');
  assert.equal((await req('POST', '/api/checklist/sessions', { kind: 'daily', session_date: '2026-11-24' })).status, 400);
  assert.equal((await req('POST', '/api/checklist/sessions', { kind: 'weekly', session_date: '2026-11-30' })).status, 400);
  const existing = await req('POST', '/api/checklist/sessions', { kind: 'daily', session_date: '2026-11-25' });
  assert.equal(existing.status, 200);
  assert.equal(existing.json.id, a.view.id);
});

test('create: a reader that throws stores "readings failed" on every key, and the session still exists', async () => {
  S.setChecklistReaders({ sources: async () => { throw new Error('boom'); } });
  try {
    const { view } = await S.createSession('daily', '2026-11-27', { createdBy: 'manual', now: at('2026-11-27', '08:00'), wait: true });
    const sourced = view.sections.flatMap((s) => s.items).filter((i) => i.source_key);
    assert.equal(sourced.length, 17);
    for (const i of sourced) assert.deepEqual(i.auto, { asOf: et('2026-11-27', '08:00').toISOString(), error: 'readings failed: boom' }, i.item_key);
    assert.ok(view.refreshed_at);
    assert.deepEqual(lastRun().errors, ['readings failed: boom']);
  } finally {
    S.setChecklistReaders(FAKES);
  }
});

test('caps: a hanging suggest or sipAuto costs only its part of the read', async () => {
  S.setReadCapsForTests({ suggestMs: 50, sipAutoMs: 50 });
  try {
    S.setChecklistReaders({ suggest: () => new Promise<never>(() => {}) });
    const a = (await S.createSession('daily', '2026-11-30', { createdBy: 'manual', now: at('2026-11-30', '08:00'), wait: true })).view;
    assert.ok(a.refreshed_at);
    assert.equal(a.sip.length, 0);
    assert.equal(a.sections.flatMap((s) => s.items).filter((i) => i.auto && !CT.isAutoError(i.auto)).length, 16);
    assert.ok(lastRun().errors.includes('suggest timed out after 0.05 s'), lastRun().errors.join(' | '));

    S.setChecklistReaders({ suggest: fakeSuggest, sipAuto: () => new Promise<never>(() => {}) });
    const b = (await S.createSession('daily', '2026-12-01', { createdBy: 'manual', now: at('2026-12-01', '08:00'), wait: true })).view;
    assert.ok(b.refreshed_at);
    assert.deepEqual(b.sip.map((r) => [r.ticker, r.status, r.gap_pct]), [['NVDA', 'suggested', null], ['PGNY', 'suggested', null], ['XYZ', 'suggested', null]]);
    assert.equal(b.sections.flatMap((s) => s.items).filter((i) => i.auto && !CT.isAutoError(i.auto)).length, 16);
    assert.ok(lastRun().errors.includes('sipAuto timed out after 0.05 s'), lastRun().errors.join(' | '));
  } finally {
    S.setReadCapsForTests(null);
    S.setChecklistReaders(FAKES);
  }
});

test('a session locked while its read runs keeps the readings it had at the lock', async () => {
  const s = sessionOf('daily', '2026-11-23');
  at('2026-11-23', '09:35');
  const autos = () => rows('SELECT item_key, auto_value_json, auto_at FROM checklist_responses WHERE session_id = ? ORDER BY item_key', s.id);
  const before = autos();
  const sipBefore = count('SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ?', s.id);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  S.setChecklistReaders({ sources: async (keys, ctx) => { await gate; stamp = 'v2'; try { return await fakeSources(keys, ctx); } finally { stamp = 'v1'; } } });
  suggestions = [...BASE_SUGGESTIONS, { ...BASE_SUGGESTIONS[2], ticker: 'NEWCO', reason: 'Gap +5.0% pre-market' }];
  try {
    const v = await S.refreshSession(s.id);
    assert.equal(v.refreshing, true);
    assert.deepEqual(S.refreshingIds(), [s.id]);
    // A second refresh while it runs gets the running read's view.
    assert.equal((await S.refreshSession(s.id)).refreshing, true);
    S.lockSession(s.id);
    release();
    await S.checklistSettled();
  } finally {
    S.setChecklistReaders(FAKES);
    suggestions = [...BASE_SUGGESTIONS];
  }
  assert.deepEqual(autos(), before);
  assert.equal(sessionOf('daily', '2026-11-23').refreshed_at, et('2026-11-23', '07:31').toISOString());
  assert.equal(count('SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ?', s.id), sipBefore);
  assert.equal(lastRun().errors[0], 'read discarded: locked during the read');
  assert.equal(S.getSessionView(s.id)!.refreshing, false);
});

test('an activation read that ends after a lock writes nothing', async () => {
  const { view } = await S.createSession('daily', '2026-12-10', { createdBy: 'manual', now: at('2026-12-10', '08:00'), wait: true });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  S.setChecklistReaders({ sipAuto: async (rows, ctx) => { await gate; return fakeSipAuto(rows, ctx); } });
  try {
    const pgny = sipOf(view, 'PGNY')!;
    assert.equal(pgny.gap_pct, 1.5, 'the create read wrote the auto columns');
    S.setSipStatus(view.id, pgny.uid, 'active');
    S.lockSession(view.id);
    release();
    await S.checklistSettled();
    assert.equal(sipOf(S.getSessionView(view.id)!, 'PGNY')!.levels_auto, null);
  } finally {
    S.setChecklistReaders(FAKES);
  }
});

test('a read never writes a trader\'s column', async () => {
  const s = sessionOf('daily', '2026-11-24');
  at('2026-11-24', '09:40');
  S.updateItem(s.id, 'drivers', { user_value: 'Fed path and AI capex' });
  S.updateItem(s.id, 'breadth', { user_value: '38% of the S&P 500 above its 50-day', note: 'thin' });
  S.updateItem(s.id, 'vol', { note: 'VIX term inverted', checked: true });
  S.updateItem(s.id, 'regime', { user_value: 'range', checked: true });
  S.updateSession(s.id, { user_bias: 'risk_off', user_conviction: 3, game_plan: 'Only A-list names; no chasing.' });
  const added = S.addSip(s.id, { ticker: 'aapl', direction: 'long', stop: 180, targets: [195, 200], levels: { pdh: 190, pdl: 185, pdc: 187, pmh: null, pml: null }, a_list: true, entry_plan: 'Buy 188 reclaim' });
  assert.equal(added.created, true);
  assert.equal(added.row.ticker, 'AAPL');
  S.updateSip(s.id, sipOf(S.getSessionView(s.id)!, 'PGNY')!.uid, { stop: 41.5, catalyst: 'Earnings tonight' });
  await S.checklistSettled();

  const snap = () => ({
    responses: rows('SELECT item_key, user_value, note, checked_at, updated_at FROM checklist_responses WHERE session_id = ? ORDER BY item_key', s.id),
    session: row(`SELECT user_bias, user_conviction, game_plan, ai_bias, ai_conviction, ai_rationale_json, ai_model, ai_at, ai_cost_usd, locked_at,
                         unlocked_at, review_bias_correct, review_ai_correct, review_lesson, updated_at FROM checklist_sessions WHERE id = ?`, s.id),
    sip: rows(`SELECT uid, ticker, status, source, source_detail_json, direction, catalyst, catalyst_kind, levels_json, playbook_entry_uid, setup_id,
                      resembles_text, entry_plan, stop, stop_set_at, targets_json, size, invalidation, a_list, sort_order, created_at, updated_at
               FROM stocks_in_play WHERE session_id = ? ORDER BY uid`, s.id),
  });
  const before = snap();
  stamp = 'v3';
  try {
    await S.refreshSession(s.id, { now: at('2026-11-24', '09:45'), wait: true });
  } finally {
    stamp = 'v1';
  }
  assert.deepEqual(snap(), before);
  const v = S.getSessionView(s.id)!;
  assert.equal(autoValue(itemOf(v, 'vol')!.auto).lines[0].value, 'v3');
  assert.equal(autoValue(itemOf(v, 'breadth')!.auto).lines[0].value, 'v3');
  assert.equal(itemOf(v, 'breadth')!.user_value, '38% of the S&P 500 above its 50-day');
  assert.deepEqual(sipOf(v, 'AAPL')!.levels, { pdh: 190, pdl: 185, pdc: 187, pmh: null, pml: null });
  assert.equal(sipOf(v, 'AAPL')!.levels_auto!.pdh, 105);
  assert.equal(sipOf(v, 'AAPL')!.gap_pct, 1.5);
  assert.equal(v.progress.checked, 2);
});

test('stop_set_at: a suggestion stores NULL; accepting sets it; a targets edit keeps it; a stop edit moves it; clearing the stop clears it', async () => {
  const s = sessionOf('daily', '2026-11-24');
  const t0 = at('2026-11-24', '10:00');
  const nvda = sipOf(S.getSessionView(s.id)!, 'NVDA')!;
  assert.deepEqual([nvda.status, nvda.stop, nvda.stop_set_at], ['suggested', 182.25, null]);
  calls.sipAuto = [];
  const accepted = (await req('POST', `/api/checklist/sessions/${s.id}/sip/${nvda.uid}/accept`)).json;
  assert.deepEqual([accepted.status, accepted.stop_set_at], ['active', t0.toISOString()]);
  // The activation read: levels at once, not at the next refresh.
  await S.checklistSettled();
  assert.deepEqual(calls.sipAuto, [[{ ticker: 'NVDA', levels: true }]]);
  assert.equal(sipOf(S.getSessionView(s.id)!, 'NVDA')!.levels_auto!.pmh, 103);

  at('2026-11-24', '10:01');
  assert.equal(S.updateSip(s.id, nvda.uid, { targets: [210, 220] }).stop_set_at, t0.toISOString());
  assert.equal(S.updateSip(s.id, nvda.uid, { stop: 182.25 }).stop_set_at, t0.toISOString(), 'the same stop is no change');
  const t2 = at('2026-11-24', '10:02');
  assert.equal(S.updateSip(s.id, nvda.uid, { stop: 184 }).stop_set_at, t2.toISOString());
  at('2026-11-24', '10:03');
  const cleared = S.updateSip(s.id, nvda.uid, { stop: null });
  assert.deepEqual([cleared.stop, cleared.stop_set_at], [null, null]);
  await S.checklistSettled();
});

test('suggestions: inserted as suggested; dismissed tickers are never re-inserted; add accepts a suggestion; DELETE dismisses one', async () => {
  const s = sessionOf('daily', '2026-11-25');
  at('2026-11-25', '09:00');
  let v = S.getSessionView(s.id)!;
  assert.deepEqual(v.sip.map((r) => [r.ticker, r.status, r.source, r.stop_set_at]), [
    ['NVDA', 'suggested', 'daily_five', null], ['PGNY', 'suggested', 'earnings', null], ['XYZ', 'suggested', 'gap', null]]);
  assert.deepEqual(v.sip[0].sources, [{ source: 'daily_five', reason: 'Daily Five #1: 10 EMA tag' }]);
  assert.deepEqual(v.sip[0].targets, [205]);
  assert.equal(v.sip[0].sort_order, 1000);

  const xyz = sipOf(v, 'XYZ')!;
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/sip/${xyz.uid}/dismiss`)).json.status, 'dismissed');
  await S.refreshSession(s.id, { wait: true });
  assert.deepEqual(rows("SELECT status FROM stocks_in_play WHERE session_id = ? AND ticker = 'XYZ'", s.id), [{ status: 'dismissed' }]);

  const added = await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: 'PGNY', a_list: true });
  assert.equal(added.status, 200);
  assert.deepEqual([added.json.status, added.json.a_list, added.json.source], ['active', true, 'earnings']);
  const dup = await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: 'PGNY' });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.uid, added.json.uid);
  const bad = await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: 'NOT A TICKER' });
  assert.equal(bad.status, 400);

  const nvda = sipOf(S.getSessionView(s.id)!, 'NVDA')!;
  assert.deepEqual((await req('DELETE', `/api/checklist/sessions/${s.id}/sip/${nvda.uid}`)).json, { ok: true, dismissed: true });
  const mine = (await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: '/mnqz26' })).json;
  assert.equal(mine.ticker, '/MNQZ26');
  assert.deepEqual(mine.sources, [{ source: 'user', reason: 'added by hand' }]);
  assert.deepEqual((await req('DELETE', `/api/checklist/sessions/${s.id}/sip/${mine.uid}`)).json, { ok: true, dismissed: false });
  v = S.getSessionView(s.id)!;
  assert.deepEqual(v.sip.map((r) => [r.ticker, r.status]), [['PGNY', 'active'], ['NVDA', 'dismissed'], ['XYZ', 'dismissed']]);
  assert.deepEqual(S.getSessionView(s.id, { compact: true })!.sip.map((r) => r.ticker), ['PGNY']);
  await S.checklistSettled();
});

test('lock (C18): morning fields read-only once locked and on past sessions; the post-close review always editable', async () => {
  const s = sessionOf('daily', '2026-11-25');
  at('2026-11-25', '10:00');
  const locked = await req('POST', `/api/checklist/sessions/${s.id}/lock`);
  assert.equal(locked.status, 200);
  assert.equal(locked.json.editable, false);
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/lock`)).status, 409);
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}`, { user_bias: 'risk_on' })).status, 409);
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}/items/vol`, { note: 'late' })).status, 409);
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: 'AMD' })).status, 409);
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/refresh`)).status, 409);
  const review = await req('PUT', `/api/checklist/sessions/${s.id}`, { review_lesson: 'Waited for the open.', review_bias_correct: 'partly' });
  assert.equal(review.status, 200);
  assert.deepEqual([review.json.review.lesson, review.json.review.bias_correct], ['Waited for the open.', 'partly']);

  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/unlock`, {})).status, 400);
  const unlocked = await req('POST', `/api/checklist/sessions/${s.id}/unlock`, { confirm: true });
  assert.equal(unlocked.status, 200);
  assert.equal(unlocked.json.editable, true);
  assert.equal(unlocked.json.locked_at, null);
  assert.equal(unlocked.json.unlocked_at, et('2026-11-25', '10:00').toISOString());
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}`, { user_bias: 'risk_on', user_conviction: 4 })).status, 200);
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}`, { user_conviction: 6 })).status, 400);

  // The next trading day: yesterday's plan can't be rewritten, its review can.
  at('2026-11-27', '10:00');
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}`, { user_bias: 'neutral' })).status, 409);
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}/items/drivers`, { user_value: 'rewrite' })).status, 409);
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/lock`)).status, 409);
  assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/unlock`, { confirm: true })).status, 409);
  assert.equal((await req('PUT', `/api/checklist/sessions/${s.id}`, { review_ai_correct: 'no' })).status, 200);
  const past = S.getSessionView(s.id)!;
  assert.deepEqual([past.editable, past.user_bias, past.review.ai_correct], [false, 'risk_on', 'no']);
});

test('A-list: past aListMax a soft warning shows; nothing is refused', async () => {
  const s = sessionOf('daily', '2026-11-27');
  at('2026-11-27', '10:05');
  setSetting('aListMax', 2);
  try {
    for (const t of ['AAA', 'BBB']) assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: t, a_list: true })).status, 201);
    assert.equal(S.getSessionView(s.id)!.sip_warning, null);
    assert.equal((await req('POST', `/api/checklist/sessions/${s.id}/sip`, { ticker: 'CCC', a_list: true })).status, 201);
    assert.equal(S.getSessionView(s.id)!.sip_warning, '3 names on the A-list; your limit is 2. A soft limit: nothing is refused.');
  } finally {
    setSetting('aListMax', 5);
  }
  await S.checklistSettled();
});

// ── AI bias ──

const reply = (data: AiBiasReply | null, extra: Partial<ClaudeJsonResult<AiBiasReply>> = {}): ClaudeJsonResult<AiBiasReply> => ({
  data, stopReason: data ? 'end_turn' : 'max_tokens', refusal: null, model: 'claude-sonnet-5-5',
  usage: { input_tokens: 1200, output_tokens: 150, web_searches: 0, estimated_cost_usd: 0.0039 }, ...extra,
});
const spendRows = () => rows<{ input_tokens: number; output_tokens: number; cost_usd: number; model: string }>(
  "SELECT input_tokens, output_tokens, cost_usd, model FROM jack_llm_spend WHERE purpose = 'checklist-bias' ORDER BY id");

test('AI bias: no key, a cap, a refusal, a timeout and a success; never a trader field, never a trader answer in the prompt', async () => {
  const now = at('2026-12-02', '08:00');
  const { view } = await S.createSession('daily', '2026-12-02', { createdBy: 'manual', now, wait: true });
  S.updateItem(view.id, 'drivers', { user_value: 'SECRET-DRIVER' });
  S.updateItem(view.id, 'breadth', { user_value: 'SECRET-BREADTH', note: 'SECRET-NOTE' });
  S.updateItem(view.id, 'regime', { user_value: 'volatile' });
  S.updateSession(view.id, { user_bias: 'risk_on', user_conviction: 2, game_plan: 'SECRET-PLAN' });
  let n = 0;
  const prompts: ClaudeJsonOptions[] = [];
  const counting = (r: ClaudeJsonResult<AiBiasReply> | Error) => async (o: ClaudeJsonOptions) => {
    n++;
    prompts.push(o);
    await new Promise((res) => setTimeout(res, 20));
    if (r instanceof Error) throw r;
    return r;
  };

  let out = await AI.runAiBias(view.id, { call: counting(reply({ bias: 'risk_on', conviction: 3, rationale: ['x'] })), hasKey: () => false });
  assert.deepEqual(out.outcome, { stored: false, reason: 'No ANTHROPIC_API_KEY: nothing was sent.' });
  assert.equal(n, 0);

  setSetting('jackLlmDailyCap', 0.0001);
  try {
    out = await AI.runAiBias(view.id, { call: counting(reply({ bias: 'risk_on', conviction: 3, rationale: ['x'] })), hasKey: () => true });
    assert.equal(out.outcome.stored, false);
    assert.match(out.outcome.reason!, /daily AI cap reached/);
    assert.equal(n, 0);
  } finally {
    setSetting('jackLlmDailyCap', 1);
  }

  out = await AI.runAiBias(view.id, {
    call: counting(reply(null, { stopReason: 'refusal', refusal: { category: 'cyber', explanation: null } })), hasKey: () => true,
  });
  assert.deepEqual(out.outcome, { stored: false, reason: 'Claude declined (cyber)' });
  assert.equal(n, 1);
  assert.equal(spendRows().length, 1, 'a refusal is billed: its spend is recorded');
  assert.equal(out.session.ai, null);

  const timeout = Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' });
  out = await AI.runAiBias(view.id, { call: counting(timeout), hasKey: () => true });
  assert.equal(out.outcome.stored, false);
  assert.match(out.outcome.reason!, /^Claude call failed: timeout of 60000ms exceeded \(timed out: the estimate was counted against the caps\)$/);
  const spent = spendRows();
  assert.equal(spent.length, 2);
  assert.deepEqual([spent[1].input_tokens, spent[1].output_tokens], [0, 0]);
  assert.ok(spent[1].cost_usd > 0, 'the estimate');

  // Two clicks at once: one paid call, one answer.
  const ok = counting(reply({ bias: 'risk_off', conviction: 4.4, rationale: ['VIX/VIX3M above 1', ' ', 'Breadth weak', 'HY OAS widening', 'a fourth'] }));
  const [r1, r2] = await Promise.all([AI.runAiBias(view.id, { call: ok, hasKey: () => true }), AI.runAiBias(view.id, { call: ok, hasKey: () => true })]);
  assert.equal(n, 3);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.outcome, { stored: true, reason: null });
  const ai = r1.session.ai!;
  assert.deepEqual([ai.bias, ai.conviction, ai.rationale, ai.model, ai.cost_usd], ['risk_off', 4, ['VIX/VIX3M above 1', 'Breadth weak', 'HY OAS widening'], 'claude-sonnet-5-5', 0.0039]);
  assert.deepEqual([r1.session.user_bias, r1.session.user_conviction, r1.session.game_plan], ['risk_on', 2, 'SECRET-PLAN']);
  assert.equal(spendRows().length, 3);

  const sent = prompts[prompts.length - 1];
  assert.equal(sent.model, 'claude-sonnet-5-5');
  assert.equal(sent.fallback, true);
  assert.equal(sent.timeoutMs, 60_000);
  assert.equal(sent.effort, undefined);
  for (const p of prompts) {
    assert.doesNotMatch(p.prompt, /SECRET|volatile|risk_on/);
    assert.match(p.prompt, /Indexes vs 20 \/ 50 \/ 200-day: INDEX_VS_DMA v1/);
    assert.doesNotMatch(p.prompt, /POSITIONS_NEAR_STOP|RISK_LIMITS/, 'sections A–C only');
    assert.doesNotMatch(p.prompt, /FRED unavailable/, 'an AutoError is not a reading');
  }

  // A past session: refused.
  at('2026-12-03', '08:00');
  await assert.rejects(AI.runAiBias(view.id, { call: ok, hasKey: () => true }), (e: { status?: number }) => e.status === 409);
  assert.equal(n, 3);
});

test('AI bias: the 09:25 run asks once when checklistAutoAiBias is on', async () => {
  setSetting('checklistAutoAiBias', true);
  let n = 0;
  AI.setAiBiasDepsForTests({ hasKey: () => true, call: async () => { n++; return reply({ bias: 'neutral', conviction: 2, rationale: ['Mixed readings'] }); } });
  try {
    await J.cronRefresh0925(at('2026-12-03', '09:25'));
    assert.equal(n, 1);
    assert.equal(S.findSession('daily', '2026-12-03')!.ai!.bias, 'neutral');
    await J.cronRefresh0925(at('2026-12-03', '09:26'));
    assert.equal(n, 1, 'not again once ai_at is set');
  } finally {
    setSetting('checklistAutoAiBias', false);
    AI.setAiBiasDepsForTests({ call: noCall, hasKey: () => false });
  }
  // With today's daily locked, the lock prompt has nothing to ask.
  const { view } = await S.createSession('daily', '2026-12-04', { createdBy: 'manual', now: at('2026-12-04', '08:00'), wait: true });
  S.lockSession(view.id);
  assert.equal(J.lockPrompt(at('2026-12-04', '09:30')), null);
  assert.equal(count("SELECT COUNT(*) AS n FROM alerts WHERE dedupe_key = 'checklist-lock:2026-12-04'"), 0);
});

// ── Templates ──

const inputOf = (t: TemplateView): TemplateItemInput[] => t.items.map((i) => ({
  item_key: i.item_key, section: i.section, label: i.label, help: i.help, item_type: i.item_type, source_key: i.source_key,
  input_kind: i.input_kind, options: i.options, enabled: i.enabled,
}));
const putTemplate = (items: TemplateItemInput[]) => req('PUT', '/api/checklist/templates/daily', { items });

test('templates: disable and move an answered item; used items keep their meaning; unused ones can go; the regime item stays', async () => {
  const now = at('2026-12-07', '08:00');
  const { view } = await S.createSession('daily', '2026-12-07', { createdBy: 'manual', now, wait: true });
  S.updateItem(view.id, 'drivers', { user_value: 'Fed path' });
  let t = T.getTemplate('daily');
  const v0 = t.version;

  // Disable 'drivers' and move it to the top of A.
  let items = inputOf(t).map((i) => (i.item_key === 'drivers' ? { ...i, enabled: false } : i));
  items = [items.find((i) => i.item_key === 'drivers')!, ...items.filter((i) => i.item_key !== 'drivers')];
  let res = await putTemplate(items);
  assert.equal(res.status, 200);
  assert.equal(res.json.version, v0 + 1);
  const drivers = (res.json as TemplateView).items.find((i) => i.item_key === 'drivers')!;
  assert.deepEqual([drivers.enabled, drivers.sort_order, drivers.used], [false, 10, true]);
  const old = itemOf(S.getSessionView(view.id)!, 'drivers')!;
  assert.deepEqual([old.enabled, old.user_value], [false, 'Fed path']);
  // Unchanged items keep their updated_at (every A item moved down one place, so those changed).
  const stamp0 = (v: TemplateView, key: string) => v.items.find((i) => i.item_key === key)!.updated_at;
  assert.equal(stamp0(res.json, 'themes'), stamp0(t, 'themes'));
  assert.notEqual(stamp0(res.json, 'vol'), stamp0(t, 'vol'));
  const next = (await S.createSession('daily', '2026-12-08', { createdBy: 'manual', now: at('2026-12-08', '08:00'), wait: true })).view;
  assert.equal(itemOf(next, 'drivers'), undefined);
  assert.equal(next.progress.total, 20);

  // Used = answered on some session: a value, a note or a check mark. A row alone isn't (every session has one for
  // every enabled item), nor is a reading: 'credit' has rows and readings on both sessions and no answer.
  at('2026-12-07', '08:10');
  S.updateItem(view.id, 'street_worries', { note: 'credit spreads' });
  S.updateItem(view.id, 'vol', { checked: true });
  S.updateItem(view.id, 'breadth', { user_value: 'S&P 52% > 50d' });
  t = T.getTemplate('daily');
  const usedOf = (v: TemplateView, key: string) => v.items.find((i) => i.item_key === key)!.used;
  assert.deepEqual(['drivers', 'street_worries', 'vol', 'breadth', 'credit', 'mechanics'].map((k) => usedOf(t, k)), [true, true, true, true, false, false]);
  assert.ok(itemOf(S.getSessionView(view.id)!, 'credit')!.auto && itemOf(next, 'credit')!.auto);

  // Removing a used item: 409, nothing written.
  res = await putTemplate(inputOf(t).filter((i) => i.item_key !== 'street_worries'));
  assert.equal(res.status, 409);
  assert.deepEqual(res.json.item_keys, ['street_worries']);
  assert.equal(T.getTemplate('daily').version, t.version);

  // Two new enabled items saved while today's session is open: each gets an empty row there, which is no answer
  // (the window test's D3: the editor read the new item as answered and offered only "disable").
  res = await putTemplate([...inputOf(t),
    { section: 'F', label: 'Setup quality today', item_type: 'manual', input_kind: 'choice', options: ['a', 'b', 'c'], enabled: true },
    { section: 'F', label: 'Scratch', item_type: 'manual', input_kind: 'text', enabled: true }]);
  assert.equal(res.status, 200);
  t = res.json as TemplateView;
  const quality = t.items.find((i) => i.label === 'Setup quality today')!;
  const scratch = t.items.find((i) => i.label === 'Scratch')!;
  assert.match(quality.item_key, /^u-setup-quality-today-[0-9a-f]{4}$/);
  assert.deepEqual([quality.origin, quality.used, scratch.used], ['user', false, false]);
  assert.equal(itemOf(S.getSessionView(view.id)!, quality.item_key)!.auto, null);
  assert.equal(itemOf(S.getSessionView(next.id)!, quality.item_key), undefined, 'only today\'s session gets the row');
  assert.equal(S.updateItem(view.id, quality.item_key, { user_value: 'b' }).user_value, 'b');
  assert.throws(() => S.updateItem(view.id, quality.item_key, { user_value: 'z' }), (e: { status?: number }) => e.status === 400);
  assert.equal(usedOf(T.getTemplate('daily'), quality.item_key), true);
  // An answer cleared again (value, note and mark all back to NULL) is no answer.
  S.updateItem(view.id, scratch.item_key, { user_value: 'x', note: 'y', checked: true });
  assert.equal(usedOf(T.getTemplate('daily'), scratch.item_key), true);
  S.updateItem(view.id, scratch.item_key, { user_value: '  ', note: null, checked: false });
  t = T.getTemplate('daily');
  assert.equal(usedOf(t, scratch.item_key), false);

  // Removing the unused one works, and its empty row on today's session goes with it in the same save.
  const rowsOf = (key: string) => count('SELECT COUNT(*) AS n FROM checklist_responses WHERE item_key = ?', key);
  assert.equal(rowsOf(scratch.item_key), 1);
  res = await putTemplate(inputOf(t).filter((i) => i.item_key !== scratch.item_key));
  assert.equal(res.status, 200);
  t = res.json as TemplateView;
  assert.equal(t.items.some((i) => i.item_key === scratch.item_key), false);
  assert.equal(rowsOf(scratch.item_key), 0);
  assert.equal(itemOf(S.getSessionView(view.id)!, scratch.item_key), undefined);

  // An unused item can change its source; its rows go, since their readings came from the old one: an older
  // session's row is gone, and today's open session gets a fresh, unread row.
  res = await putTemplate([...inputOf(t), { section: 'A', label: 'Extra vol', item_type: 'auto', source_key: 'vol', input_kind: 'none', enabled: true }]);
  t = res.json as TemplateView;
  const extra = t.items.find((i) => i.label === 'Extra vol')!;
  const older = row<{ id: number }>("SELECT id FROM checklist_sessions WHERE kind = 'daily' AND session_date < '2026-12-07' ORDER BY session_date DESC LIMIT 1").id;
  const reading = JSON.stringify({ asOf: '2026-12-04T13:00:00.000Z', basis: 'live', lines: [{ label: 'VIX', value: '20.00' }], data: {}, notes: [], stale: false });
  getDb().prepare('UPDATE checklist_responses SET auto_value_json = ? WHERE item_key = ?').run(reading, extra.item_key);
  getDb().prepare(`INSERT INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key, auto_value_json)
    SELECT ?, id, 'daily', '2026-12-04', item_key, ? FROM checklist_items WHERE item_key = ?`).run(older, reading, extra.item_key);
  assert.deepEqual([rowsOf(extra.item_key), usedOf(t, extra.item_key)], [2, false]);
  res = await putTemplate(inputOf(t).map((i) => (i.item_key === extra.item_key ? { ...i, source_key: 'crash_risk' } : i)));
  assert.equal(res.status, 200);
  t = res.json as TemplateView;
  assert.equal(t.items.find((i) => i.item_key === extra.item_key)!.source_key, 'crash_risk');
  assert.equal(rowsOf(extra.item_key), 1);
  assert.equal(itemOf(S.getSessionView(view.id)!, extra.item_key)!.auto, null);
  res = await putTemplate(inputOf(t).filter((i) => i.item_key !== extra.item_key));
  assert.equal(res.status, 200);
  t = res.json as TemplateView;
  assert.equal(rowsOf(extra.item_key), 0);

  // A used item: its input, its source and its choices stay (409, nothing written).
  const v1 = t.version;
  const edit = (key: string, patch: Partial<TemplateItemInput>) => inputOf(t).map((i) => (i.item_key === key ? { ...i, ...patch } : i));
  for (const [key, patch] of [
    [quality.item_key, { input_kind: 'text', options: null }],
    ['vol', { source_key: 'crash_risk' }],
    [quality.item_key, { options: ['a', 'b'] }],
    ['breadth', { item_type: 'auto', input_kind: 'none' }],
  ] as [string, Partial<TemplateItemInput>][]) {
    res = await putTemplate(edit(key, patch));
    assert.equal(res.status, 409, `${key} ${JSON.stringify(patch)}`);
    assert.deepEqual(res.json.item_keys, [key]);
  }
  assert.equal(T.getTemplate('daily').version, v1);
  // Adding a choice, relabelling and moving it: fine.
  let moved = edit(quality.item_key, { options: ['c', 'a', 'b', 'd'], label: 'Setup quality', section: 'E' });
  moved = [moved.find((i) => i.item_key === quality.item_key)!, ...moved.filter((i) => i.item_key !== quality.item_key)];
  res = await putTemplate(moved);
  assert.equal(res.status, 200);
  const q2 = (res.json as TemplateView).items.find((i) => i.item_key === quality.item_key)!;
  assert.deepEqual([q2.label, q2.section, q2.sort_order, q2.options], ['Setup quality', 'E', 10, ['c', 'a', 'b', 'd']]);
  assert.equal(itemOf(S.getSessionView(view.id)!, quality.item_key)!.user_value, 'b');

  // The regime item: its choices are fixed (400) and it can't be removed (400); it can be disabled.
  t = T.getTemplate('daily');
  res = await putTemplate(edit(CT.REGIME_ITEM_KEY, { options: ['uptrend', 'downtrend', 'range'] }));
  assert.equal(res.status, 400);
  res = await putTemplate(inputOf(t).filter((i) => i.item_key !== CT.REGIME_ITEM_KEY));
  assert.equal(res.status, 400);
  // Validation: an auto item takes no input; a source must read for the kind; keys must exist.
  assert.equal((await putTemplate([...inputOf(t), { section: 'A', label: 'x', item_type: 'auto', source_key: 'vol', input_kind: 'text', enabled: true }])).status, 400);
  assert.equal((await putTemplate([...inputOf(t), { section: 'B', label: 'x', item_type: 'auto', source_key: 'econ_week', input_kind: 'none', enabled: true }])).status, 400);
  assert.equal((await putTemplate([...inputOf(t), { item_key: 'nope', section: 'A', label: 'x', item_type: 'manual', input_kind: 'text', enabled: true }])).status, 400);
  assert.equal((await req('GET', '/api/checklist/templates/monthly')).status, 400);
  assert.equal(T.getTemplate('daily').version, t.version);
});

// ── Settings ──

test('settings: the checklist keys go through PUT /api/settings with their ranges', async () => {
  const put = (patch: Record<string, unknown>) => req('PUT', '/api/settings', patch);
  assert.equal((await put({ givebackPct: null })).status, 200);
  assert.equal((await put({ givebackPct: 0 })).status, 400);
  assert.equal((await put({ givebackPct: 101 })).status, 400);
  assert.equal((await put({ aListMax: 2.5 })).status, 400);
  const bad = await put({ checklistAutoAiBias: 'yes' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.detail, /checklistAutoAiBias must be true or false/);
  assert.equal((await put({ givebackPct: 30, maxTradesPerDay: 4 })).json.maxTradesPerDay, 4);
  assert.equal((await S.todayResponse({ now: at('2026-12-07', '10:00') })).limits.maxTradesPerDay, 4);
  assert.equal((await put({ maxTradesPerDay: null })).status, 200);
});

// ── Routes ──

test('routes: today\'s keys, compact, an item PUT, the SIP order route before :uid, status and the session list', async () => {
  at('2026-12-08', '10:00');
  const today = await req('GET', '/api/checklist/today');
  assert.equal(today.status, 200);
  assert.deepEqual(Object.keys(today.json).sort(),
    ['daily', 'daily_due', 'discipline', 'limits', 'next_daily', 'now', 'today', 'trading_day', 'weekly'].sort());
  assert.deepEqual([today.json.today, today.json.trading_day, today.json.next_daily, today.json.daily_due], ['2026-12-08', true, null, false]);
  assert.equal(today.json.weekly, null);
  assert.equal(today.json.daily.sections.length, 8);
  assert.deepEqual(today.json.daily.sections.map((s: { title: string }) => s.title), CT.SECTIONS.map((s) => CT.SECTION_TITLES[s]));
  assert.equal(today.json.discipline.date, '2026-12-08');
  const compact = await req('GET', '/api/checklist/today?compact=1');
  assert.deepEqual(compact.json.daily.sections, []);
  assert.equal(compact.json.daily.progress.total, 20);

  const id = today.json.daily.id as number;
  const item = await req('PUT', `/api/checklist/sessions/${id}/items/regime`, { user_value: 'uptrend', note: 'higher lows', checked: true });
  assert.equal(item.status, 200);
  assert.deepEqual(Object.keys(item.json).sort(), ['auto', 'auto_at', 'checked_at', 'enabled', 'help', 'input_kind', 'item_key', 'item_type', 'label',
    'note', 'options', 'section', 'sort_order', 'source_key', 'updated_at', 'user_value'].sort());
  assert.deepEqual([item.json.user_value, item.json.checked_at], ['uptrend', et('2026-12-08', '10:00').toISOString()]);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/items/regime`, { user_value: 'sideways' })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/items/vol`, { user_value: 'x' })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/items/nope`, { note: 'x' })).status, 404);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/items/regime`, { checked: false })).json.checked_at, null);

  const a = (await req('POST', `/api/checklist/sessions/${id}/sip`, { ticker: 'MU', stop: 88 })).json;
  const b = (await req('POST', `/api/checklist/sessions/${id}/sip`, { ticker: 'AMD' })).json;
  const order = await req('PUT', `/api/checklist/sessions/${id}/sip/order`, { uids: [b.uid, a.uid] });
  assert.equal(order.status, 200);
  assert.deepEqual(order.json.map((r: { ticker: string; sort_order: number }) => [r.ticker, r.sort_order]), [['AMD', 10], ['MU', 20]]);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/sip/order`, { uids: ['not-a-row'] })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/sip/${a.uid}`, { targets: [1, 2, 3, 4, 5, 6] })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/sip/${a.uid}`, { setup_id: 999 })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/sip/${a.uid}`, { playbook_entry_uid: 'gone' })).status, 400);
  assert.equal((await req('PUT', `/api/checklist/sessions/${id}/sip/not-a-uid`, { stop: 1 })).status, 404);

  const refresh = await req('POST', `/api/checklist/sessions/${id}/refresh`);
  assert.equal(refresh.status, 202);
  assert.equal(refresh.json.refreshing, true);
  await S.checklistSettled();
  assert.equal((await req('GET', `/api/checklist/sessions/${id}`)).json.refreshing, false);
  assert.equal((await req('GET', '/api/checklist/sessions/99999')).status, 404);
  assert.equal((await req('GET', '/api/checklist/sessions/abc')).status, 400);

  const weeklySip = await req('POST', `/api/checklist/sessions/${sessionOf('weekly', '2026-11-23').id}/sip`, { ticker: 'MU' });
  assert.equal(weeklySip.status, 404);

  const status = (await req('GET', '/api/checklist/status')).json;
  assert.deepEqual([status.started, status.seeded, status.schedule.length], [false, true, 5]);
  assert.ok(status.runs.length > 0 && status.runs.length <= 20);
  const list = (await req('GET', '/api/checklist/sessions?kind=daily&from=2026-11-24&to=2026-12-01')).json;
  assert.deepEqual(list.map((s: { session_date: string }) => s.session_date), ['2026-12-01', '2026-11-30', '2026-11-27', '2026-11-25', '2026-11-24']);
  assert.equal((await req('GET', '/api/checklist/sessions?limit=0')).status, 400);
  assert.equal((await req('GET', '/api/checklist/sessions?limit=2')).json.length, 2);
  await S.checklistSettled();
});

test('today: before 07:30 the daily is null with its creation time; on a holiday the next trading day\'s', async () => {
  const early = await S.todayResponse({ now: at('2026-12-09', '07:00'), compact: true });
  assert.deepEqual([early.daily, early.next_daily, early.daily_due], [null, '2026-12-09T12:30:00.000Z', false]);
  const late = await S.todayResponse({ now: at('2026-12-09', '08:00'), compact: true });
  assert.deepEqual([late.daily, late.daily_due], [null, true]);
  const sunday = await S.todayResponse({ now: at('2026-11-22', '21:45') });
  assert.deepEqual([sunday.trading_day, sunday.next_daily, sunday.weekly?.session_date], [false, '2026-11-23T12:30:00.000Z', '2026-11-23']);
  const thanksgiving = await S.todayResponse({ now: at('2026-11-26', '08:00') });
  assert.deepEqual([thanksgiving.daily, thanksgiving.next_daily, thanksgiving.daily_due], [null, '2026-11-27T12:30:00.000Z', false]);
  S.setChecklistClock(null);
});

test('unlock: an item enabled in the template while the session was locked gets its row when it is unlocked', async () => {
  const { view } = await S.createSession('daily', '2026-12-11', { createdBy: 'manual', now: at('2026-12-11', '09:10'), wait: true });
  S.lockSession(view.id);
  at('2026-12-11', '09:40');
  const res = await putTemplate([...inputOf(T.getTemplate('daily')),
    { section: 'F', label: 'Size today', item_type: 'manual', input_kind: 'number', enabled: true }]);
  assert.equal(res.status, 200);
  const key = (res.json as TemplateView).items.find((i) => i.label === 'Size today')!.item_key;
  assert.equal(itemOf(S.getSessionView(view.id)!, key), undefined, 'a locked session gets no row from a template save');
  at('2026-12-11', '09:46');
  const unlocked = (await req('POST', `/api/checklist/sessions/${view.id}/unlock`, { confirm: true })).json as SessionView;
  const item = itemOf(unlocked, key)!;
  assert.deepEqual([item.enabled, item.auto, item.user_value, unlocked.editable], [true, null, null, true]);
  assert.equal(S.updateItem(view.id, key, { user_value: 3 }).user_value, '3');
  await S.checklistSettled();
  S.setChecklistClock(null);
});

test('AI bias: a reply stored after an edit made during the call is stamped after it, never before', async () => {
  const start = at('2026-12-14', '08:00');
  const { view } = await S.createSession('daily', '2026-12-14', { createdBy: 'manual', now: start, wait: true });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const call = async () => { await gate; return reply({ bias: 'risk_off', conviction: 3, rationale: ['VIX/VIX3M above 1'] }); };
  // As the 09:25 run does, pass the run's own `now`: the stored stamp must not be that one either.
  const running = AI.runAiBias(view.id, { now: start, call, hasKey: () => true });
  const edited = new Date(start.getTime() + 10_000);
  S.setChecklistClock(() => edited);
  const plan = S.updateSession(view.id, { game_plan: 'Wait for the open.' });
  release();
  const out = await running;
  assert.deepEqual(out.outcome, { stored: true, reason: null });
  assert.equal(plan.updated_at, edited.toISOString());
  // A client keeps a session's fields from the copy with the newer updated_at: this answer must not lose to the edit's.
  assert.ok(out.session.updated_at >= plan.updated_at, `${out.session.updated_at} < ${plan.updated_at}`);
  assert.equal(out.session.ai!.at, edited.toISOString());
  assert.equal(sessionOf('daily', '2026-12-14').ai_at, edited.toISOString());
  assert.equal(out.session.game_plan, 'Wait for the open.');
  // A clock that reads earlier than the last edit (another process's stamp) never moves updated_at back.
  const later = new Date(start.getTime() + 60_000);
  S.setChecklistClock(() => later);
  S.updateSession(view.id, { game_plan: 'Wait for the open; A-list only.' });
  S.setChecklistClock(() => edited);
  const again = await AI.runAiBias(view.id, { now: start, call: async () => reply({ bias: 'neutral', conviction: 2, rationale: ['Mixed'] }), hasKey: () => true });
  assert.equal(again.session.updated_at, later.toISOString());
  assert.equal(again.session.ai!.bias, 'neutral');
  S.setChecklistClock(null);
});

test('tick: a session whose first read was lost to a restart is read by the catch-up, weekly and daily, never while a read runs', async () => {
  // Monday 01:31: the weekly is created and the process stops while its sources are read (no refreshed_at, no read in memory).
  const w = (await S.createSession('weekly', '2026-12-14', { createdBy: 'catch-up', now: at('2026-12-14', '01:31'), wait: true })).view;
  getDb().prepare('UPDATE checklist_sessions SET refreshed_at = NULL WHERE id = ?').run(w.id);
  assert.deepEqual(S.refreshingIds(), []);
  let before = calls.sources;
  assert.deepEqual(await J.checklistTick(at('2026-12-14', '01:40')), [{ action: 'refresh', kind: 'weekly', date: '2026-12-14' }]);
  assert.equal(sessionOf('weekly', '2026-12-14').refreshed_at, et('2026-12-14', '01:40').toISOString());
  assert.equal(calls.sources, before + 1);
  assert.deepEqual([lastRun().kind, lastRun().date, lastRun().action, lastRun().by], ['weekly', '2026-12-14', 'refresh', 'catch-up']);
  assert.deepEqual(await J.checklistTick(at('2026-12-14', '01:45')), [], 'read: left alone');

  // Tuesday: the 07:30 create's read is lost the same way; the 07:36 tick reads it (suggestions included).
  const d = (await S.createSession('daily', '2026-12-15', { createdBy: 'cron', now: at('2026-12-15', '07:30'), wait: true })).view;
  getDb().prepare('UPDATE checklist_sessions SET refreshed_at = NULL WHERE id = ?').run(d.id);
  getDb().prepare('DELETE FROM stocks_in_play WHERE session_id = ?').run(d.id);
  before = calls.suggest;
  assert.deepEqual(await J.checklistTick(at('2026-12-15', '07:36')), [{ action: 'refresh', kind: 'daily', date: '2026-12-15' }]);
  assert.equal(sessionOf('daily', '2026-12-15').refreshed_at, et('2026-12-15', '07:36').toISOString());
  assert.equal(calls.suggest, before + 1);
  assert.equal(S.getSessionView(d.id)!.sip.length, 3);

  // A read still running is the read: the tick doesn't start a second one.
  getDb().prepare('UPDATE checklist_sessions SET refreshed_at = NULL WHERE id = ?').run(d.id);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  S.setChecklistReaders({ sources: async (keys, ctx) => { await gate; return fakeSources(keys, ctx); } });
  try {
    at('2026-12-15', '07:40');
    await S.refreshSession(d.id);
    assert.deepEqual(S.refreshingIds(), [d.id]);
    before = calls.sources;
    assert.deepEqual(await J.checklistTick(at('2026-12-15', '07:41')), []);
    release();
    await S.checklistSettled();
    assert.equal(calls.sources, before + 1, 'one read');
  } finally {
    S.setChecklistReaders(FAKES);
  }
  S.setChecklistClock(null);
});

test('section H: a post-close item added after the lock is on today\'s locked session and can be answered, then and after midnight', async () => {
  const { view } = await S.createSession('daily', '2026-12-16', { createdBy: 'cron', now: at('2026-12-16', '09:10'), wait: true });
  at('2026-12-16', '09:31');
  S.lockSession(view.id);
  at('2026-12-16', '16:15');
  const res = await putTemplate([...inputOf(T.getTemplate('daily')),
    { section: 'H', label: 'Followed the giveback rule?', item_type: 'manual', input_kind: 'choice', options: ['yes', 'no'], enabled: true },
    { section: 'F', label: 'Max size today', item_type: 'manual', input_kind: 'number', enabled: true }]);
  assert.equal(res.status, 200);
  const items = (res.json as TemplateView).items;
  const review = items.find((i) => i.label === 'Followed the giveback rule?')!.item_key;
  const morning = items.find((i) => i.label === 'Max size today')!.item_key;
  let v = S.getSessionView(view.id)!;
  assert.deepEqual([v.editable, v.locked_at != null], [false, true]);
  assert.equal(itemOf(v, review)!.enabled, true, 'the review question is on the locked session');
  assert.equal(itemOf(v, morning), undefined, 'a morning item waits for an unlock');
  assert.equal(v.unlocked_at, null);
  const put = await req('PUT', `/api/checklist/sessions/${view.id}/items/${review}`, { user_value: 'yes', note: 'stopped at 30%' });
  assert.equal(put.status, 200);
  assert.deepEqual([put.json.user_value, put.json.note], ['yes', 'stopped at 30%']);
  assert.equal((await req('PUT', `/api/checklist/sessions/${view.id}/items/${morning}`, { user_value: 2 })).status, 409, 'morning fields stay locked');
  assert.equal(sessionOf('daily', '2026-12-16').locked_at != null, true, 'never unlocked');

  // After midnight the session is past: its review answer can still change; an H item added now is not added to it.
  at('2026-12-17', '00:30');
  assert.equal((await req('PUT', `/api/checklist/sessions/${view.id}/items/${review}`, { user_value: 'no' })).json.user_value, 'no');
  const later = await putTemplate([...inputOf(T.getTemplate('daily')),
    { section: 'H', label: 'Slept on it?', item_type: 'manual', input_kind: 'text', enabled: true }]);
  const slept = (later.json as TemplateView).items.find((i) => i.label === 'Slept on it?')!.item_key;
  v = S.getSessionView(view.id)!;
  assert.equal(itemOf(v, slept), undefined);
  assert.equal((await req('PUT', `/api/checklist/sessions/${view.id}/items/${slept}`, { user_value: 'x' })).status, 404);
  S.setChecklistClock(null);
});

test('suggestions: a refresh adds only up to 25 untriaged in all, counting the earlier reads\' rows still suggested; triage makes room', async () => {
  const { view } = await S.createSession('daily', '2026-12-18', { createdBy: 'cron', now: at('2026-12-18', '07:30'), wait: true });
  const suggested = () => count("SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ? AND status = 'suggested'", view.id);
  assert.equal(suggested(), 3);
  assert.deepEqual(calls.pending.at(-1), {}, 'the first read has nothing stored');
  const batch = (prefix: string) => Array.from({ length: 30 }, (_, i): SipSuggestion => ({ ...BASE_SUGGESTIONS[2], ticker: `${prefix}${i}`, reason: `Gap +${i + 3}.0% pre-market` }));
  try {
    // 09:25: the reader (ignoring the caps) offers 30 new names; 22 fit beside the 3 untriaged.
    suggestions = batch('A');
    await S.refreshSession(view.id, { now: at('2026-12-18', '09:25'), wait: true });
    assert.deepEqual(calls.pending.at(-1), { daily_five: 1, earnings: 1, gap: 1 }, 'the untriaged rows by source');
    assert.equal(suggested(), 25);
    assert.deepEqual(rows<{ ticker: string }>("SELECT ticker FROM stocks_in_play WHERE session_id = ? AND ticker LIKE 'A%' ORDER BY id", view.id).map((r) => r.ticker),
      Array.from({ length: 22 }, (_, i) => `A${i}`), 'in the reader\'s order');
    // Another refresh: 25 untriaged, nothing added.
    suggestions = batch('B');
    await S.refreshSession(view.id, { now: at('2026-12-18', '09:26'), wait: true });
    assert.equal(calls.pending.at(-1)!.gap, 23);
    assert.equal(suggested(), 25);
    assert.equal(count("SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ? AND ticker LIKE 'B%'", view.id), 0);
    // Dismiss one and accept one: two places for the next read, and the triaged rows stay as they are.
    const v = S.getSessionView(view.id)!;
    assert.equal((await req('POST', `/api/checklist/sessions/${view.id}/sip/${sipOf(v, 'A0')!.uid}/dismiss`)).json.status, 'dismissed');
    assert.equal((await req('POST', `/api/checklist/sessions/${view.id}/sip`, { ticker: 'A1' })).json.status, 'active');
    await S.refreshSession(view.id, { now: at('2026-12-18', '09:27'), wait: true });
    assert.equal(suggested(), 25);
    assert.deepEqual(rows<{ ticker: string }>("SELECT ticker FROM stocks_in_play WHERE session_id = ? AND ticker LIKE 'B%' ORDER BY id", view.id).map((r) => r.ticker), ['B0', 'B1']);
    assert.deepEqual(rows<{ ticker: string; status: string }>("SELECT ticker, status FROM stocks_in_play WHERE session_id = ? AND ticker IN ('A0', 'A1') ORDER BY ticker", view.id),
      [{ ticker: 'A0', status: 'dismissed' }, { ticker: 'A1', status: 'active' }]);
  } finally {
    suggestions = [...BASE_SUGGESTIONS];
    S.setChecklistClock(null);
  }
  await S.checklistSettled();
});

test('SIP auto columns: a re-read with no quote keeps the stored gap (with its note and time), last, RVOL and levels; trader columns untouched', async () => {
  const { view } = await S.createSession('daily', '2026-12-21', { createdBy: 'cron', now: at('2026-12-21', '07:30'), wait: true });
  const xyz = sipOf(S.getSessionView(view.id)!, 'XYZ')!;
  assert.deepEqual([xyz.gap_pct, xyz.rvol, xyz.last], [1.5, 2.1, 101], 'the create read wrote the auto columns');
  // Turn it active with a stop: the activation read takes the levels.
  S.setSipStatus(view.id, xyz.uid, 'active');
  S.updateSip(view.id, xyz.uid, { stop: 97.5, entry_plan: 'Buy 102 reclaim' });
  await S.checklistSettled();
  const auto = () => row<Record<string, unknown>>(
    'SELECT last, gap_pct, rvol, auto_note, auto_at, levels_auto_json FROM stocks_in_play WHERE session_id = ? AND uid = ?', view.id, xyz.uid);
  const trader = () => row<Record<string, unknown>>(
    'SELECT status, catalyst, direction, entry_plan, stop, stop_set_at, targets_json, levels_json, updated_at FROM stocks_in_play WHERE session_id = ? AND uid = ?', view.id, xyz.uid);
  const before = auto();
  const traderBefore = trader();
  assert.equal(before.gap_pct, 1.5);
  assert.ok(before.levels_auto_json, 'levels read on activation');
  blankAutos.add('XYZ');
  try {
    await S.refreshSession(view.id, { now: at('2026-12-21', '09:25'), wait: true });
    assert.deepEqual(auto(), before, 'nothing in the empty read replaces a stored reading');
    assert.deepEqual(trader(), traderBefore);
    const v = sipOf(S.getSessionView(view.id)!, 'XYZ')!;
    assert.equal(v.gap_pct, 1.5);
    assert.equal(v.catalyst, 'Gap +4.2% pre-market', 'the catalyst and its gap still agree');
  } finally {
    blankAutos.clear();
  }
  // A read with values writes them, note and time included.
  const t = at('2026-12-21', '09:26');
  await S.refreshSession(view.id, { now: t, wait: true });
  const after = auto();
  assert.equal(after.auto_at, t.toISOString());
  assert.equal(after.gap_pct, 1.5);
  assert.deepEqual(trader(), traderBefore);
  S.setChecklistClock(null);
  await S.checklistSettled();
});
