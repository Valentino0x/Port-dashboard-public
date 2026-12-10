import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import: static imports are hoisted, so every
// src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-trade-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import { FUTURES_ROOTS, isFuturesInput } from '../frontend/src/components/jack/futures';
import { parseInput } from '../frontend/src/components/jack/commands';

let F: typeof import('../src/jack/futures');
let P: typeof import('../src/jack/precheck');
let W: typeof import('../src/jack/winners');
let C: typeof import('../src/jack/console');
let K: typeof import('../src/config/constants');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  F = await import('../src/jack/futures');
  P = await import('../src/jack/precheck');
  W = await import('../src/jack/winners');
  C = await import('../src/jack/console');
  K = await import('../src/config/constants');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

type Bar = import('../src/ideas/types').DailyBar;
const bar = (date: string, close: number, range = 1): Bar => ({ date, open: close, high: close + range / 2, low: close - range / 2, close, volume: 1000 });
const day = (i: number) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

// ── Futures symbols ──────────────────────────────────────────────────────────

test('TradeStation symbols: continuous roots, contracts, CBOT and FX roots', () => {
  assert.equal(K.tsMarketSymbol('NVDA'), 'NVDA');
  assert.equal(K.tsMarketSymbol('/NQ'), '@NQ');
  assert.equal(K.tsMarketSymbol('/ZW'), '@W');
  assert.equal(K.tsMarketSymbol('/ZN'), '@TY');
  assert.equal(K.tsMarketSymbol('/ZB'), '@US');
  assert.equal(K.tsMarketSymbol('/6J'), '@JY');
  assert.equal(K.tsMarketSymbol('/NQZ26'), 'NQZ26');
  assert.equal(K.tsMarketSymbol('/ZWK26'), 'WK26');
  assert.equal(F.futuresWireSymbol('/SIL'), '@SI', 'no @SIL series: it reads silver\'s');
  assert.equal(F.futuresWireSymbol('/SILZ26'), 'SILZ26', 'a contract stays itself');
});

test('futureSpec matches roots, contracts and the other FX convention', () => {
  assert.equal(F.futureSpec('/NQ')?.symbol, '/NQ');
  assert.equal(F.futureSpec('/nqz26')?.symbol, '/NQ');
  assert.equal(F.futureSpec('/JYZ26')?.symbol, '/6J', 'TradeStation\'s JY is CME\'s 6J');
  assert.equal(F.futureSpec('/6JU26')?.symbol, '/6J');
  assert.equal(F.futureSpec('/CL'), null, 'NYMEX is not entitled, so not listed');
  assert.equal(F.futureSpec('NVDA'), null);
  assert.equal(F.isCommodity('/GCZ26'), true);
  assert.equal(F.isCommodity('/NQ'), false);
});

test('the top bar knows the same roots as the backend, and none is a command code', () => {
  assert.deepEqual([...FUTURES_ROOTS].sort(), F.FUTURES.map((f) => f.symbol).sort());
  assert.ok(isFuturesInput('/nq') && isFuturesInput('/NQZ26') && isFuturesInput('/MNQZ26') && isFuturesInput('/SILZ26'));
  assert.ok(!isFuturesInput('/GP') && !isFuturesInput('/CL') && !isFuturesInput('NQ'));
  assert.deepEqual(parseInput('/nq'), { kind: 'symbol', symbol: '/NQ' });
  const gp = parseInput('/NQ GP');
  assert.equal(gp.kind, 'command');
  assert.equal(gp.kind === 'command' && gp.symbol, '/NQ');
  const code = parseInput('/gp');
  assert.equal(code.kind === 'command' && code.symbol, null, '/GP is still the chart code on the current symbol');
});

// ── Futures sessions ─────────────────────────────────────────────────────────

