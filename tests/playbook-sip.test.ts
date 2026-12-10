import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`. Fills go in through
// applyTradeSync (the brokers' own payloads); the checklist rows through the
// frozen DDL directly. No network: charts are read cachedOnly.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-sip-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TSOrder } from '../src/brokers/tradestation/orders';
import type { SchwabTransaction } from '../src/brokers/schwab/transactions';
import type { TradeSummary } from '../src/playbook/trade-types';
import type { DailyBar } from '../src/ideas/types';
import type { ChecklistDigest } from '../src/checklist/types';

const TS_R = '10000001';
const SC_M = '20000002';

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let T: typeof import('../src/playbook/trades-data');
let RV: typeof import('../src/playbook/reviews');
let EN: typeof import('../src/playbook/entries');
let PF: typeof import('../src/playbook/prefill');

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  T = await import('../src/playbook/trades-data');
  RV = await import('../src/playbook/reviews');
  EN = await import('../src/playbook/entries');
  PF = await import('../src/playbook/prefill');
  T.setMarksLoader(async () => null);
  const { applyTradeSync } = await import('../src/history/trade-sync');
  applyTradeSync({
    today: '2026-11-24',
    tradestation: { windowStart: '2026-01-01', orders: tsOrders(), completeAccounts: [TS_R] },
    schwab: { windowStart: '2026-01-01', txns: scTxns(), completeAccounts: [SC_M] },
  });
  seedChecklist();
  seedBars();
});

after(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── Broker payloads ──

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

// Monday 2026-11-23 (EST): 10:00 ET = 15:00Z, 11:00 ET = 16:00Z.
let oid = 5000;
function roundTrip(sym: string, open: number, close: number, o: { short?: boolean; qty?: number; option?: boolean; day?: string } = {}): TSOrder[] {
  const day = o.day ?? '2026-11-23';
  const qty = o.qty ?? 100;
  return [
    tso(String(++oid), `${day}T15:00:00Z`, [{ sym, option: o.option, oc: 'Open', side: o.short ? 'SellShort' : 'Buy', qty, px: open }]),
    tso(String(++oid), `${day}T16:00:00Z`, [{ sym, option: o.option, oc: 'Close', side: o.short ? 'BuyToCover' : 'Sell', qty, px: close }]),
  ];
}

function tsOrders(): TSOrder[] {
  return [
    ...roundTrip('AAA', 100, 103),            // SIP stop 98 (set 08:00), review stop 99: the SIP's
    ...roundTrip('BBB', 50, 51),              // no row: the review's 49
    ...roundTrip('CCC', 20, 21),              // neither: no stop
    ...roundTrip('DDD', 100, 104),            // SIP stop 98, typed risk $400
    ...roundTrip('EEE', 50, 51),              // the row's stop set at 10:05, after the 10:00 entry; review 49
    ...roundTrip('FFF', 50, 51),              // set after, no review
    ...roundTrip('GGG', 50, 52),              // set at 09:59, a minute before
    ...roundTrip('HHH', 50, 51),              // active row with a stop, stop_set_at NULL
    ...roundTrip('JJJ', 30, 29, { short: true }),   // a long plan; the trade is short
    ...roundTrip('KKK', 30, 29, { short: true }),   // an 'either' plan
    ...roundTrip('LLL', 50, 51),              // a suggested row
    ...roundTrip('MMM', 50, 51),              // a dismissed row
    ...roundTrip('NNN', 50, 51),              // the row is on Tuesday's checklist
    ...roundTrip('ES', 70, 71),               // Eversource: never the /ES row
    ...roundTrip('OLD', 10, 11, { day: '2026-11-20' }),
    ...roundTrip('III 261218C50', 3, 4, { option: true, qty: 2 }),  // an option on a planned underlying
  ];
}

const sct = (id: number, symbol: string, effect: 'OPENING' | 'CLOSING', amount: number, price: number, time: string, orderId: number, mult: number): SchwabTransaction => ({
  activityId: id, time, type: 'TRADE', status: 'VALID', subAccount: 'CASH', tradeDate: time,
  netAmount: -amount * price * mult, description: `${symbol} trade`, accountNumber: SC_M, orderId,
  transferItems: [{ instrument: { symbol, assetType: 'FUTURE' }, positionEffect: effect, amount, cost: -amount * price * mult, price }],
});
const scTxns = (): SchwabTransaction[] => [
  sct(7001, '/MNQZ26', 'OPENING', 1, 21_000, '2026-11-23T15:00:00+0000', 910001, 2),
  sct(7002, '/MNQZ26', 'CLOSING', -1, 21_050, '2026-11-23T16:00:00+0000', 910002, 2),
];

// ── The checklist, through the frozen DDL ──

const AT = '2026-11-23T12:30:00.000Z';
let sipId = 0;
function seedChecklist(): void {
  const db = getDb();
  const tpl = Number(db.prepare(`INSERT INTO checklist_templates (kind, version, created_at, updated_at) VALUES ('daily', 1, ?, ?)`).run(AT, AT).lastInsertRowid);
  const item = (key: string, section: string, label: string, type: 'auto' | 'manual' | 'hybrid', input: string, sort: number) =>
    Number(db.prepare(`INSERT INTO checklist_items (template_id, template_kind, item_key, section, label, item_type, source_key, input_kind, options_json, sort_order, enabled, origin, created_at, updated_at)
      VALUES (?, 'daily', ?, ?, ?, ?, ?, ?, ?, ?, 1, 'seed', ?, ?)`).run(tpl, key, section, label, type, type === 'manual' ? null : key, input,
      input === 'choice' ? JSON.stringify(['uptrend', 'downtrend', 'range', 'volatile']) : null, sort, AT, AT).lastInsertRowid);
  const items = {
    index: item('index_vs_dma', 'A', 'Indexes vs 20 / 50 / 200-day', 'auto', 'none', 10),
    breadth: item('breadth', 'A', 'Breadth', 'hybrid', 'text', 40),
    regime: item('regime', 'A', 'Regime', 'manual', 'choice', 80),
    drivers: item('drivers', 'A', "What's driving the market", 'manual', 'text', 90),
    econ: item('econ_today', 'B', 'Economic releases today', 'auto', 'none', 10),
  };
  const session = (date: string, o: { bias?: string; conviction?: number; plan?: string } = {}) =>
    Number(db.prepare(`INSERT INTO checklist_sessions (kind, session_date, template_id, template_version, user_bias, user_conviction, game_plan, created_by, created_at, updated_at)
      VALUES ('daily', ?, ?, 1, ?, ?, ?, 'cron', ?, ?)`).run(date, tpl, o.bias ?? null, o.conviction ?? null, o.plan ?? null, AT, AT).lastInsertRowid);
  const mon = session('2026-11-23', { bias: 'risk_off', conviction: 3, plan: 'Trade only A-list names.' });
  const tue = session('2026-11-24');
  const resp = (sid: number, date: string, itemId: number, key: string, auto: unknown, user: string | null) =>
    db.prepare(`INSERT INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key, auto_value_json, auto_at, user_value)
      VALUES (?, ?, 'daily', ?, ?, ?, ?, ?)`).run(sid, itemId, date, key, auto == null ? null : JSON.stringify(auto), auto == null ? null : AT, user);
  const reading = (lines: { label: string; value: string }[], asOf = AT) => ({ asOf, basis: 'settled 2026-11-20 close', lines, data: {}, notes: [], stale: false });
  // Friday's settled close (16:00 ET): the Big Picture says so.
  resp(mon, '2026-11-23', items.index, 'index_vs_dma', reading([{ label: 'SPY', value: '690.63 · 20d −3.1%' }, { label: 'QQQ', value: '600.00 · 20d +1.0%' }], '2026-11-20T21:00:00.000Z'), null);
  resp(mon, '2026-11-23', items.breadth, 'breadth', { asOf: AT, error: 'tracked universe unavailable' }, null);
  resp(mon, '2026-11-23', items.regime, 'regime', null, 'range');
  resp(mon, '2026-11-23', items.drivers, 'drivers', null, 'Rates and\nthe Fed');
  resp(mon, '2026-11-23', items.econ, 'econ_today', reading([{ label: '8:30 AM', value: 'Claims' }]), null);
  resp(tue, '2026-11-24', items.regime, 'regime', null, null);

  const before = '2026-11-23T13:00:00.000Z';   // 08:00 ET
  sip(mon, '2026-11-23', 'AAA', {
    direction: 'long', stop: 98, stop_set_at: before, targets: [106, 110], a_list: 1, catalyst: 'Earnings beat', catalyst_kind: 'earnings',
    gap_pct: 4.2, rvol: 1.8, levels_json: JSON.stringify({ pdh: 101, pdl: 97.5, pdc: 99, pmh: 102.25, pml: null }),
    entry_plan: 'Buy stop 100.10', size: '100 sh', invalidation: 'Back under 98', resembles_text: 'ORB',
  });
  sip(mon, '2026-11-23', 'DDD', { direction: 'long', stop: 98, stop_set_at: before });
  sip(mon, '2026-11-23', 'EEE', { direction: 'long', stop: 49.5, stop_set_at: '2026-11-23T15:05:00.000Z' });
  sip(mon, '2026-11-23', 'FFF', { direction: 'long', stop: 49.5, stop_set_at: '2026-11-23T15:05:00.000Z' });
  sip(mon, '2026-11-23', 'GGG', { direction: 'long', stop: 49, stop_set_at: '2026-11-23T14:59:00.000Z', catalyst: 'Gap +2%' });
  sip(mon, '2026-11-23', 'HHH', { direction: 'long', stop: 49, stop_set_at: null });
  sip(mon, '2026-11-23', 'JJJ', { direction: 'long', stop: 31, stop_set_at: before });
  sip(mon, '2026-11-23', 'KKK', { direction: 'either', stop: 31, stop_set_at: before });
  sip(mon, '2026-11-23', 'LLL', { status: 'suggested', direction: 'long', stop: 49, stop_set_at: before });
  sip(mon, '2026-11-23', 'MMM', { status: 'dismissed', direction: 'long', stop: 49, stop_set_at: before });
  sip(tue, '2026-11-24', 'NNN', { direction: 'long', stop: 49, stop_set_at: before });
  sip(mon, '2026-11-23', '/ES', { direction: 'long', stop: 6_900, stop_set_at: before });
  sip(mon, '2026-11-23', '/NQ', { direction: 'long', stop: 20_950, stop_set_at: before });
  sip(mon, '2026-11-23', 'III', { direction: 'long', stop: 48, stop_set_at: before, targets: [55] });
}

function sip(sessionId: number, date: string, ticker: string, o: Record<string, unknown>): void {
  const cols = { status: 'active', source: 'user', a_list: 0, ...o, targets_json: JSON.stringify(o.targets ?? []) } as Record<string, unknown>;
  delete cols.targets;
  const keys = Object.keys(cols);
  getDb().prepare(`INSERT INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, sort_order, created_at, updated_at, ${keys.join(', ')})
    VALUES (?, ?, 'daily', ?, ?, ?, ?, ?, ${keys.map(() => '?').join(', ')})`)
    .run(`sip-${++sipId}`, sessionId, date, ticker, sipId * 10, AT, AT, ...keys.map((k) => cols[k] as never));
}

/** AAA rising a point a day (high/low ±1) to 11-20; SPY flat. */
function seedBars(): void {
  const ins = getDb().prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const end = Date.parse('2026-11-20T12:00:00Z');
  for (let i = 0; i < 260; i++) {
    const date = new Date(end - (259 - i) * 86_400_000).toISOString().slice(0, 10);
    const c = 100 + i;
    ins.run('AAA', date, c, c + 1, c - 1, c, 1e6);
    ins.run('SPY', date, 500, 501, 499, 500, 1e7);
  }
}

// ── Helpers ──

async function tradeOf(symbol: string): Promise<TradeSummary> {
  const t = T.listTrades({ limit: 2000 }).trades.find((x) => x.symbol === symbol);
  assert.ok(t, `no trade in ${symbol}`);
  return t;
}

// ── The planned stop (C2, C4) ──

test('the stop order is Stocks in Play → review → none', async () => {
  RV.upsertReview((await tradeOf('AAA')).key, { planned_stop: 99 });
  RV.upsertReview((await tradeOf('BBB')).key, { planned_stop: 49 });
  const a = await tradeOf('AAA');
  assert.deepEqual([a.planned_stop, a.stop_source, a.risk_usd, a.r], [98, 'sip', 200, 1.5], 'the morning plan wins over a stop typed at review');
  assert.equal(a.review!.planned_stop, 99, 'the review keeps its own stop');
  assert.deepEqual([a.sip!.ticker, a.sip!.session_date, a.sip!.a_list], ['AAA', '2026-11-23', true]);
  const b = await tradeOf('BBB');
  assert.deepEqual([b.planned_stop, b.stop_source, b.risk_usd, b.r], [49, 'review', 100, 1]);
  assert.equal(b.sip, null);
  const c = await tradeOf('CCC');
  assert.deepEqual([c.planned_stop, c.stop_source, c.r, c.risk_note], [null, null, null, 'no_stop']);
});

test('a typed risk $ overrides a Stocks in Play stop', async () => {
  RV.upsertReview((await tradeOf('DDD')).key, { planned_risk_usd: 400 });
  const d = await tradeOf('DDD');
  assert.deepEqual([d.planned_stop, d.stop_source, d.risk_usd, d.r], [98, 'sip', 400, 1]);
});

test('only a stop planned before the entry counts: after it, the review\'s, else none; a minute before is used; no time set is not', async () => {
  RV.upsertReview((await tradeOf('EEE')).key, { planned_stop: 49 });
  const e = await tradeOf('EEE');
  assert.deepEqual([e.planned_stop, e.stop_source, e.risk_usd], [49, 'review', 100]);
  assert.equal(e.sip!.stop_set_at, '2026-11-23T15:05:00.000Z', 'the row is still shown');
  const f = await tradeOf('FFF');
  assert.deepEqual([f.planned_stop, f.stop_source, f.r, f.risk_note], [null, null, null, 'no_stop']);
  const g = await tradeOf('GGG');
  assert.deepEqual([g.planned_stop, g.stop_source, g.risk_usd, g.r], [49, 'sip', 100, 2]);
  const h = await tradeOf('HHH');
  assert.deepEqual([h.planned_stop, h.stop_source], [null, null]);
});

test('direction, status and session: a long plan on a short trade, suggested and dismissed rows, another day\'s row', async () => {
  const j = await tradeOf('JJJ');
  assert.equal(j.direction, 'short');
  assert.deepEqual([j.planned_stop, j.stop_source, j.sip?.direction], [null, null, 'long'], 'shown, not used');
  const k = await tradeOf('KKK');
  assert.deepEqual([k.planned_stop, k.stop_source, k.risk_usd], [31, 'sip', 100], "an 'either' plan fits a short");
  for (const s of ['LLL', 'MMM', 'NNN']) {
    const t = await tradeOf(s);
    assert.deepEqual([t.sip, t.planned_stop, t.stop_source], [null, null, null], s);
  }
});

test('futures by family: /MNQZ26 takes the /NQ row; the stock ES never matches /ES', async () => {
  const mnq = await tradeOf('/MNQZ26');
  assert.equal(mnq.session, '2026-11-23');
  assert.deepEqual([mnq.planned_stop, mnq.stop_source, mnq.sip!.ticker], [20_950, 'sip', '/NQ']);
  assert.equal(mnq.risk_usd, 50 * 1 * (mnq.multiplier ?? 0));
  const es = await tradeOf('ES');
  assert.deepEqual([es.sip, es.stop_source], [null, null]);
});

test('an option on a planned underlying shows the row, never takes its stop, and draws it on the underlying chart', async () => {
  const opt = await tradeOf('III 261218C50');
  assert.deepEqual([opt.sip?.ticker, opt.stop_source, opt.planned_stop], ['III', null, null]);
  RV.upsertReview(opt.key, { planned_stop: 2.5 });
  const reviewed = await tradeOf('III 261218C50');
  assert.deepEqual([reviewed.stop_source, reviewed.planned_stop], ['review', 2.5], "the option's own premium stop");
  const { buildTradeChart } = await import('../src/playbook/chart');
  const trade = T.getTrade(opt.key)!;
  const chart = await buildTradeChart(trade, { cachedOnly: true, now: new Date('2026-11-24T15:00:00Z'), fetcher: async () => { throw new Error('no TradeStation in tests'); } });
  assert.equal(chart.price_basis, 'underlying');
  const lines = Object.values(chart.panels).flatMap((p) => p!.lines);
  assert.ok(lines.length > 0);
  const plan = lines.filter((l) => l.underlying_level);
  assert.deepEqual([...new Set(plan.map((l) => `${l.kind}:${l.label}:${l.price}`))].sort(), ['stop:plan stop (underlying):48', 'target:plan target (underlying):55']);
  assert.ok(!lines.some((l) => l.price === 2.5), 'the premium stop is not drawn on the underlying');
});

test('the chart of a stock with a SIP stop labels it the plan; the row\'s target stands in for a review target', async () => {
  const { buildTradeChart } = await import('../src/playbook/chart');
  const chart = await buildTradeChart(T.getTrade((await tradeOf('AAA')).key)!, { cachedOnly: true, now: new Date('2026-11-24T15:00:00Z'), fetcher: async () => { throw new Error('no TradeStation in tests'); } });
  const lines = Object.values(chart.panels).flatMap((p) => p!.lines);
  assert.ok(lines.some((l) => l.kind === 'stop' && l.label === 'stop (plan)' && l.price === 98 && !l.underlying_level));
  assert.ok(lines.some((l) => l.kind === 'target' && l.price === 106));
});

// ── Regime (C9) ──

test('regime: the session\'s daily checklist regime on trades and entries, and the entries filter', async () => {
  assert.equal((await tradeOf('AAA')).regime, 'range');
  assert.equal((await tradeOf('OLD')).regime, null);
  const monday = EN.createEntry({ title: 'Monday', session_date: '2026-11-23' });
  const friday = EN.createEntry({ title: 'Friday', session_date: '2026-11-20' });
  const undated = EN.createEntry({ title: 'Undated' });
  assert.deepEqual([monday.regime, friday.regime, undated.regime], ['range', null, null]);
  const titles = (q: Record<string, unknown>) => EN.listEntries(EN.cleanEntryFilter(q)).map((e) => e.title).sort();
  assert.deepEqual(titles({ regime: 'range' }), ['Monday']);
  assert.ok(titles({ regime: 'none' }).includes('Friday') && titles({ regime: 'none' }).includes('Undated'));
  assert.ok(!titles({ regime: 'none' }).includes('Monday'));
  assert.deepEqual(titles({ regime: 'uptrend' }), []);
  assert.throws(() => EN.cleanEntryFilter({ regime: 'sideways' }), (e: { status?: number }) => e.status === 400);
  for (const uid of [monday.uid, friday.uid, undated.uid]) EN.deleteEntry(uid);
});

// ── Pre-fills (C2) ──

const BIG_PICTURE = [
  '*From the morning checklist, 2026-11-23* · regime **range** · bias **risk off** 3/5',
  '',
  '- **Indexes vs 20 / 50 / 200-day:** SPY: 690.63 · 20d −3.1%; QQQ: 600.00 · 20d +1.0% (11-20 close)',
  "- **What's driving the market:** Rates and the Fed",
  '',
  '**Game plan:** Trade only A-list names.',
].join('\n');
const IN_PLAY_AAA = [
  '*In play on the 2026-11-23 checklist* · **AAA** long · A-list',
  '',
  '- Catalyst: Earnings beat (earnings)',
  '- Gap +4.2% · RVOL 1.8',
  '- Levels: PDH 101.00 · PDL 97.50 · PDC 99.00 · PMH 102.25',
  '- Plan: Buy stop 100.10 · stop 98.00 · targets 106.00, 110.00 · size 100 sh',
  '- Invalidation: Back under 98',
  '- Resembles: ORB',
].join('\n');

test('bigPictureMarkdown: an error reading and a stored "not signed in" or "no quote" line never reach the Big Picture', () => {
  // Readings stored before the sources moved these to notes (the window test's M1); an AutoError reaches the digest with no lines.
  const item = (item_key: string, label: string, lines: string[], user_value: string | null = null) => ({ section: 'A' as const, item_key, label, lines, user_value });
  const digest: ChecklistDigest = {
    session_id: 1, session_date: '2026-11-23', user_bias: null, user_conviction: null, game_plan: null, regime: null, locked_at: null, sip: [],
    items: [
      item('vol', 'VIX, VIX/VIX3M, VVIX', []),
      item('cross_asset', '10Y, dollar, crude, gold, BTC overnight', ['10Y yield: 4.91% · −14 bp (cash)', 'Crude (USO): no quote', '/ZN: futures quotes failed: 502']),
      item('es_nq_overnight', 'ES / NQ overnight gap and range', ['/ES: TradeStation not signed in', '/NQ: TradeStation not signed in']),
      item('key_levels', 'Key SPY / ES levels', ['SPY 11-20: H 718.29 · L 686.75 · C 690.63', '/ES: TradeStation not signed in'], 'watching 690'),
    ],
  };
  assert.equal(PF.bigPictureMarkdown(digest), [
    '*From the morning checklist, 2026-11-23*',
    '',
    '- **10Y, dollar, crude, gold, BTC overnight:** 10Y yield: 4.91% · −14 bp (cash)',
    '- **Key SPY / ES levels:** SPY 11-20: H 718.29 · L 686.75 · C 690.63 · watching 690',
  ].join('\n'));
  // Nothing but missing values and no answers: nothing to pre-fill.
  assert.equal(PF.bigPictureMarkdown({ ...digest, items: [digest.items[0], digest.items[2]] }), null);

  // Each reading keeps its as-of: Friday's close, this morning's quote, a weekend quote marked stale. Never on a
  // reading whose every line was dropped, nor on the typed answer.
  const dated: ChecklistDigest = {
    ...digest,
    items: [
      { ...item('crash_risk', 'Crash Risk Index', ['Index: 72 · High']), as_of: '2026-11-20T21:00:00.000Z', stale: false },
      { ...item('cross_asset', '10Y, dollar, crude, gold, BTC overnight', ['Gold /GC: 3,580.30 · +1.85%']), as_of: '2026-11-23T13:47:00.000Z', stale: false },
      { ...item('es_nq_overnight', 'ES / NQ overnight gap and range', ['/ES: 6,950.00 · +70.00 (+1.02%)']), as_of: '2026-11-20T21:59:00.000Z', stale: true },
      { ...item('key_levels', 'Key SPY / ES levels', ['/ES: TradeStation not signed in'], 'watching 690'), as_of: '2026-11-20T21:00:00.000Z', stale: true },
    ],
  };
  assert.equal(PF.bigPictureMarkdown(dated), [
    '*From the morning checklist, 2026-11-23*',
    '',
    '- **Crash Risk Index:** Index: 72 · High (11-20 close)',
    '- **10Y, dollar, crude, gold, BTC overnight:** Gold /GC: 3,580.30 · +1.85% (08:47 ET)',
    '- **ES / NQ overnight gap and range:** /ES: 6,950.00 · +70.00 (+1.02%) (11-20 16:59 ET, stale)',
    '- **Key SPY / ES levels:** watching 690',
  ].join('\n'));
});

test('taMarkdown: the trend, then each entry-day reading, every null part left out', () => {
  const base = { session: '2026-11-20', trend: 'up' as const, withTrend: 'with' as const, extensionAtr: 1.34, gapPct: 2.06, rsVsSpy: 4.2, nearExtreme: true, pattern: 'breakout' as const };
  assert.deepEqual(PF.taMarkdown(base), {
    ta_long: '*Computed from the daily chart at the 2026-11-20 close*\n\nTrend **up** (close vs the 50- and 200-day), with the trade.',
    ta_short: '10 EMA distance +1.3 ATR · gap +2.1% · 20-day RS vs SPY +4.2 pts · at the 20-day extreme · pattern: breakout',
  });
  const sparse = PF.taMarkdown({ ...base, trend: 'down', withTrend: 'against', extensionAtr: -0.5, gapPct: null, rsVsSpy: null, nearExtreme: false, pattern: null });
  assert.equal(sparse.ta_long, '*Computed from the daily chart at the 2026-11-20 close*\n\nTrend **down** (close vs the 50- and 200-day), against the trade.');
  assert.equal(sparse.ta_short, '10 EMA distance −0.5 ATR');
  assert.equal(PF.taMarkdown({ ...base, withTrend: null, extensionAtr: null, gapPct: null, rsVsSpy: null, nearExtreme: null, pattern: null }).ta_short, null);
});

test('promote pre-fills Big Picture, Intraday Fundamentals and TA exactly', async () => {
  const a = await tradeOf('AAA');
  const entry = RV.promoteTrade(a.key, {});
  assert.equal(entry.big_picture, BIG_PICTURE);
  assert.equal(entry.intraday_fundamentals, IN_PLAY_AAA);
  assert.equal(entry.ta_long, '*Computed from the daily chart at the 2026-11-20 close*\n\nTrend **up** (close vs the 50- and 200-day), with the trade.');
  assert.match(entry.ta_short ?? '', /^10 EMA distance \+2\.\d ATR · 20-day RS vs SPY \+5\.9 pts · at the 20-day extreme · pattern: breakout$/);
  assert.equal(entry.ta_short, PF.taMarkdown(PF.chartForTrade(T.getTrade(a.key)!)!).ta_short);
  assert.match(entry.trade_management ?? '', /^\*\*Fills\*\*/, 'the fill timeline as before');
});

test('link fills only the sections the entry left empty', async () => {
  const mine = EN.createEntry({ title: 'GGG notes', big_picture: 'my own words', intraday_fundamentals: '   ', ta_long: null });
  assert.equal(mine.intraday_fundamentals, null, 'blank is stored as empty');
  const linked = RV.linkEntryTrade(mine.uid, { trade_key: (await tradeOf('GGG')).key });
  assert.equal(linked.big_picture, 'my own words', 'never replaced');
  assert.equal(linked.intraday_fundamentals, [
    '*In play on the 2026-11-23 checklist* · **GGG** long', '', '- Catalyst: Gap +2%', '- stop 49.00',
  ].join('\n'));
  assert.equal(linked.ta_long, null, 'no stored bars for GGG: nothing to fill');
});

test("link replaces an untouched pre-fill from the entry's own date with the trade's session, never typed text", async () => {
  // Written on Tuesday about Monday's trade: Tuesday's NNN row was pre-filled, then the link moves the entry to 11-23.
  const fresh = EN.createEntry({ session_date: '2026-11-24', manual_symbol: 'NNN' });
  assert.match(fresh.intraday_fundamentals ?? '', /2026-11-24 checklist\* · \*\*NNN\*\*/);
  const linked = RV.linkEntryTrade(fresh.uid, { trade_key: (await tradeOf('DDD')).key });
  assert.equal(linked.session_date, '2026-11-23');
  assert.equal(linked.big_picture, BIG_PICTURE, "Monday's Big Picture, not Tuesday's (which had none)");
  assert.match(linked.intraday_fundamentals ?? '', /^\*In play on the 2026-11-23 checklist\* · \*\*DDD\*\* long/);

  const typed = EN.createEntry({ session_date: '2026-11-24', manual_symbol: 'NNN' });
  EN.updateEntry(typed.uid, { intraday_fundamentals: 'NNN ran on the open; I chased it.' });
  const kept = RV.linkEntryTrade(typed.uid, { trade_key: (await tradeOf('EEE')).key });
  assert.equal(kept.intraday_fundamentals, 'NNN ran on the open; I chased it.', 'the trader\'s words stay');
  assert.equal(kept.big_picture, BIG_PICTURE);
});

test('create pre-fills only the keys the body leaves out; an explicit null stays null', () => {
  const full = EN.createEntry({ session_date: '2026-11-23', manual_symbol: 'aaa' });
  assert.deepEqual([full.big_picture, full.intraday_fundamentals], [BIG_PICTURE, IN_PLAY_AAA]);
  const partial = EN.createEntry({ session_date: '2026-11-23', manual_symbol: 'AAA', big_picture: null, intraday_fundamentals: 'typed' });
  assert.deepEqual([partial.big_picture, partial.intraday_fundamentals], [null, 'typed']);
  const noSymbol = EN.createEntry({ session_date: '2026-11-23' });
  assert.deepEqual([noSymbol.big_picture, noSymbol.intraday_fundamentals], [BIG_PICTURE, null]);
  const noSession = EN.createEntry({ manual_symbol: 'AAA' });
  assert.deepEqual([noSession.big_picture, noSession.intraday_fundamentals], [null, null]);
  const tuesday = EN.createEntry({ session_date: '2026-11-24', manual_symbol: 'NNN' });
  assert.equal(tuesday.big_picture, null, 'a session with nothing to say');
  assert.match(tuesday.intraday_fundamentals ?? '', /^\*In play on the 2026-11-24 checklist\* · \*\*NNN\*\* long/);
  const nq = EN.createEntry({ session_date: '2026-11-23', manual_symbol: '/MNQZ26' });
  assert.match(nq.intraday_fundamentals ?? '', /\*\*\/NQ\*\* long/, 'a micro matches its root\'s row');
});

test('the shapes: every TradeSummary carries the four Phase 3 fields, every entry summary its regime', async () => {
  for (const t of T.listTrades({ limit: 2000 }).trades) {
    for (const k of ['planned_stop', 'stop_source', 'sip', 'regime'] as const) assert.ok(k in t, `${t.symbol} ${k}`);
  }
  for (const e of EN.listEntries()) assert.ok('regime' in e);
});
