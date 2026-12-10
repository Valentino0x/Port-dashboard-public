import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import (exit-review pulls in the DB layer).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-exit-review-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { DailyBar } from '../src/ideas/types';
import type { ExitLot, ExitTrip } from '../src/db/exit-review';

/** Weekdays from 2026-02-02 to 2026-04-30, flat at 100 (range 99–101), with overrides. */
function series(over: Record<string, Partial<DailyBar>> = {}, scale = 1): DailyBar[] {
  const out: DailyBar[] = [];
  for (let t = Date.UTC(2026, 1, 2); t <= Date.UTC(2026, 3, 30); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const date = d.toISOString().slice(0, 10);
    const b = { date, open: 100, high: 101, low: 99, close: 100, volume: 1_000_000, ...over[date] };
    out.push({ ...b, open: b.open * scale, high: b.high * scale, low: b.low * scale, close: b.close * scale });
  }
  return out;
}

/** Up 8% then down 3% inside a 3/2 → 3/6 hold. */
const PATH: Record<string, Partial<DailyBar>> = {
  '2026-03-02': { close: 100.5 },
  '2026-03-03': { high: 108, low: 99, close: 106 },
  '2026-03-04': { high: 106, low: 97, close: 101 },
  '2026-03-05': { high: 103, low: 100, close: 102 },
  '2026-03-06': { high: 105, low: 101, close: 104 },
};

const lotOf = (over: Partial<ExitLot> = {}): ExitLot => ({
  qty: 100, mult: 1, openPx: 100, closePx: 104, cost: 10_000, pnl: 400,
  openTime: '2026-03-02T15:00:00Z', closeTime: '2026-03-06T15:00:00Z', openSession: '2026-03-02', closeSession: '2026-03-06', ...over,
});
const tripOf = (over: Partial<ExitTrip> = {}): ExitTrip => ({
  key: 'A1|AAA|2026-03-02', symbol: 'AAA', assetType: 'equity', accountTag: 'TS-M', side: 'long', bias: 'bullish', barSymbol: 'AAA',
  entrySession: '2026-03-02', exitSession: '2026-03-06', lots: [lotOf()], realized: 400, ...over,
});

test('MFE/MAE from the sessions strictly between entry and exit plus the fills; giveback = MFE $ − realized', async () => {
  const { reviewTrip } = await import('../src/db/exit-review');
  const r = reviewTrip(tripOf(), series(PATH));
  assert.equal(r.status, 'ok');
  assert.equal(r.carried, true);
  assert.equal(r.sessionsHeld, 5);
  assert.ok(Math.abs(r.mfePct! - 8) < 1e-9, `mfe ${r.mfePct}`);
  assert.ok(Math.abs(r.maePct! + 3) < 1e-9, `mae ${r.maePct}`);
  assert.ok(Math.abs(r.mfeDollars! - 800) < 1e-9);
  assert.ok(Math.abs(r.maeDollars! + 300) < 1e-9);
  assert.ok(Math.abs(r.giveback! - 400) < 1e-9);
  assert.equal(r.split, null);

  // A short: the same path is 3% for it and 8% against it.
  const s = reviewTrip(tripOf({ side: 'short', bias: 'bearish', lots: [lotOf({ closePx: 97, pnl: 300 })], realized: 300 }), series(PATH));
  assert.ok(Math.abs(s.mfePct! - 3) < 1e-9);
  assert.ok(Math.abs(s.maePct! + 8) < 1e-9);

  // Same session: nothing to review.
  assert.equal(reviewTrip(tripOf({ exitSession: '2026-03-02' }), series(PATH)).status, 'same-session');
  assert.equal(reviewTrip(tripOf(), null).status, 'no-bars');
});

test('dollars lot by lot: an add after the run never held the best of it', async () => {
  const { reviewTrip } = await import('../src/db/exit-review');
  const add = lotOf({ openPx: 102, closePx: 104, cost: 10_200, pnl: 200, openTime: '2026-03-05T15:00:00Z', openSession: '2026-03-05' });
  const r = reviewTrip(tripOf({ lots: [lotOf(), add], realized: 600 }), series(PATH));
  // $: the first lot's 8 × 100, the add's 2 × 100 (its window holds no session, only fills at 102–104).
  assert.ok(Math.abs(r.mfeDollars! - 1_000) < 1e-9, `mfe$ ${r.mfeDollars}`);
  // Trip %: the same lot-by-lot dollars over what was entered (10,000 + 10,200), never the 108 high
  // against the 101 average, a move no lot held (the add came after the run).
  assert.ok(Math.abs(r.mfePct! - (1_000 / 20_200) * 100) < 1e-9, `mfe% ${r.mfePct}`);
  assert.ok(r.mfePct! < (108 / 101 - 1) * 100);
  // MAE: the first lot saw 97 (−3 × 100); the add never went below its 102 entry.
  assert.ok(Math.abs(r.maeDollars! + 300) < 1e-9, `mae$ ${r.maeDollars}`);
  assert.ok(Math.abs(r.maePct! + (300 / 20_200) * 100) < 1e-9);
});