test('futures sessions: Sunday 6 PM to Friday 5 PM ET, the daily break, dated by the day they end', () => {
  const at = (iso: string) => new Date(iso);
  // Wednesday 2026-11-18 (EST, UTC−5).
  assert.equal(F.futuresMarketOpen(at('2026-11-18T19:00:00Z')), true);
  assert.equal(F.futuresSessionDate(at('2026-11-18T19:00:00Z')), '2026-11-18');
  assert.equal(F.lastSettledSession(at('2026-11-18T19:00:00Z')), '2026-11-17');
  assert.equal(F.futuresMarketOpen(at('2026-11-18T22:30:00Z')), false, '5–6 PM break');
  assert.equal(F.lastSettledSession(at('2026-11-18T22:30:00Z')), '2026-11-18', 'settled from 5:15 PM');
  assert.equal(F.futuresSessionDate(at('2026-11-18T23:30:00Z')), '2026-11-19', 'the evening opens tomorrow\'s session');
  // Friday close, the weekend, Sunday open.
  assert.equal(F.futuresMarketOpen(at('2026-11-20T22:30:00Z')), false);
  assert.equal(F.futuresSessionDate(at('2026-11-20T23:30:00Z')), null);
  assert.equal(F.futuresMarketOpen(at('2026-11-21T17:00:00Z')), false);
  assert.equal(F.futuresSessionDate(at('2026-11-22T20:00:00Z')), null, 'Sunday before 6 PM');
  assert.equal(F.futuresMarketOpen(at('2026-11-22T23:30:00Z')), true);
  assert.equal(F.futuresSessionDate(at('2026-11-22T23:30:00Z')), '2026-11-23');
});

test('settled bars drop the session in progress and bad prints', () => {
  const raw = [
    { TimeStamp: '2026-11-16T22:00:00Z', Open: '1', High: '2', Low: '0.5', Close: '1.5', TotalVolume: '10' },
    { TimeStamp: '2026-11-17T22:00:00Z', Open: '1.5', High: '2', Low: '1', Close: '0', TotalVolume: '10' },
    { TimeStamp: '2026-11-18T22:00:00Z', Open: '1.5', High: '3', Low: '1', Close: '2.5', TotalVolume: '10' },
  ];
  const out = F.settledBars(raw, '2026-11-17');
  assert.deepEqual(out.map((b) => b.date), ['2026-11-16']);
});

test('the developing bar only exists for a session newer than the last settled bar', () => {
  const q = { symbol: '/NQ', contract: null, description: null, last: 105, open: 100, high: 106, low: 99, prevClose: 100, volume: 5, pointValue: 20, tradeTime: null, error: null };
  const now = new Date('2026-11-18T19:00:00Z');
  const dev = F.futuresDevelopingBar(bar('2026-11-17', 100), q, now);
  assert.deepEqual(dev, { date: '2026-11-18', open: 100, high: 106, low: 99, close: 105, volume: 5 });
  assert.equal(F.futuresDevelopingBar(bar('2026-11-18', 100), q, now), null);
  assert.equal(F.futuresDevelopingBar(bar('2026-11-17', 100), { ...q, last: null }, now), null);
});

test('futures row: notional, ATR in dollars, contracts per 1× NW, trend', () => {
  const bars = Array.from({ length: 260 }, (_, i) => bar(day(i), 100 + i * 0.5, 2));
  const spec = F.futureSpec('/NQ')!;
  const q = { symbol: '/NQ', contract: 'NQZ26', description: null, last: 230, open: 229, high: 231, low: 228, prevClose: 229.5, volume: 1, pointValue: 20, tradeTime: null, error: null };
  const r = F.futureRow(spec, bars, q, 460_000, null);
  assert.equal(r.notional, 230 * 20);
  assert.equal(r.contractsPerNw, 460_000 / 4600);
  assert.equal(r.trend, 'up');
  assert.ok(r.atr !== null && Math.abs(r.atrDollars! - r.atr * 20) < 1e-9);
  assert.ok(Math.abs(r.chgPct! - (230 / 229.5 - 1) * 100) < 1e-9);
  const down = F.futureRow(spec, bars.map((b, i) => bar(b.date, 300 - i * 0.5, 2)), null, null, null);
  assert.equal(down.trend, 'down');
  assert.equal(down.contractsPerNw, null, 'no NW, no sizing');
});

