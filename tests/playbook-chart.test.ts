import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/daily-five.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-chart-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { BarFetcher, RawBar } from '../src/playbook/bars';
import type { TradeChartPayload } from '../src/playbook/chart-types';
import type { FillAction, Trade, TradeFill, TradeLeg, TradeReview } from '../src/playbook/trade-types';

let B: typeof import('../src/playbook/bars');
let C: typeof import('../src/playbook/chart');
let K: typeof import('../src/playbook/chart-capture');
let TD: typeof import('../src/playbook/trades-data');
let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let server: http.Server;
let base = '';

before(async () => {
  B = await import('../src/playbook/bars');
  C = await import('../src/playbook/chart');
  K = await import('../src/playbook/chart-capture');
  TD = await import('../src/playbook/trades-data');
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  TD.setMarksLoader(async () => null);
  const { playbookRouter } = await import('../src/server/playbook');
  const { playbookChartsRouter } = await import('../src/server/playbook-charts');
  const app = express();
  app.use(express.json());
  app.use('/', playbookRouter);
  app.use('/', playbookChartsRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => {
  B?.setDefaultFetcher(null);
  server?.close();
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 2026-11-20 22:00 ET: every session through 11-20 has settled. */
const NOW = new Date('2026-11-21T03:00:00Z');

// ── A fake TradeStation ──

function minuteRaw(first: string, last: string, price: number): RawBar[] {
  const out: RawBar[] = [];
  for (let end = Date.parse(first) + 60_000; end <= Date.parse(last); end += 60_000) {
    const p = price + ((end / 60_000) % 5) * 0.1;
    out.push({ TimeStamp: new Date(end).toISOString(), Open: p, High: p + 0.5, Low: p - 0.5, Close: p + 0.1, TotalVolume: 100 });
  }
  return out;
}

function dailyRaw(first: string, last: string, price: number): RawBar[] {
  const out: RawBar[] = [];
  for (let d = first.slice(0, 10); d <= last.slice(0, 10); d = new Date(Date.parse(`${d}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    out.push({ TimeStamp: `${d}T21:00:00Z`, Open: price, High: price + 5, Low: price - 5, Close: price + 1, TotalVolume: 1000 });
  }
  return out;
}

function fake(price = 100): { fetcher: BarFetcher; calls: string[] } {
  const calls: string[] = [];
  const fetcher: BarFetcher = async (wire, params) => {
    calls.push(`${wire} ${params.unit}`);
    return params.unit === 'Daily' ? dailyRaw(params.firstdate, params.lastdate, price) : minuteRaw(params.firstdate, params.lastdate, price);
  };
  return { fetcher, calls };
}

// ── Fixture trades ──

const ACTIONS: Record<string, FillAction> = { 'equity|open|buy': 'buy', 'equity|close|sell': 'sell', 'equity|open|sell': 'short', 'equity|close|buy': 'cover' };

interface FillIn { time: string | null; et_date?: string; session: string; effect: 'open' | 'close'; side: 'buy' | 'sell'; quantity: number; price: number; action?: FillAction }

function mkLeg(o: {
  key: string; symbol: string; asset_type: 'equity' | 'option' | 'future'; broker?: 'tradestation' | 'schwab';
  direction?: 'long' | 'short'; fills: FillIn[]; multiplier?: number;
}): TradeLeg {
  const broker = o.broker ?? 'tradestation';
  const fills: TradeFill[] = o.fills.map((f, i) => {
    const kind = o.asset_type === 'option' ? 'option' : 'equity';
    const action = f.action ?? (kind === 'option'
      ? ({ 'open|buy': 'buy_to_open', 'close|sell': 'sell_to_close', 'open|sell': 'sell_to_open', 'close|buy': 'buy_to_close' } as Record<string, FillAction>)[`${f.effect}|${f.side}`]
      : ACTIONS[`equity|${f.effect}|${f.side}`]);
    return {
      fill_id: `${o.key}-${i}`, order_id: null, broker, leg_key: o.key, symbol: o.symbol, asset_type: o.asset_type,
      time: f.time, et_date: f.et_date ?? f.session, session: f.session, effect: f.effect, side: f.side, action,
      quantity: f.quantity, price: f.price, fees: 0, multiplier: o.multiplier ?? 1,
    };
  });
  const opens = fills.filter((f) => f.effect === 'open');
  const closes = fills.filter((f) => f.effect === 'close');
  const avg = (fs: TradeFill[]) => (fs.length ? fs.reduce((s, f) => s + f.price * f.quantity, 0) / fs.reduce((s, f) => s + f.quantity, 0) : null);
  return {
    key: o.key, account_id: broker === 'tradestation' ? '10000001' : '20000002', account_tag: broker === 'tradestation' ? 'TS-R' : 'SC-M', broker,
    symbol: o.symbol, asset_type: o.asset_type, underlying: o.symbol.split(' ')[0].replace(/^\//, ''), option: null,
    direction: o.direction ?? 'long', status: 'closed',
    opened_at: fills[0].time ?? fills[0].et_date, closed_at: fills[fills.length - 1].time ?? fills[fills.length - 1].et_date,
    session: fills[0].session, close_session: fills[fills.length - 1].session,
    qty_max: opens.reduce((s, f) => s + f.quantity, 0), open_qty: 0, avg_entry: avg(opens) ?? 0, avg_exit: avg(closes),
    multiplier: o.multiplier ?? 1, gross: 0, fees: 0, net: 0, flags: [], fills,
  };
}

function mkTrade(legs: TradeLeg[], o: { timeframe: 'intraday' | 'swing'; review?: Partial<TradeReview> }): Trade {
  const anchor = legs[0];
  const fills = legs.flatMap((l) => l.fills).sort((a, b) => String(a.time ?? a.et_date).localeCompare(String(b.time ?? b.et_date)));
  const one = legs.length === 1;
  const review: TradeReview | null = o.review ? {
    trade_key: anchor.key, status: 'inbox', grade: null, setup_id: null, setup_name: null, planned_stop: null, planned_target: null,
    planned_risk_usd: null, stop_source: null, note: null, tags: [], reviewed_at: null, created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-20T00:00:00Z',
    ...o.review,
  } : null;
  return {
    key: anchor.key, account_id: anchor.account_id, account_tag: anchor.account_tag, broker: anchor.broker, symbol: anchor.symbol,
    ticker: anchor.symbol, display: legs.map((l) => l.symbol).join(' + '), underlying: anchor.underlying, asset_type: anchor.asset_type,
    direction: anchor.direction, status: 'closed', timeframe: o.timeframe,
    opened_at: legs.map((l) => l.opened_at).sort()[0], closed_at: legs.map((l) => l.closed_at!).sort().at(-1)!,
    session: legs.map((l) => l.session).sort()[0], close_session: legs.map((l) => l.close_session!).sort().at(-1)!,
    hold_minutes: null, leg_count: legs.length, grouping: one ? 'single' : 'order',
    qty_max: one ? anchor.qty_max : null, avg_entry: one ? anchor.avg_entry : null, avg_exit: one ? anchor.avg_exit : null,
    multiplier: one ? anchor.multiplier : null, open_qty: one ? 0 : null,
    gross: 0, fees: 0, net: 0, mark: null, risk_usd: null, r: null, r_provisional: false, risk_note: null,
    planned_stop: o.review?.planned_stop ?? null, stop_source: o.review?.planned_stop != null ? 'review' : null, sip: null, regime: null,
    observed_stop: null, setup_suggestion: null,
    flags: [], trip_keys: [],
    fill_count: fills.length, review_state: 'history', review, entry_uid: null, legs, fills, deliveries: [],
  };
}

/** Σ marker.count + unplaced = fill_count on every panel. */
function assertCounts(p: TradeChartPayload, t: Trade) {
  for (const [id, panel] of Object.entries(p.panels)) {
    const n = panel!.markers.reduce((s, m) => s + m.count, 0) + panel!.unplaced;
    assert.equal(n, t.fill_count, `${id}: markers ${n - panel!.unplaced} + unplaced ${panel!.unplaced} ≠ ${t.fill_count} fills`);
  }
}

const nvdaDay = () => mkTrade([mkLeg({
  key: 'E|10000001|NVDA|long|nvda-1', symbol: 'NVDA', asset_type: 'equity',
  fills: [
    { time: '2026-11-20T14:41:30Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 200, price: 145.2 },
    { time: '2026-11-20T14:42:10Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 100, price: 145.5 },
    { time: '2026-11-20T15:05:10Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 300, price: 147.1 },
  ],
})], { timeframe: 'intraday', review: { planned_stop: 144, planned_target: 150 } });

// ── Payload ──

test('an intraday stock trade: m1, m5 and daily; UTC fills on their ET bars (EST); stop, target and avg lines', async () => {
  const t = nvdaDay();
  const f = fake(145);
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher });
  assert.deepEqual(Object.keys(p.panels).sort(), ['daily', 'm1', 'm5']);
  assert.equal(p.default_panel, 'm5');
  assert.equal(p.chart_symbol, 'NVDA');
  assert.equal(p.price_basis, 'same');
  assert.equal(p.complete, true);
  assert.deepEqual(p.panels.m1!.markers.map((m) => [m.time, m.text, m.on_scale]), [
    ['2026-11-20T09:41', 'B 200 @145.20', true],
    ['2026-11-20T09:42', 'B 100 @145.50', true],
    ['2026-11-20T10:05', 'S 300 @147.10', true],
  ]);
  // m5 merges per bar + leg + action.
  assert.deepEqual(p.panels.m5!.markers.map((m) => [m.time, m.count, m.quantity, m.price, m.text]), [
    ['2026-11-20T09:40', 2, 300, 145.3, 'B ×2'],
    ['2026-11-20T10:05', 1, 300, 147.1, 'S 300 @147.10'],
  ]);
  assert.deepEqual(p.panels.daily!.markers.map((m) => [m.time, m.count]), [['2026-11-20', 2], ['2026-11-20', 1]]);
  assertCounts(p, t);
  const kinds = p.panels.m1!.lines.map((l) => `${l.kind}:${l.label}:${l.price}`);
  for (const k of ['stop:stop:144', 'target:target:150', 'entry:avg in:145.3', 'exit:avg out:147.1']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
  for (const k of ['pdh', 'pdl', 'pdc', 'pmh', 'pml']) assert.ok(p.panels.m1!.lines.some((l) => l.kind === k), `${k} line`);
  assert.ok(p.panels.m1!.lines.every((l) => l.underlying_level === false));
  assert.ok(p.notes.includes(C.C19_NOTE));
  // Shown to the owner as is: no contract tag.
  assert.equal(C.C19_NOTE, 'TradeStation fills are one marker per order, at the time the order finished filling.');
  // Focus: 30 bars either side of the fills.
  const m1 = p.panels.m1!;
  const first = m1.series.time.indexOf('2026-11-20T09:41');
  const last = m1.series.time.indexOf('2026-11-20T10:05');
  assert.deepEqual(m1.focus, { from: first - 30, to: last + 30 });
  // Daily: 120 sessions ending at the trade's, the last 60 in focus.
  const d = p.panels.daily!;
  assert.equal(d.series.time.length, 120);
  assert.equal(d.series.time.at(-1), '2026-11-20');
  assert.deepEqual(d.focus, { from: 60, to: 119 });
  assert.ok(d.studies.sma200!.every((v) => v !== null && Number.isFinite(v)), 'SMA 200 has its lookback');
  // One request per m1 session plus one daily.
  assert.deepEqual(f.calls, ['NVDA Minute', 'NVDA Daily']);
});

test('an EDT date: a 13:41Z fill sits on the 09:41 bar', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|10000001|AVGO|long|avgo-1', symbol: 'AVGO', asset_type: 'equity',
    fills: [
      { time: '2026-07-01T13:41:05Z', session: '2026-07-01', effect: 'open', side: 'buy', quantity: 10, price: 300 },
      { time: '2026-07-01T19:59:59Z', session: '2026-07-01', effect: 'close', side: 'sell', quantity: 10, price: 301 },
    ],
  })], { timeframe: 'intraday' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(300).fetcher });
  assert.deepEqual(p.panels.m1!.markers.map((m) => m.time), ['2026-07-01T09:41', '2026-07-01T15:59']);
  assertCounts(p, t);
});

test('vwap is null (never NaN) outside 09:30–16:00 on a stock', async () => {
  const p = await C.buildTradeChart(nvdaDay(), { now: NOW, fetcher: fake(145).fetcher });
  for (const id of ['m1', 'm5'] as const) {
    const panel = p.panels[id]!;
    const vwap = panel.studies.vwap!;
    assert.equal(vwap.length, panel.series.time.length);
    panel.series.time.forEach((time, i) => {
      const hm = time.slice(11, 16);
      const rth = hm >= '09:30' && hm < '16:00';
      if (rth) assert.ok(typeof vwap[i] === 'number' && Number.isFinite(vwap[i]!), `${id} ${time}`);
      else assert.equal(vwap[i], null, `${id} ${time}`);
    });
  }
});

test('an evening futures fill (23:15Z) is on the next session\'s daily bar and the session\'s first m1 bars', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|20000002|/ESZ26|long|es-1', symbol: '/ESZ26', asset_type: 'future', broker: 'schwab', multiplier: 50,
    fills: [
      { time: '2026-11-19T23:15:20Z', et_date: '2026-11-19', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 1, price: 6000.25 },
      { time: '2026-11-20T14:35:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 1, price: 6010.5 },
    ],
  })], { timeframe: 'intraday' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(6000).fetcher });
  assert.deepEqual(p.panels.daily!.markers.map((m) => m.time), ['2026-11-20', '2026-11-20']);
  assert.deepEqual(p.panels.m1!.markers.map((m) => m.time), ['2026-11-19T18:15', '2026-11-20T09:35']);
  assert.equal(p.panels.m1!.series.time[0], '2026-11-19T18:00');
  assert.ok(!p.notes.includes(C.C19_NOTE), 'no TradeStation leg');
  // Futures VWAP is anchored at the Globex session's first bar, so the evening has one.
  assert.equal(typeof p.panels.m1!.studies.vwap![0], 'number');
  assertCounts(p, t);
});

test('cachedOnly makes zero fetches', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|10000001|PLTR|long|pltr-1', symbol: 'PLTR', asset_type: 'equity',
    fills: [
      { time: '2026-11-18T15:00:00Z', session: '2026-11-18', effect: 'open', side: 'buy', quantity: 5, price: 20 },
      { time: '2026-11-18T16:00:00Z', session: '2026-11-18', effect: 'close', side: 'sell', quantity: 5, price: 21 },
    ],
  })], { timeframe: 'intraday' });
  const f = fake(20);
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher, cachedOnly: true });
  assert.equal(f.calls.length, 0);
  assert.equal(p.cached_only, true);
  assert.equal(p.complete, false);
  assert.equal(p.panels.m1!.source, 'missing');
  assert.equal(p.panels.daily!.source, 'missing');
  assertCounts(p, t);
  // Once fetched, a cached-only read is complete and still makes no request.
  await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher });
  const n = f.calls.length;
  const again = await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher, cachedOnly: true });
  assert.equal(f.calls.length, n);
  assert.equal(again.complete, true);
  assert.equal(again.panels.m1!.source, 'cache');
});

test('an option trade charts the underlying: markers above/below the bars, no stop line, the premium note', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|10000001|NVDA 261120C200|long|opt-1', symbol: 'NVDA 261120C200', asset_type: 'option', multiplier: 100,
    fills: [
      { time: '2026-11-20T14:45:00Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 5, price: 3.1 },
      { time: '2026-11-20T15:45:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 5, price: 3.6 },
    ],
  })], { timeframe: 'intraday', review: { planned_stop: 2.5, planned_target: 4.5 } });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(145).fetcher });
  assert.equal(p.chart_symbol, 'NVDA');
  assert.equal(p.price_basis, 'underlying');
  assert.ok(p.panels.m1!.markers.every((m) => m.on_scale === false));
  assert.deepEqual(p.panels.m1!.markers.map((m) => m.text), ['BTO 5 C200 @3.10', 'STC 5 C200 @3.60']);
  for (const panel of Object.values(p.panels)) assert.ok(!panel!.lines.some((l) => ['stop', 'target', 'entry', 'exit'].includes(l.kind)));
  assert.ok(p.notes.includes(C.UNDERLYING_NOTE));
  assertCounts(p, t);
});

test('a stock + short call trade (one order): stock fills on scale, call fills above/below, no trade lines', async () => {
  const stock = mkLeg({
    key: 'E|10000001|MU|long|mu-1', symbol: 'MU', asset_type: 'equity',
    fills: [
      { time: '2026-11-20T15:00:00Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 100, price: 90 },
      { time: '2026-11-20T19:00:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 100, price: 91 },
    ],
  });
  const call = mkLeg({
    key: 'E|10000001|MU 261218C100|short|mu-2', symbol: 'MU 261218C100', asset_type: 'option', direction: 'short', multiplier: 100,
    fills: [
      { time: '2026-11-20T15:00:00Z', session: '2026-11-20', effect: 'open', side: 'sell', quantity: 1, price: 2 },
      { time: '2026-11-20T19:00:00Z', session: '2026-11-20', effect: 'close', side: 'buy', quantity: 1, price: 1.5 },
    ],
  });
  const t = mkTrade([stock, call], { timeframe: 'intraday', review: { planned_stop: 85 } });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(90).fetcher });
  assert.equal(p.chart_symbol, 'MU');
  for (const m of p.panels.m1!.markers) assert.equal(m.on_scale, m.leg_key === stock.key, `${m.text}`);
  assert.ok(p.panels.m1!.markers.some((m) => m.text === 'STO 1 C100 @2.00'));
  for (const panel of Object.values(p.panels)) assert.ok(!panel!.lines.some((l) => ['stop', 'target', 'entry', 'exit'].includes(l.kind)));
  assert.ok(!p.notes.some((n) => n.startsWith('Fills in')), 'the call is drawn on its own underlying');
  assertCounts(p, t);
});

test('a merged /NQU26 + /NQZ26 roll charts /NQZ26; the /NQU26 fills are off-scale and named', async () => {
  const sep = mkLeg({
    key: 'E|20000002|/NQU26|long|nq-1', symbol: '/NQU26', asset_type: 'future', broker: 'schwab', multiplier: 20,
    fills: [
      { time: '2026-09-02T14:00:00Z', session: '2026-09-02', effect: 'open', side: 'buy', quantity: 1, price: 23000 },
      { time: '2026-09-15T14:00:00Z', session: '2026-09-15', effect: 'close', side: 'sell', quantity: 1, price: 23200 },
    ],
  });
  const dec = mkLeg({
    key: 'E|20000002|/NQZ26|long|nq-2', symbol: '/NQZ26', asset_type: 'future', broker: 'schwab', multiplier: 20,
    fills: [
      { time: '2026-09-15T14:00:30Z', session: '2026-09-15', effect: 'open', side: 'buy', quantity: 1, price: 23400 },
      { time: '2026-10-01T14:00:00Z', session: '2026-10-01', effect: 'close', side: 'sell', quantity: 1, price: 23600 },
    ],
  });
  const t = mkTrade([sep, dec], { timeframe: 'swing' });
  assert.equal(C.chartLegOf(t)!.symbol, '/NQZ26');
  const f = fake(23000);
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher });
  assert.equal(p.chart_symbol, '/NQZ26');
  assert.deepEqual(Object.keys(p.panels).sort(), ['daily', 'weekly']);
  assert.equal(p.default_panel, 'daily');
  for (const m of p.panels.daily!.markers) assert.equal(m.on_scale, m.leg_key === dec.key, m.leg_key);
  assert.ok(p.notes.includes('Fills in /NQU26 are drawn above/below the bars: they traded a different contract.'), p.notes.join(' | '));
  assert.deepEqual(f.calls, ['NQZ26 Daily'], 'one daily request; swing trades have no 1-minute panels');
  assertCounts(p, t);
});

test('the swing window is 60 sessions before entry and 20 after the exit; weekly ends with the daily panel', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|10000001|COST|long|cost-1', symbol: 'COST', asset_type: 'equity',
    fills: [
      { time: '2026-09-01T15:00:00Z', session: '2026-09-01', effect: 'open', side: 'buy', quantity: 10, price: 900 },
      { time: '2026-09-15T15:00:00Z', session: '2026-09-15', effect: 'close', side: 'sell', quantity: 10, price: 950 },
    ],
  })], { timeframe: 'swing', review: { planned_stop: 870 } });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(900).fetcher });
  const d = p.panels.daily!;
  const entry = d.series.time.indexOf('2026-09-01');
  const exit = d.series.time.indexOf('2026-09-15');
  assert.equal(entry, 60);
  assert.equal(d.series.time.length - 1 - exit, 20);
  assert.equal(d.focus, null);
  assert.ok(d.studies.sma200!.every((v) => v !== null), 'SMA 200 has its lookback');
  assert.ok(d.lines.some((l) => l.kind === 'stop' && l.price === 870));
  const w = p.panels.weekly!;
  assert.ok(w.series.time.at(-1)! <= d.series.time.at(-1)!);
  assert.ok(w.series.time[0] <= '2024-09-10', w.series.time[0]);
  assert.equal(w.markers.length, 2);
  assertCounts(p, t);
});

test('an overnight equity fill (20:12 ET) is unplaced on m1/m5, placed on daily, with the overnight note', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|20000002|SNDK|long|sndk-1', symbol: 'SNDK', asset_type: 'equity', broker: 'schwab',
    fills: [
      { time: '2026-07-29T19:30:00Z', session: '2026-07-29', effect: 'open', side: 'buy', quantity: 10, price: 50 },
      { time: '2026-07-30T00:12:00Z', et_date: '2026-07-29', session: '2026-07-29', effect: 'close', side: 'sell', quantity: 10, price: 51 },
    ],
  })], { timeframe: 'intraday' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(50).fetcher });
  assert.equal(p.panels.m1!.unplaced, 1);
  assert.equal(p.panels.m5!.unplaced, 1);
  assert.equal(p.panels.daily!.unplaced, 0);
  assert.ok(p.notes.includes('1 overnight fill (8 PM – 4 AM ET) has no 1-minute bars; it is on the daily chart.'), p.notes.join(' | '));
  assertCounts(p, t);
});

test('a fill without a time is unplaced on m1/m5 and placed by its session on daily', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|20000002|KO|long|ko-1', symbol: 'KO', asset_type: 'equity', broker: 'schwab',
    fills: [
      { time: null, session: '2026-11-19', effect: 'open', side: 'buy', quantity: 10, price: 70 },
      { time: '2026-11-19T18:00:00Z', session: '2026-11-19', effect: 'close', side: 'sell', quantity: 10, price: 71 },
    ],
  })], { timeframe: 'intraday' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(70).fetcher });
  assert.equal(p.panels.m1!.unplaced, 1);
  assert.equal(p.panels.m5!.unplaced, 1);
  assert.equal(p.panels.daily!.unplaced, 0);
  assert.equal(p.panels.daily!.markers.length, 2);
  assertCounts(p, t);
});

test('expiry and exercise rows sit on the expiry\'s daily bar; an exercise has no price', async () => {
  const atExpiry = '2026-04-27T20:00:00.000Z'; // 16:00 ET on the expiry
  const meta = mkLeg({
    key: 'E|10000001|META 260427C675|long|meta-1', symbol: 'META 260427C675', asset_type: 'option', multiplier: 100,
    fills: [
      { time: '2026-04-24T14:00:00Z', session: '2026-04-24', effect: 'open', side: 'buy', quantity: 15, price: 10 },
      { time: '2026-04-24T18:00:00Z', session: '2026-04-24', effect: 'close', side: 'sell', quantity: 6, price: 12 },
      { time: atExpiry, session: '2026-04-27', effect: 'close', side: 'sell', quantity: 9, price: 0, action: 'exercised' },
    ],
  });
  meta.fills[2].fill_id = null;
  const t = mkTrade([meta], { timeframe: 'swing' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(670).fetcher });
  const ex = p.panels.daily!.markers.find((m) => m.action === 'exercised')!;
  assert.equal(ex.time, '2026-04-27');
  assert.equal(ex.price, null);
  assert.equal(ex.text, 'EX 9 C675');
  assert.equal(ex.on_scale, false);
  assertCounts(p, t);

  const spy = mkLeg({
    key: 'E|10000001|SPY 260427P500|long|spy-1', symbol: 'SPY 260427P500', asset_type: 'option', multiplier: 100,
    fills: [
      { time: '2026-04-24T14:00:00Z', session: '2026-04-24', effect: 'open', side: 'buy', quantity: 3, price: 1.25 },
      { time: atExpiry, session: '2026-04-27', effect: 'close', side: 'sell', quantity: 3, price: 0, action: 'expired' },
    ],
  });
  const q = await C.buildTradeChart(mkTrade([spy], { timeframe: 'swing' }), { now: NOW, fetcher: fake(500).fetcher });
  const exp = q.panels.daily!.markers.find((m) => m.action === 'expired')!;
  assert.equal(exp.time, '2026-04-27');
  assert.equal(exp.text, 'EXP 3 P500 @0.00');
});

test('a futures option has nothing to chart: chart_symbol null with the note', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|20000002|/LOX26_P95|long|lo-1', symbol: '/LOX26_P95', asset_type: 'option', broker: 'schwab', multiplier: 1000,
    fills: [
      { time: '2026-10-01T15:00:00Z', session: '2026-10-01', effect: 'open', side: 'buy', quantity: 1, price: 1.2 },
      { time: '2026-10-02T15:00:00Z', session: '2026-10-02', effect: 'close', side: 'sell', quantity: 1, price: 1.5 },
    ],
  })], { timeframe: 'swing' });
  const f = fake();
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: f.fetcher });
  assert.equal(p.chart_symbol, null);
  assert.deepEqual(p.panels, {});
  assert.equal(p.complete, false);
  assert.ok(p.notes.includes("Futures options aren't charted."));
  assert.equal(f.calls.length, 0);
});

// ── Split guard (stock charts) ──

test('fills from before a later split are drawn on the split-adjusted bars (×10), marker texts keep the traded prices, lines follow', async () => {
  // SOXS 2026-04-23: fills near 15, TradeStation's history adjusted for the later 1-for-10 reverse split (bars near 150).
  const t = mkTrade([mkLeg({
    key: 'E|10000002|SOXS|long|soxs-1', symbol: 'SOXS', asset_type: 'equity',
    fills: [
      { time: '2026-04-23T17:42:00Z', session: '2026-04-23', effect: 'open', side: 'buy', quantity: 5000, price: 15.3 },
      { time: '2026-04-23T18:10:00Z', session: '2026-04-23', effect: 'close', side: 'sell', quantity: 5000, price: 15.15 },
    ],
  })], { timeframe: 'intraday', review: { planned_stop: 15, planned_target: 16 } });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(150).fetcher });
  for (const id of ['m1', 'm5', 'daily'] as const) {
    const panel = p.panels[id]!;
    assert.deepEqual(panel.markers.map((m) => [m.text, m.on_scale, m.price]), [['B 5000 @15.30', true, 153], ['S 5000 @15.15', true, 151.5]], id);
    const lines = Object.fromEntries(panel.lines.filter((l) => ['stop', 'target', 'entry', 'exit'].includes(l.kind)).map((l) => [l.label, l.price]));
    assert.deepEqual(lines, { stop: 150, target: 160, 'avg in': 153, 'avg out': 151.5 }, id);
  }
  // Day levels come from the bars themselves: never scaled.
  const pdc = p.panels.m1!.lines.find((l) => l.kind === 'pdc')!;
  assert.ok(pdc.price > 140 && pdc.price < 160, `PDC ${pdc.price}`);
  assert.ok(p.notes.includes('On the 1-minute, 5-minute and daily charts, fills from before a later 1-for-10 reverse split are drawn ×10 to sit on the split-adjusted bars; the hover legend and the fills table keep the traded prices.'), p.notes.join(' | '));
  assertCounts(p, t);
});

test('a swing trade across a split: the fill before it is scaled, the fill after it is not; avg in and avg out each follow their own', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|10000001|SPLT|long|splt-1', symbol: 'SPLT', asset_type: 'equity',
    fills: [
      { time: '2026-09-01T15:00:00Z', session: '2026-09-01', effect: 'open', side: 'buy', quantity: 100, price: 15.5 },
      { time: '2026-09-15T15:00:00Z', session: '2026-09-15', effect: 'close', side: 'sell', quantity: 10, price: 156 },
    ],
  })], { timeframe: 'swing' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(155).fetcher });
  for (const id of ['daily', 'weekly'] as const) {
    const panel = p.panels[id]!;
    assert.deepEqual(panel.markers.map((m) => [m.text, m.on_scale, m.price]), [['B 100 @15.50', true, 155], ['S 10 @156.00', true, 156]], id);
    const lines = Object.fromEntries(panel.lines.map((l) => [l.label, l.price]));
    assert.deepEqual(lines, { 'avg in': 155, 'avg out': 156 }, id);
  }
  assert.ok(p.notes.some((n) => n.startsWith('On the daily and weekly charts, fills from before a later 1-for-10 reverse split are drawn ×10')), p.notes.join(' | '));
  // A forward split reads the other way round.
  const fwd = mkTrade([mkLeg({
    key: 'E|10000001|FWD|long|fwd-1', symbol: 'FWD', asset_type: 'equity',
    fills: [
      { time: '2026-09-01T15:00:00Z', session: '2026-09-01', effect: 'open', side: 'buy', quantity: 10, price: 310 },
      { time: '2026-09-15T15:00:00Z', session: '2026-09-15', effect: 'close', side: 'sell', quantity: 10, price: 312 },
    ],
  })], { timeframe: 'swing' });
  const q = await C.buildTradeChart(fwd, { now: NOW, fetcher: fake(155).fetcher });
  assert.deepEqual(q.panels.daily!.markers.map((m) => [m.on_scale, m.price]), [[true, 155], [true, 156]]);
  assert.ok(q.notes.some((n) => n.includes('a later 2-for-1 split are drawn ÷2')), q.notes.join(' | '));
});

test('fills that fit no split ratio: drawn as traded within 2× of the bars (extended hours), above/below beyond; bars that jump by the ratio aren\'t a split', async () => {
  // SNOW 2026-05-27: shorted at 238 after the close on earnings, against a 173–179 regular-hours bar. No split
  // fits (k ≈ 0.74), and a session's extended hours can get that far: drawn at the traded price, as before.
  const ah = mkTrade([mkLeg({
    key: 'E|10000002|AHRS|short|ahrs-1', symbol: 'AHRS', asset_type: 'equity', direction: 'short',
    fills: [
      { time: '2026-11-18T21:49:00Z', session: '2026-11-18', effect: 'open', side: 'sell', quantity: 100, price: 135 },
      { time: '2026-11-19T14:52:00Z', session: '2026-11-19', effect: 'close', side: 'buy', quantity: 100, price: 134 },
    ],
  })], { timeframe: 'swing', review: { planned_stop: 140 } });
  const a = await C.buildTradeChart(ah, { now: NOW, fetcher: fake(100).fetcher });
  assert.deepEqual(a.panels.daily!.markers.map((m) => [m.on_scale, m.price]), [[true, 135], [true, 134]]);
  assert.deepEqual(Object.fromEntries(a.panels.daily!.lines.map((l) => [l.label, l.price])), { stop: 140, 'avg in': 135, 'avg out': 134 });
  assert.ok(!a.notes.some((n) => n.includes('split') || n.includes("match the bars")), a.notes.join(' | '));

  // 15.50 against bars near 92: k ≈ 6, which no split ratio fits, and no session's extended hours reach.
  const odd = mkTrade([mkLeg({
    key: 'E|10000001|ODD|long|odd-1', symbol: 'ODD', asset_type: 'equity',
    fills: [
      { time: '2026-11-18T15:00:00Z', session: '2026-11-18', effect: 'open', side: 'buy', quantity: 10, price: 15.5 },
      { time: '2026-11-18T16:00:00Z', session: '2026-11-18', effect: 'close', side: 'sell', quantity: 10, price: 15.6 },
    ],
  })], { timeframe: 'intraday', review: { planned_stop: 15 } });
  const p = await C.buildTradeChart(odd, { now: NOW, fetcher: fake(92).fetcher });
  for (const id of ['m1', 'm5', 'daily'] as const) {
    const panel = p.panels[id]!;
    assert.ok(panel.markers.every((m) => m.on_scale === false), id);
    assert.deepEqual(panel.markers.map((m) => m.price), [15.5, 15.6], 'off-scale markers keep the traded price');
    assert.ok(!panel.lines.some((l) => ['stop', 'target', 'entry', 'exit'].includes(l.kind)), id);
  }
  assert.ok(p.notes.includes("On the 1-minute, 5-minute and daily charts, 2 fills don't match the bars (15.50 against 87.00–97.00 on the 2026-11-18 bar) and are drawn above/below them."), p.notes.join(' | '));
  assert.equal(p.notes.filter((n) => n.includes("don't match")).length, 1, 'one note for all three panels');
  assertCounts(p, odd);

  // Bad bars, not a split (SNDK's idea_bars fell from 937 to 110 on 2026-11-13 while the stock traded near 760):
  // the daily bars jump by the very ratio the fills are off by, so nothing is scaled. The 1-minute bars are right.
  const jumpy: BarFetcher = async (_w, params) => {
    if (params.unit !== 'Daily') return minuteRaw(params.firstdate, params.lastdate, 760);
    return dailyRaw(params.firstdate, params.lastdate, 100).map((b) => (b.TimeStamp < '2026-11-13' ? { ...b, Open: 800, High: 805, Low: 795, Close: 801 } : b));
  };
  const sndk = mkTrade([mkLeg({
    key: 'E|10000002|JUMP|short|jump-1', symbol: 'JUMP', asset_type: 'equity', direction: 'short',
    fills: [
      { time: '2026-11-18T15:00:00Z', session: '2026-11-18', effect: 'open', side: 'sell', quantity: 100, price: 760 },
      { time: '2026-11-18T16:00:00Z', session: '2026-11-18', effect: 'close', side: 'buy', quantity: 100, price: 760.4 },
    ],
  })], { timeframe: 'intraday' });
  const q = await C.buildTradeChart(sndk, { now: NOW, fetcher: jumpy });
  assert.ok(q.panels.daily!.markers.every((m) => m.on_scale === false));
  assert.ok(!q.panels.daily!.lines.some((l) => l.kind === 'entry' || l.kind === 'exit'));
  assert.ok(q.panels.m1!.markers.every((m) => m.on_scale === true), 'the 1-minute bars match');
  assert.ok(q.panels.m1!.lines.some((l) => l.kind === 'entry' && l.price === 760));
  assert.ok(!q.notes.some((n) => n.includes('split')), q.notes.join(' | '));
  assert.ok(q.notes.some((n) => n.startsWith("On the daily chart, 2 fills don't match the bars (760.00 against")), q.notes.join(' | '));
  assertCounts(q, sndk);
});

/** Daily bars at 98 (96–100) through `through`, then at `after` (±2): a report's gap, no split anywhere. */
function gapFetcher(through: string, after: number, minute?: (b: RawBar) => RawBar): BarFetcher {
  return async (_w, params) => {
    if (params.unit !== 'Daily') {
      const bars = minuteRaw(params.firstdate, params.lastdate, 98);
      return minute ? bars.map(minute) : bars;
    }
    return dailyRaw(params.firstdate, params.lastdate, 0).map((b) => {
      const p = b.TimeStamp.slice(0, 10) <= through ? 98 : after;
      return { ...b, Open: p, High: p + 2, Low: p - 2, Close: p };
    });
  };
}

test('an extended-hours fill on a report\'s move is drawn as traded, not taken for a split: it sits on the bar before or after its own', async () => {
  // A report after Friday 2026-10-16's close: bought at 66 after hours against a 96–100 regular-hours bar, the next
  // bars 64–68. 98 ÷ 66 ≈ 1.5 once snapped to a "2-for-3 reverse split" and drew the buy at 99, stop and target ×1.5.
  const crash = mkTrade([mkLeg({
    key: 'E|10000002|AHCR|long|ahcr-1', symbol: 'AHCR', asset_type: 'equity',
    fills: [
      { time: '2026-10-16T21:35:00Z', session: '2026-10-16', effect: 'open', side: 'buy', quantity: 500, price: 66 },
      { time: '2026-10-23T15:00:00Z', session: '2026-10-23', effect: 'close', side: 'sell', quantity: 500, price: 67 },
    ],
  })], { timeframe: 'swing', review: { planned_stop: 62, planned_target: 75 } });
  const p = await C.buildTradeChart(crash, { now: NOW, fetcher: gapFetcher('2026-10-16', 66) });
  // The weekly bar of 10-12..10-16 is all pre-report too: the next week's bar holds the price.
  for (const id of ['daily', 'weekly'] as const) {
    const panel = p.panels[id]!;
    assert.deepEqual(panel.markers.map((m) => [m.text, m.on_scale, m.price]), [['B 500 @66.00', true, 66], ['S 500 @67.00', true, 67]], id);
    assert.deepEqual(Object.fromEntries(panel.lines.map((l) => [l.label, l.price])), { stop: 62, target: 75, 'avg in': 66, 'avg out': 67 }, id);
  }
  assert.ok(!p.notes.some((n) => n.includes('split') || n.includes('match the bars')), p.notes.join(' | '));
  assertCounts(p, crash);

  // Pre-market: shorted at 98 at 08:00 ET, then the session ran to 147 — the bar before holds the price.
  const rally = mkTrade([mkLeg({
    key: 'E|10000002|PMRS|short|pmrs-1', symbol: 'PMRS', asset_type: 'equity', direction: 'short',
    fills: [
      { time: '2026-10-20T12:00:00Z', session: '2026-10-20', effect: 'open', side: 'sell', quantity: 100, price: 98 },
      { time: '2026-10-22T15:00:00Z', session: '2026-10-22', effect: 'close', side: 'buy', quantity: 100, price: 146 },
    ],
  })], { timeframe: 'swing', review: { planned_stop: 104 } });
  const q = await C.buildTradeChart(rally, { now: NOW, fetcher: gapFetcher('2026-10-19', 147) });
  assert.deepEqual(q.panels.daily!.markers.map((m) => [m.text, m.on_scale, m.price]), [['SS 100 @98.00', true, 98], ['BC 100 @146.00', true, 146]]);
  assert.deepEqual(Object.fromEntries(q.panels.daily!.lines.map((l) => [l.label, l.price])), { stop: 104, 'avg in': 98, 'avg out': 146 });
  assert.ok(!q.notes.some((n) => n.includes('split') || n.includes('match the bars')), q.notes.join(' | '));

  // A later split adjusts the neighbouring bars too: an after-hours fill from before it is still scaled.
  const split = mkTrade([mkLeg({
    key: 'E|10000002|AHSP|long|ahsp-1', symbol: 'AHSP', asset_type: 'equity',
    fills: [
      { time: '2026-09-01T21:35:00Z', session: '2026-09-01', effect: 'open', side: 'buy', quantity: 100, price: 15.5 },
      { time: '2026-09-03T12:00:00Z', session: '2026-09-03', effect: 'close', side: 'sell', quantity: 100, price: 15.6 },
    ],
  })], { timeframe: 'swing' });
  const s = await C.buildTradeChart(split, { now: NOW, fetcher: fake(155).fetcher });
  assert.deepEqual(s.panels.daily!.markers.map((m) => [m.text, m.on_scale, m.price]), [['B 100 @15.50', true, 155], ['S 100 @15.60', true, 156]]);
  assert.ok(s.notes.some((n) => n.startsWith('On the daily and weekly charts, fills from before a later 1-for-10 reverse split are drawn ×10')), s.notes.join(' | '));
});

test('an intraday trade after the close: the daily panel stops at the session, so the 1-minute bars vouch for the after-hours prices', async () => {
  // Bought at 66 and sold at 67 after a report on 2026-10-16 (16:35 / 17:30 ET); the regular-hours bar is 96–100 and
  // the daily panel has no next bar. The post-market 1-minute bars trade near 66.
  const t = mkTrade([mkLeg({
    key: 'E|10000002|AHIN|long|ahin-1', symbol: 'AHIN', asset_type: 'equity',
    fills: [
      { time: '2026-10-16T20:35:00Z', session: '2026-10-16', effect: 'open', side: 'buy', quantity: 200, price: 66 },
      { time: '2026-10-16T21:30:00Z', session: '2026-10-16', effect: 'close', side: 'sell', quantity: 200, price: 67 },
    ],
  })], { timeframe: 'intraday', review: { planned_stop: 64 } });
  const post = (b: RawBar): RawBar => (b.TimeStamp > '2026-10-16T20:00:00.000Z'
    ? { ...b, Open: Number(b.Open) - 32, High: Number(b.High) - 32, Low: Number(b.Low) - 32, Close: Number(b.Close) - 32 } : b);
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: gapFetcher('2026-10-16', 66, post) });
  for (const id of ['m1', 'm5', 'daily'] as const) {
    const panel = p.panels[id]!;
    assert.deepEqual(panel.markers.map((m) => [m.on_scale, m.price]), [[true, 66], [true, 67]], id);
    const lines = Object.fromEntries(panel.lines.filter((l) => ['stop', 'entry', 'exit'].includes(l.kind)).map((l) => [l.label, l.price]));
    assert.deepEqual(lines, { stop: 64, 'avg in': 66, 'avg out': 67 }, id);
  }
  assert.ok(!p.notes.some((n) => n.includes('split') || n.includes('match the bars')), p.notes.join(' | '));
  assertCounts(p, t);
});

test('the split guard leaves futures alone (a contract month, or a labelled continuous series)', async () => {
  const t = mkTrade([mkLeg({
    key: 'E|20000002|/HGZ26|long|hg-1', symbol: '/HGZ26', asset_type: 'future', broker: 'schwab', multiplier: 25000,
    fills: [
      { time: '2026-11-18T15:00:00Z', session: '2026-11-18', effect: 'open', side: 'buy', quantity: 1, price: 4000 },
      { time: '2026-11-18T16:00:00Z', session: '2026-11-18', effect: 'close', side: 'sell', quantity: 1, price: 4010 },
    ],
  })], { timeframe: 'intraday' });
  const p = await C.buildTradeChart(t, { now: NOW, fetcher: fake(2000).fetcher });
  for (const panel of Object.values(p.panels)) assert.ok(panel!.markers.every((m) => m.on_scale === true && (m.price === 4000 || m.price === 4010)));
  assert.ok(!p.notes.some((n) => n.includes('split') || n.includes("don't match")), p.notes.join(' | '));
});

// ── Capture ──

test('captureSession: settled sessions are stored, an unsettled one is not; it stops at maxRequests', async () => {
  const f = fake(40);
  const r = await K.captureSession('2026-11-20', {
    now: new Date('2026-11-20T23:00:00Z'), // 18:00 ET: futures settled (17:15), stocks not (20:05)
    fetcher: f.fetcher, gapMs: 0,
    targets: [
      { chart_symbol: 'CAPA', interval: '1m', session: '2026-11-19' },
      { chart_symbol: 'CAPA', interval: '1m', session: '2026-11-20' },
      { chart_symbol: '/GCZ26', interval: '1m', session: '2026-11-20' },
      { chart_symbol: '/GCZ26', interval: '1d', from: '2026-10-01', to: '2026-11-20' },
    ],
  });
  assert.equal(r.skipped, null);
  assert.equal(r.targets, 4);
  assert.equal(r.fetched, 3);
  assert.deepEqual(r.failed, []);
  assert.ok(r.finished_at);
  assert.ok(B.hasMinuteRow('CAPA', '2026-11-19'));
  assert.ok(!B.hasMinuteRow('CAPA', '2026-11-20'), 'not settled at 18:00 ET');
  assert.ok(B.hasMinuteRow('/GCZ26', '2026-11-20'));
  assert.deepEqual(f.calls, ['CAPA Minute', 'GCZ26 Minute', 'GCZ26 Daily']);
  assert.deepEqual(K.lastCapture(), r);
  assert.deepEqual(B.chartCacheStatus().last_capture, r);
  assert.equal(B.chartCacheStatus().capturing, false);

  // A second run finds them stored: cached, no request.
  const again = await K.captureSession('2026-11-20', {
    now: new Date('2026-11-20T23:00:00Z'), fetcher: f.fetcher, gapMs: 0,
    targets: [{ chart_symbol: 'CAPA', interval: '1m', session: '2026-11-19' }],
  });
  assert.equal(again.cached, 1);
  assert.equal(f.calls.length, 3);

  const g = fake(40);
  const capped = await K.captureSession('2026-11-20', {
    now: NOW, fetcher: g.fetcher, gapMs: 0, maxRequests: 2,
    targets: ['2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18'].map((s) => ({ chart_symbol: 'CAPB', interval: '1m' as const, session: s })),
  });
  assert.equal(g.calls.length, 2);
  assert.equal(capped.fetched, 2);
  assert.deepEqual(capped.failed, []);
});

test('captureSession: a non-trading day is skipped with a reason; so is an unauthorized TradeStation', async () => {
  const f = fake();
  const sat = await K.captureSession('2026-11-21', { now: NOW, fetcher: f.fetcher, targets: [{ chart_symbol: 'CAPC', interval: '1m', session: '2026-11-21' }] });
  assert.equal(sat.skipped, 'not a trading day');
  const holiday = await K.captureSession('2026-11-26', { now: NOW, fetcher: f.fetcher, targets: [] });
  assert.equal(holiday.skipped, 'not a trading day');
  const noAuth = await K.captureSession('2026-11-20', { now: NOW, targets: [{ chart_symbol: 'CAPC', interval: '1m', session: '2026-11-20' }] });
  assert.equal(noAuth.skipped, 'TradeStation not authorized');
  assert.equal(f.calls.length, 0);
});

test('capture targets: intraday trades\' sessions and futures dailies; nothing for a symbol with no chart', () => {
  const nymex = mkTrade([mkLeg({
    key: 'E|20000002|/CLX26|long|cl-1', symbol: '/CLX26', asset_type: 'future', broker: 'schwab', multiplier: 1000,
    fills: [
      { time: '2026-11-20T15:00:00Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 1, price: 60 },
      { time: '2026-11-20T16:00:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 1, price: 61 },
    ],
  })], { timeframe: 'intraday' });
  const fop = mkTrade([mkLeg({
    key: 'E|20000002|/LOX26_P95|long|lo-2', symbol: '/LOX26_P95', asset_type: 'option', broker: 'schwab',
    fills: [
      { time: '2026-11-20T15:00:00Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 1, price: 1 },
      { time: '2026-11-20T16:00:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 1, price: 1.1 },
    ],
  })], { timeframe: 'intraday' });
  const es = mkTrade([mkLeg({
    key: 'E|20000002|/ESZ26|long|es-2', symbol: '/ESZ26', asset_type: 'future', broker: 'schwab', multiplier: 50,
    fills: [
      { time: '2026-11-20T20:30:00Z', session: '2026-11-20', effect: 'open', side: 'buy', quantity: 1, price: 6000 },
      { time: '2026-11-20T23:30:00Z', et_date: '2026-11-20', session: '2026-11-23', effect: 'close', side: 'sell', quantity: 1, price: 6005 },
    ],
  })], { timeframe: 'intraday' });
  const swing = mkTrade([mkLeg({
    key: 'E|10000001|NFLX|long|nflx-1', symbol: 'NFLX', asset_type: 'equity',
    fills: [
      { time: '2026-11-10T15:00:00Z', session: '2026-11-10', effect: 'open', side: 'buy', quantity: 1, price: 100 },
      { time: '2026-11-20T15:00:00Z', session: '2026-11-20', effect: 'close', side: 'sell', quantity: 1, price: 110 },
    ],
  })], { timeframe: 'swing' });
  const targets = K.targetsForTrades([nymex, fop, es, nvdaDay(), swing], NOW);
  assert.ok(!targets.some((t) => t.chart_symbol === '/CLX26' || t.chart_symbol === '/LOX26_P95' || t.chart_symbol.startsWith('/CL')));
  // A hold across the 5–6 PM break is two Globex sessions of 1-minute bars.
  assert.deepEqual(targets.filter((t) => t.chart_symbol === '/ESZ26' && t.interval === '1m').map((t) => t.session), ['2026-11-20', '2026-11-23']);
  assert.equal(targets.filter((t) => t.chart_symbol === '/ESZ26' && t.interval === '1d').length, 1);
  assert.deepEqual(targets.filter((t) => t.chart_symbol === 'NVDA').map((t) => `${t.interval} ${t.session ?? ''}`), ['1m 2026-11-20', '1d ']);
  // A swing trade has no 1-minute target; its daily comes from idea_bars when idea_bars has the name.
  assert.ok(!targets.some((t) => t.chart_symbol === 'NFLX' && t.interval === '1m'));
});

// ── Router ──

async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('router: 404 { error } for an unknown trade key', async () => {
  const r = await req('GET', `/api/playbook/trades/${encodeURIComponent('E|1|NOPE|long|x')}/chart`);
  assert.equal(r.status, 404);
  assert.deepEqual(Object.keys(r.json), ['error']);
});

test('router: /charts/status has the ChartCacheStatus shape', async () => {
  const r = await req('GET', '/api/playbook/charts/status');
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.json).sort(), ['by_interval', 'bytes', 'capturing', 'last_capture', 'rows']);
  assert.deepEqual(Object.keys(r.json.by_interval).sort(), ['1d', '1m']);
  assert.equal(typeof r.json.bytes, 'number');
});

test('router: a POST capture while one runs is a 409', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const slow: BarFetcher = async (_w, p) => { await gate; return minuteRaw(p.firstdate, p.lastdate, 10); };
  const running = K.captureSession('2026-11-19', { now: NOW, fetcher: slow, gapMs: 0, targets: [{ chart_symbol: 'CAPD', interval: '1m', session: '2026-11-19' }] });
  await new Promise((r) => setTimeout(r, 20));
  const status = await req('GET', '/api/playbook/charts/status');
  assert.equal(status.json.capturing, true);
  const r = await req('POST', '/api/playbook/charts/capture', { session: '2026-11-19' });
  assert.equal(r.status, 409);
  assert.equal(typeof r.json.error, 'string');
  const bad = await req('POST', '/api/playbook/charts/capture', { session: '11/19/2026' });
  assert.equal(bad.status, 400);
  release();
  assert.equal((await running).fetched, 1);
});

// These need the trades builder's real trades-data (fills → trades); with the step-0 stub there is no trade to chart.
test('router: a trade from stored fills charts, and ?cached=1 makes zero fetcher calls', async () => {
  const ins = getDb().prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier, time, et_date, fees, description, seq)
    VALUES (?, 'tradestation', '10000001', 'TS-R', 'TSLA', 'equity', ?, ?, 100, ?, 1, ?, '2026-11-19', 1, NULL, ?)`);
  ins.run('tradestation-900001-0', 'open', 'buy', 250, '2026-11-19T15:01:00Z', 1);
  ins.run('tradestation-900002-0', 'close', 'sell', 252.5, '2026-11-19T16:30:00Z', 2);
  TD.invalidateTradeBook();
  const list = TD.listTrades({ ticker: 'TSLA' });
  assert.equal(list.trades.length, 1, 'needs the trades builder\'s trades-data (fills → trades)');
  const key = list.trades[0].key;

  const f = fake(250);
  B.setDefaultFetcher(f.fetcher);
  try {
    const cached = await req('GET', `/api/playbook/trades/${encodeURIComponent(key)}/chart?cached=1`);
    assert.equal(cached.status, 200);
    assert.equal(f.calls.length, 0);
    assert.equal(cached.json.cached_only, true);
    assert.equal(cached.json.trade_key, key);

    const full = await req('GET', `/api/playbook/trades/${encodeURIComponent(key)}/chart`);
    assert.equal(full.status, 200);
    assert.ok(f.calls.length > 0);
    const p = full.json as TradeChartPayload;
    assert.equal(p.chart_symbol, 'TSLA');
    assert.ok(p.notes.includes(C.C19_NOTE));
    assert.deepEqual(p.panels.m1!.markers.map((m) => m.time), ['2026-11-19T10:01', '2026-11-19T11:30']);
    for (const panel of Object.values(p.panels)) assert.equal(panel!.markers.reduce((s, m) => s + m.count, 0) + panel!.unplaced, 2);
    // Its capture target, from listTrades / getTrade.
    assert.ok(K.captureTargets('2026-11-19').some((t) => t.chart_symbol === 'TSLA' && t.interval === '1m' && t.session === '2026-11-19'));
  } finally {
    B.setDefaultFetcher(null);
  }
});

test('startup catch-up: waits for the trade sync in flight, so a session whose fills it is still storing is captured', async () => {
  // Back after a few days off: the boot sync is still fetching when the catch-up starts; 11-18's fills land 50 ms later.
  const ins = getDb().prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier, time, et_date, fees, description, seq)
    VALUES (?, 'tradestation', '10000001', 'TS-R', 'AMZN', 'equity', ?, ?, 10, ?, 1, ?, '2026-11-18', 0, NULL, ?)`);
  const seq = (getDb().prepare('SELECT COALESCE(MAX(seq), 0) FROM fills').pluck().get() as number) + 1;
  assert.equal(K.captureTargets('2026-11-18').filter((t) => t.chart_symbol === 'AMZN').length, 0, 'nothing stored yet');
  let synced = false;
  const sync = new Promise<number>((resolve) => setTimeout(() => {
    ins.run('tradestation-900101-0', 'open', 'buy', 220, '2026-11-18T15:00:00Z', seq);
    ins.run('tradestation-900102-0', 'close', 'sell', 221, '2026-11-18T16:00:00Z', seq + 1);
    TD.invalidateTradeBook();
    synced = true;
    resolve(2);
  }, 50));
  const f = fake(220);
  B.setDefaultFetcher(f.fetcher);
  try {
    await K.catchUp({ now: NOW, waitForSync: () => sync, gapMs: 0 });
    assert.ok(synced);
    assert.ok(B.hasMinuteRow('AMZN', '2026-11-18'), `captured: ${f.calls.join(', ')}`);
    assert.ok(f.calls.includes('AMZN Minute'));
    // A sync that never ends doesn't hold the catch-up forever.
    const n = f.calls.length;
    const t0 = Date.now();
    await K.catchUp({ now: NOW, waitForSync: () => new Promise<number>(() => {}), syncWaitMs: 30, gapMs: 0 });
    assert.ok(Date.now() - t0 < 5_000);
    assert.equal(f.calls.length, n, 'everything already stored: no request');
  } finally {
    B.setDefaultFetcher(null);
  }
});