test('giveback: open profit surrendered on trips that were up; losses after being up and never-up trips counted apart', async () => {
  const { reviewTrip, summarize } = await import('../src/db/exit-review');
  // Up 8% (+$800 at best), closed at 98: realized −$200. Gave back the whole $800, then lost $200 more.
  const red = reviewTrip(tripOf({ lots: [lotOf({ closePx: 98, pnl: -200 })], realized: -200 }), series(PATH));
  assert.ok(Math.abs(red.mfeDollars! - 800) < 1e-9);
  assert.equal(red.giveback, 800, 'the open profit, not the loss below zero');
  assert.equal(red.mfeLessRealized, 1_000);
  // Bought at 110 into a 3/3 high of 108: never up; the loss is not "given back".
  const never = reviewTrip(tripOf({ key: 'n', lots: [lotOf({ openPx: 110, closePx: 104, cost: 11_000, pnl: -600 })], realized: -600 }),
    series({ ...PATH, '2026-03-02': { high: 111, low: 99, close: 109 } }));
  assert.equal(never.status, 'ok');
  assert.equal(never.mfeDollars, 0);
  assert.equal(never.giveback, 0);
  assert.equal(never.mfeLessRealized, 600);
  // Kept part: +$400 of $800.
  const kept = reviewTrip(tripOf({ key: 'k' }), series(PATH));
  assert.equal(kept.giveback, 400);

  // Option ≈$ sum apart from the exact dollars.
  const opt = reviewTrip(tripOf({
    key: 'o', symbol: 'AAA 260619C100', assetType: 'option',
    lots: [lotOf({ qty: 2, mult: 100, openPx: 5, closePx: 6, cost: 1_000, pnl: 200 })], realized: 200,
  }), series(PATH));
  assert.equal(opt.dollarsApprox, true);
  const s = summarize([red, never, kept, opt]);
  assert.equal(s.giveback, 800 + 0 + 400 + opt.giveback!);
  assert.deepEqual([s.exact.trips, s.exact.giveback, s.exact.upThenRed, s.exact.upThenRedPnl, s.exact.neverUp, s.exact.neverUpPnl], [3, 1_200, 1, -200, 1, -600]);
  assert.deepEqual([s.approx.trips, s.approx.giveback], [1, opt.giveback]);
  assert.equal(s.mfeLessRealized, s.exact.mfeLessRealized + s.approx.mfeLessRealized);
});

test('split guard: bars off by a split ratio are snapped and flagged; no ratio fits → left out; a big day is not a split', async () => {
  const { reviewTrip, snapSplit } = await import('../src/db/exit-review');
  assert.equal(snapSplit(0.502), 0.5);
  assert.equal(snapSplit(0.098), 0.1);
  assert.equal(snapSplit(1.48), 1.5);
  assert.equal(snapSplit(0.82), null);

  // 2:1 split after the trip: the (adjusted) bars are half the fills.
  const half = reviewTrip(tripOf(), series(PATH, 0.5));
  assert.equal(half.status, 'ok');
  assert.equal(half.split!.ratio, 0.5);
  assert.ok(Math.abs(half.split!.k - 0.5025) < 1e-9);
  assert.ok(Math.abs(half.mfePct! - 8) < 1e-9, 'measured in fill units');

  // Off by 18%: no ratio fits, and the fill is outside the session's range.
  const off = reviewTrip(tripOf(), series(PATH, 0.82));
  assert.equal(off.status, 'price-mismatch');
  assert.equal(off.mfePct, null);

  // Bought at 100, closed the day at 120: the fill sits inside the day's range, so no split.
  const bigDay = reviewTrip(tripOf(), series({ ...PATH, '2026-03-02': { high: 121, low: 99, close: 120 } }));
  assert.equal(bigDay.status, 'ok');
  assert.equal(bigDay.split, null);
});