test('held futures group by listed root across contracts and accounts', () => {
  const leg = (symbol: string, side: 'long' | 'short', quantity: number, exposure: number, openPnL: number, accountTag = 'SC-M') =>
    ({ symbol, side, quantity, exposure, openPnL, accountTag, assetType: 'future' }) as unknown as import('../src/risk/heat').PositionHeat;
  const held = F.heldFutures([
    leg('/NQZ26', 'long', 2, 1_090_000, 5000),
    leg('/MNQZ26', 'short', 3, 160_000, -200, 'TS-T'),
    leg('/NQH27', 'short', 1, 545_000, 100),
    leg('/6JZ26', 'long', 1, 78_000, 50),
  ], 1_000_000);
  const nq = held.get('/NQ')!;
  assert.equal(nq.contracts, 1);
  assert.equal(nq.notional, 1_635_000);
  assert.equal(nq.nwMultiple, 1.635);
  assert.deepEqual(nq.legs, ['/NQZ26', '/NQH27']);
  assert.equal(held.get('/MNQ')!.contracts, -3);
  assert.equal(held.get('/6J')!.contracts, 1);
});

// ── Pre-trade check ──────────────────────────────────────────────────────────

test('check verdict is the worst line', () => {
  const l = (status: import('../src/jack/precheck').CheckStatus) => ({ id: status, label: status, status, detail: '' });
  assert.deepEqual(P.summarize([l('ok'), l('info')]), { verdict: 'info', counts: { ok: 1, info: 1, warn: 0, breach: 0 } });
  assert.equal(P.summarize([l('ok'), l('warn'), l('breach'), l('warn')]).verdict, 'breach');
  assert.equal(P.summarize([]).verdict, 'ok');
});

test('recent exits: by underlying (options and futures contracts count), newest first', () => {
  const lots = [
    { symbol: 'NVDA', asset_type: 'equity', close_date: '2026-11-12', realized_pnl: -300 },
    { symbol: 'NVDA 261218C200', asset_type: 'option', close_date: '2026-11-12', realized_pnl: 159 },
    { symbol: 'NVDA', asset_type: 'equity', close_date: '2026-11-16', realized_pnl: -50 },
    { symbol: 'NVDA', asset_type: 'equity', close_date: '2026-11-01', realized_pnl: 900 },
    { symbol: 'AMD', asset_type: 'equity', close_date: '2026-11-16', realized_pnl: 10 },
    { symbol: '/NQZ26', asset_type: 'future', close_date: '2026-11-17', realized_pnl: -2000 },
  ];
  assert.deepEqual(P.recentExits(lots, 'NVDA', '2026-11-10'), [{ date: '2026-11-16', pnl: -50 }, { date: '2026-11-12', pnl: -141 }]);
  assert.deepEqual(P.recentExits(lots, '/NQ', '2026-11-10'), [{ date: '2026-11-17', pnl: -2000 }]);
});

test('console check parsing', () => {
  assert.deepEqual(C.parseCheck(['nvda', 'buy', '$40k', 'stop', '171.5']), { symbol: 'NVDA', side: 'buy', dollars: 40_000, stop: 171.5 });
  assert.deepEqual(C.parseCheck(['/nq', 'long', '2']), { symbol: '/NQ', side: 'buy', quantity: 2 });
  assert.deepEqual(C.parseCheck(['AAPL', 'buy', '$9,000', 'option']), { symbol: 'AAPL', side: 'buy', dollars: 9000, kind: 'option' });
  assert.deepEqual(C.parseCheck(['TSLA', 'short', '300']), { symbol: 'TSLA', side: 'short', quantity: 300 });
  assert.deepEqual(C.parseCheck(['MU', 'buy', '$5k', 'call']), { symbol: 'MU', side: 'buy', dollars: 5000, kind: 'option', right: 'call' });
  assert.deepEqual(C.parseCheck(['MU', 'buy', '2', 'puts']), { symbol: 'MU', side: 'buy', quantity: 2, kind: 'option', right: 'put' });
  assert.equal(C.parseCheck(['NVDA']), null);
  assert.equal(C.parseCheck(['NVDA', 'hold']), null);
  assert.equal(C.parseCheck(['NVDA', 'buy', 'lots']), null);
  assert.equal(C.parseCheck(['NVDA', 'buy', 'stop', 'x']), null);
});

