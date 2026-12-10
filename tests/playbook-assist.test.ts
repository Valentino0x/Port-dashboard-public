import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`. Every assist call
// here passes a fake `call` and `hasKey`: the repo's .env may hold a real
// ANTHROPIC_API_KEY, and no test may reach the network. The route is only
// called where it answers before any key check (404, 409).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-assist-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { ClaudeJsonOptions, ClaudeJsonResult } from '../src/ideas/anthropic';
import type { AssistReply } from '../src/playbook/assist';

const TS_R = '10000001';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let A: typeof import('../src/playbook/assist');
let SIM: typeof import('../src/playbook/similar');
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let EN: typeof import('../src/playbook/entries');
let setSetting: typeof import('../src/db/settings').setSetting;
let server: http.Server;
let base = '';

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  A = await import('../src/playbook/assist');
  SIM = await import('../src/playbook/similar');
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  EN = await import('../src/playbook/entries');
  ({ setSetting } = await import('../src/db/settings'));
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

  const { applyTradeSync } = await import('../src/history/trade-sync');
  applyTradeSync({
    today: '2026-11-24',
    tradestation: { windowStart: '2026-01-01', orders: tsOrders(), completeAccounts: [TS_R] },
    schwab: { windowStart: '2026-01-01', txns: [], completeAccounts: [] },
  });
  const setup = (await req('POST', '/api/playbook/setups', {
    name: 'Pullback', rules_stop: 'Under the pullback low', rules_target: 'Prior high, then trail the 10 EMA',
  })).json;
  const trade = T.listTrades({ ticker: 'AST' }).trades[0];
  RV.upsertReview(trade.key, { setup_id: setup.id, planned_stop: 98 });
  const promoted = await req('POST', `/api/playbook/trades/${encodeURIComponent(trade.key)}/promote`, { title: 'AST pullback' });
  assert.equal(promoted.status, 201);
  uid = promoted.json.uid;
  // Marker text in the sections the assist must never read.
  await req('PUT', `/api/playbook/entries/${uid}`, {
    trade_review: 'REVIEW-MARKER-91', intuition: 'INTUITION-MARKER-92', trade_idea: 'IDEA-MARKER-93',
  });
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

const tso = (id: string, time: string, oc: 'Open' | 'Close', qty: number, px: number): TSOrder => ({
  OrderID: id, AccountID: TS_R, Symbol: 'AST', Description: 'AST', AssetType: 'STOCK', Quantity: String(qty), FilledQuantity: String(qty),
  FilledPrice: String(px), Status: 'FLL', CommissionFee: '1', OpenedDateTime: time, ClosedDateTime: time, OrderType: 'Limit',
  Side: oc === 'Open' ? 'Buy' : 'Sell', TimeInForce: 'DAY',
  Legs: [{ Symbol: 'AST', ExecQuantity: String(qty), ExecutionPrice: String(px), AssetType: 'STOCK', OpenOrClose: oc, BuyOrSell: oc === 'Open' ? 'Buy' : 'Sell' }],
});
// Monday 2026-11-16: in at 10:00 and 10:30 ET, half out at 11:00, the rest at 14:00.
const tsOrders = (): TSOrder[] => [
  tso('5101', '2026-11-16T15:00:00Z', 'Open', 100, 100),
  tso('5102', '2026-11-16T15:30:00Z', 'Open', 100, 100.5),
  tso('5103', '2026-11-16T16:00:00Z', 'Close', 100, 103),
  tso('5104', '2026-11-16T19:00:00Z', 'Close', 100, 104),
];

let uid = '';
const usage = { input_tokens: 3000, output_tokens: 500, web_searches: 0, estimated_cost_usd: 0.011 };
type CallFn = (o: ClaudeJsonOptions) => Promise<ClaudeJsonResult<AssistReply>>;
function fake(reply: Partial<ClaudeJsonResult<AssistReply>> | (() => Promise<ClaudeJsonResult<AssistReply>>)): { call: CallFn; calls: ClaudeJsonOptions[] } {
  const calls: ClaudeJsonOptions[] = [];
  return {
    calls,
    call: async (o) => {
      calls.push(o);
      if (typeof reply === 'function') return reply();
      return { data: null, stopReason: 'end_turn', refusal: null, model: 'claude-sonnet-5-5', usage, ...reply };
    },
  };
}
const spendRows = () => getDb().prepare("SELECT purpose, symbol, model, input_tokens, output_tokens, cost_usd FROM jack_llm_spend WHERE purpose = 'playbook-assist' ORDER BY id").all() as
  { purpose: string; symbol: string; model: string; input_tokens: number; output_tokens: number; cost_usd: number }[];
const entryRow = () => JSON.stringify(getDb().prepare('SELECT * FROM playbook_entries WHERE uid = ?').get(uid));

test('the prompt: the fill timeline, the facts and the setup\'s rules; never Trade Review, Intuition or Trade Idea', async () => {
  const entry = EN.getEntry(uid)!;
  const trade = T.getTrade(entry.trade_key!)!;
  const { fillTimelineMarkdown } = await import('../src/playbook/trades');
  const prompt = A.assistPrompt(entry, trade, { name: 'Pullback', rules_stop: 'Under the pullback low', rules_target: 'Prior high, then trail the 10 EMA' } as never);
  assert.ok(prompt.includes(fillTimelineMarkdown(trade)), 'the fill timeline');
  for (const s of ['AST', 'TS-R', 'long', 'Opened 2026-11-16 10:00 ET', 'closed 2026-11-16 14:00 ET', 'Planned stop: 98.00 (typed at review)',
    'Setup: Pullback', 'Stop rule: Under the pullback low', 'Target rule: Prior high, then trail the 10 EMA']) {
    assert.ok(prompt.includes(s), s);
  }
  assert.ok(prompt.includes('extend it, not repeat it'), "the promote's Trade Management, to extend");
  for (const m of ['REVIEW-MARKER-91', 'INTUITION-MARKER-92', 'IDEA-MARKER-93']) assert.ok(!prompt.includes(m), m);
});

test('no key: nothing is sent', async () => {
  const f = fake({});
  const r = await A.assistEntry(uid, { call: f.call, hasKey: () => false });
  assert.deepEqual([r.draft, r.outcome.drafted, r.outcome.reason, r.outcome.model, r.outcome.cost_usd], [null, false, 'No ANTHROPIC_API_KEY: nothing was sent.', null, null]);
  assert.equal(f.calls.length, 0);
  assert.equal(spendRows().length, 0);
});

test('a cap: nothing is sent', async () => {
  setSetting('jackLlmDailyCap', 0.0001);
  try {
    const f = fake({});
    const r = await A.assistEntry(uid, { call: f.call, hasKey: () => true });
    assert.equal(r.outcome.drafted, false);
    assert.match(r.outcome.reason!, /^daily AI cap reached/);
    assert.equal(f.calls.length, 0);
  } finally {
    setSetting('jackLlmDailyCap', 1);
  }
});

test('a refusal: no draft, the spend recorded', async () => {
  const f = fake({ data: null, stopReason: 'refusal', refusal: { category: 'cyber', explanation: null } });
  const before = entryRow();
  const r = await A.assistEntry(uid, { call: f.call, hasKey: () => true });
  assert.deepEqual([r.draft, r.outcome.drafted, r.outcome.reason, r.outcome.cost_usd], [null, false, 'Claude declined (cyber)', 0.011]);
  assert.equal(f.calls.length, 1);
  assert.equal(spendRows().length, 1);
  assert.equal(entryRow(), before);
});

test('success: the draft comes back and the entry is untouched, byte for byte; one spend row', async () => {
  const text = 'Bought 100 at 100.00 and added 100 at 100.50.\n\nSold half at 103.00, the rest at 104.00.';
  const f = fake({ data: { trade_management: `  ${text}  ` }, model: 'claude-sonnet-5-5' });
  const before = entryRow();
  const r = await A.assistEntry(uid, { call: f.call, hasKey: () => true });
  assert.deepEqual(r.draft, { trade_management: text });
  assert.deepEqual(r.outcome, { drafted: true, reason: null, model: 'claude-sonnet-5-5', cost_usd: 0.011 });
  assert.equal(entryRow(), before, 'nothing is stored on the entry');
  const spend = spendRows();
  assert.equal(spend.length, 2);
  assert.deepEqual(spend[1], { purpose: 'playbook-assist', symbol: 'AST', model: 'claude-sonnet-5-5', input_tokens: 3000, output_tokens: 500, cost_usd: 0.011 });
  const o = f.calls[0];
  assert.deepEqual([o.maxTokens, o.fallback, o.timeoutMs, o.model], [2000, true, 60_000, process.env.PLAYBOOK_AI_MODEL?.trim() || A.PLAYBOOK_AI_DEFAULT_MODEL]);
  assert.deepEqual((o.schema as { required: string[] }).required, ['trade_management']);
  assert.match(o.system ?? '', /Trade Management/);
  for (const m of ['REVIEW-MARKER-91', 'INTUITION-MARKER-92', 'IDEA-MARKER-93']) assert.ok(!o.prompt.includes(m), m);

  // An over-long draft is cut at its last line break before 6,000 characters.
  const long = `${'a'.repeat(5000)}\n${'b'.repeat(2000)}`;
  const cut = await A.assistEntry(uid, { call: fake({ data: { trade_management: long } }).call, hasKey: () => true });
  assert.equal(cut.draft!.trade_management, 'a'.repeat(5000));
  const blank = await A.assistEntry(uid, { call: fake({ data: { trade_management: '   ' } }).call, hasKey: () => true });
  assert.deepEqual([blank.draft, blank.outcome.reason], [null, 'no usable reply (an empty draft)']);
});

test('a timeout: no draft, the estimate counted against the caps', async () => {
  const before = spendRows().length;
  const f = fake(async () => { throw Object.assign(new Error('timeout of 60000ms exceeded'), { code: 'ECONNABORTED' }); });
  const r = await A.assistEntry(uid, { call: f.call, hasKey: () => true });
  assert.equal(r.outcome.drafted, false);
  assert.match(r.outcome.reason!, /^Claude call failed: timeout of 60000ms exceeded \(timed out: the estimate was counted against the caps\)$/);
  const rows = spendRows();
  assert.equal(rows.length, before + 1);
  const last = rows[rows.length - 1];
  assert.deepEqual([last.input_tokens, last.output_tokens], [0, 0]);
  assert.ok(last.cost_usd > 0 && last.cost_usd === r.outcome.cost_usd, 'the estimate');
  const failed = await A.assistEntry(uid, { call: fake(async () => { throw new Error('socket hang up'); }).call, hasKey: () => true });
  assert.deepEqual([failed.outcome.reason, spendRows().length], ['Claude call failed: socket hang up', before + 1]);
});

test('one call per entry at a time', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fake(async () => { await gate; return { data: { trade_management: 'Drafted once.' }, stopReason: 'end_turn', refusal: null, model: 'claude-sonnet-5-5', usage }; });
  const a = A.assistEntry(uid, { call: f.call, hasKey: () => true });
  const b = A.assistEntry(uid, { call: f.call, hasKey: () => true });
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(f.calls.length, 1);
  assert.equal(ra, rb);
  assert.equal(ra.draft!.trade_management, 'Drafted once.');
});

test('an unlinked entry is a 409, an unknown one a 404', async () => {
  const loose = (await req('POST', '/api/playbook/entries', { title: 'Loose', manual_symbol: 'LSE' })).json;
  const f = fake({});
  await assert.rejects(A.assistEntry(loose.uid, { call: f.call, hasKey: () => true }), (e: { status?: number; message?: string }) =>
    e.status === 409 && e.message === 'link a trade to this entry first: the draft is written from its fills');
  await assert.rejects(A.assistEntry('no-such-uid', { call: f.call, hasKey: () => true }), (e: { status?: number }) => e.status === 404);
  assert.equal(f.calls.length, 0);
  // The route answers both before any key check.
  const r409 = await req('POST', `/api/playbook/entries/${loose.uid}/assist`);
  assert.deepEqual([r409.status, r409.json.error], [409, 'link a trade to this entry first: the draft is written from its fills']);
  assert.equal((await req('POST', '/api/playbook/entries/no-such-uid/assist')).status, 404);
  assert.equal((await req('GET', '/api/playbook/entries/no-such-uid/similar')).status, 404);
  assert.equal((await req('GET', `/api/playbook/entries/${loose.uid}/similar?limit=0`)).status, 400);
});

test('similar entries: same setup and ticker beat a shared tag; below 2 is left out; deterministic', async () => {
  const setupId = (await req('POST', '/api/playbook/setups', { name: 'Gap and go' })).json.id;
  const tag = Number((await req('POST', '/api/reportcard/tags', { name: 'chased entry', kind: 'bad' })).json.id);
  const mk = async (title: string, body: Record<string, unknown>, tags: number[] = []) => {
    const e = (await req('POST', '/api/playbook/entries', { title, ...body })).json;
    if (tags.length) await req('PUT', `/api/playbook/entries/${e.uid}/tags`, { tag_ids: tags });
    return e.uid as string;
  };
  const me = await mk('Me', { setup_id: setupId, manual_symbol: 'NVDA', timeframe: 'swing', manual_direction: 'long', session_date: '2026-11-20' }, [tag]);
  const twin = await mk('Twin', { setup_id: setupId, manual_symbol: 'nvda', session_date: '2026-11-02' });
  const tagged = await mk('Tagged', { manual_symbol: 'AMD', timeframe: 'swing', session_date: '2026-11-19' }, [tag]);
  const weak = await mk('Weak', { manual_symbol: 'TSLA', session_date: '2026-11-21' }, [tag]);
  const list = SIM.similarEntries(me);
  assert.deepEqual(list.map((x) => x.title), ['Twin', 'Tagged']);
  assert.deepEqual([list[0].uid, list[0].score, list[0].why], [twin, 5, ['same setup', 'same ticker']]);
  assert.deepEqual([list[1].uid, list[1].score, list[1].why], [tagged, 2, ['tag "chased entry"', 'same timeframe']]);
  assert.ok(!list.some((x) => x.uid === weak), 'a shared tag alone scores 1');
  assert.deepEqual(SIM.similarEntries(me), list);
  assert.deepEqual(SIM.similarEntries(me, 1).map((x) => x.title), ['Twin']);
  const viaRoute = await req('GET', `/api/playbook/entries/${me}/similar?limit=1`);
  assert.deepEqual(viaRoute.json.map((x: { uid: string }) => x.uid), [twin]);
  assert.deepEqual(Object.keys(viaRoute.json[0]).sort(), ['grade', 'net_pnl', 'r', 'score', 'session_date', 'setup_name', 'symbol', 'title', 'uid', 'why']);
  assert.ok(Array.isArray((await A.assistEntry(uid, { call: fake({}).call, hasKey: () => false })).similar));
});