test('futures: a back-adjusted continuous series is shifted until the entry fill sits in the session range', async () => {
  const { reviewTrip } = await import('../src/db/exit-review');
  const bars = series({ '2026-03-02': { high: 101, low: 99, close: 100 }, '2026-03-03': { high: 104, low: 99, close: 103 } }, 40);
  // Fill 4,100 vs the session's 3,960–4,040: shifted +60.
  const fut = tripOf({
    symbol: '/GCJ26', assetType: 'future', barSymbol: '/GC',
    lots: [lotOf({ qty: 1, mult: 100, openPx: 4_100, closePx: 4_150, cost: 410_000, pnl: 5_000 })], realized: 5_000,
  });
  const r = reviewTrip(fut, bars);
  assert.equal(r.shift, 60);
  // Best: 4,160 (3/3 high) + 60 = 4,220, i.e. 120 points × $100.
  assert.ok(Math.abs(r.mfeDollars! - 12_000) < 1e-6, `mfe$ ${r.mfeDollars}`);
  assert.equal(r.after20.status, 'unranked', 'futures have no stock peers');
});

test('options: the underlying\'s % always; ≈$ only from an IV inverted with more than 7 days left', async () => {
  const { reviewTrip } = await import('../src/db/exit-review');
  const opt = (symbol: string, premium: number) => tripOf({
    symbol, assetType: 'option', barSymbol: 'AAA',
    lots: [lotOf({ qty: 2, mult: 100, openPx: premium, closePx: premium + 1, cost: premium * 200, pnl: 200 })], realized: 200,
  });
  // Expires 3/6: 4 days at entry, no IV.
  const short = reviewTrip(opt('AAA 260306C100', 1.5), series(PATH));
  assert.equal(short.status, 'ok');
  assert.ok(Math.abs(short.mfePct! - (108 / 100.5 - 1) * 100) < 1e-9, 'from the entry session\'s close');
  assert.equal(short.mfeDollars, null);
  assert.equal(short.giveback, null);
  assert.equal(short.dollarsApprox, false);

  // June expiry: IV from the 5.00 entry; the 3/3 rally to 108 reprices it higher.
  const long = reviewTrip(opt('AAA 260619C100', 5), series(PATH));
  assert.equal(long.dollarsApprox, true);
  assert.ok(long.iv! > 0.1 && long.iv! < 0.5, `iv ${long.iv}`);
  assert.ok(long.mfeDollars! > 600 && long.mfeDollars! < 2 * 100 * 8, `≈$ ${long.mfeDollars}`);
  assert.ok(long.maeDollars! < 0);
});

test('after the exit: the move 5 and 20 sessions on, direction-adjusted, against same-volatility peers', async () => {
  const { reviewTrip } = await import('../src/db/exit-review');
  const { atrPctAt } = await import('../src/jack/winners');
  // 20 sessions after the 3/6 exit (close 104) the stock is at 130: +25% your way.
  const bars = series(PATH);
  const i = bars.findIndex((b) => b.date === '2026-03-06');
  bars[i + 20] = { ...bars[i + 20], close: 130, high: 131 };
  bars[i + 5] = { ...bars[i + 5], close: 99, low: 98 };
  // 30 names with the stock's own ATR% (one decile), moves lo … lo + 29.
  const atr = atrPctAt(bars, i)!;
  const peers = (lo: number) => () => Array.from({ length: 30 }, (_, k) => ({ atrPct: atr, ret: lo + k }));
  const ran = reviewTrip(tripOf(), bars, peers(-10));
  assert.ok(Math.abs(ran.after20.move! - 25) < 1e-9);
  assert.equal(ran.after20.status, 'ran');
  assert.equal(ran.after20.peers!.pctile, 100);
  assert.ok(Math.abs(ran.after5.move! - (99 / 104 - 1) * 100) < 1e-9);
  assert.equal(ran.after5.status, 'below', '−4.8% beats 6 of the 30 peers (−10 … −5)');
  assert.equal(ran.after5.peers!.pctile, 20);
  // Peers that all did better: below them.
  assert.equal(reviewTrip(tripOf(), bars, peers(26)).after20.status, 'below');
  // A short sold before the rally: +25% is against it, so after the exit it "fell" for the short's direction.
  const short = reviewTrip(tripOf({ side: 'short', bias: 'bearish', lots: [lotOf({ closePx: 97 })] }), bars, peers(-29));
  assert.ok(Math.abs(short.after20.move! + 25) < 1e-9);
  // Too recent.
  const late = reviewTrip(tripOf({ entrySession: '2026-04-20', exitSession: '2026-04-27', lots: [lotOf({ openSession: '2026-04-20', closeSession: '2026-04-27', openTime: null, closeTime: null })] }), bars, peers(0));
  assert.equal(late.after20.status, 'pending');
});