test('check rejects symbols it cannot size before touching the book', async () => {
  await assert.rejects(P.preTradeCheck({ symbol: '/CL', side: 'buy' }), P.CheckInputError);
  await assert.rejects(P.preTradeCheck({ symbol: 'NOT A SYMBOL', side: 'buy' }), P.CheckInputError);
  await assert.rejects(P.preTradeCheck({ symbol: '/NQ', side: 'buy', kind: 'stock' }), P.CheckInputError);
});

// ── Held winners ─────────────────────────────────────────────────────────────

test('bars before a date and ATR% at a bar', () => {
  const bars = Array.from({ length: 30 }, (_, i) => bar(day(i), 100, 2));
  assert.equal(W.lastBefore(bars, day(10)), 9);
  assert.equal(W.lastBefore(bars, day(0)), -1);
  assert.equal(W.lastBefore(bars, '2099-01-01'), 29);
  assert.ok(Math.abs(W.atrPctAt(bars, 20)! - 2) < 1e-9, 'a 2-point range on 100 = 2%');
  assert.equal(W.atrPctAt(bars, 10), null, 'needs 15 bars');
});

test('peers: same volatility decile, median and the share beaten', () => {
  const universe = Array.from({ length: 100 }, (_, i) => ({ atrPct: i + 1, ret: i % 10 }));
  const r = W.rankAmongPeers({ atrPct: 55.5, ret: 7.5 }, universe);
  assert.equal(r.decile, 5);
  assert.equal(r.n, 10, 'the decile holds atrPct 51–60');
  assert.equal(r.pctile, 80, 'beats rets 0–7 of the ten');
  assert.equal(r.median, 4.5);
  assert.deepEqual(W.rankAmongPeers({ atrPct: 1, ret: 1 }, universe.slice(0, 10)), { n: 0, median: null, pctile: null, decile: null });
});

test('status thresholds', () => {
  assert.equal(W.statusOf(5, 92, true), 'top-decile');
  assert.equal(W.statusOf(5, 90, true), 'top-decile');
  assert.equal(W.statusOf(5, 60, true), 'ahead');
  assert.equal(W.statusOf(5, 10, true), 'behind');
  assert.equal(W.statusOf(0, 99, true), 'new');
  assert.equal(W.statusOf(5, null, false), 'unranked');
  assert.equal(W.statusOf(null, null, false), 'no-data');
});

test('adds: pyramids above the running average, averaging down below, a burst is one entry', () => {
  const f = (side: 'buy' | 'sell', quantity: number, price: number, time: string) => ({ side, quantity, price, time, et_date: time.slice(0, 10) });
  const long = W.classifyAdds([
    f('buy', 100, 10, '2026-11-10T15:00:00Z'),
    f('buy', 100, 10.5, '2026-11-10T15:00:30Z'),
    f('buy', 50, 12, '2026-11-11T15:00:00Z'),
    f('buy', 50, 9, '2026-11-12T15:00:00Z'),
    f('sell', 50, 13, '2026-11-12T16:00:00Z'),
  ], true);
  assert.deepEqual(long, { pyramids: 1, averagingDown: 1 });
  const short = W.classifyAdds([f('sell', 10, 50, '2026-11-10T15:00:00Z'), f('sell', 10, 45, '2026-11-11T15:00:00Z'), f('sell', 10, 52, '2026-11-12T15:00:00Z')], false);
  assert.deepEqual(short, { pyramids: 1, averagingDown: 1 }, 'a short adds to a winner below its average');
});
