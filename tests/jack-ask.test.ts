import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import: static imports are hoisted, so every
// src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-ask-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

let A: typeof import('../src/jack/ask');
let getDb: typeof import('../src/db/schema').getDb;
let setSetting: typeof import('../src/db/settings').setSetting;

before(async () => {
  A = await import('../src/jack/ask');
  ({ getDb } = await import('../src/db/schema'));
  ({ setSetting } = await import('../src/db/settings'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
  setSetting('jackLlmDailyCap', null);
  setSetting('jackLlmMonthlyCap', null);
});

after(() => {
  try { getDb().close(); } catch { /* ignore */ }
});

type Body = Record<string, unknown> & { messages: { role: string; content: unknown }[] };
type Resp = import('../src/jack/ask').ApiResponse;

/** A fake Messages API: replays `responses` in order and keeps every request body. */
function fakeApi(responses: Resp[] | ((i: number) => Resp)) {
  const bodies: Body[] = [];
  const post = async (body: Record<string, unknown>): Promise<Resp> => {
    // Snapshot: runAsk keeps appending to the same messages array.
    bodies.push(JSON.parse(JSON.stringify(body)) as Body);
    const i = bodies.length - 1;
    const r = typeof responses === 'function' ? responses(i) : responses[i];
    if (!r) throw new Error(`no scripted response #${i}`);
    return r;
  };
  return { post, bodies };
}

const usage = { input_tokens: 1000, output_tokens: 200 };
const toolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({ type: 'tool_use', id, name, input });
const text = (t: string) => ({ type: 'text', text: t });

const fakeTools = (): import('../src/jack/ask').AskTool[] => [
  { name: 'alpha', description: 'a', input_schema: { type: 'object', properties: {} }, run: async (i) => `alpha got ${JSON.stringify(i)}` },
  { name: 'beta', description: 'b', input_schema: { type: 'object', properties: {} }, run: async () => { throw new Error('beta broke'); } },
];

const askSpendRows = () => (getDb().prepare("SELECT COUNT(*) AS n FROM jack_llm_spend WHERE purpose = 'ask'").get() as { n: number }).n;

test('tool loop: parallel calls answered in one message, assistant content passed back unchanged', async () => {
  const thinking = { type: 'thinking', thinking: '', signature: 'sig-1' };
  const first = {
    content: [thinking, toolUse('t1', 'alpha', { x: 1 }), toolUse('t2', 'beta')],
    stop_reason: 'tool_use', model: 'claude-opus-5-5', usage,
  };
  const { post, bodies } = fakeApi([
    first,
    { content: [text('**Short answer.**\n## Detail\n- one')], stop_reason: 'end_turn', model: 'claude-opus-5-5', usage },
  ]);
  const before = askSpendRows();
  const r = await A.runAsk('how risky am I?', { post, tools: fakeTools() });

  assert.equal(bodies.length, 2);
  assert.equal(bodies[0].tool_choice, undefined, 'tools stay on before the last round');
  assert.equal(bodies[0].fallbacks, 'default');
  assert.match(String(bodies[0].messages[0].content), /how risky am I\?$/);
  assert.match(String(bodies[0].messages[0].content), /^It is \d{4}-\d{2}-\d{2} \d{2}:\d{2} ET/);

  const [, assistant, results] = bodies[1].messages;
  assert.deepEqual(assistant, { role: 'assistant', content: first.content }, 'thinking + tool_use blocks round-trip as they came');
  assert.equal(results.role, 'user');
  const blocks = results.content as { type: string; tool_use_id: string; content: string; is_error?: boolean }[];
  assert.deepEqual(blocks.map((b) => [b.type, b.tool_use_id]), [['tool_result', 't1'], ['tool_result', 't2']]);
  assert.equal(blocks[0].content, 'alpha got {"x":1}');
  assert.equal(blocks[0].is_error, undefined);
  assert.equal(blocks[1].is_error, true);
  assert.match(blocks[1].content, /beta broke/);

  assert.equal(r.answer, 'Short answer.\nDetail\n- one', 'markdown is stripped for the console');
  assert.deepEqual(r.tools, ['alpha', 'beta']);
  assert.equal(r.calls, 2);
  assert.equal(r.stopped, null);
  assert.equal(r.mdPath, null, 'tests never write memos');
  assert.ok(r.costUsd > 0);
  assert.equal(askSpendRows() - before, 2, 'every model call is recorded against the JACK caps');
});

test('an unknown tool comes back as an error result, not a crash', async () => {
  const { post, bodies } = fakeApi([
    { content: [toolUse('t9', 'place_order', { symbol: 'NVDA' })], stop_reason: 'tool_use', usage },
    { content: [text('Order entry is not available in JACK.')], stop_reason: 'end_turn', usage },
  ]);
  const r = await A.runAsk('buy 100 NVDA', { post, tools: fakeTools() });
  const res = (bodies[1].messages[2].content as { content: string; is_error?: boolean }[])[0];
  assert.equal(res.is_error, true);
  assert.match(res.content, /no tool named "place_order"/);
  assert.equal(r.answer, 'Order entry is not available in JACK.');
});

test('a model that keeps calling tools gets a last round with tools off', async () => {
  const { post, bodies } = fakeApi((i) => ({ content: [toolUse(`t${i}`, 'alpha')], stop_reason: 'tool_use', usage }));
  const r = await A.runAsk('loop forever', { post, tools: fakeTools() });
  assert.equal(bodies.length, A.MAX_ROUNDS);
  assert.deepEqual(bodies[A.MAX_ROUNDS - 1].tool_choice, { type: 'none' });
  assert.ok(bodies.slice(0, -1).every((b) => b.tool_choice === undefined));
  assert.equal(r.answer, '');
  assert.match(r.stopped ?? '', /no answer after 8 model calls/);
});

test('a refusal stops with the category', async () => {
  const { post } = fakeApi([{ content: [], stop_reason: 'refusal', stop_details: { category: 'cyber', explanation: null }, usage }]);
  const r = await A.runAsk('something', { post, tools: fakeTools() });
  assert.equal(r.answer, '');
  assert.match(r.stopped ?? '', /declined \(cyber\)/);
});

test('the spend caps block a question before any call is made', async () => {
  const { post, bodies } = fakeApi([]);
  setSetting('jackLlmDailyCap', 0);
  try {
    await assert.rejects(A.runAsk('anything', { post, tools: fakeTools() }), (e: unknown) => e instanceof A.AskError && /daily AI cap/.test((e as Error).message) && /this question/.test((e as Error).message));
    assert.equal(bodies.length, 0);
  } finally {
    setSetting('jackLlmDailyCap', null);
  }
});

test('an empty question is refused without a call', async () => {
  const { post, bodies } = fakeApi([]);
  await assert.rejects(A.runAsk('   ', { post }), A.AskError);
  assert.equal(bodies.length, 0);
});

test('the real tool set is read-only and well-formed', () => {
  const names = A.TOOLS.map((t) => t.name);
  assert.equal(new Set(names).size, names.length, 'tool names are unique');
  for (const n of names) assert.doesNotMatch(n, /order(?!s$)|trade(?!_history|_check)|place|cancel|replace|submit|buy|sell|environment/i, `${n} must not look like an order tool`);
  assert.ok(names.includes('working_orders'), 'resting orders are readable');
  for (const n of ['pre_trade_check', 'held_winners', 'futures', 'discipline', 'fills', 'edge']) assert.ok(names.includes(n), `${n} is offered`);
  for (const t of A.TOOLS) {
    assert.equal((t.input_schema as { type?: string }).type, 'object', t.name);
    assert.equal((t.input_schema as { additionalProperties?: boolean }).additionalProperties, false, t.name);
    assert.ok(t.description.length > 40, `${t.name} explains itself`);
  }
  const body = A.requestBody([{ role: 'user', content: 'q' }], A.TOOLS, false);
  const sent = body.tools as Record<string, unknown>[];
  assert.ok(sent.every((t) => !('run' in t)), 'only name/description/schema go to the API');
});

test('real tools: bad input is an error result; offline tools answer from the database', async () => {
  const { post, bodies } = fakeApi([
    {
      content: [
        toolUse('s1', 'snapshot', { symbol: 'not a ticker!!' }),
        toolUse('e1', 'events', { days: 3 }),
        toolUse('c1', 'screens', {}),
        toolUse('k1', 'scan', { formula: 'rsi14 >' }),
      ],
      stop_reason: 'tool_use', usage,
    },
    { content: [text('done')], stop_reason: 'end_turn', usage },
  ]);
  await A.runAsk('check', { post });
  const res = bodies[1].messages[2].content as { tool_use_id: string; content: string; is_error?: boolean }[];
  const by = new Map(res.map((r) => [r.tool_use_id, r]));
  assert.equal(by.get('s1')?.is_error, true);
  assert.match(by.get('s1')!.content, /not a ticker/);
  assert.equal(by.get('e1')?.is_error, undefined);
  assert.match(by.get('e1')!.content, /no events at severity ≥ 2 since \d{4}-\d{2}-\d{2}/);
  assert.equal(by.get('c1')?.is_error, undefined);
  assert.equal(by.get('k1')?.is_error, true);
  assert.match(by.get('k1')!.content, /formula error at column/);
});

test('cost: cache writes and reads are priced off the input rate', () => {
  const plain = A.callCost({ content: [], stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: { input_tokens: 1_000_000, output_tokens: 0 } });
  assert.ok(Math.abs(plain.cost - 4) < 1e-9, '$4 per million input tokens');
  const cached = A.callCost({ content: [], stop_reason: 'end_turn', model: 'claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 1_000_000 } });
  assert.ok(Math.abs(cached.cost - (4 * 1.25 + 4 * 0.1)) < 1e-9);
  assert.equal(cached.inTok, 2_000_000);
  const unknown = A.callCost({ content: [], stop_reason: 'end_turn', model: 'claude-some-fallback', usage: { input_tokens: 1_000_000, output_tokens: 0 } });
  assert.ok(unknown.cost > 0, 'an unpriced fallback model is costed at the ask model\'s rate');
});

test('plainText strips markdown the console cannot show', () => {
  assert.equal(A.plainText('## Head\n\n\n\n**a** and b\n```\ncode\n```'), 'Head\n\na and b\n\ncode');
});

test('follow-ups continue the last answered conversation, append-only, for 30 minutes', async () => {
  A.clearThread();
  const now = new Date('2026-11-18T19:00:00Z');
  const first = { content: [{ type: 'thinking', thinking: '', signature: 'sig-a' }, text('PLTR is your biggest risk.')], stop_reason: 'end_turn', usage };
  const { post, bodies } = fakeApi([
    first,
    { content: [text('GEHC has no stop either.')], stop_reason: 'end_turn', usage },
  ]);
  await assert.rejects(A.runAsk('and GEHC?', { post, tools: fakeTools(), followUp: true, now }), /nothing recent to follow up/);
  await A.runAsk('what is my biggest risk?', { post, tools: fakeTools(), now });
  assert.equal(A.threadInfo(now.getTime())?.question, 'what is my biggest risk?');
  const r = await A.runAsk('and GEHC?', { post, tools: fakeTools(), followUp: true, now: new Date(now.getTime() + 5 * 60_000) });
  assert.equal(r.answer, 'GEHC has no stop either.');
  assert.match(r.question, /^\(follow-up\) and GEHC\?$/);
  const msgs = bodies[1].messages;
  assert.equal(msgs.length, 3, 'question, answer, follow-up');
  assert.match(String(msgs[0].content), /what is my biggest risk\?$/);
  assert.deepEqual(msgs[1], { role: 'assistant', content: first.content }, 'the earlier turn is resent unchanged, thinking block included');
  assert.match(String(msgs[2].content), /and GEHC\?$/);
  assert.equal(A.threadInfo(now.getTime() + 5 * 60_000)?.question, 'what is my biggest risk?', 'the thread keeps its opening question');
  await assert.rejects(A.runAsk('more?', { post, tools: fakeTools(), followUp: true, now: new Date(now.getTime() + 41 * 60_000) }), /nothing recent/);
  A.clearThread();
});

test('a question that ends without an answer leaves no thread to follow', async () => {
  A.clearThread();
  const { post } = fakeApi([{ content: [], stop_reason: 'refusal', stop_details: { category: null, explanation: null }, usage }]);
  await A.runAsk('x', { post, tools: fakeTools() });
  assert.equal(A.threadInfo(), null);
});