test('edge: exit dimensions bucket trips but never rank as leaks or edges', async () => {
  const { edgeFrom } = await import('../src/db/edge');
  const { reviewTrip } = await import('../src/db/exit-review');
  const { atrPctAt } = await import('../src/jack/winners');
  type CT = import('../src/db/edge').CtxTrip;
  const bars = series(PATH);
  const i = bars.findIndex((b) => b.date === '2026-03-06');
  bars[i + 20] = { ...bars[i + 20], close: 130 };
  const atr = atrPctAt(bars, i)!;
  const ran = reviewTrip(tripOf(), bars, () => Array.from({ length: 30 }, (_, k) => ({ atrPct: atr, ret: k - 10 })));
  assert.equal(ran.after20.status, 'ran');
  const trips = Array.from({ length: 40 }, (_, k) => ({
    key: `k${k}`, accountTag: 'TS-M', assetType: 'equity', symbol: 'AAA', pnl: k < 20 ? -1_000 : 500, daysHeld: 4, rMultiple: null,
    context: null, exit: k < 20 ? ran : { ...ran, after20: { ...ran.after20, status: 'below' as const } },
  })) as unknown as CT[];
  const r = edgeFrom(trips, { year: 2026, dim: 'afterExit', minN: 5, coverage: { ideasFrom: null, screensFrom: null, flowFrom: null } });
  assert.deepEqual(r.buckets.map((b) => [b.value, b.n]), [['ran on (top decile)', 20], ['below peers', 20]]);
  const ranked = new Set([...r.leaks, ...r.edges].map((c) => c.dim));
  for (const d of ['mfe', 'kept', 'afterExit']) assert.ok(!ranked.has(d), `${d} is an outcome`);
  assert.ok(r.dims.filter((d) => d.group === 'Exit').every((d) => d.outcome));
  assert.equal(r.exits.summary.after20.ran, 20);
  assert.equal(r.exits.soldThenRan.length, 5);
});

test('a position opened before November of the year before: its bars and opening fill still reach the review and the ledger', async () => {
  const { getDb } = await import('../src/db/schema');
  const { exitReadings } = await import('../src/db/exit-review');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const { ruleLedger } = await import('../src/discipline/data');
  const db = getDb();
  assert.ok(db.name.startsWith(dir), 'scratch database');
  // Weekday bars from June 2025, flat at 50 until a run in January 2026.
  const bar = db.prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let t = Date.UTC(2025, 5, 2); t <= Date.UTC(2026, 1, 27); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    const date = d.toISOString().slice(0, 10);
    const run = date >= '2026-01-12' && date <= '2026-01-16';
    bar.run('HOLDY', date, 50, run ? 61 : 50.5, 49.5, run ? 60 : 50, 1e6);
  }
  const lot = db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time, side)
                          VALUES (?, 'A1', 'TS-M', 'tradestation', ?, 'equity', 100, ?, ?, ?, ?, ?, ?, ?, 'long')`);
  // Opened 7/1/2025, sold 2/10/2026 at 51: up 22% at the January high, kept 2%.
  lot.run('tradestation-h1-h2', 'HOLDY', '2025-07-01', '2026-02-10', 5_100, 5_000, 100, '2025-07-01T15:00:00Z', '2026-02-10T15:00:00Z');
  const r = exitReadings(2026).readings.get('A1|HOLDY|2025-07-01');
  assert.ok(r, 'reviewed');
  assert.equal(r!.status, 'ok', 'bars reach back to the 2025 entry');
  assert.ok(Math.abs(r!.mfeDollars! - 1_100) < 1e-9, `mfe$ ${r!.mfeDollars}`);
  assert.ok(Math.abs(r!.giveback! - 1_000) < 1e-9);

  // The ledger in 2027: a lot opened 12/15/2026 and sold in January joins its stored 2026 opening fill.
  const f = (fillId: string, time: string, effect: 'open' | 'close', side: 'buy' | 'sell') => ({
    fillId, broker: 'tradestation', accountId: 'A1', accountTag: 'TS-M', symbol: 'HOLDY', assetType: 'equity',
    effect, side, quantity: 100, price: 50, multiplier: 1, time, etDate: time.slice(0, 10),
  });
  replaceBrokerFills('tradestation', [f('tradestation-y1', '2026-12-15T15:00:00.000Z', 'open', 'buy'), f('tradestation-y2', '2027-01-12T15:00:00.000Z', 'close', 'sell')]);
  lot.run('tradestation-y1-y2', 'HOLDY', '2026-12-15', '2027-01-12', 5_000, 5_000, 0, '2026-12-15T15:00:00Z', '2027-01-12T15:00:00Z');
  const L = ruleLedger(new Date('2027-01-15T17:00:00Z'));
  assert.deepEqual([L.year, L.from, L.yearLots, L.lotsWithoutFill], [2027, '2026-12-15', 1, 0]);
});
