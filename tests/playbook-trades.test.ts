import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import (the trade builder is pure, but the
// modules it reads helpers from load src/db/schema): every src/ module is
// imported in `before`.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-trades-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { PbFill, LegLink } from '../src/playbook/trades';
import type { Trade, TradeSummary } from '../src/playbook/trade-types';
import type { LotRow } from '../src/db/round-trips';

let T: typeof import('../src/playbook/trades');
let fifoLots: typeof import('../src/tax/lots').fifoLots;
let etDateOf: typeof import('../src/util/market-hours').etDateOf;
let fmtPrice: typeof import('../src/playbook/trade-types').fmtPrice;
let matchLifo: typeof import('../src/history/trade-sync').matchLifo;
let fillFromRow: typeof import('../src/history/trade-sync').fillFromRow;
let openFillOf: typeof import('../src/discipline/ledger').openFillOf;

before(async () => {
  T = await import('../src/playbook/trades');
  ({ fifoLots } = await import('../src/tax/lots'));
  ({ etDateOf } = await import('../src/util/market-hours'));
  ({ fmtPrice } = await import('../src/playbook/trade-types'));
  ({ matchLifo, fillFromRow } = await import('../src/history/trade-sync'));
  ({ openFillOf } = await import('../src/discipline/ledger'));
});

after(() => fs.rmSync(dir, { recursive: true, force: true }));

const TS_R = '10000001';
const SC_M = '20000002';

let seq = 0;
interface F {
  id: string; sym: string; eff: 'open' | 'close'; side: 'buy' | 'sell'; qty: number; px: number; t: string;
  fees?: number | null; asset?: string; broker?: 'tradestation' | 'schwab'; acct?: string; order?: string | null;
}
/** A stored fill. TradeStation ids are '<OrderID>-<leg>'; Schwab's the activity id. */
function fill(p: F): PbFill {
  const broker = p.broker ?? 'tradestation';
  return {
    fill_id: `${broker}-${p.id}`, broker, account_id: p.acct ?? (broker === 'schwab' ? SC_M : TS_R),
    account_tag: p.acct === SC_M || (!p.acct && broker === 'schwab') ? 'SC-M' : 'TS-R',
    symbol: p.sym, asset_type: p.asset ?? 'equity', effect: p.eff, side: p.side, quantity: p.qty, price: p.px,
    time: p.t, et_date: etDateOf(p.t), fees: p.fees === undefined ? 0 : p.fees, seq: ++seq, order_id: p.order ?? null, multiplier: 1,
  };
}
const sc = (p: Omit<F, 'broker'>) => fill({ ...p, broker: 'schwab' });

const NOW = new Date('2026-11-22T17:00:00Z');
function build(fills: PbFill[], o: { asOf?: string; closeOn?: (u: string, d: string) => number | null; links?: LegLink[]; today?: string; now?: Date } = {}) {
  const fifo = fifoLots(fills, { asOf: o.asOf ?? '2026-11-22', closeOn: o.closeOn });
  const legs = T.buildLegs(fifo, fills);
  const now = o.now ?? NOW;
  const trades = T.groupLegs(legs, o.links ?? [], { today: o.today ?? etDateOf(now.toISOString())!, now });
  const unpaired = T.unpairedCloses(fifo, fills, legs, trades);
  return { fifo, legs, trades, unpaired };
}
const close6 = (a: number, b: number) => Math.abs(a - b) < 1e-6;

// ── Trade shapes ──

test('scale in and out is one trade; FIFO lots carry the P&L; gross − fees = net', () => {
  const { trades, legs } = build([
    fill({ id: '1001-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-20T14:31:00Z', fees: 1 }),
    fill({ id: '1002-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 100, px: 11, t: '2026-11-20T14:40:00Z', fees: 1 }),
    fill({ id: '1003-0', sym: 'NVDA', eff: 'close', side: 'sell', qty: 50, px: 12, t: '2026-11-20T15:00:00Z', fees: 0.5 }),
    fill({ id: '1004-0', sym: 'NVDA', eff: 'close', side: 'sell', qty: 150, px: 13, t: '2026-11-20T15:30:00Z', fees: 1.5 }),
  ]);
  assert.equal(trades.length, 1);
  assert.equal(legs.length, 1);
  const t = trades[0];
  assert.equal(t.key, `E|${TS_R}|NVDA|long|tradestation-1001-0`);
  assert.deepEqual([t.status, t.direction, t.timeframe, t.grouping, t.leg_count, t.fill_count], ['closed', 'long', 'intraday', 'single', 1, 4]);
  assert.deepEqual([t.qty_max, t.avg_entry, t.avg_exit, t.open_qty, t.multiplier], [200, 10.5, 12.75, 0, 1]);
  assert.ok(close6(t.gross, 450));
  assert.ok(close6(t.fees, 4));
  assert.ok(close6(t.net, 446));
  assert.ok(close6(t.gross - t.fees, t.net));
  assert.deepEqual([t.session, t.close_session, t.opened_at, t.closed_at, t.hold_minutes],
    ['2026-11-20', '2026-11-20', '2026-11-20T14:31:00Z', '2026-11-20T15:30:00Z', 59]);
  assert.deepEqual(t.fills.map((f) => [f.action, f.quantity]), [['buy', 100], ['buy', 100], ['sell', 50], ['sell', 150]]);
  assert.deepEqual([t.ticker, t.display, t.review_state, t.risk_note], ['NVDA', 'NVDA', 'inbox', 'no_stop']);
});

test('two adds closed one by one with no flat between are one trade; flat and re-enter are two', () => {
  const adds = build([
    fill({ id: '1101-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '1102-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 12, t: '2026-11-20T14:35:00Z' }),
    fill({ id: '1103-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 13, t: '2026-11-20T15:00:00Z' }),
    fill({ id: '1104-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 14, t: '2026-11-20T15:10:00Z' }),
  ]);
  assert.equal(adds.trades.length, 1);
  assert.ok(close6(adds.trades[0].net, 300 + 200));

  const again = build([
    fill({ id: '1201-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '1202-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 11, t: '2026-11-20T14:35:00Z' }),
    fill({ id: '1203-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10.5, t: '2026-11-20T15:00:00Z' }),
    fill({ id: '1204-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 10, t: '2026-11-20T15:10:00Z' }),
  ]);
  assert.equal(again.trades.length, 2);
  assert.deepEqual(again.trades.map((t) => Math.round(t.net)), [100, -50]);
  assert.deepEqual(again.trades.map((t) => t.key), [`E|${TS_R}|AMD|long|tradestation-1201-0`, `E|${TS_R}|AMD|long|tradestation-1203-0`]);
});

test('a short: sold to open, covered; actions short / cover', () => {
  const { trades } = build([
    fill({ id: '1301-0', sym: 'TSLA', eff: 'open', side: 'sell', qty: 100, px: 20, t: '2026-11-20T14:31:00Z', fees: 1 }),
    fill({ id: '1302-0', sym: 'TSLA', eff: 'close', side: 'buy', qty: 100, px: 18, t: '2026-11-20T15:31:00Z', fees: 1 }),
  ]);
  const t = trades[0];
  assert.deepEqual([t.direction, t.key], ['short', `E|${TS_R}|TSLA|short|tradestation-1301-0`]);
  assert.deepEqual(t.fills.map((f) => f.action), ['short', 'cover']);
  assert.ok(close6(t.gross, 200));
  assert.ok(close6(t.net, 198));
});

test('a same-instant flip is two legs, one per side (Schwab /NQU26 2026-08-18)', () => {
  const { trades, legs } = build([
    sc({ id: '801', sym: '/NQU26', asset: 'future', eff: 'open', side: 'sell', qty: 1, px: 20000, t: '2026-08-18T13:00:00Z' }),
    sc({ id: '802', sym: '/NQU26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 20100, t: '2026-08-18T14:49:35Z' }),
    sc({ id: '803', sym: '/NQU26', asset: 'future', eff: 'close', side: 'buy', qty: 1, px: 20100, t: '2026-08-18T14:49:35Z' }),
    sc({ id: '804', sym: '/NQU26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 20200, t: '2026-08-18T15:30:00Z' }),
  ]);
  assert.equal(legs.length, 2);
  assert.equal(trades.length, 2);
  const [short, long] = trades;
  assert.deepEqual([short.direction, short.closed_at, long.direction, long.opened_at], ['short', '2026-08-18T14:49:35Z', 'long', '2026-08-18T14:49:35Z']);
  assert.ok(close6(short.gross, -2000));
  assert.ok(close6(long.gross, 2000));
  assert.deepEqual([short.ticker, short.multiplier], ['/NQ', 20]);
});

test('a roll /NQU26 → /NQZ26 is two trades: the roll order\'s closing leg never groups', () => {
  const { trades } = build([
    sc({ id: '901', sym: '/NQU26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 20000, t: '2026-09-10T14:00:00Z', order: '100' }),
    sc({ id: '902', sym: '/NQU26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 20050, t: '2026-09-15T14:00:00Z', order: '200' }),
    sc({ id: '903', sym: '/NQZ26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 20300, t: '2026-09-15T14:00:00Z', order: '200' }),
    sc({ id: '904', sym: '/NQZ26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 20400, t: '2026-09-16T14:00:00Z', order: '300' }),
  ]);
  assert.equal(trades.length, 2);
  assert.deepEqual(trades.map((t) => [t.symbol, t.grouping, t.timeframe]), [['/NQU26', 'single', 'swing'], ['/NQZ26', 'single', 'swing']]);
});

// ── Multipliers ──

test('multipliers: /ES 50, /MNQ 2, /LOX26_P95 1,000 (an option on crude takes the future\'s)', () => {
  const { trades } = build([
    sc({ id: '1001', sym: '/ESZ26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 6000, t: '2026-11-20T15:00:00Z' }),
    sc({ id: '1002', sym: '/ESZ26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 6010, t: '2026-11-20T16:00:00Z' }),
    sc({ id: '1003', sym: '/MNQZ26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 21000, t: '2026-11-20T15:00:00Z' }),
    sc({ id: '1004', sym: '/MNQZ26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 21010, t: '2026-11-20T16:00:00Z' }),
    sc({ id: '1005', sym: '/LOX26_P95', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 2, t: '2026-10-01T15:00:00Z' }),
    sc({ id: '1006', sym: '/LOX26_P95', asset: 'option', eff: 'close', side: 'sell', qty: 1, px: 2.5, t: '2026-10-02T15:00:00Z' }),
  ]);
  const by = Object.fromEntries(trades.map((t) => [t.symbol, t]));
  assert.deepEqual([by['/ESZ26'].multiplier, by['/MNQZ26'].multiplier, by['/LOX26_P95'].multiplier], [50, 2, 1000]);
  assert.ok(close6(by['/ESZ26'].gross, 500));
  assert.ok(close6(by['/MNQZ26'].gross, 20));
  assert.ok(close6(by['/LOX26_P95'].gross, 500));
});

// ── Expiry ──

test('expiry: out of the money closes at 0, a cash-settled SPXW in the money at intrinsic, no close at all is unverified', () => {
  const closes: Record<string, number> = { 'AAPL|2026-01-16': 250, 'SPXW|2026-03-20': 5030 };
  const { trades } = build([
    fill({ id: '2001-0', sym: 'AAPL 260116C300', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 2, t: '2026-01-05T15:00:00Z', fees: 0.65 }),
    fill({ id: '2002-0', sym: 'SPXW 260320C5000', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 10, t: '2026-03-02T15:00:00Z' }),
    fill({ id: '2003-0', sym: 'MSFT 260220P400', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 3, t: '2026-02-02T15:00:00Z' }),
  ], { asOf: '2026-04-01', closeOn: (u, d) => closes[`${u}|${d}`] ?? null });
  const by = Object.fromEntries(trades.map((t) => [t.symbol, t]));
  const aapl = by['AAPL 260116C300'];
  assert.deepEqual([aapl.status, aapl.flags, aapl.closed_at, aapl.close_session], ['closed', ['expiry_assumed'], '2026-01-16T21:00:00.000Z', '2026-01-16']);
  assert.ok(close6(aapl.net, -200.65));
  assert.deepEqual(aapl.fills.map((f) => [f.action, f.fill_id, f.price, f.fees]), [['buy_to_open', 'tradestation-2001-0', 2, 0.65], ['expired', null, 0, 0]]);
  const spx = by['SPXW 260320C5000'];
  assert.deepEqual(spx.flags, ['expiry_assumed']);
  assert.ok(close6(spx.gross, 2000));
  assert.equal(spx.fills[1].price, 30);
  assert.equal(spx.avg_exit, 30);
  assert.deepEqual(by['MSFT 260220P400'].flags, ['expiry_assumed', 'expiry_unverified']);
});

/** The live META case (TS-R, read-only DB): 15 calls bought, 6 sold, 9 exercised; the 900 shares sold next day have no stored open. */
function metaFills(): PbFill[] {
  return [
    fill({ id: '1259000001-0', sym: 'META 260427C675', asset: 'option', eff: 'open', side: 'buy', qty: 15, px: 8, t: '2026-04-24T14:00:00Z', fees: 9.75 }),
    fill({ id: '1259000002-0', sym: 'META 260427C675', asset: 'option', eff: 'close', side: 'sell', qty: 6, px: 9.5, t: '2026-04-24T18:00:00Z', fees: 3.9 }),
    fill({ id: '1259110377-0', sym: 'META', eff: 'close', side: 'sell', qty: 900, px: 672.77, t: '2026-04-28T14:30:00Z' }),
  ];
}
const metaCloses = (u: string, d: string) => (u === 'META' && d === '2026-04-27' ? 678.62 : null);

test('expiry: the META exercise is one closed trade, net the 6 sold contracts only, its 900-share sale unpaired and linked as the likely delivery', () => {
  const { trades, unpaired } = build(metaFills(), { asOf: '2026-05-01', closeOn: metaCloses });
  assert.equal(trades.length, 1);
  const t = trades[0] as Trade;
  assert.deepEqual([t.status, t.flags, t.risk_note, t.r], ['closed', ['exercised'], 'pnl_incomplete', null]);
  // (9.50 − 8.00) × 6 × 100 − the 6 contracts' share of both fills' fees.
  assert.ok(close6(t.net, 900 - 3.9 - 3.9));
  assert.deepEqual(t.fills.map((f) => [f.action, f.quantity]), [['buy_to_open', 15], ['sell_to_close', 6], ['exercised', 9]]);
  assert.equal(t.avg_exit, 9.5, 'the exercise row is not an exit price');
  assert.ok(!trades.some((x) => x.fills.some((f) => f.fill_id === 'tradestation-1259110377-0')), 'the share sale is in no trade');
  assert.equal(unpaired.length, 1);
  const u = unpaired[0];
  assert.deepEqual([u.fill_id, u.quantity, u.fill_quantity, u.trade_key, u.session], ['tradestation-1259110377-0', 900, 900, null, '2026-04-28']);
  assert.deepEqual(u.likely_exercise, { leg_key: t.legs[0].key, trade_key: t.key, option_symbol: 'META 260427C675', expiry: '2026-04-27', contracts: 9 });
  assert.deepEqual(t.deliveries, [u]);
  assert.ok(T.fillTimelineMarkdown(t).endsWith(' · exercise not counted (check the statement)'));
  // Even with a stop typed in, R is not shown; the risk still is.
  const risk = T.riskOf(t, { planned_stop: 4, planned_risk_usd: null });
  assert.deepEqual([risk.risk_usd, risk.r, risk.risk_note], [4 * 15 * 100, null, 'pnl_incomplete']);
});

// ── Orphan closes ──

test('orphan closes: a wholly unmatched close is in no trade; a partly unmatched one pairs its matched part', () => {
  const { trades, unpaired } = build([
    fill({ id: '3001-0', sym: 'XYZ', eff: 'close', side: 'sell', qty: 50, px: 5, t: '2026-11-19T15:00:00Z' }),
    fill({ id: '3002-0', sym: 'ABC', eff: 'open', side: 'buy', qty: 50, px: 10, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '3003-0', sym: 'ABC', eff: 'close', side: 'sell', qty: 80, px: 11, t: '2026-11-20T15:00:00Z' }),
  ]);
  assert.deepEqual(trades.map((t) => t.symbol), ['ABC']);
  const abc = trades[0];
  assert.deepEqual([abc.flags, abc.status, abc.fills.map((f) => f.quantity)], [['orphan_close'], 'closed', [50, 50]]);
  assert.deepEqual(unpaired.map((u) => [u.symbol, u.quantity, u.fill_quantity, u.trade_key, u.likely_exercise]), [
    ['XYZ', 50, 50, null, null],
    ['ABC', 30, 80, abc.key, null],
  ]);
});

// ── Grouping ──

const nbisSpread = () => [
  fill({ id: '1324150541-0', sym: 'NBIS 261218C180', asset: 'option', eff: 'open', side: 'buy', qty: 2, px: 12, t: '2026-11-03T15:00:00Z' }),
  fill({ id: '1324150541-1', sym: 'NBIS 261218C230', asset: 'option', eff: 'open', side: 'sell', qty: 2, px: 5, t: '2026-11-03T15:00:00Z' }),
];

test('grouping: a TradeStation spread by the OrderID in its fill ids (order_id still NULL), a Schwab one by order_id', () => {
  const ts = build(nbisSpread());
  assert.equal(ts.trades.length, 1);
  const t = ts.trades[0];
  assert.deepEqual([t.leg_count, t.grouping, t.display, t.direction, t.ticker, t.qty_max, t.avg_entry, t.status],
    [2, 'order', 'NBIS 261218 C180/C230', 'long', 'NBIS', null, null, 'open']);
  assert.equal(t.key, `E|${TS_R}|NBIS 261218C180|long|tradestation-1324150541-0`);
  assert.deepEqual(t.fills.map((f) => f.order_id), ['1324150541', '1324150541']);
  assert.equal(T.riskOf(t, { planned_stop: 6, planned_risk_usd: null }).risk_note, 'typed_only');

  const schwab = build([
    sc({ id: '501', sym: 'NVDA  261218C00250000', asset: 'option', eff: 'open', side: 'sell', qty: 1, px: 4, t: '2026-11-03T15:00:00Z', order: '9001' }),
    sc({ id: '502', sym: 'NVDA  261218C00200000', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 10, t: '2026-11-03T15:00:01Z', order: '9001' }),
  ]);
  assert.equal(schwab.trades.length, 1);
  assert.deepEqual([schwab.trades[0].display, schwab.trades[0].grouping, schwab.trades[0].direction], ['NVDA 261218 C200/C250', 'order', 'long']);
});

test('grouping: one Schwab order filled across a flat on one contract stays two trades', () => {
  const { trades } = build([
    sc({ id: '601', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 100, t: '2026-11-20T14:31:00Z', order: '7001' }),
    sc({ id: '602', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 101, t: '2026-11-20T14:40:00Z', order: '7002' }),
    sc({ id: '603', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 100.5, t: '2026-11-20T14:50:00Z', order: '7001' }),
  ]);
  assert.deepEqual(trades.map((t) => [t.grouping, t.status]), [['single', 'closed'], ['single', 'open']]);
});

test('grouping: a hand merge joins a third leg under the earliest key; split re-forms the rest; reset restores', () => {
  const fills = [
    ...nbisSpread(),
    fill({ id: '1330000000-0', sym: 'NBIS 261218C250', asset: 'option', eff: 'open', side: 'sell', qty: 1, px: 3, t: '2026-11-05T15:00:00Z' }),
  ];
  const auto = build(fills);
  assert.equal(auto.trades.length, 2);
  const [A, B] = auto.trades[0].legs.map((l) => l.key);
  const C = auto.trades[1].key;
  const at = '2026-11-22T12:00:00.000Z';

  const merged = build(fills, { links: [{ episode_key: C, anchor_key: A, updated_at: at }] });
  assert.equal(merged.trades.length, 1);
  assert.deepEqual([merged.trades[0].key, merged.trades[0].leg_count, merged.trades[0].grouping], [A, 3, 'manual']);
  assert.ok(merged.trades[0].flags.includes('manual_group'));
  assert.equal(merged.trades[0].display, 'NBIS 261218 C180/C230/C250');

  // Split A out the way splitLeg writes it: rows anchored at A move to B, then A goes solo.
  const split = build(fills, { links: [{ episode_key: C, anchor_key: B, updated_at: at }, { episode_key: A, anchor_key: 'solo', updated_at: at }] });
  assert.deepEqual(split.trades.map((t) => [t.key, t.leg_count, t.grouping]), [[A, 1, 'manual'], [B, 2, 'manual']]);

  // Reset A (its own row gone): the order joins it to B again, and C still follows B.
  const reset = build(fills, { links: [{ episode_key: C, anchor_key: B, updated_at: at }] });
  assert.deepEqual(reset.trades.map((t) => [t.key, t.leg_count]), [[A, 3]]);
  // A row whose anchor is gone does nothing.
  const stale = build(fills, { links: [{ episode_key: C, anchor_key: 'E|nope', updated_at: at }] });
  assert.equal(stale.trades.length, 2);
});

test('grouping: a leg split out of its spread and merged into an earlier trade leaves its old order partner behind', () => {
  const fills = [
    fill({ id: '1320000000-0', sym: 'NBIS 261218C250', asset: 'option', eff: 'open', side: 'sell', qty: 1, px: 3, t: '2026-11-01T15:00:00Z' }),
    ...nbisSpread(),
  ];
  const auto = build(fills);
  const D = auto.trades[0].key;
  const [A, B] = auto.trades[1].legs.map((l) => l.key);
  const at = '2026-11-22T12:00:00.000Z';
  // Split A out (A → solo), then merged into D: the merge's row replaces the solo row, and only A has one.
  const moved = build(fills, { links: [{ episode_key: A, anchor_key: D, updated_at: at }] });
  assert.deepEqual(moved.trades.map((t) => [t.key, t.legs.map((l) => l.key).sort()]), [[D, [A, D].sort()], [B, [B]]]);
  assert.deepEqual(moved.trades.map((t) => t.grouping), ['manual', 'single']);
  // The whole spread merged into D (a row for each of its legs) still moves both.
  const whole = build(fills, { links: [{ episode_key: A, anchor_key: D, updated_at: at }, { episode_key: B, anchor_key: D, updated_at: at }] });
  assert.deepEqual(whole.trades.map((t) => [t.key, t.leg_count]), [[D, 3]]);
});

test('grouping: one Schwab spread order filled, closed flat, then filled again is two trades, never joined through the other leg', () => {
  const { trades } = build([
    sc({ id: '701', sym: 'NBIS  271217C00180000', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 12, t: '2026-11-20T15:00:00Z', order: '9001' }),
    sc({ id: '702', sym: 'NBIS  271217C00230000', asset: 'option', eff: 'open', side: 'sell', qty: 1, px: 5, t: '2026-11-20T15:00:00Z', order: '9001' }),
    sc({ id: '703', sym: 'NBIS  271217C00180000', asset: 'option', eff: 'close', side: 'sell', qty: 1, px: 13, t: '2026-11-20T15:10:00Z', order: '9002' }),
    sc({ id: '704', sym: 'NBIS  271217C00230000', asset: 'option', eff: 'close', side: 'buy', qty: 1, px: 5.5, t: '2026-11-20T15:10:00Z', order: '9002' }),
    sc({ id: '705', sym: 'NBIS  271217C00180000', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 12.5, t: '2026-11-20T15:20:00Z', order: '9001' }),
    sc({ id: '706', sym: 'NBIS  271217C00230000', asset: 'option', eff: 'open', side: 'sell', qty: 1, px: 5.2, t: '2026-11-20T15:20:00Z', order: '9001' }),
  ]);
  assert.deepEqual(trades.map((t) => [t.leg_count, t.grouping, t.status, t.display]), [
    [2, 'order', 'closed', 'NBIS 271217 C180/C230'],
    [2, 'order', 'open', 'NBIS 271217 C180/C230'],
  ]);
  assert.deepEqual(trades.map((t) => t.fills.map((f) => f.fill_id)), [
    ['schwab-701', 'schwab-702', 'schwab-703', 'schwab-704'],
    ['schwab-705', 'schwab-706'],
  ]);
});

// ── Ticker, display, search ──

test('ticker and display: futures options by their future, futures by root, OCC options by underlying', () => {
  const { trades } = build([
    sc({ id: '1101', sym: '/LOX26_P95', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 2, t: '2026-10-01T15:00:00Z' }),
    sc({ id: '1102', sym: '/6JU26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 0.0062495, t: '2026-09-10T13:41:00Z' }),
    sc({ id: '1103', sym: 'NVDA  261218C00200000', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 10, t: '2026-11-03T15:00:00Z' }),
    fill({ id: '4001-0', sym: 'BRKB 260717C510', asset: 'option', eff: 'open', side: 'buy', qty: 1, px: 10, t: '2026-06-01T15:00:00Z' }),
  ]);
  const by = Object.fromEntries(trades.map((t) => [t.symbol, t]));
  assert.deepEqual([by['/LOX26_P95'].ticker, by['/LOX26_P95'].display], ['/CL', '/LOX26_P95']);
  assert.equal(by['/6JU26'].ticker, '/6J');
  // A single option reads like a spread's legs whichever broker spelled it; the key and search keep the symbol.
  assert.deepEqual([by['NVDA  261218C00200000'].ticker, by['NVDA  261218C00200000'].display], ['NVDA', 'NVDA 261218 C200']);
  assert.ok(by['NVDA  261218C00200000'].key.includes('|NVDA  261218C00200000|'), by['NVDA  261218C00200000'].key);
  assert.equal(by['BRKB 260717C510'].display, `${by['BRKB 260717C510'].legs[0].option!.underlying} 260717 C510`);
  assert.ok(T.tickerMatches(by['NVDA  261218C00200000'], 'NVDA  261218C00200000'));
  assert.ok(T.tickerMatches(by['BRKB 260717C510'], 'BRK.B'));
});

test('tickerMatches: normName equality on the ticker or any leg contract, never a prefix', () => {
  const mu = { ticker: 'MU', symbol: 'MU' };
  const muCall = { ticker: 'MU', symbol: 'MU 261120C100' };
  assert.ok(T.tickerMatches(mu, 'MU'));
  assert.ok(T.tickerMatches(muCall, 'mu'));
  assert.ok(!T.tickerMatches({ ticker: 'MUR', symbol: 'MUR' }, 'MU'));
  assert.ok(!T.tickerMatches({ ticker: 'MUSA', symbol: 'MUSA' }, 'MU'));
  const nq = { ticker: '/NQ', symbol: '/NQZ26' };
  for (const q of ['nq', 'NQ', '/NQ', 'NQZ26', '/NQZ26']) assert.ok(T.tickerMatches(nq, q), q);
  assert.ok(T.tickerMatches({ ticker: 'BRKB', symbol: 'BRKB 260717C510' }, 'BRK.B'));
  assert.ok(T.tickerMatches({ ticker: 'NVDA', symbol: 'NVDA 261120C200', legs: [{ symbol: 'NVDA 261120C200' }, { symbol: 'NVDA 261120C250' }] }, 'NVDA 261120C250'));
  assert.ok(!T.tickerMatches(mu, ''));
  // A weekly index root is its index: the name the rest of the dashboard uses finds it (65 SPXW trades on 2026-11-22).
  const spxw = { ticker: 'SPXW', symbol: 'SPXW 260616C7535' };
  for (const q of ['SPX', 'spx', '$SPX.X', 'SPXW', 'SPXW 260616C7535']) assert.ok(T.tickerMatches(spxw, q), q);
  assert.ok(T.tickerMatches({ ticker: 'SPX', symbol: 'SPX   261218C07800000' }, 'SPXW'), 'and the other way round');
  assert.ok(T.tickerMatches({ ticker: 'NDXP', symbol: 'NDXP 261120C21000' }, 'NDX'));
  assert.ok(T.tickerMatches({ ticker: 'RUTW', symbol: 'RUTW 261120P2400' }, 'RUT'));
  assert.ok(T.tickerMatches({ ticker: 'VIXW', symbol: 'VIXW 261118C20' }, 'VIX'));
  assert.ok(!T.tickerMatches({ ticker: 'SPXL', symbol: 'SPXL' }, 'SPX'), 'still never a prefix');
  assert.ok(!T.tickerMatches(spxw, 'SP'));
  assert.ok(!T.tickerMatches({ ticker: 'XSP', symbol: 'XSP 261120C680' }, 'SPX'), 'mini-SPX is its own product');
  assert.ok(!T.tickerMatches({ ticker: 'SPY', symbol: 'SPY' }, 'SPX'));
});

// ── Tie-out with the LIFO book, keys, totals ──

function lotRows(fills: PbFill[]): LotRow[] {
  const rows: LotRow[] = [];
  for (const broker of ['tradestation', 'schwab']) {
    const recs = matchLifo(fills.filter((f) => f.broker === broker).map((f) => fillFromRow({ ...f, description: null } as never)), broker);
    for (const r of recs) {
      rows.push({
        trade_id: r.tradeId, account_id: r.accountId, account_tag: r.accountTag, broker: r.broker, symbol: r.symbol,
        description: r.description, asset_type: r.assetType, quantity: r.quantity, open_date: r.openDate, close_date: r.closeDate,
        proceeds: r.proceeds, cost_basis: r.costBasis, realized_pnl: r.realizedPnL, open_time: r.openTime ?? null,
        close_time: r.closeTime ?? null, side: r.side ?? null,
      });
    }
  }
  return rows;
}

function mixedBook(): PbFill[] {
  return [
    fill({ id: '5001-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-18T14:31:00Z', fees: 1 }),
    fill({ id: '5002-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 50, px: 11, t: '2026-11-18T14:40:00Z', fees: 0.5 }),
    fill({ id: '5003-0', sym: 'NVDA', eff: 'close', side: 'sell', qty: 120, px: 12, t: '2026-11-18T15:00:00Z', fees: 1.2 }),
    fill({ id: '5004-0', sym: 'NVDA', eff: 'close', side: 'sell', qty: 30, px: 9, t: '2026-11-19T15:00:00Z', fees: 0.3 }),
    fill({ id: '5005-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 10, px: 9.5, t: '2026-11-19T16:00:00Z' }),
    fill({ id: '5006-0', sym: 'TSLA', eff: 'open', side: 'sell', qty: 40, px: 300, t: '2026-11-18T14:31:00Z', fees: 0.4 }),
    fill({ id: '5007-0', sym: 'TSLA', eff: 'close', side: 'buy', qty: 25, px: 290, t: '2026-11-18T15:31:00Z', fees: 0.25 }),
    fill({ id: '5008-0', sym: 'TSLA', eff: 'close', side: 'buy', qty: 15, px: 305, t: '2026-11-20T15:31:00Z', fees: 0.15 }),
    sc({ id: '5101', sym: '/ESZ26', asset: 'future', eff: 'open', side: 'buy', qty: 2, px: 6000, t: '2026-11-18T23:30:00Z', fees: 4.5 }),
    sc({ id: '5102', sym: '/ESZ26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 6010, t: '2026-11-19T14:00:00Z', fees: 2.25 }),
    sc({ id: '5103', sym: '/ESZ26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 5990, t: '2026-11-19T15:00:00Z', fees: 2.25 }),
    sc({ id: '5104', sym: '/ESZ26', asset: 'future', eff: 'open', side: 'sell', qty: 1, px: 5995, t: '2026-11-19T15:00:00Z', fees: 2.25 }),
    ...nbisSpread(),
    fill({ id: '1324150600-0', sym: 'NBIS 261218C180', asset: 'option', eff: 'close', side: 'sell', qty: 2, px: 14, t: '2026-11-10T15:00:00Z' }),
    fill({ id: '1324150600-1', sym: 'NBIS 261218C230', asset: 'option', eff: 'close', side: 'buy', qty: 2, px: 6, t: '2026-11-10T15:00:00Z' }),
  ];
}

test('tie-out: each closed leg\'s FIFO net equals the LIFO closed_trades lots it opened; gross − fees = net; open_qty = Σ fifo.open', () => {
  const fills = mixedBook();
  const { legs, fifo, trades } = build(fills);
  const lots = lotRows(fills);
  const ids = new Set(fills.map((f) => f.fill_id));
  let checked = 0;
  for (const leg of legs) {
    assert.ok(close6(leg.gross - leg.fees, leg.net), leg.key);
    const sideOpen = fifo.open.filter((o) => o.accountId === leg.account_id && o.symbol === leg.symbol && o.side === leg.direction);
    if (leg.status === 'open') assert.ok(close6(leg.open_qty, sideOpen.reduce((s, o) => s + o.quantity, 0)), leg.key);
    if (leg.status !== 'closed' || leg.flags.includes('expiry_assumed') || leg.flags.includes('exercised')) continue;
    const opens = new Set(leg.fills.filter((f) => f.effect === 'open').map((f) => f.fill_id));
    const lifo = lots.filter((l) => opens.has(openFillOf(l.trade_id, l.broker, ids)!)).reduce((s, l) => s + l.realized_pnl, 0);
    assert.ok(close6(leg.net, lifo), `${leg.key}: ${leg.net} vs ${lifo}`);
    checked++;
  }
  assert.ok(checked >= 4, `${checked} closed legs checked`);
  for (const t of trades) assert.ok(close6(t.gross - t.fees, t.net));
  // The /ESZ26 flip at 15:00: a long leg closed and a short leg still open.
  const es = trades.filter((t) => t.symbol === '/ESZ26');
  assert.deepEqual(es.map((t) => [t.direction, t.status, t.open_qty]), [['long', 'closed', 0], ['short', 'open', 1]]);
});

test('keys: the same across builds when seq is renumbered or same-instant opens / spread legs arrive in another order', () => {
  const fills = mixedBook();
  const keys = (fs: PbFill[]) => {
    const b = build(fs);
    return { trades: b.trades.map((t) => t.key).sort(), legs: b.legs.map((l) => l.key).sort() };
  };
  const first = keys(fills);
  const renumbered = fills.map((f, i) => ({ ...f, seq: 1000 - i }));
  assert.deepEqual(keys(renumbered), first);
  // Same-instant opens: the key fill is the smallest id at the leg's first instant, whichever came first.
  const twin = (a: number, b: number) => [
    { ...fill({ id: '6002-0', sym: 'MU', eff: 'open', side: 'buy', qty: 10, px: 100, t: '2026-11-20T14:31:00Z' }), seq: a },
    { ...fill({ id: '6001-0', sym: 'MU', eff: 'open', side: 'buy', qty: 10, px: 100, t: '2026-11-20T14:31:00Z' }), seq: b },
  ];
  assert.deepEqual(keys(twin(1, 2)), keys(twin(2, 1)));
  assert.equal(keys(twin(1, 2)).trades[0], `E|${TS_R}|MU|long|tradestation-6001-0`);
  const spread = nbisSpread();
  assert.deepEqual(keys([{ ...spread[1], seq: 1 }, { ...spread[0], seq: 2 }]), keys([{ ...spread[0], seq: 1 }, { ...spread[1], seq: 2 }]));
});

test('keys: a same-instant close and open of one contract and side may re-key; the old key is then no trade or leg (an orphan, "missing")', () => {
  const seqs = (closeFirst: boolean) => {
    const a = fill({ id: '7001-0', sym: 'QQQ', eff: 'open', side: 'buy', qty: 100, px: 500, t: '2026-11-20T14:31:00Z' });
    const c = fill({ id: '7002-0', sym: 'QQQ', eff: 'close', side: 'sell', qty: 100, px: 501, t: '2026-11-20T15:00:00Z' });
    const o = fill({ id: '7003-0', sym: 'QQQ', eff: 'open', side: 'buy', qty: 100, px: 501, t: '2026-11-20T15:00:00Z' });
    const z = fill({ id: '7004-0', sym: 'QQQ', eff: 'close', side: 'sell', qty: 100, px: 502, t: '2026-11-20T15:30:00Z' });
    return closeFirst ? [a, { ...c, seq: 10 }, { ...o, seq: 11 }, z] : [a, { ...o, seq: 10 }, { ...c, seq: 11 }, z];
  };
  const before = build(seqs(true));
  const reentry = `E|${TS_R}|QQQ|long|tradestation-7003-0`;
  assert.deepEqual(before.trades.map((t) => t.key), [`E|${TS_R}|QQQ|long|tradestation-7001-0`, reentry]);
  const after = build(seqs(false));
  assert.deepEqual(after.trades.map((t) => t.key), [`E|${TS_R}|QQQ|long|tradestation-7001-0`]);
  assert.ok(!after.trades.some((t) => t.key === reentry) && !after.legs.some((l) => l.key === reentry));
});

// ── Timeframe ──

test('timeframe: stock same day intraday, overnight swing; futures by Globex session or ET date', () => {
  const tf = (sym: string, asset: string, open: string, close: string) => build([
    sc({ id: `${sym}o`, sym, asset, eff: 'open', side: 'buy', qty: 1, px: 100, t: open }),
    sc({ id: `${sym}c`, sym, asset, eff: 'close', side: 'sell', qty: 1, px: 101, t: close }),
  ]).trades[0].timeframe;
  assert.equal(tf('AAPL', 'equity', '2026-11-18T15:00:00Z', '2026-11-18T19:00:00Z'), 'intraday');
  assert.equal(tf('AAPL', 'equity', '2026-11-18T15:00:00Z', '2026-11-19T15:00:00Z'), 'swing');
  // 18:30 ET → 09:00 ET next morning: one Globex session.
  assert.equal(tf('/ESZ26', 'future', '2026-11-18T23:30:00Z', '2026-11-19T14:00:00Z'), 'intraday');
  // 15:48 → 19:58 ET the same ET date: across the 5–6 PM break only.
  assert.equal(tf('/ESZ26', 'future', '2026-11-18T20:48:00Z', '2026-11-19T00:58:00Z'), 'intraday');
  // Held across 17:00 and overnight.
  assert.equal(tf('/ESZ26', 'future', '2026-11-18T20:00:00Z', '2026-11-19T15:00:00Z'), 'swing');
});

// ── Risk and R ──

test('R: long, short, futures, an option premium stop, typed risk, and why R is missing', () => {
  const base = build([
    fill({ id: '8001-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '8002-0', sym: 'NVDA', eff: 'close', side: 'sell', qty: 100, px: 12, t: '2026-11-20T15:31:00Z' }),
    fill({ id: '8003-0', sym: 'TSLA', eff: 'open', side: 'sell', qty: 50, px: 20, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '8004-0', sym: 'TSLA', eff: 'close', side: 'buy', qty: 50, px: 19, t: '2026-11-20T15:31:00Z' }),
    sc({ id: '8101', sym: '/ESZ26', asset: 'future', eff: 'open', side: 'buy', qty: 2, px: 6000, t: '2026-11-20T15:00:00Z' }),
    sc({ id: '8102', sym: '/ESZ26', asset: 'future', eff: 'close', side: 'sell', qty: 2, px: 6020, t: '2026-11-20T16:00:00Z' }),
    fill({ id: '8005-0', sym: 'QQQ 261218C600', asset: 'option', eff: 'open', side: 'buy', qty: 5, px: 3, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '8006-0', sym: 'QQQ 261218C600', asset: 'option', eff: 'close', side: 'sell', qty: 5, px: 4.5, t: '2026-11-20T15:31:00Z' }),
    fill({ id: '8007-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 100, t: '2026-11-20T14:31:00Z' }),
  ]).trades;
  const by = Object.fromEntries(base.map((t) => [t.symbol, t]));
  const r = (t: TradeSummary, stop: number | null, typed: number | null = null) => T.riskOf(t, { planned_stop: stop, planned_risk_usd: typed });
  assert.deepEqual(r(by.NVDA, 9), { risk_usd: 100, r: 2, r_provisional: false, risk_note: null });
  assert.deepEqual(r(by.TSLA, 21), { risk_usd: 50, r: 1, r_provisional: false, risk_note: null });
  assert.deepEqual(r(by['/ESZ26'], 5990), { risk_usd: 1000, r: 2, r_provisional: false, risk_note: null });
  assert.deepEqual(r(by['QQQ 261218C600'], 1.5), { risk_usd: 750, r: 1, r_provisional: false, risk_note: null });
  assert.deepEqual(r(by.NVDA, 9, 400), { risk_usd: 400, r: 0.5, r_provisional: false, risk_note: null }, 'typed risk overrides the stop');
  assert.deepEqual(r(by.NVDA, null), { risk_usd: null, r: null, r_provisional: false, risk_note: 'no_stop' });
  assert.deepEqual(T.riskOf(by.NVDA, null), { risk_usd: null, r: null, r_provisional: false, risk_note: 'no_stop' });
  assert.deepEqual(r(by.NVDA, 10.5), { risk_usd: null, r: null, r_provisional: false, risk_note: 'stop_beyond_entry' });
  assert.deepEqual(r(by.NVDA, 10), { risk_usd: null, r: null, r_provisional: false, risk_note: 'stop_beyond_entry' });
  // An open trade: no R without a mark, a provisional one with it.
  assert.deepEqual(r(by.AMD, 95), { risk_usd: 500, r: null, r_provisional: false, risk_note: null });
  const marked = { ...by.AMD, mark: { price: 102.5, unrealized: 250, at: '2026-11-20T16:00:00.000Z' } };
  assert.deepEqual(r(marked, 95), { risk_usd: 500, r: 0.5, r_provisional: true, risk_note: null });

  const spread = build(nbisSpread()).trades[0];
  assert.deepEqual(r(spread, 6), { risk_usd: null, r: null, r_provisional: false, risk_note: 'typed_only' });
  const closedSpread = build(mixedBook()).trades.find((t) => t.symbol === 'NBIS 261218C180')!;
  assert.equal(closedSpread.leg_count, 2);
  assert.ok(close6(r(closedSpread, null, 700).r!, closedSpread.net / 700));
});

test('reviewStateOf: a review that isn\'t inbox wins; else open, or inbox / history by the cutoff', () => {
  const closed = { status: 'closed' as const, close_session: '2026-11-20' };
  assert.equal(T.reviewStateOf(closed, null, '2026-11-23'), 'history');
  assert.equal(T.reviewStateOf(closed, null, '2026-11-20'), 'inbox');
  assert.equal(T.reviewStateOf(closed, { status: 'inbox' }, '2026-11-23'), 'history');
  assert.equal(T.reviewStateOf(closed, { status: 'reviewed' }, '2026-11-23'), 'reviewed');
  const open = { status: 'open' as const, close_session: null };
  assert.equal(T.reviewStateOf(open, null, '2026-11-01'), 'open');
  assert.equal(T.reviewStateOf(open, { status: 'inbox' }, '2026-11-01'), 'open');
  assert.equal(T.reviewStateOf(open, { status: 'promoted' }, '2026-11-01'), 'promoted');
});

// ── The fill timeline ──

test('fillTimelineMarkdown: times ET, prices as stored (2.455, /6J\'s 0.0062495), the money line', () => {
  const uamy = build([
    fill({ id: '9001-0', sym: 'UAMY', eff: 'open', side: 'buy', qty: 200, px: 2.455, t: '2026-11-20T14:41:00Z', fees: 1 }),
    fill({ id: '9002-0', sym: 'UAMY', eff: 'close', side: 'sell', qty: 200, px: 2.6, t: '2026-11-20T15:05:00Z', fees: 1.1 }),
  ]).trades[0];
  Object.assign(uamy, T.riskOf(uamy, { planned_stop: 2.205, planned_risk_usd: null }));
  assert.equal(T.fillTimelineMarkdown(uamy), [
    '**Fills** (times ET; TradeStation shows one line per order, at completion)',
    '',
    '| Time | Leg | Action | Qty | Price | Fees |',
    '|---|---|---|---:|---:|---:|',
    '| 2026-11-20 09:41 | UAMY | Buy | 200 | 2.455 | 1.00 |',
    '| 2026-11-20 10:05 | UAMY | Sell | 200 | 2.60 | 1.10 |',
    '',
    'Gross +$29.00 · fees $2.10 · net +$26.90 · R +0.54',
  ].join('\n'));

  const yen = build([
    sc({ id: '9101', sym: '/6JU26', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 0.0062495, t: '2026-09-10T13:41:00Z', fees: 2.5 }),
    sc({ id: '9102', sym: '/6JU26', asset: 'future', eff: 'close', side: 'sell', qty: 1, px: 0.00626, t: '2026-09-10T14:05:00Z', fees: 2.5 }),
    sc({ id: '9103', sym: '/6JU26', asset: 'future', eff: 'open', side: 'sell', qty: 2, px: 0.0063, t: '2026-09-10T14:30:00Z', fees: null }),
  ]).trades;
  assert.equal(T.fillTimelineMarkdown(yen[0]), [
    '**Fills** (times ET; TradeStation shows one line per order, at completion)',
    '',
    '| Time | Leg | Action | Qty | Price | Fees |',
    '|---|---|---|---:|---:|---:|',
    '| 2026-09-10 09:41 | /6JU26 | Buy | 1 | 0.0062495 | 2.50 |',
    '| 2026-09-10 10:05 | /6JU26 | Sell | 1 | 0.00626 | 2.50 |',
    '',
    'Gross +$131.25 · fees $5.00 · net +$126.25',
  ].join('\n'));
  // An open short with fees not recorded: a dash, "Sell short", and still open.
  assert.ok(yen[1].flags.includes('fees_unknown'));
  assert.match(T.fillTimelineMarkdown(yen[1]), /\| 2026-09-10 10:30 \| \/6JU26 \| Sell short \| 2 \| 0\.0063 \| — \|/);
  assert.ok(T.fillTimelineMarkdown(yen[1]).endsWith('Gross +$0.00 · fees $0.00 · net +$0.00 (still open)'));
});

test('fmtPrice: the five examples in its doc comment', () => {
  assert.equal(fmtPrice(145.2), '145.20');
  assert.equal(fmtPrice(2.455), '2.455');
  assert.equal(fmtPrice(4.0266666667), '4.0267');
  assert.equal(fmtPrice(0.0062495), '0.0062495');
  assert.equal(fmtPrice(0), '0.00');
});

// ── Date span and round trips ──

test('tradeSpan: an open evening futures trade never inverts; closed spans session → close; an open stock runs to today', () => {
  const now = new Date('2026-11-20T00:00:00Z'); // 19:00 ET on 2026-11-19
  const { trades } = build([
    sc({ id: '9201', sym: '/MGCG27', asset: 'future', eff: 'open', side: 'buy', qty: 1, px: 2700, t: '2026-11-19T23:39:00Z' }),
    fill({ id: '9301-0', sym: 'NVDA', eff: 'open', side: 'buy', qty: 1, px: 100, t: '2026-11-17T15:00:00Z' }),
    fill({ id: '9302-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 1, px: 100, t: '2026-11-17T15:00:00Z' }),
    fill({ id: '9303-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 1, px: 101, t: '2026-11-18T15:00:00Z' }),
  ], { now, today: '2026-11-19' });
  const by = Object.fromEntries(trades.map((t) => [t.symbol, t]));
  assert.equal(by['/MGCG27'].session, '2026-11-20');
  assert.deepEqual(T.tradeSpan(by['/MGCG27'], { today: '2026-11-19', now }), { from: '2026-11-20', to: '2026-11-20' });
  assert.deepEqual(T.tradeSpan(by.AMD, { today: '2026-11-19', now }), { from: '2026-11-17', to: '2026-11-18' });
  assert.deepEqual(T.tradeSpan(by.NVDA, { today: '2026-11-19', now }), { from: '2026-11-17', to: '2026-11-19' });
});

test('trip_keys: each leg\'s date-chained round trips from closed_trades-style rows', () => {
  const fills = [
    // Flat and re-entered the same day: two trades, one round trip.
    fill({ id: '9401-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-20T14:31:00Z' }),
    fill({ id: '9402-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 11, t: '2026-11-20T14:35:00Z' }),
    fill({ id: '9403-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10.5, t: '2026-11-20T15:00:00Z' }),
    fill({ id: '9404-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 10, t: '2026-11-20T15:10:00Z' }),
    // Another day: its own.
    fill({ id: '9405-0', sym: 'AMD', eff: 'open', side: 'buy', qty: 100, px: 10, t: '2026-11-23T14:31:00Z' }),
    fill({ id: '9406-0', sym: 'AMD', eff: 'close', side: 'sell', qty: 100, px: 11, t: '2026-11-23T14:35:00Z' }),
  ];
  const { legs } = build(fills);
  const trips = T.tripKeysOf(legs, lotRows(fills), new Set(fills.map((f) => f.fill_id)));
  assert.deepEqual(legs.map((l) => trips.get(l.key)), [
    [`${TS_R}|AMD|2026-11-20`], [`${TS_R}|AMD|2026-11-20`], [`${TS_R}|AMD|2026-11-23`],
  ]);
});

