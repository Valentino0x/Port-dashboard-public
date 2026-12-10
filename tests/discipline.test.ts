import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import (dotenv never
// overrides a variable that is already set, even to '').
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-discipline-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { DLot, DFill } from '../src/discipline/rules';
import type { UnifiedPosition, DashboardSnapshot } from '../src/brokers/types';

// November 2026 is EST: ET = UTC − 5, so 15:00Z is 10:00 ET.
const lot = (over: Partial<DLot>): DLot => ({
  account_id: 'A1', account_tag: 'TS-M', symbol: 'AAA', asset_type: 'equity',
  open_date: '2026-11-09', close_date: '2026-11-09', open_time: null, close_time: null,
  cost_basis: 10_000, realized_pnl: 0, ...over,
});
const fill = (over: Partial<DFill>): DFill => ({
  fill_id: Math.random().toString(36).slice(2), account_id: 'A1', account_tag: 'TS-M', symbol: 'AAA', asset_type: 'equity',
  effect: 'open', side: 'buy', quantity: 100, price: 100, multiplier: 1, time: '2026-11-09T15:00:00.000Z', et_date: '2026-11-09', ...over,
});

test('turnover: Σ |cost| of stock + option lots by ET close month; same-day share; futures apart', async () => {
  const { turnoverByMonth } = await import('../src/discipline/rules');
  const t = turnoverByMonth([
    lot({ cost_basis: 40_000, realized_pnl: -500 }),                                   // same day
    lot({ open_date: '2026-11-02', cost_basis: 60_000, realized_pnl: 2_000 }),         // held a week
    lot({ asset_type: 'option', symbol: 'AAA 261120C100', cost_basis: -5_000 }),       // short option: |cost|
    lot({ asset_type: 'future', symbol: '/NQZ26', cost_basis: 500_000 }),              // notional, not in the cap
    // Closed 8:30 PM ET on 10/30 = 00:30Z 10/31: the stored UTC date says October 31, ET says the 30th — still October.
    lot({ open_date: '2026-10-30', close_date: '2026-10-31', open_time: '2026-10-30T14:00:00Z', close_time: '2026-10-31T00:30:00Z', cost_basis: 1_000 }),
  ]);
  const nov = t.find((m) => m.month === '2026-11')!;
  assert.equal(nov.dollars, 105_000);
  assert.equal(nov.sameDayDollars, 45_000);
  assert.ok(Math.abs(nov.sameDayShare! - 45 / 105) < 1e-9);
  assert.equal(nov.futuresNotional, 500_000);
  assert.equal(nov.pnl, 1_500);
  const oct = t.find((m) => m.month === '2026-10')!;
  assert.equal(oct.sameDayDollars, 1_000, 'ET dates from fill times: opened and closed on 10/30 ET');
});

test('sessions and month-end pace skip weekends and holidays', async () => {
  const { sessionsInMonth, projectMonth } = await import('../src/discipline/rules');
  // November 2026: 21 weekdays, Thanksgiving 11/26 closed → 20 sessions; through Mon 11/9: 6.
  assert.deepEqual(sessionsInMonth('2026-11', '2026-11-09'), { total: 20, elapsed: 6 });
  assert.equal(projectMonth(3_000_000, '2026-11', '2026-11-09'), 10_000_000);
  assert.equal(projectMonth(1, '2026-11', '2026-10-31'), null);
});

test('same-day trips: by account and underlying, options with their stock, MU allowed', async () => {
  const { sameDayTrips } = await import('../src/discipline/rules');
  const trips = sameDayTrips([
    lot({ symbol: 'MU', realized_pnl: 300 }),
    lot({ symbol: 'MU  261120C00100000', asset_type: 'option', realized_pnl: -100 }),
    lot({ symbol: 'NVDA', realized_pnl: -800, cost_basis: 90_000 }),
    lot({ symbol: 'NVDA 261120C200', asset_type: 'option', realized_pnl: -200, cost_basis: 3_000 }),
    lot({ symbol: 'NVDA', account_id: 'A2', account_tag: 'TS-R', realized_pnl: 50 }),
    lot({ symbol: 'HELD', open_date: '2026-11-02' }),
  ], new Set(['MU']));
  assert.equal(trips.length, 3);
  const mu = trips.find((t) => t.underlying === 'MU')!;
  assert.equal(mu.allowed, true);
  assert.equal(mu.lots, 2);
  const nv = trips.find((t) => t.underlying === 'NVDA' && t.accountId === 'A1')!;
  assert.equal(nv.allowed, false);
  assert.equal(nv.pnl, -1_000);
  assert.equal(nv.dollars, 93_000);
  assert.deepEqual(nv.symbols.sort(), ['NVDA', 'NVDA 261120C200']);
});

test('entries: first fill vs add, flat again, shorts, and a position from before the window', async () => {
  const { entriesFrom } = await import('../src/discipline/rules');
  const e = entriesFrom([
    fill({ fill_id: 'a1', time: '2026-11-09T15:00:00Z' }),                                       // AAA first
    fill({ fill_id: 'a2', time: '2026-11-09T15:10:00Z', quantity: 50 }),                        // add
    fill({ fill_id: 'a3', time: '2026-11-09T15:20:00Z', effect: 'close', side: 'sell', quantity: 150 }),
    fill({ fill_id: 'a4', time: '2026-11-09T15:30:00Z', price: 101 }),                          // flat → first again
    fill({ fill_id: 's1', symbol: 'SHRT', side: 'sell', time: '2026-11-09T15:05:00Z' }),        // short, first
    fill({ fill_id: 'old', symbol: 'OLD', time: '2026-11-09T15:40:00Z' }),                      // add to a pre-window holding
    // A close against a pre-window position, then a fresh entry: the replay knows it went flat.
    fill({ fill_id: 'p1', symbol: 'PRE', effect: 'close', side: 'sell', time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'p2', symbol: 'PRE', time: '2026-11-09T16:00:00Z' }),
  ], (_a, symbol) => symbol === 'OLD' || symbol === 'PRE');
  const by = new Map(e.map((x) => [x.fillId, x]));
  assert.equal(by.get('a1')!.first, true);
  assert.equal(by.get('a1')!.dollars, 10_000);
  assert.equal(by.get('a2')!.first, false);
  assert.equal(by.get('a4')!.first, true);
  assert.equal(by.get('s1')!.first, true);
  assert.equal(by.get('old')!.first, false, 'the ledger says OLD was held before today');
  assert.equal(by.get('p2')!.first, true, 'PRE was closed out in the window, so the next buy starts a trip');
  assert.equal(e.length, 6, 'closing fills are not entries');
});

test('entries: orders seconds apart are one entry; a gap, the other side or a close starts a new one', async () => {
  const { entriesFrom } = await import('../src/discipline/rules');
  const e = entriesFrom([
    // 11/10: AMD 250 + 250 a second apart, two order ids.
    fill({ fill_id: 'b1', symbol: 'AMD', quantity: 250, price: 506.4, time: '2026-11-10T17:50:38Z' }),
    fill({ fill_id: 'b2', symbol: 'AMD', quantity: 250, price: 506.4, time: '2026-11-10T17:50:39Z' }),
    fill({ fill_id: 'b3', symbol: 'AMD', quantity: 100, price: 500, time: '2026-11-10T17:52:30Z' }),   // chained: 111 s after b2
    fill({ fill_id: 'b4', symbol: 'AMD', quantity: 100, price: 500, time: '2026-11-10T17:58:00Z' }),   // 5.5 min later: an add
    fill({ fill_id: 'c1', symbol: 'AMD', effect: 'close', side: 'sell', quantity: 700, time: '2026-11-10T18:00:00Z' }),
    fill({ fill_id: 'b5', symbol: 'AMD', quantity: 100, price: 500, time: '2026-11-10T18:00:30Z' }),   // after a close: new trip
    // Other side within the window doesn't join (a short is a different entry).
    fill({ fill_id: 'x1', symbol: 'XYZ', quantity: 100, price: 10, time: '2026-11-10T17:00:00Z' }),
    fill({ fill_id: 'x2', symbol: 'XYZ', side: 'sell', effect: 'open', quantity: 100, price: 10, time: '2026-11-10T17:00:30Z' }),
  ], () => false);
  const by = new Map(e.map((x) => [x.fillId, x]));
  const amd = by.get('b1')!;
  assert.equal(amd.fills, 3);
  assert.equal(amd.quantity, 600);
  assert.equal(amd.dollars, 500 * 506.4 + 100 * 500, 'the burst size, not the first piece');
  assert.equal(amd.first, true);
  assert.ok(!by.has('b2') && !by.has('b3'), 'merged fills keep the first fill id');
  assert.equal(by.get('b4')!.first, false);
  assert.equal(by.get('b4')!.fills, 1);
  assert.equal(by.get('b5')!.first, true);
  assert.ok(by.has('x2'), 'the other side is its own entry');
  assert.equal(e.length, 5);
});

test('entries: an add is measured against the average entry; partial sales keep it, flat resets it', async () => {
  const { entriesFrom, scoreOf } = await import('../src/discipline/rules');
  const e = entriesFrom([
    fill({ fill_id: 'l1', price: 100, time: '2026-11-09T15:00:00Z' }),                            // first @100
    fill({ fill_id: 'l2', price: 110, time: '2026-11-09T15:10:00Z' }),                            // add above: avg → 105
    fill({ fill_id: 'l3', effect: 'close', side: 'sell', quantity: 100, price: 108, time: '2026-11-09T15:20:00Z' }),
    fill({ fill_id: 'l4', price: 104, time: '2026-11-09T15:30:00Z' }),                            // below 105: averaging down
    fill({ fill_id: 'l5', effect: 'close', side: 'sell', quantity: 200, price: 103, time: '2026-11-09T15:40:00Z' }),
    fill({ fill_id: 'l6', price: 90, time: '2026-11-09T15:50:00Z' }),                             // flat → first again
    fill({ fill_id: 's1', symbol: 'SHRT', side: 'sell', price: 50, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 's2', symbol: 'SHRT', side: 'sell', price: 45, time: '2026-11-09T15:10:00Z' }), // short added lower: in favour
    fill({ fill_id: 'o1', symbol: 'OLD', price: 70, time: '2026-11-09T15:00:00Z' }),               // add to a pre-window holding
    fill({ fill_id: 'o2', symbol: 'OLD', price: 80, time: '2026-11-09T15:10:00Z' }),
    fill({ fill_id: 'f1', symbol: '/NQZ26', asset_type: 'future', quantity: 1, multiplier: 20, price: 20_000, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'f2', symbol: '/NQZ26', asset_type: 'future', quantity: 1, multiplier: 20, price: 20_100, time: '2026-11-09T15:10:00Z' }),
  ], (_a, symbol) => symbol === 'OLD');
  const by = new Map(e.map((x) => [x.fillId, x]));
  assert.equal(by.get('l1')!.avgBefore, null);
  assert.equal(by.get('l2')!.avgBefore, 100);
  assert.equal(by.get('l4')!.avgBefore, 105, 'a partial sale leaves the average entry alone');
  assert.equal(by.get('l6')!.avgBefore, null);
  assert.equal(by.get('s2')!.avgBefore, 50);
  assert.equal(by.get('o1')!.avgBefore, null, 'cost of a pre-window holding is unknown');
  assert.equal(by.get('o2')!.avgBefore, null, '…and stays unknown while it is open');
  assert.equal(by.get('f2')!.avgBefore, 20_000);
  const s = scoreOf([], e, [], () => true);
  assert.equal(s.addsAbove, 2, 'l2 (long, higher) and s2 (short, lower); the futures add is rule 4\'s, not counted');
  assert.equal(s.addsAboveDollars, 11_000 + 4_500);
  assert.equal(s.addsBelow, 1);
  assert.equal(s.addsBelowDollars, 10_400);
  assert.equal(s.addsUnknownDollars, 7_000 + 8_000);
});

test('carry trips: same-day re-entries in one contract are one trip; ET dates; crypto out, futures in', async () => {
  const { carryTrips, scoreOf, weekOf } = await import('../src/discipline/rules');
  const trips = carryTrips([
    // MU 11/9: three in-and-outs, one trip, same-day.
    lot({ symbol: 'MU', open_time: '2026-11-09T15:00:00Z', close_time: '2026-11-09T15:10:00Z', realized_pnl: -500 }),
    lot({ symbol: 'MU', open_time: '2026-11-09T16:00:00Z', close_time: '2026-11-09T16:10:00Z', realized_pnl: -300 }),
    lot({ symbol: 'MU', open_time: '2026-11-09T17:00:00Z', close_time: '2026-11-09T17:30:00Z', realized_pnl: 200 }),
    // RKLB: bought 11/2, added 11/9 and sold the add the same day, rest sold 11/10: one carried trip.
    lot({ symbol: 'RKLB', open_date: '2026-11-02', close_date: '2026-11-10', open_time: '2026-11-02T15:00:00Z', close_time: '2026-11-10T15:00:00Z', realized_pnl: 4_000 }),
    lot({ symbol: 'RKLB', open_time: '2026-11-09T15:00:00Z', close_time: '2026-11-09T18:00:00Z', realized_pnl: 300 }),
    // Opened 3 PM ET, closed 8:30 PM ET (01:30Z next day): same ET day.
    lot({ symbol: 'LATE', open_time: '2026-11-09T20:00:00Z', close_date: '2026-11-10', close_time: '2026-11-10T01:30:00Z', realized_pnl: -100 }),
    lot({ symbol: '/NQZ26', asset_type: 'future', open_date: '2026-11-06', open_time: '2026-11-06T15:00:00Z', close_time: '2026-11-09T15:00:00Z', realized_pnl: 6_000 }),
    lot({ symbol: 'BTC', asset_type: 'crypto', realized_pnl: 9_999 }),
  ]);
  const by = new Map(trips.map((t) => [t.symbol, t]));
  assert.equal(trips.length, 4);
  assert.equal(by.get('MU')!.lots, 3);
  assert.equal(by.get('MU')!.sameDay, true);
  assert.equal(by.get('MU')!.pnl, -600);
  assert.equal(by.get('RKLB')!.sameDay, false);
  assert.equal(by.get('RKLB')!.pnl, 4_300);
  assert.equal(by.get('LATE')!.close, '2026-11-09');
  assert.equal(by.get('LATE')!.sameDay, true);
  assert.equal(by.get('/NQZ26')!.sameDay, false);
  assert.equal(weekOf('2026-11-09'), '2026-11-09');
  assert.equal(weekOf('2026-11-15'), '2026-11-09', 'Sunday belongs to the week before');
  const wk = scoreOf(trips, [], [], (d) => weekOf(d) === '2026-11-09');
  assert.deepEqual([wk.sameDayTrips, wk.sameDayPnl, wk.carriedTrips, wk.carriedPnl], [2, -700, 2, 10_300]);
});

test('re-entries: a losing close in the name earlier the same day, any account, options with their stock', async () => {
  const { entriesFrom, reentriesAfterLoss } = await import('../src/discipline/rules');
  const lots = [
    lot({ symbol: 'MU', open_time: '2026-11-09T15:00:00Z', close_time: '2026-11-09T15:20:00Z', realized_pnl: -1_200 }),
    lot({ symbol: 'MU', open_time: '2026-11-09T15:00:00Z', close_time: '2026-11-09T15:20:00Z', realized_pnl: 200 }),   // same fill: nets −1,000
    lot({ symbol: 'WIN', open_time: '2026-11-09T15:00:00Z', close_time: '2026-11-09T15:20:00Z', realized_pnl: 900 }),
    lot({ symbol: 'NXT', open_time: '2026-11-06T15:00:00Z', close_time: '2026-11-06T20:00:00Z', realized_pnl: -700 }),
  ];
  const entries = entriesFrom([
    fill({ fill_id: 'm0', symbol: 'MU', time: '2026-11-09T14:45:00Z' }),                                   // before the loss
    fill({ fill_id: 'm1', symbol: 'MU  261120C00100000', asset_type: 'option', multiplier: 100, price: 3, account_id: 'S1', account_tag: 'SC-M', time: '2026-11-09T15:40:00Z' }),
    fill({ fill_id: 'w1', symbol: 'WIN', time: '2026-11-09T15:40:00Z' }),                                  // after a winning close
    fill({ fill_id: 'n1', symbol: 'NXT', time: '2026-11-09T15:40:00Z' }),                                  // loss was Friday
  ], () => false);
  const r = reentriesAfterLoss(entries, lots);
  assert.deepEqual(r.map((x) => x.entry.fillId), ['m1']);
  assert.equal(r[0].loss, -1_000, 'one closing fill nets its lots');
  assert.equal(r[0].lossAccountTag, 'TS-M');
});

test('rule 2: averaging down is an add against the average entry; firsts, futures and unknown costs are out', async () => {
  const { entriesFrom, averagingDown } = await import('../src/discipline/rules');
  const e = entriesFrom([
    fill({ fill_id: 'a1', price: 100, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'a2', price: 104, time: '2026-11-09T15:10:00Z' }),                        // above: building
    fill({ fill_id: 'a3', price: 98, time: '2026-11-09T15:20:00Z' }),                         // below the 102 average
    fill({ fill_id: 's1', symbol: 'SHRT', side: 'sell', price: 50, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 's2', symbol: 'SHRT', side: 'sell', price: 53, time: '2026-11-09T15:10:00Z' }), // short added higher: against
    fill({ fill_id: 'c1', symbol: 'AAA 270115C120', asset_type: 'option', multiplier: 100, quantity: 2, price: 5, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'c2', symbol: 'AAA 270115C120', asset_type: 'option', multiplier: 100, quantity: 2, price: 3.5, time: '2026-11-09T15:30:00Z' }),
    fill({ fill_id: 'f1', symbol: '/NQZ26', asset_type: 'future', quantity: 1, multiplier: 20, price: 20_000, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'f2', symbol: '/NQZ26', asset_type: 'future', quantity: 1, multiplier: 20, price: 19_900, time: '2026-11-09T15:10:00Z' }),
    fill({ fill_id: 'o1', symbol: 'OLD', price: 70, time: '2026-11-09T15:00:00Z' }),
    fill({ fill_id: 'o2', symbol: 'OLD', price: 60, time: '2026-11-09T15:10:00Z' }),
  ], (_a, symbol) => symbol === 'OLD');
  // a2 builds, f2 is futures (rule 4's), o2's average is unknown (held from before the fills).
  assert.deepEqual(averagingDown(e).map((x) => x.fillId).sort(), ['a3', 'c2', 's2']);
});

test('rule 3: long-dated calls struck within 10% of the prior close; both symbol styles', async () => {
  const { entriesFrom, nearMoneyLongCalls, optionParts } = await import('../src/discipline/rules');
  assert.deepEqual(optionParts('NVDA 270115C192.5'), { underlying: 'NVDA', expiry: '2027-01-15', type: 'call', strike: 192.5 });
  assert.deepEqual(optionParts('MSFT  261218P00490000'), { underlying: 'MSFT', expiry: '2026-12-18', type: 'put', strike: 490 });
  assert.equal(optionParts('MSFT'), null);
  const opt = (id: string, symbol: string, over: Partial<DFill> = {}) =>
    fill({ fill_id: id, symbol, asset_type: 'option', multiplier: 100, quantity: 1, price: 5, time: '2026-11-17T15:00:00Z', et_date: '2026-11-17', ...over });
  const e = entriesFrom([
    opt('near', 'AAA 270219C105'),                       // 94 days, 5% OTM
    opt('itm', 'AAA  270219C00090000'),                  // in the money (OCC)
    opt('far', 'AAA 270219C125'),                        // 25% OTM: the winners' band
    opt('edge', 'AAA 270219C110'),                       // exactly 10%: out
    opt('short', 'AAA 261204C101'),                      // 17 days
    opt('put', 'AAA 270219P100'),
    opt('sold', 'BBB 270219C105', { side: 'sell' }),     // written, not bought
    opt('nobars', 'ZZZ 270219C10'),
  ], () => false);
  const closes: Record<string, { date: string; close: number }> = { AAA: { date: '2026-11-16', close: 100 }, BBB: { date: '2026-11-16', close: 100 } };
  const r = nearMoneyLongCalls(e, (u) => closes[u] ?? null);
  assert.deepEqual(r.map((c) => c.entry.fillId).sort(), ['itm', 'near']);
  const near = r.find((c) => c.entry.fillId === 'near')!;
  assert.equal(near.dte, 94);
  assert.ok(Math.abs(near.otm - 0.05) < 1e-9);
  assert.equal(near.closeDate, '2026-11-16');
});

test('rule 4: futures by instrument (micros with their root); an entry after a losing week; notional vs NAV', async () => {
  const { entriesFrom, futuresAfterLosingWeek, futuresFamily, futuresSizes } = await import('../src/discipline/rules');
  assert.equal(futuresFamily('/MNQZ26'), 'NQ');
  assert.equal(futuresFamily('/SILZ26'), 'SI');
  assert.equal(futuresFamily('/6JU26'), '6J');
  assert.equal(futuresFamily('/GCZ26'), 'GC');
  const fut = (over: Partial<DLot>) => lot({ asset_type: 'future', ...over });
  const lots = [
    fut({ symbol: '/MGCZ26', close_date: '2026-11-16', close_time: '2026-11-16T16:00:00Z', realized_pnl: -2_000 }),  // Monday, micro gold
    fut({ symbol: '/GCZ26', close_date: '2026-11-17', close_time: '2026-11-17T17:00:00Z', realized_pnl: 5_000 }),   // Tuesday noon: back up
    fut({ symbol: '/NQZ26', close_date: '2026-11-13', close_time: '2026-11-13T16:00:00Z', realized_pnl: -9_000 }),  // last week
  ];
  const f = (id: string, symbol: string, time: string) =>
    fill({ fill_id: id, symbol, asset_type: 'future', quantity: 1, multiplier: 100, price: 4_000, time, et_date: time.slice(0, 10) });
  const e = entriesFrom([
    f('g1', '/GCZ26', '2026-11-17T15:00:00Z'),    // 10 AM Tuesday: gold −$2k this week
    f('g2', '/GCZ26', '2026-11-17T19:00:00Z'),    // 2 PM: +$3k by then
    f('n1', '/NQZ26', '2026-11-16T15:00:00Z'),    // NQ's loss was the week before
  ], () => false);
  const r = futuresAfterLosingWeek(e, lots);
  assert.deepEqual(r.map((x) => [x.entry.fillId, x.family, x.weekPnl]), [['g1', 'GC', -2_000]]);

  const sizes = futuresSizes([
    { symbol: '/GCZ26', accountTag: 'SC-M', quantity: 2, notional: 800_000 },
    { symbol: '/MGCZ26', accountTag: 'SC-M', quantity: 5, notional: 200_000 },
    { symbol: '/NQZ26', accountTag: 'SC-M', quantity: 1, notional: 500_000 },
    { symbol: '/MNQZ26', accountTag: 'SC-M', quantity: -5, notional: 250_000 },  // a hedge nets
  ], 900_000);
  assert.deepEqual(sizes.map((s) => [s.family, s.notional]), [['GC', 1_000_000], ['NQ', 250_000]]);
  assert.ok(sizes[0].multiple > 1.1 && sizes[0].multiple < 1.12);
});

test('beta: least squares on matching dates', async () => {
  const { betaOf, bookBeta } = await import('../src/discipline/rules');
  const q: { date: string; close: number }[] = [];
  const x: { date: string; close: number }[] = [];
  let pq = 100, px = 50;
  for (let i = 0; i < 80; i++) {
    const r = Math.sin(i) * 0.01;
    pq *= 1 + r; px *= 1 + 2 * r;
    const date = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
    q.push({ date, close: pq }); x.push({ date, close: px });
  }
  assert.ok(Math.abs(betaOf(x, q)! - 2) < 1e-9);
  assert.equal(betaOf(x.slice(0, 20), q), null, 'too few overlaps');
  const b = bookBeta([
    { key: '1', symbol: 'X', underlying: 'X', assetType: 'equity', deltaDollars: 100_000, beta: 2, qqqDollars: 200_000, approx: false },
    { key: '2', symbol: 'Y', underlying: 'Y', assetType: 'equity', deltaDollars: -50_000, beta: 1, qqqDollars: -50_000, approx: false },
    { key: '3', symbol: 'Z', underlying: 'Z', assetType: 'equity', deltaDollars: 30_000, beta: null, qqqDollars: null, approx: false },
  ], 100_000);
  assert.equal(b.value, 1.5);
  assert.equal(b.uncoveredDollars, 30_000);
});

const opt = (over: Partial<UnifiedPosition>): UnifiedPosition => ({
  id: Math.random().toString(), accountId: 'A1', accountTag: 'TS-M', broker: 'tradestation', assetType: 'option',
  symbol: 'SNOW 270219C360', description: '', underlyingSymbol: 'SNOW', quantity: 15, averageCost: 11.45, currentPrice: 11.45,
  marketValue: 17_175, dayPnL: 0, dayPnLPercent: 0, openPnL: 0, openPnLPercent: 0,
  optionType: 'call', strikePrice: 360, expirationDate: '2027-02-19', ...over,
});

test('heat: verticals carry the spread risk on one leg; a partly covered short and a covered call', async () => {
  const { legCoverage } = await import('../src/risk/heat');
  // Debit call spread 360/390 ×15: worth (11.45 − 7.05) × 1,500 = $6,600, all on the long leg.
  const long = opt({ id: 'L' });
  const short = opt({ id: 'S', symbol: 'SNOW 270219C390', strikePrice: 390, quantity: -15, currentPrice: 7.05, marketValue: -10_575 });
  // Credit put spread: short 100P @ 4, long 95P @ 2, ×10 → can still lose 5 × 1,000 − 2,000 = $3,000, on the short leg.
  const sp = opt({ id: 'SP', symbol: 'AAA 261218P100', underlyingSymbol: 'AAA', optionType: 'put', strikePrice: 100, quantity: -10, currentPrice: 4, expirationDate: '2026-12-18' });
  const lp = opt({ id: 'LP', symbol: 'AAA 261218P95', underlyingSymbol: 'AAA', optionType: 'put', strikePrice: 95, quantity: 10, currentPrice: 2, expirationDate: '2026-12-18' });
  // Short 10 calls against 5 long: not covered, stays flagged.
  const naked = opt({ id: 'N', symbol: 'BBB 261218C50', underlyingSymbol: 'BBB', strikePrice: 50, quantity: -10, currentPrice: 1, expirationDate: '2026-12-18' });
  const part = opt({ id: 'NL', symbol: 'BBB 261218C45', underlyingSymbol: 'BBB', strikePrice: 45, quantity: 5, currentPrice: 3, expirationDate: '2026-12-18' });
  // Covered call: 300 shares against −3.
  const cc = opt({ id: 'CC', symbol: 'CCC 261218C30', underlyingSymbol: 'CCC', strikePrice: 30, quantity: -3, currentPrice: 1, expirationDate: '2026-12-18' });
  const shares: UnifiedPosition = { ...opt({ id: 'SH' }), assetType: 'equity', symbol: 'CCC', underlyingSymbol: undefined, quantity: 300, optionType: undefined, strikePrice: undefined, expirationDate: undefined };
  const c = legCoverage([long, short, sp, lp, naked, part, cc, shares]);
  assert.equal(c.get('L')!.source, 'spread');
  assert.equal(c.get('L')!.partner, 'SNOW 270219C390');
  assert.ok(Math.abs(c.get('L')!.risk - 6_600) < 1e-6);
  assert.equal(c.get('S')!.risk, 0);
  assert.ok(Math.abs(c.get('SP')!.risk - 3_000) < 1e-6);
  assert.equal(c.get('LP')!.risk, 0);
  assert.equal(c.has('N'), false);
  assert.equal(c.has('NL'), false);
  assert.deepEqual(c.get('CC'), { source: 'covered', risk: 0, partner: 'CCC' });
});

test('closed accounts: mapping, option symbols, futures and IBKR dates flagged approximate', async () => {
  const { mapPositions } = await import('../src/history/closed-accounts');
  const base = { full_name: null, direction: 'Long', expiry: null, strike: null, open_date: null, total_proceeds: 0, total_cost: 0, wash_sale_adj: 0, first_leg_open: '2026-01-02' };
  const rows = mapPositions([
    { ...base, position_id: 'p1', account_id: 'ts_10000000', symbol: 'RIVN', asset_type: 'Stock', close_date: '2026-01-14', total_pnl: 6_328 },
    { ...base, position_id: 'p2', account_id: 'schwab_equity', symbol: 'DELL', asset_type: 'Call', expiry: '2026-04-17', strike: 150, close_date: '2026-03-12', total_pnl: 5_730 },
    { ...base, position_id: 'p3', account_id: 'schwab_futures', symbol: 'SI', asset_type: 'Futures', close_date: '2026-01-30', total_pnl: -108_525, first_leg_open: null },
    { ...base, position_id: 'p4', account_id: 'ibkr_U00000001', symbol: 'UPS', asset_type: 'Call', expiry: '2026-09-18', strike: 115, close_date: '2026-08-28', total_pnl: -1_621 },
    { ...base, position_id: 'p5', account_id: 'ts_10000002', symbol: 'LIVE', asset_type: 'Stock', close_date: '2026-05-01', total_pnl: 1 },
  ]);
  assert.equal(rows.length, 4, 'live accounts stay out');
  const [rivn, dell, si, ups] = rows;
  assert.deepEqual([rivn.accountTag, rivn.assetType, rivn.openDate, rivn.dateApprox], ['TS-T', 'equity', '2026-01-02', false]);
  assert.equal(dell.symbol, 'DELL 260417C150');
  assert.equal(dell.accountTag, 'SC-T');
  assert.deepEqual([si.accountTag, si.assetType, si.dateApprox], ['SC-F', 'future', true]);
  assert.deepEqual([ups.closeDate, ups.dateApprox, ups.openDate], ['2026-07-20', true, null]);
  assert.match(ups.note!, /statement dated 2026-08-28/);
});

test('relay: non-ASCII titles go as RFC 2047 words; ASCII passes through', async () => {
  const { headerValue, webhookRequest } = await import('../src/alerts/engine');
  assert.equal(headerValue('Daily stop hit: -$15,000'), 'Daily stop hit: -$15,000');
  const enc = headerValue('@CTLNews flow: $IWM · $1.3M — call buyer ≥');
  assert.match(enc, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
  assert.equal(Buffer.from(enc.slice(10, -2), 'base64').toString('utf8'), '@CTLNews flow: $IWM · $1.3M — call buyer ≥');
  const req = webhookRequest({ id: 1, kind: 'test', dedupe_key: null, severity: 'critical', title: 'A — B', body: 'b', created_at: '', acknowledged_at: null }, {}, 'https://ntfy.sh/t')!;
  assert.equal((req.init.headers as Record<string, string>).Title, headerValue('A — B'));
  // Every header must be a valid ByteString, or fetch throws before sending.
  assert.doesNotThrow(() => new Headers(req.init.headers as Record<string, string>));
});

// ── The report and its alerts, end to end on the scratch database ──

function snapshotOf(over: { dayPnL?: number; accounts?: { tag: string; id: string; totalValue: number; dayPnL: number }[]; positions?: UnifiedPosition[] } = {}): DashboardSnapshot {
  const accounts = (over.accounts ?? [{ tag: 'TS-M', id: 'A1', totalValue: 900_000, dayPnL: over.dayPnL ?? 0 }]).map((a) => ({
    config: { id: a.id, broker: 'tradestation', type: 'taxable', label: a.tag, tag: a.tag, capabilities: ['equity'] },
    totalValue: a.totalValue, cashBalance: 0, overnightBuyingPower: 0, intradayBuyingPower: 0, dayPnL: a.dayPnL, dayPnLPercent: 0,
    positionCounts: { equities: 0, options: 0, futures: 0, crypto: 0 },
  }));
  return {
    timestamp: new Date(),
    allocation: { total: { value: accounts.reduce((s, a) => s + a.totalValue, 0), percent: 100, dayPnL: over.dayPnL ?? accounts.reduce((s, a) => s + a.dayPnL, 0), dayPnLPercent: 0, openPnL: 0 } },
    accounts,
    positions: over.positions ?? [],
    daytrade: { pnl: 0, tradeCount: 0 },
  } as unknown as DashboardSnapshot;
}

test('report: the daily stop reads realized P&L (open marks and a logged-out account never move it); alerts fire once on two readings; entries after the stop', async () => {
  const { getDb } = await import('../src/db/schema');
  const { setSetting } = await import('../src/db/settings');
  const { buildDisciplineReport, evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  assert.ok(db.name.startsWith(dir), 'scratch database');
  setSetting('dailyLossCap', 15_000);

  // Yesterday's NAV: both accounts; today Schwab reads $0 (logged out).
  db.prepare(`INSERT INTO portfolio_snapshots (date, total_value, equity_value, option_value, futures_value, cash_value, day_pnl, open_pnl, ytd_realized_pnl, ytd_unrealized_pnl)
              VALUES ('2026-11-06', 1000000, 0, 0, 0, 0, 0, 0, 0, 0)`).run();
  for (const [id, tag, v] of [['A1', 'TS-M', 900_000], ['S1', 'SC-M', 100_000]] as const) {
    db.prepare(`INSERT INTO daily_snapshots (date, account_id, account_tag, total_value, cash_balance, equity_value, option_value, futures_value, day_pnl, open_pnl)
                VALUES ('2026-11-06', ?, ?, ?, 0, 0, 0, 0, 0, 0)`).run(id, tag, v);
  }
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 10, 9, h + 5, m)); // ET → UTC (EST)
  const missing = snapshotOf({ accounts: [{ tag: 'TS-M', id: 'A1', totalValue: 895_000, dayPnL: -5_000 }, { tag: 'SC-M', id: 'S1', totalValue: 0, dayPnL: -100_000 }], dayPnL: -105_000 });
  const D = '2026-11-09';
  realizedOn(db, D, -2_000);
  let r = buildDisciplineReport(missing, at(10, 0));
  assert.deepEqual(r.day.missingAccounts, ['SC-M']);
  assert.equal(r.day.navPnl, -5_000, 'NAV context over the reporting accounts: a logged-out account is not a −$100k day');
  assert.deepEqual([r.day.pnl, r.day.realized, r.day.used], [-2_000, -2_000, 2_000 / 15_000], 'the stop reads realized P&L');
  const kinds = () => (db.prepare('SELECT dedupe_key FROM alerts ORDER BY id').all() as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  const title = (key: string) => db.prepare('SELECT title FROM alerts WHERE dedupe_key = ?').pluck().get(key);
  evaluateDisciplineAlerts(missing, at(10, 0));
  assert.deepEqual(kinds(), [], 'one reading is not enough');
  evaluateDisciplineAlerts(missing, at(10, 1));
  assert.deepEqual(kinds(), ['not-reporting:2026-11-09']);

  // Open marks never fire it: a NAV day of −$250,000 (simulated broker balance timeout) or a real −$50k of open losses.
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: -244_747 }), at(10, 2));
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: -50_000 }), at(10, 3));
  assert.ok(!kinds().some((k) => k.startsWith('daily-loss')), 'open marks never move the stop');

  // One odd reading that clears resets the count.
  realizedOn(db, D, -16_000); evaluateDisciplineAlerts(snapshotOf(), at(10, 4));
  realizedOn(db, D, -3_000); evaluateDisciplineAlerts(snapshotOf(), at(10, 5));
  realizedOn(db, D, -16_000); evaluateDisciplineAlerts(snapshotOf(), at(10, 6));
  assert.ok(!kinds().some((k) => k.startsWith('daily-loss')), 'a reading that clears resets the count');

  // Realized −$12k on the next reading: the 75% warning. −$16k, then −$17k: the stop, once.
  realizedOn(db, D, -12_000); evaluateDisciplineAlerts(snapshotOf({ dayPnL: 30_000 }), at(10, 7));
  assert.ok(kinds().includes('daily-loss-warn:2026-11-09'));
  assert.equal(title('daily-loss-warn:2026-11-09'), 'Realized -$12,000: 75% of the $15,000 daily stop');
  realizedOn(db, D, -16_000); evaluateDisciplineAlerts(snapshotOf({ dayPnL: 30_000 }), at(10, 10));
  assert.ok(!kinds().includes('daily-loss-cap:2026-11-09'));
  realizedOn(db, D, -17_000); evaluateDisciplineAlerts(snapshotOf({ dayPnL: 30_000 }), at(10, 11));
  realizedOn(db, D, -17_500); evaluateDisciplineAlerts(snapshotOf({ dayPnL: 30_000 }), at(10, 12));
  assert.equal(kinds().filter((k) => k === 'daily-loss-cap:2026-11-09').length, 1, 'once per day');
  assert.equal(title('daily-loss-cap:2026-11-09'), 'DAILY STOP HIT: realized -$17,000', 'fired with open positions up $30k');

  // An entry after the stop (the stop row's created_at is "now" in SQLite time; put the fill after it).
  const later = new Date(Date.now() + 60_000).toISOString();
  replaceBrokerFills('tradestation', [{ fillId: 'tradestation-x1', broker: 'tradestation', accountId: 'A1', accountTag: 'TS-M', symbol: 'ZZZ', assetType: 'equity',
    effect: 'open', side: 'buy', quantity: 1_000, price: 80, multiplier: 1, time: later, etDate: '2026-11-09' }]);
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: -17_000 }), at(10, 12));
  assert.equal(r.day.entriesAfterStop.length, 1);
  assert.ok(kinds().includes('after-stop:tradestation-x1'));
  assert.ok(kinds().includes('entry:tradestation-x1'), '$80k first fill is over the $50k limit');
  assert.equal(r.firstFills.month.count, 1);

  // Weekend: no day rules at all.
  const before = kinds().length;
  realizedOn(db, '2026-11-08', -50_000);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: -50_000 }), new Date(Date.UTC(2026, 10, 8, 16, 0)));
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: -50_000 }), new Date(Date.UTC(2026, 10, 8, 16, 1)));
  assert.equal(kinds().length, before);
  // The stand-in lots go, so the month's turnover and trips in the tests after are what they were.
  db.prepare(`DELETE FROM closed_trades WHERE trade_id IN ('gb-2026-11-08', 'gb-2026-11-09')`).run();
});

test('report: same-day trips outside MU and turnover thresholds alert', async () => {
  const { getDb } = await import('../src/db/schema');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const db = getDb();
  const ins = db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time)
                          VALUES (?, 'A1', 'TS-M', 'tradestation', ?, 'equity', 100, ?, ?, 0, ?, ?, ?, ?)`);
  ins.run('t1', 'MU', '2026-11-09', '2026-11-09', 50_000, 200, '2026-11-09T15:00:00Z', '2026-11-09T15:30:00Z');
  ins.run('t2', 'NVDA', '2026-11-09', '2026-11-09', 80_000, -900, '2026-11-09T15:00:00Z', '2026-11-09T16:00:00Z');
  ins.run('t3', 'BIG', '2026-11-02', '2026-11-06', 7_600_000, 0, null, null);
  const r = evaluateDisciplineAlerts(snapshotOf(), new Date(Date.UTC(2026, 10, 9, 17, 0)));
  const keys = (db.prepare('SELECT dedupe_key FROM alerts').all() as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  assert.ok(keys.includes('same-day:2026-11-09|A1|NVDA'));
  assert.ok(!keys.some((k) => k.startsWith('same-day:') && k.endsWith('|MU')), 'MU is allowed');
  assert.equal(r.turnover.dollars, 7_730_000);
  assert.ok(keys.includes('turnover-75:2026-11'));
  assert.ok(!keys.includes('turnover-100:2026-11'));
  assert.equal(r.sameDay.month.outsideTrips, 1);
  assert.equal(r.sameDay.month.outsidePnl, -900);
});

test('report: a same-day re-entry alerts once; the week\'s scoreboard posts after the close on its last session', async () => {
  const { getDb } = await import('../src/db/schema');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  // Friday 11/13: RRR stopped out at 10:20 ET, bought again at 10:40 ET.
  db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time)
              VALUES ('r1', 'A1', 'TS-M', 'tradestation', 'RRR', 'equity', 100, '2026-11-13', '2026-11-13', 0, 20000, -1500, '2026-11-13T15:00:00Z', '2026-11-13T15:20:00Z')`).run();
  const rrr = (fillId: string, time: string) => ({ fillId, broker: 'tradestation' as const, accountId: 'A1', accountTag: 'TS-M', symbol: 'RRR', assetType: 'equity' as const,
    effect: 'open' as const, side: 'buy' as const, quantity: 100, price: 190, multiplier: 1, time, etDate: '2026-11-13' });
  replaceBrokerFills('tradestation', [rrr('tradestation-r2', '2026-11-13T15:40:00Z'), rrr('tradestation-r3', '2026-11-13T15:50:00Z')]);
  const keys = () => (db.prepare('SELECT dedupe_key FROM alerts').all() as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  const etAt = (d: number, h: number, m: number) => new Date(Date.UTC(2026, 10, d, h + 5, m));

  // Thursday after the close: not the week's last session.
  evaluateDisciplineAlerts(snapshotOf(), etAt(12, 17, 0));
  assert.ok(!keys().some((k) => k.startsWith('scoreboard:')));

  let r = evaluateDisciplineAlerts(snapshotOf(), etAt(13, 16, 0));
  assert.equal(r.reentries.today.length, 2, 'the buy and the add after it');
  assert.equal(keys().filter((k) => k.startsWith('reentry:')).length, 1, 'one push per name per day');
  assert.ok(keys().includes('reentry:2026-11-13:RRR'));
  const pushed = db.prepare(`SELECT body FROM alerts WHERE dedupe_key = 'reentry:2026-11-13:RRR'`).get() as { body: string };
  assert.match(pushed.body, /^Bought 100 RRR \(\$19,000\) in TS-M at 10:40 AM, after closing RRR in TS-M at 10:20 AM for -\$1,500\./);
  assert.ok(!keys().some((k) => k.startsWith('scoreboard:')), 'not before 4:30 PM');
  const week = r.scoreboard.weeks[r.scoreboard.weeks.length - 1];
  assert.equal(r.scoreboard.weeks.length, 12);
  assert.equal(week.week, '2026-11-09');
  assert.equal(week.reentries, 2);
  assert.equal(week.sameDayTrips, 3, 'NVDA and MU on 11/9 (MU counts here: the scoreboard has no exceptions), RRR on 11/13');

  r = evaluateDisciplineAlerts(snapshotOf(), etAt(13, 16, 45));
  evaluateDisciplineAlerts(snapshotOf(), etAt(13, 17, 0));
  assert.equal(keys().filter((k) => k === 'scoreboard:2026-11-09').length, 1);
  assert.equal(keys().filter((k) => k.startsWith('reentry:')).length, 1, 'still once');
  const row = db.prepare(`SELECT title, severity FROM alerts WHERE dedupe_key = 'scoreboard:2026-11-09'`).get() as { title: string; severity: string };
  assert.equal(row.severity, 'info');
  assert.match(row.title, /^Week of 11\/9: carried .*, same-day -\$2,200$/);
});

test('report: rules 2–4 alert at entry, each once per name, contract or instrument a day', async () => {
  const { getDb } = await import('../src/db/schema');
  const { setSetting } = await import('../src/db/settings');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  // Tuesday 11/17. Monday: micro gold closed for −$2,000; CALLX closed at $100.
  db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time)
              VALUES ('g0', 'S1', 'SC-M', 'schwab', '/MGCZ26', 'future', 1, '2026-11-16', '2026-11-16', 0, 400000, -2000, '2026-11-16T15:00:00Z', '2026-11-16T16:00:00Z')`).run();
  db.prepare(`INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES ('CALLX', '2026-11-16', 99, 101, 98, 100, 1000000)`).run();
  const base = { broker: 'tradestation' as const, accountId: 'A1', accountTag: 'TS-M', effect: 'open' as const, side: 'buy' as const, multiplier: 1, etDate: '2026-11-17' };
  replaceBrokerFills('tradestation', [
    { ...base, fillId: 'tradestation-v1', symbol: 'AVG', assetType: 'equity', quantity: 100, price: 50, time: '2026-11-17T15:00:00Z' },
    { ...base, fillId: 'tradestation-v2', symbol: 'AVG', assetType: 'equity', quantity: 100, price: 47, time: '2026-11-17T15:30:00Z' },
    { ...base, fillId: 'tradestation-v3', symbol: 'AVG', assetType: 'equity', quantity: 100, price: 46, time: '2026-11-17T16:00:00Z' },
    { ...base, fillId: 'tradestation-k1', symbol: 'CALLX 270219C105', assetType: 'option', multiplier: 100, quantity: 2, price: 6, time: '2026-11-17T15:00:00Z' },
    { ...base, fillId: 'tradestation-k2', symbol: 'CALLX 270219C130', assetType: 'option', multiplier: 100, quantity: 2, price: 1.5, time: '2026-11-17T15:00:00Z' },
  ]);
  replaceBrokerFills('schwab', [
    { ...base, broker: 'schwab', accountId: 'S1', accountTag: 'SC-M', fillId: 'schwab-g1', symbol: '/GCZ26', assetType: 'future', multiplier: 100, quantity: 1, price: 4_000, time: '2026-11-17T16:00:00Z' },
  ]);
  const gold: UnifiedPosition = { ...opt({}), id: 'g', accountTag: 'SC-M', assetType: 'future', symbol: '/GCZ26', quantity: 3, notionalValue: 1_200_000, marketValue: 0 } as UnifiedPosition;
  const keys = () => (db.prepare('SELECT dedupe_key FROM alerts').all() as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  const etAt = (h: number, m: number) => new Date(Date.UTC(2026, 10, 17, h + 5, m));

  let r = evaluateDisciplineAlerts(snapshotOf({ positions: [gold] }), etAt(11, 5));
  assert.equal(r.playbook.averagingDown.today.length, 2, 'both adds under the average');
  assert.deepEqual(keys().filter((k) => k.startsWith('avg-down:')), ['avg-down:2026-11-17:AVG']);
  const avg = db.prepare(`SELECT title, body FROM alerts WHERE dedupe_key = 'avg-down:2026-11-17:AVG'`).get() as { title: string; body: string };
  assert.equal(avg.title, 'Averaging down AVG: $47.00 vs your $50.00 average');
  assert.match(avg.body, /^Bought 100 AVG \(\$4,700\) in TS-M at 10:30 AM, 6\.0% below your average entry\./);
  assert.deepEqual(keys().filter((k) => k.startsWith('near-call:')), ['near-call:2026-11-17:CALLX 270219C105'], 'the 30% OTM call is the winners\' band');
  const call = db.prepare(`SELECT title, body FROM alerts WHERE dedupe_key LIKE 'near-call:%'`).get() as { title: string; body: string };
  assert.equal(call.title, 'CALLX 270219C105: long-dated call 5.0% out of the money');
  assert.match(call.body, /94 days to expiry, strike \$105\.00 against CALLX's \$100\.00 close on 11\/16\./);
  assert.deepEqual(keys().filter((k) => k.startsWith('fut-week:')), ['fut-week:2026-11-17:GC'], 'micro gold\'s loss counts for /GC');
  assert.ok(!keys().some((k) => k.startsWith('fut-size:')), 'one reading is not enough');
  assert.equal(r.playbook.futuresSize.instruments[0].family, 'GC');

  r = evaluateDisciplineAlerts(snapshotOf({ positions: [gold] }), etAt(11, 6));
  evaluateDisciplineAlerts(snapshotOf({ positions: [gold] }), etAt(11, 7));
  assert.deepEqual(keys().filter((k) => k.startsWith('fut-size:')), ['fut-size:2026-11-17:GC']);
  const size = db.prepare(`SELECT title FROM alerts WHERE dedupe_key = 'fut-size:2026-11-17:GC'`).get() as { title: string };
  assert.equal(size.title, '/GC at 1.3x net worth');
  assert.equal(keys().filter((k) => k.startsWith('avg-down:') || k.startsWith('near-call:') || k.startsWith('fut-week:')).length, 3, 'still once each');

  // Switched off: nothing new.
  setSetting('flagAveragingDown', false);
  setSetting('maxFuturesNotionalNw', null);
  db.prepare(`DELETE FROM alerts WHERE dedupe_key LIKE 'avg-down:%' OR dedupe_key LIKE 'fut-size:%'`).run();
  evaluateDisciplineAlerts(snapshotOf({ positions: [gold] }), etAt(11, 8));
  evaluateDisciplineAlerts(snapshotOf({ positions: [gold] }), etAt(11, 9));
  assert.ok(!keys().some((k) => k.startsWith('avg-down:') || k.startsWith('fut-size:')));
});

// ── Futures sessions, futures averaging down, the rule ledger (2026-11-20) ──

test('futures sessions: 6 PM to 5 PM ET, dated by the day it ends; Sunday evening is Monday; holidays roll on', async () => {
  const { futuresSessionOf } = await import('../src/util/market-hours');
  assert.equal(futuresSessionOf('2026-11-16T21:30:00Z'), '2026-11-16', 'Mon 4:30 PM: the session ending today');
  assert.equal(futuresSessionOf('2026-11-16T22:30:00Z'), '2026-11-16', 'Mon 5:30 PM: the break counts with the session that just ended');
  assert.equal(futuresSessionOf('2026-11-16T23:30:00Z'), '2026-11-17', 'Mon 6:30 PM: Tuesday\'s session');
  assert.equal(futuresSessionOf('2026-11-17T04:00:00Z'), '2026-11-17', 'Mon 11 PM');
  assert.equal(futuresSessionOf('2026-11-15T23:05:00Z'), '2026-11-16', 'Sunday 6:05 PM opens Monday');
  assert.equal(futuresSessionOf('2026-11-20T23:30:00Z'), '2026-11-23', 'Friday evening (none trade) rolls to Monday');
  assert.equal(futuresSessionOf('2026-11-26T15:00:00Z'), '2026-11-27', 'Thanksgiving trades into Friday\'s session');
  assert.equal(futuresSessionOf('2026-11-15'), '2026-11-16', 'a bare weekend date');
  assert.equal(futuresSessionOf('nonsense'), null);
});

test('futures sessions in the rules: an evening entry closed the next morning is one session; Sunday evening starts the week', async () => {
  const { carryTrips, reentriesAfterLoss, futuresAfterLosingWeek, entriesFrom } = await import('../src/discipline/rules');
  const fut = (over: Partial<DLot>) => lot({ asset_type: 'future', account_id: 'S1', account_tag: 'SC-M', ...over });
  // Mon 11/16 7 PM ET (00:00Z Tue) → Tue 10 AM ET: one Globex session (Tuesday's).
  const evening = fut({ symbol: '/GCZ26', open_date: '2026-11-17', close_date: '2026-11-17', open_time: '2026-11-17T00:00:00Z', close_time: '2026-11-17T15:00:00Z', realized_pnl: -3_218 });
  // The same clock times in a stock: two ET days, carried.
  const stock = lot({ symbol: 'EVE', open_date: '2026-11-17', close_date: '2026-11-17', open_time: '2026-11-17T00:00:00Z', close_time: '2026-11-17T15:00:00Z' });
  // Held over the 5–6 PM break only: Mon 4:50 PM → Mon 9:11 PM is two sessions but one ET date, so
  // still a day trade (crossing the settle is not holding overnight; 10/15 /GCZ26 3:48 → 7:58 PM).
  const overBreak = fut({ symbol: '/SIZ26', open_date: '2026-11-16', close_date: '2026-11-17', open_time: '2026-11-16T21:50:00Z', close_time: '2026-11-17T02:11:00Z' });
  // Over the break and the night: Mon 4:50 PM → Tue 10 AM is carried.
  const overnight = fut({ symbol: '/HGZ26', open_date: '2026-11-16', close_date: '2026-11-17', open_time: '2026-11-16T21:50:00Z', close_time: '2026-11-17T15:00:00Z' });
  const trips = carryTrips([evening, stock, overBreak, overnight]);
  const by = new Map(trips.map((t) => [t.symbol, t]));
  assert.deepEqual([by.get('/GCZ26')!.open, by.get('/GCZ26')!.close, by.get('/GCZ26')!.sameDay], ['2026-11-17', '2026-11-17', true]);
  assert.equal(by.get('/GCZ26')!.members.length, 1);
  assert.equal(by.get('EVE')!.sameDay, false, 'stocks stay on ET dates');
  assert.deepEqual([by.get('/SIZ26')!.open, by.get('/SIZ26')!.close, by.get('/SIZ26')!.sameDay], ['2026-11-16', '2026-11-17', true]);
  assert.deepEqual([by.get('/HGZ26')!.open, by.get('/HGZ26')!.close, by.get('/HGZ26')!.sameDay], ['2026-11-16', '2026-11-17', false]);

  const f = (id: string, symbol: string, time: string, side: 'buy' | 'sell' = 'buy') =>
    fill({ fill_id: id, symbol, asset_type: 'future', account_id: 'S1', account_tag: 'SC-M', quantity: 1, multiplier: 100, price: 4_000, side, time, et_date: null });
  // Evening entry: dated by its session; heldBefore asked with the ET calendar date.
  const asked: string[] = [];
  const e = entriesFrom([f('g1', '/GCZ26', '2026-11-17T00:30:00Z')], (_a, _s, d) => { asked.push(d); return false; });
  assert.equal(e[0].date, '2026-11-17');
  assert.deepEqual([...new Set(asked)], ['2026-11-16']);
  assert.equal(e[0].first, true);

  // Re-entry: a loss closed Mon 8 PM ET (Tuesday's session), back in Tue 9 AM ET: the same session.
  const loss = fut({ symbol: '/GCZ26', open_time: '2026-11-17T00:00:00Z', close_time: '2026-11-17T01:00:00Z', realized_pnl: -2_000 });
  const back = entriesFrom([f('g2', '/GCZ26', '2026-11-17T14:00:00Z')], () => false);
  assert.deepEqual(reentriesAfterLoss(back, [loss]).map((x) => x.entry.fillId), ['g2']);
  // A loss at 1:31 PM and a re-entry at 6:30 PM: two sessions, one ET date, still a same-day re-entry
  // (9/21 /SIZ26). A loss at 1:31 PM Monday and an entry Tuesday 9 AM is neither.
  const afternoon = fut({ symbol: '/SIZ26', open_time: '2026-11-16T17:00:00Z', close_time: '2026-11-16T18:31:00Z', realized_pnl: -1_933 });
  const evening2 = entriesFrom([f('s2', '/SIZ26', '2026-11-16T23:30:00Z')], () => false);
  assert.equal(evening2[0].date, '2026-11-17');
  assert.deepEqual(reentriesAfterLoss(evening2, [afternoon]).map((x) => [x.entry.fillId, x.loss]), [['s2', -1_933]]);
  const nextDay = entriesFrom([f('s3', '/SIZ26', '2026-11-17T14:00:00Z')], () => false);
  assert.deepEqual(reentriesAfterLoss(nextDay, [afternoon]), []);

  // Losing week: Friday 11/13's loss belongs to the week of 11/9; a Sunday 6:30 PM entry is Monday's, the new week.
  const fri = fut({ symbol: '/GCZ26', close_date: '2026-11-13', close_time: '2026-11-13T17:00:00Z', realized_pnl: -5_000 });
  const sunday = entriesFrom([f('s1', '/GCZ26', '2026-11-15T23:30:00Z')], () => false);
  assert.equal(sunday[0].date, '2026-11-16');
  assert.deepEqual(futuresAfterLosingWeek(sunday, [fri]), [], 'Sunday evening starts the new week');
  // A loss closed Sunday evening counts for Monday's entries.
  const sunLoss = fut({ symbol: '/MGCZ26', close_date: '2026-11-16', close_time: '2026-11-16T00:30:00Z', realized_pnl: -700 });
  const monday = entriesFrom([f('m1', '/GCZ26', '2026-11-16T15:00:00Z')], () => false);
  assert.deepEqual(futuresAfterLosingWeek(monday, [sunLoss]).map((x) => [x.entry.fillId, x.weekPnl]), [['m1', -700]]);
});

test('futures averaging down: by account + instrument + month, weighted by quantity × multiplier; long and short', async () => {
  const { entriesFrom, futuresAdds, futuresMonth } = await import('../src/discipline/rules');
  assert.equal(futuresMonth('/MGCG27'), 'G27');
  const f = (id: string, symbol: string, time: string, price: number, over: Partial<DFill> = {}) =>
    fill({ fill_id: id, symbol, asset_type: 'future', account_id: 'S1', account_tag: 'SC-M', quantity: 1,
      multiplier: symbol.startsWith('/MGC') ? 10 : symbol.startsWith('/GC') ? 100 : 20, price, time, et_date: null, ...over });
  const run = (fills: DFill[]) => futuresAdds(fills, entriesFrom(fills, () => false), () => false);

  // 11/19: two micro gold a minute apart (one entry at 3,627.50), then a third at 8:43 PM, below it.
  const mgc = [
    f('m1', '/MGCG27', '2026-11-19T23:39:26Z', 3_625.3),
    f('m2', '/MGCG27', '2026-11-19T23:40:26Z', 3_629.7),
    f('m3', '/MGCG27', '2026-11-20T01:43:34Z', 3_595.4),
  ];
  const a = run(mgc);
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].entry.fillId, a[0].family, a[0].month, a[0].against, a[0].entry.date], ['m3', 'GC', 'G27', true, '2026-11-20']);
  assert.ok(Math.abs(a[0].avgBefore - 3_627.5) < 1e-9);

  // A micro added to a full-size position: weighted 100:10, not 1:1 (a plain average would be 3,650).
  const w = run([
    f('g1', '/GCG27', '2026-11-18T15:00:00Z', 3_600),
    f('g2', '/MGCG27', '2026-11-18T16:00:00Z', 3_700),
    f('g3', '/MGCG27', '2026-11-18T17:00:00Z', 3_605),
  ]);
  assert.deepEqual(w.map((x) => [x.entry.fillId, x.against]), [['g2', false], ['g3', true]]);
  assert.ok(Math.abs(w[1].avgBefore - (3_600 * 100 + 3_700 * 10) / 110) < 1e-9);

  // Short: adding higher is against it, lower is with it. Another contract month is another position.
  const s = run([
    f('n1', '/NQZ26', '2026-11-18T15:00:00Z', 20_000, { side: 'sell' }),
    f('n2', '/NQZ26', '2026-11-18T16:00:00Z', 20_100, { side: 'sell' }),
    f('n3', '/MNQZ26', '2026-11-18T17:00:00Z', 19_900, { side: 'sell', multiplier: 2 }),
    f('n4', '/NQH27', '2026-11-18T18:00:00Z', 20_500, { side: 'sell' }),
  ]);
  assert.deepEqual(s.map((x) => [x.entry.fillId, x.against]), [['n2', true], ['n3', false]]);

  // Flat in between: a fresh position, not an add; a close against a position from before the fills is ignored.
  const flat = run([
    f('c1', '/GCZ26', '2026-11-18T15:00:00Z', 4_000),
    f('c2', '/GCZ26', '2026-11-18T15:30:00Z', 4_010, { side: 'sell', effect: 'close' }),
    f('c3', '/GCZ26', '2026-11-18T16:00:00Z', 3_900),
  ]);
  assert.deepEqual(flat, []);
});

test('report: a futures add below the family-month average alerts once, keyed by session and instrument', async () => {
  const { getDb } = await import('../src/db/schema');
  const { setSetting } = await import('../src/db/settings');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  setSetting('flagAveragingDown', true);
  const mgc = (fillId: string, time: string, price: number) => ({
    fillId, broker: 'schwab' as const, accountId: 'S1', accountTag: 'SC-M', symbol: '/MGCG27', assetType: 'future' as const,
    effect: 'open' as const, side: 'buy' as const, quantity: 1, price, multiplier: 10, time, etDate: '2026-11-19',
  });
  replaceBrokerFills('schwab', [
    mgc('schwab-x1', '2026-11-19T23:39:26.000Z', 3_625.3),
    mgc('schwab-x2', '2026-11-19T23:40:26.000Z', 3_629.7),
    mgc('schwab-x3', '2026-11-20T01:43:34.000Z', 3_595.4),
  ]);
  const keys = () => (db.prepare(`SELECT dedupe_key FROM alerts WHERE dedupe_key LIKE 'avg-down:%/GC'`).all() as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  // Thursday 8:50 PM ET: the entry is Friday's session, already "today" for futures.
  let r = evaluateDisciplineAlerts(snapshotOf(), new Date('2026-11-20T01:50:00Z'));
  assert.deepEqual(keys(), ['avg-down:2026-11-20:/GC']);
  const e = r.playbook.averagingDown.today.find((x) => x.family === 'GC')!;
  assert.equal(e.fillId, 'schwab-x3');
  assert.ok(Math.abs(e.avgBefore! - 3_627.5) < 1e-9);
  assert.equal(r.playbook.averagingDown.futuresYtd, 1);
  const row = db.prepare(`SELECT title FROM alerts WHERE dedupe_key = 'avg-down:2026-11-20:/GC'`).get() as { title: string };
  assert.equal(row.title, 'Averaging down /GC: $3,595.40 vs your $3,627.50 average');
  // Friday 10 AM: same session, no second push. The scoreboard counts it.
  r = evaluateDisciplineAlerts(snapshotOf(), new Date('2026-11-20T15:00:00Z'));
  assert.equal(keys().length, 1);
  const wk = r.scoreboard.weeks[r.scoreboard.weeks.length - 1];
  assert.deepEqual([wk.futuresAddsBelow, wk.futuresAddsAbove], [1, 0]);
});

test('ledger: flags join their round trips by fill id (an evening futures fill included); money, the year without, alerts', async () => {
  const { buildLedger, openFillOf } = await import('../src/discipline/ledger');
  const { entriesFrom } = await import('../src/discipline/rules');
  type LL = import('../src/discipline/ledger').LedgerLot;
  // Raw ids with dashes (TradeStation "1346518701-0"): every split is tried.
  const ids = new Set(['tradestation-111-0', 'tradestation-222-0', 'tradestation-111']);
  assert.equal(openFillOf('tradestation-111-0-222-0', 'tradestation', ids), 'tradestation-111-0');
  assert.equal(openFillOf('schwab-9-8', 'tradestation', ids), null);

  const fills: DFill[] = [
    // Stock: 100 @ 50, add 100 @ 46 (averaging down), sold 200 @ 48 the next day.
    fill({ fill_id: 'tradestation-a1-0', symbol: 'AVG', price: 50, time: '2026-11-16T15:00:00Z', et_date: '2026-11-16' }),
    fill({ fill_id: 'tradestation-a2-0', symbol: 'AVG', price: 46, time: '2026-11-16T16:00:00Z', et_date: '2026-11-16' }),
    fill({ fill_id: 'tradestation-a3-0', symbol: 'AVG', effect: 'close', side: 'sell', quantity: 200, price: 48, time: '2026-11-17T15:00:00Z', et_date: '2026-11-17' }),
    // Futures: bought Mon 11/16 7 PM ET (00:00Z Tue: the UTC date is the 17th), sold Tue 10 AM ET.
    fill({ fill_id: 'schwab-501', account_id: 'S1', account_tag: 'SC-M', symbol: '/GCZ26', asset_type: 'future', quantity: 1, multiplier: 100, price: 4_000, time: '2026-11-17T00:00:00Z', et_date: '2026-11-16' }),
    fill({ fill_id: 'schwab-502', account_id: 'S1', account_tag: 'SC-M', symbol: '/GCZ26', asset_type: 'future', effect: 'close', side: 'sell', quantity: 1, multiplier: 100, price: 3_990, time: '2026-11-17T15:00:00Z', et_date: '2026-11-17' }),
  ];
  const L = (over: Partial<LL>): LL => ({
    trade_id: '', broker: 'tradestation', account_id: 'A1', account_tag: 'TS-M', symbol: 'AVG', description: null, asset_type: 'equity',
    quantity: 100, open_date: '2026-11-16', close_date: '2026-11-17', proceeds: 0, cost_basis: 0, realized_pnl: 0,
    open_time: null, close_time: null, side: 'long', ...over,
  } as LL);
  const lots: LL[] = [
    L({ trade_id: 'tradestation-a2-0-a3-0', cost_basis: 4_600, proceeds: 4_800, realized_pnl: 200, open_time: '2026-11-16T16:00:00Z', close_time: '2026-11-17T15:00:00Z' }),
    L({ trade_id: 'tradestation-a1-0-a3-0', cost_basis: 5_000, proceeds: 4_800, realized_pnl: -200, open_time: '2026-11-16T15:00:00Z', close_time: '2026-11-17T15:00:00Z' }),
    L({ trade_id: 'schwab-501-502', broker: 'schwab', account_id: 'S1', account_tag: 'SC-M', symbol: '/GCZ26', asset_type: 'future', quantity: 1,
      open_date: '2026-11-17', close_date: '2026-11-17', cost_basis: 400_000, proceeds: 399_000, realized_pnl: -1_000,
      open_time: '2026-11-17T00:00:00Z', close_time: '2026-11-17T15:00:00Z' }),
    // A lot with no stored fills (opened before the fills begin): it still counts in the year.
    L({ trade_id: 'tradestation-old-1-old-2', symbol: 'OLD', open_date: '2026-11-02', close_date: '2026-11-03', realized_pnl: 5_000 }),
  ];
  const entries = entriesFrom(fills, () => false);
  const ledger = buildLedger({
    year: 2026, today: '2026-11-20', from: '2026-11-16', alertsFrom: '2026-11-09',
    fills, entries, heldBefore: () => false, lots,
    alerts: [{ dedupe_key: 'avg-down:2026-11-16:AVG', created_at: '2026-11-16 16:01:00' }],
    priorClose: () => null, trendAt: () => null, navBefore: () => 1_000_000,
    settings: { sameDayAllowed: [], maxFirstFill: 50_000, maxFuturesNotionalNw: 1 },
  });
  assert.equal(ledger.yearPnl, 4_000);
  assert.equal(ledger.lotsWithoutFill, 1);
  const rule = (k: string) => ledger.rules.find((r) => r.key === k)!;

  const avg = rule('avg-down');
  assert.equal(avg.flagged, 1);
  assert.equal(avg.flaggedPnl, 200, 'the add\'s own lot');
  assert.equal(avg.tripPnl, 0, 'the whole AVG trip: +200 − 200');
  assert.equal(avg.yearWithout, 4_000);
  assert.equal(avg.yearWithoutLots, 3_800, 'the counterfactual on the flagged lots alone');
  assert.match(avg.caveat ?? '', /Hindsight/, 'the whole-trip figure selects on the path');
  assert.equal(avg.worst[0].tripKeys[0], 'A1|AVG|2026-11-16');
  assert.deepEqual([avg.alerts.flagged, avg.alerts.alerted], [1, 1]);

  // The evening futures trip: one session, so same-day; joined by fill id although its UTC date is the next day.
  const sd = rule('same-day');
  assert.equal(sd.flagged, 1);
  assert.deepEqual([sd.items[0].symbol, sd.items[0].date, sd.items[0].flaggedPnl, sd.items[0].tripKeys[0]], ['/GCZ26', '2026-11-17', -1_000, 'S1|/GCZ26|2026-11-17']);
  assert.deepEqual([sd.items[0].covered, sd.items[0].alerted, sd.alerts.notCovered], [false, false, 1], 'no alert covers futures same-day trips');
  assert.equal(sd.yearWithout, 5_000);
  assert.deepEqual(ledger.eveningFutures.items.map((x) => x.symbol), ['/GCZ26']);

  // Notional over NAV: 1 /GC at 4,000 × 100 = $400k against $300k.
  const big = buildLedger({
    year: 2026, today: '2026-11-20', from: '2026-11-16', alertsFrom: '2026-11-09', fills, entries, heldBefore: () => false, lots, alerts: [],
    priorClose: () => null, trendAt: () => null, navBefore: () => 300_000,
    settings: { sameDayAllowed: [], maxFirstFill: 50_000, maxFuturesNotionalNw: 1 },
  });
  const size = big.rules.find((r) => r.key === 'fut-size')!;
  assert.equal(size.flagged, 1);
  assert.equal(size.items[0].flaggedPnl, -1_000);
  assert.deepEqual(size.items[0].alertKeys, ['fut-size:2026-11-17:GC', 'fut-size:2026-11-16:GC']);
});

test('report: an evening futures re-entry pushes once, keyed by its session; off hours the entry alerts run alone', async () => {
  const { getDb } = await import('../src/db/schema');
  const { evaluateDisciplineAlerts, evaluateEntryAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  const ins = db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time)
                          VALUES (?, 'S1', 'SC-M', 'schwab', ?, 'future', 1, ?, ?, 0, 340000, ?, ?, ?)`);
  // Tue 11/24: /ES opened 6:10 PM ET, stopped out 6:30 PM ET (Wednesday's session), bought again 6:50 PM ET.
  ins.run('schwab-e1-e2', '/ESZ26', '2026-11-24', '2026-11-24', -900, '2026-11-24T23:10:00Z', '2026-11-24T23:30:00Z');
  // Wed 11/25: /NQ stopped out 8:10 PM ET, bought again 8:20 PM ET (Friday's session: Thanksgiving trades into it).
  ins.run('schwab-n1-n2', '/NQZ26', '2026-11-26', '2026-11-26', -500, '2026-11-26T01:00:00Z', '2026-11-26T01:10:00Z');
  const f = (fillId: string, symbol: string, time: string, effect: 'open' | 'close', side: 'buy' | 'sell') => ({
    fillId, broker: 'schwab' as const, accountId: 'S1', accountTag: 'SC-M', symbol, assetType: 'future' as const,
    effect, side, quantity: 1, price: 6_800, multiplier: 50, time,
    etDate: new Date(time).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }),
  });
  replaceBrokerFills('schwab', [
    f('schwab-e1', '/ESZ26', '2026-11-24T23:10:00.000Z', 'open', 'buy'),
    f('schwab-e2', '/ESZ26', '2026-11-24T23:30:00.000Z', 'close', 'sell'),
    f('schwab-e3', '/ESZ26', '2026-11-24T23:50:00.000Z', 'open', 'buy'),
    f('schwab-n1', '/NQZ26', '2026-11-26T01:00:00.000Z', 'open', 'buy'),
    f('schwab-n2', '/NQZ26', '2026-11-26T01:10:00.000Z', 'close', 'sell'),
    f('schwab-n3', '/NQZ26', '2026-11-26T01:20:00.000Z', 'open', 'buy'),
  ]);
  const keys = (like: string) => (db.prepare('SELECT dedupe_key FROM alerts WHERE dedupe_key LIKE ? ORDER BY id').all(like) as { dedupe_key: string }[]).map((a) => a.dedupe_key);

  // Tue 6:55 PM ET, then Wed 9:30 AM ET: one push, under the entry's session.
  let r = evaluateDisciplineAlerts(snapshotOf(), new Date('2026-11-24T23:55:00Z'));
  assert.deepEqual(r.reentries.today.map((x) => [x.entry.fillId, x.entry.date]), [['schwab-e3', '2026-11-25']]);
  assert.deepEqual(keys('reentry:%:ES'), ['reentry:2026-11-25:ES']);
  r = evaluateDisciplineAlerts(snapshotOf(), new Date('2026-11-25T14:30:00Z'));
  assert.equal(r.reentries.today.length, 1, 'still today\'s session in the morning');
  assert.deepEqual(keys('reentry:%:ES'), ['reentry:2026-11-25:ES'], 'not again the next morning');

  // Wed: the stop fired at 3 PM ET. 8:25 PM ET is outside the 9 AM–8 PM loop: the entry pass alone
  // pushes the re-entry and the entry after the stop.
  db.prepare(`INSERT INTO alerts (kind, dedupe_key, severity, title, body, created_at) VALUES ('daily-loss-cap', 'daily-loss-cap:2026-11-25', 'critical', 'stop', '', '2026-11-25 20:00:00')`).run();
  r = evaluateEntryAlerts(new Date('2026-11-26T01:25:00Z'));
  // The evening's "today" holds the session that closed at 5 PM and the one trading now; keys are per entry session.
  assert.deepEqual(r.reentries.today.map((x) => [x.entry.fillId, x.entry.date]), [['schwab-e3', '2026-11-25'], ['schwab-n3', '2026-11-27']]);
  assert.deepEqual(keys('reentry:%:NQ'), ['reentry:2026-11-27:NQ']);
  assert.deepEqual(keys('reentry:%:ES'), ['reentry:2026-11-25:ES'], 'the evening push stands');
  assert.deepEqual(r.day.entriesAfterStop.map((e) => e.fillId), ['schwab-n1', 'schwab-n3'], 'both evening entries came after the stop');
  assert.deepEqual(keys('after-stop:schwab-%'), ['after-stop:schwab-n1', 'after-stop:schwab-n3']);
  evaluateEntryAlerts(new Date('2026-11-26T01:55:00Z'));
  assert.deepEqual([keys('reentry:%:NQ').length, keys('after-stop:schwab-%').length], [1, 2], 'once each');
});

// ── Playbook Phase 3: the giveback rule and trades opened today (A5, A7) ──

test('giveback: the peak is the lower of two readings in a row; a spike never sets it; it arms at the minimum peak', async () => {
  const { nextPeak, dayGiveback, PAIR_MAX_MS } = await import('../src/discipline/rules');
  const t0 = Date.parse('2026-12-01T15:00:00Z');
  const at = (min: number) => new Date(t0 + min * 60_000).toISOString();
  let row = nextPeak(null, 1_000, at(0));
  assert.equal(row.peak, null, 'one reading is no pair');
  row = nextPeak(row, 50_000, at(1));
  assert.equal(row.peak, 1_000, 'a spike pairs at the lower of the two');
  row = nextPeak(row, 1_500, at(2));
  assert.equal(row.peak, 1_500, 'min(50,000, 1,500): the spike never became the peak');
  assert.equal(dayGiveback(row, 30, 2_000).armed, false, 'under the minimum peak');
  row = nextPeak(row, 2_500, at(3));
  row = nextPeak(row, 2_600, at(4));
  assert.deepEqual([row.peak, row.peakAt, row.prev, row.last], [2_500, at(4), 2_500, 2_600]);
  let g = dayGiveback(row, 30, 2_000);
  assert.deepEqual([g.armed, g.givenBack, g.hit], [true, 0, false], 'above the peak: nothing given back');
  assert.equal(dayGiveback(row, 30, 2_500).armed, true, 'armed at the minimum exactly');
  assert.equal(dayGiveback(row, 30, 2_501).armed, false);
  // A reading after a gap longer than PAIR_MAX_MS doesn't pair: the peak stays.
  const late = nextPeak(row, 9_000, new Date(Date.parse(at(4)) + PAIR_MAX_MS + 60_000).toISOString());
  assert.deepEqual([late.peak, late.prev, late.last], [2_500, null, 9_000]);
  row = nextPeak(row, 1_700, at(5));
  g = dayGiveback(row, 30, 2_000);
  assert.deepEqual([g.peak, g.last, g.givenBack, Math.round(g.givenBackPct!), g.hit], [2_500, 1_700, 800, 32, true]);
  const off = dayGiveback(row, null, 2_000);
  assert.deepEqual([off.armed, off.hit], [false, false], 'givebackPct null: the rule is off');
  assert.equal(dayGiveback(nextPeak(nextPeak(null, -500, at(0)), -400, at(1)), 30, 0).givenBack, null, 'a peak at or under 0 gives nothing back');
});

test('trades opened: a vertical (two legs, one order) counts once; flat and re-enter twice; an add not at all', async () => {
  const { entriesFrom, tradesOpened, fillOrderId } = await import('../src/discipline/rules');
  const e = entriesFrom([
    fill({ fill_id: 'tradestation-500-0', symbol: 'NBIS 271217C180', asset_type: 'option', multiplier: 100, quantity: 2, price: 12, time: '2026-12-01T15:00:00Z', et_date: '2026-12-01' }),
    fill({ fill_id: 'tradestation-500-1', symbol: 'NBIS 271217C230', asset_type: 'option', multiplier: 100, side: 'sell', quantity: 2, price: 5, time: '2026-12-01T15:00:00Z', et_date: '2026-12-01' }),
    fill({ fill_id: 'tradestation-600-0', symbol: 'AAA', time: '2026-12-01T15:10:00Z', et_date: '2026-12-01' }),
    fill({ fill_id: 'tradestation-601-0', symbol: 'AAA', quantity: 50, time: '2026-12-01T15:20:00Z', et_date: '2026-12-01' }),
    fill({ fill_id: 'tradestation-602-0', symbol: 'AAA', effect: 'close', side: 'sell', quantity: 150, time: '2026-12-01T15:30:00Z', et_date: '2026-12-01' }),
    fill({ fill_id: 'tradestation-603-0', symbol: 'AAA', time: '2026-12-01T15:40:00Z', et_date: '2026-12-01' }),
  ], () => false);
  const opened = tradesOpened(e.filter((x) => x.first), (id) => fillOrderId({ fill_id: id }));
  assert.deepEqual(opened.map((t) => [t.symbol, t.time]), [
    ['NBIS 271217C180', '2026-12-01T15:00:00Z'], ['AAA', '2026-12-01T15:10:00Z'], ['AAA', '2026-12-01T15:40:00Z'],
  ]);
  assert.equal(fillOrderId({ fill_id: 'schwab-77', order_id: '900001' }), '900001', 'the stored order id first');
  assert.equal(fillOrderId({ fill_id: 'schwab-77' }), null);
  // Another account's leg of the same order number is another trade.
  const two = tradesOpened([e[0], { ...e[1], accountId: 'A2' }], (id) => fillOrderId({ fill_id: id }));
  assert.equal(two.length, 2);
});

/** Two accounts with SC-M flagged stale (a logged-out broker). */
function missingSnapshot(dayPnL: number): DashboardSnapshot {
  const s = snapshotOf({ accounts: [{ tag: 'TS-M', id: 'A1', totalValue: 900_000, dayPnL }, { tag: 'SC-M', id: 'S1', totalValue: 0, dayPnL: 0 }] });
  (s.accounts[1] as { stale?: boolean }).stale = true;
  return s;
}

/** The day's realized P&L on the scratch database: one carried lot closed that session stands in for the day's closes. */
function realizedOn(db: { prepare: (sql: string) => { run: (...a: unknown[]) => unknown } }, date: string, pnl: number): void {
  db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time)
              VALUES (?, 'A1', 'TS-M', 'tradestation', 'GBR', 'equity', 100, '2026-11-20', ?, 0, 10000, ?, '2026-11-20T15:00:00Z', ?)
              ON CONFLICT(trade_id) DO UPDATE SET realized_pnl = excluded.realized_pnl`).run(`gb-${date}`, date, pnl, `${date}T15:00:00Z`);
}

test('realized on a session: stocks by ET date, futures by Globex session (an evening close is the next session\'s)', async () => {
  const { realizedOnSession } = await import('../src/discipline/rules');
  const L = (asset_type: string, close_date: string, close_time: string | null, realized_pnl: number): DLot => ({
    account_id: 'A1', account_tag: 'TS-M', symbol: 'X', asset_type, open_date: '2026-11-20', close_date, open_time: null, close_time, cost_basis: 1, realized_pnl,
  });
  const lots = [
    L('equity', '2026-12-01', '2026-12-01T20:30:00Z', 1_000),   // 3:30 PM ET
    L('option', '2026-12-01', null, 200),                       // a bare date
    L('future', '2026-12-01', '2026-12-01T21:30:00Z', 50),      // 4:30 PM ET: Tuesday's session
    L('future', '2026-12-01', '2026-12-01T23:30:00Z', -700),    // 6:30 PM ET: Wednesday's
    L('equity', '2026-12-02', '2026-12-02T01:30:00Z', 9),       // 8:30 PM ET Tuesday, stored with Wednesday's UTC date
    L('equity', '2026-11-30', '2026-11-30T20:00:00Z', 5_000),
  ];
  assert.equal(realizedOnSession(lots, '2026-12-01'), 1_259);
  assert.equal(realizedOnSession(lots, '2026-12-02'), -700);
});

test('report: the giveback rule reads realized P&L 9:30–20:00 with every account reporting, alerts once on two readings, pauses on a missing account', async () => {
  const { getDb } = await import('../src/db/schema');
  const { setSetting } = await import('../src/db/settings');
  const { buildDisciplineReport, evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { readPeak, readDayPnl } = await import('../src/discipline/peak');
  const db = getDb();
  setSetting('givebackPct', 30);
  setSetting('givebackMinPeak', 2_000);
  // Tuesday 2026-12-01 (EST: ET = UTC − 5).
  const D = '2026-12-01';
  const etAt = (h: number, m: number, s = 0) => new Date(Date.UTC(2026, 11, 1, h + 5, m, s));
  const rows = () => (db.prepare(`SELECT dedupe_key, kind, severity, title, body FROM alerts WHERE dedupe_key = 'giveback:2026-12-01'`).all() as
    { dedupe_key: string; kind: string; severity: string; title: string; body: string }[]);

  // 9:05: the monitor runs, the giveback doesn't record.
  realizedOn(db, D, 5_000);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 5_000 }), etAt(9, 5));
  assert.equal(readPeak(D), null, 'a 9:05 reading never arms it');

  // The report reads today's realized P&L and never writes the peak.
  realizedOn(db, D, 9_999);
  assert.equal(buildDisciplineReport(snapshotOf({ dayPnL: 9_999 }), etAt(10, 0)).day.realized, 9_999);
  assert.equal(readPeak(D), null, 'buildDisciplineReport only reads');

  // The peak is realized P&L, not the day P&L: open marks of +$40k never set it.
  realizedOn(db, D, 3_000);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 40_000 }), etAt(10, 0));
  realizedOn(db, D, 3_200);
  let r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 41_000 }), etAt(10, 1));
  assert.deepEqual([r.day.giveback.peak, r.day.giveback.last, r.day.giveback.armed, r.day.giveback.paused], [3_000, 3_200, true, null]);
  assert.deepEqual(readDayPnl(D), { pnl: 3_200, at: etAt(10, 1).toISOString(), basis: 'realized' }, "the stop's reading (the same realized P&L) rides along for the review");

  // An account missing: the reading is skipped (not recorded), and the state says paused.
  const before = readPeak(D);
  r = evaluateDisciplineAlerts(missingSnapshot(-50_000), etAt(10, 1, 30));
  assert.deepEqual(readPeak(D), before, 'a reading with SC-M missing is not recorded');
  assert.equal(r.day.giveback.paused, 'SC-M not reporting: giveback readings paused');
  assert.equal(buildDisciplineReport(missingSnapshot(0), etAt(20, 5)).day.giveback.paused, null, 'outside 9:30–20:00: not paused');
  assert.equal(buildDisciplineReport(snapshotOf({ dayPnL: 0 }), etAt(10, 2)).day.giveback.paused, null);

  // Open positions falling from +$41k to −$12k give nothing back: realized stays $3,200.
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: -12_000 }), etAt(10, 2));
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: -12_000 }), etAt(10, 3));
  assert.deepEqual([r.day.giveback.peak, r.day.giveback.givenBack, r.day.giveback.hitAt], [3_200, 0, null], 'open marks never move it');
  assert.deepEqual(rows(), []);

  // Closes take realized to $1,900 then $1,800: 1,400 of 3,200 (44%) given back. One reading starts the count, the next 60 s later fires it.
  realizedOn(db, D, 1_900);
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 5_000 }), etAt(10, 4));
  assert.deepEqual(rows(), [], 'one reading is not enough');
  realizedOn(db, D, 1_800);
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 5_000 }), etAt(10, 5));
  const fired = rows();
  assert.equal(fired.length, 1);
  assert.deepEqual([fired[0].kind, fired[0].severity], ['discipline', 'critical']);
  assert.equal(fired[0].title, "Gave back 44% of today's realized peak: stop trading");
  assert.match(fired[0].body, /^Realized today \+\$1,800 against a realized peak of \+\$3,200 at 10:02 AM: \$1,400 of banked profit given back, past your 30% limit\./);
  assert.ok(r.day.giveback.hitAt, 'the report carries the hit time');
  realizedOn(db, D, 1_700);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 1_700 }), etAt(10, 6));
  realizedOn(db, D, 1_600);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 1_600 }), etAt(10, 7));
  assert.equal(rows().length, 1, 'once a day');

  // givebackPct null: nothing on another day, whatever is given back.
  setSetting('givebackPct', null);
  const d2 = (h: number, m: number) => new Date(Date.UTC(2026, 11, 2, h + 5, m));
  for (const [m, pnl] of [[0, 10_000], [1, 10_000], [2, 1_000], [3, 500], [4, 400]] as const) {
    realizedOn(db, '2026-12-02', pnl);
    evaluateDisciplineAlerts(snapshotOf({ dayPnL: pnl }), d2(10, m));
  }
  assert.equal(db.prepare(`SELECT COUNT(*) FROM alerts WHERE dedupe_key = 'giveback:2026-12-02'`).pluck().get(), 0);
  assert.equal(buildDisciplineReport(snapshotOf(), d2(10, 5)).day.giveback.armed, false);
  setSetting('givebackPct', 30);
});

test('a day recorded on the old NAV basis: its peak is no realized peak, the monitor starts that day fresh, the stop keeps its reading', async () => {
  const { getDb } = await import('../src/db/schema');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { ensurePeakTable, readPeak, readDayPnl } = await import('../src/discipline/peak');
  const db = ensurePeakTable(getDb());
  const D = '2026-12-03';
  const etAt = (h: number, m: number) => new Date(Date.UTC(2026, 11, 3, h + 5, m));
  db.prepare(`INSERT INTO discipline_day_peak (et_date, peak, peak_at, prev, prev_at, last, last_at, updated_at) VALUES (?, 9000, ?, 8500, ?, 8000, ?, ?)`)
    .run(D, etAt(9, 40).toISOString(), etAt(9, 44).toISOString(), etAt(9, 45).toISOString(), etAt(9, 45).toISOString());
  assert.equal(readPeak(D), null, 'a NAV-basis row is no realized peak');
  assert.deepEqual(readDayPnl(D), { pnl: 8_000, at: etAt(9, 45).toISOString(), basis: 'nav' }, "its last reading is still the stop's, on the NAV basis");
  realizedOn(db, D, 2_500);
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 8_100 }), etAt(10, 0));
  const r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 8_200 }), etAt(10, 1));
  assert.deepEqual(readPeak(D), { peak: 2_500, peakAt: etAt(10, 1).toISOString(), prev: 2_500, prevAt: etAt(10, 0).toISOString(), last: 2_500, lastAt: etAt(10, 1).toISOString() });
  assert.deepEqual([r.day.giveback.peak, r.day.giveback.givenBack], [2_500, 0], 'the $9,000 NAV peak never counts as given back');
  assert.deepEqual(readDayPnl(D), { pnl: 2_500, at: etAt(10, 1).toISOString(), basis: 'realized' }, 'from 2026-12-04 the stop reads realized P&L');
  assert.equal(db.prepare(`SELECT COUNT(*) FROM alerts WHERE dedupe_key = 'giveback:2026-12-03'`).pluck().get(), 0);
  // A realized giveback row from 2026-11-27..12-03 holds the stop's NAV reading in day_pnl, with no day_basis.
  db.prepare(`INSERT INTO discipline_day_peak (et_date, peak, last, updated_at, basis, day_pnl, day_pnl_at) VALUES ('2026-11-30', 500, 400, 'x', 'realized', -7000, '2026-11-30T16:00:00.000Z')`).run();
  assert.deepEqual(readDayPnl('2026-11-30'), { pnl: -7_000, at: '2026-11-30T16:00:00.000Z', basis: 'nav' });
});

test("the day-peak table: a database from before 2026-11-27 gains the basis and the stop's reading columns, and the reading's basis", async () => {
  const Database = (await import('better-sqlite3')).default;
  const { ensurePeakTable } = await import('../src/discipline/peak');
  const { getDb } = await import('../src/db/schema');
  const mem = new Database(':memory:');
  mem.exec('CREATE TABLE discipline_day_peak (et_date TEXT PRIMARY KEY, peak REAL, peak_at TEXT, prev REAL, prev_at TEXT, last REAL, last_at TEXT, updated_at TEXT NOT NULL)');
  mem.prepare("INSERT INTO discipline_day_peak (et_date, peak, last, updated_at) VALUES ('2026-11-24', 3000, 2500, 'x')").run();
  ensurePeakTable(mem);
  const cols = (mem.prepare('PRAGMA table_info(discipline_day_peak)').all() as { name: string }[]).map((c) => c.name);
  assert.deepEqual(cols.slice(-4), ['basis', 'day_pnl', 'day_pnl_at', 'day_basis']);
  assert.deepEqual({ ...(mem.prepare('SELECT peak, last, basis FROM discipline_day_peak').get() as object) }, { peak: 3000, last: 2500, basis: null }, 'old rows kept as they were');
  mem.close();
  ensurePeakTable(getDb());   // back to the scratch database for the tests after
});

test('report: after the giveback hit every entry alerts critical; one after the daily stop too alerts as after-stop only; max trades once', async () => {
  const { getDb } = await import('../src/db/schema');
  const { setSetting } = await import('../src/db/settings');
  const { evaluateDisciplineAlerts } = await import('../src/discipline/monitor');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const db = getDb();
  const etAt = (h: number, m: number) => new Date(Date.UTC(2026, 11, 1, h + 5, m));
  // The giveback fired at 10:30 ET; the daily stop at 10:45 ET.
  db.prepare(`UPDATE alerts SET created_at = '2026-12-01 15:30:00' WHERE dedupe_key = 'giveback:2026-12-01'`).run();
  db.prepare(`INSERT INTO alerts (kind, dedupe_key, severity, title, body, created_at) VALUES ('daily-loss-cap', 'daily-loss-cap:2026-12-01', 'critical', 'stop', '', '2026-12-01 15:45:00')`).run();
  const gv = (fillId: string, symbol: string, time: string) => ({ fillId, broker: 'tradestation' as const, accountId: 'A1', accountTag: 'TS-M', symbol, assetType: 'equity' as const,
    effect: 'open' as const, side: 'buy' as const, quantity: 100, price: 50, multiplier: 1, time, etDate: '2026-12-01' });
  replaceBrokerFills('tradestation', [
    gv('tradestation-9100-0', 'GVB0', '2026-12-01T15:20:00Z'),   // before both
    gv('tradestation-9101-0', 'GVB1', '2026-12-01T15:40:00Z'),   // 10 minutes after the giveback
    gv('tradestation-9102-0', 'GVB2', '2026-12-01T15:50:00Z'),   // after the stop too
  ]);
  const keys = (like: string) => (db.prepare('SELECT dedupe_key FROM alerts WHERE dedupe_key LIKE ? ORDER BY id').all(like) as { dedupe_key: string }[]).map((a) => a.dedupe_key);
  let r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 1_500 }), etAt(11, 0));
  assert.deepEqual(r.day.entriesAfterGiveback.map((e) => e.fillId), ['tradestation-9101-0']);
  assert.deepEqual(keys('after-giveback:%'), ['after-giveback:tradestation-9101-0']);
  assert.deepEqual(keys('after-stop:tradestation-91%'), ['after-stop:tradestation-9102-0']);
  const row = db.prepare(`SELECT severity, title, body FROM alerts WHERE dedupe_key = 'after-giveback:tradestation-9101-0'`).get() as { severity: string; title: string; body: string };
  assert.deepEqual([row.severity, row.title], ['critical', 'Opened GVB1 after the giveback stop']);
  assert.match(row.body, /^Bought 100 GVB1 \(\$5,000\) in TS-M after giving back 30% of today's realized peak\./);
  assert.deepEqual([r.day.trades.count, r.day.trades.max, r.day.trades.over], [3, null, false]);
  assert.deepEqual(keys('max-trades:%'), [], 'no limit set');

  // Max trades 2: the third trade alerts, once (C18).
  setSetting('maxTradesPerDay', 2);
  r = evaluateDisciplineAlerts(snapshotOf({ dayPnL: 1_500 }), etAt(11, 1));
  evaluateDisciplineAlerts(snapshotOf({ dayPnL: 1_500 }), etAt(11, 2));
  assert.deepEqual([r.day.trades.count, r.day.trades.over], [3, true]);
  assert.deepEqual(keys('max-trades:%'), ['max-trades:2026-12-01']);
  const mt = db.prepare(`SELECT severity, title, body FROM alerts WHERE dedupe_key = 'max-trades:2026-12-01'`).get() as { severity: string; title: string; body: string };
  assert.deepEqual([mt.severity, mt.title], ['warn', 'Trade 3 today: past your limit of 2']);
  assert.match(mt.body, /^GVB0 10:20 AM, GVB1 10:40 AM, GVB2 10:50 AM\. Max trades per day is 2 \(Checklist → Risk\)\./);
  assert.equal(keys('after-giveback:%').length, 1, 'still once per entry');
  setSetting('maxTradesPerDay', null);
});

test('trades today: a /NQ entry at 7 PM Monday is the next session\'s trade, in the report and the day state', async () => {
  const { buildDisciplineReport } = await import('../src/discipline/monitor');
  const { disciplineDayState, resetDayStateMemo } = await import('../src/discipline/day-state');
  const { replaceBrokerFills } = await import('../src/db/fills');
  replaceBrokerFills('schwab', [{
    fillId: 'schwab-nq-eve', broker: 'schwab', accountId: 'S1', accountTag: 'SC-M', symbol: '/NQZ26', assetType: 'future',
    effect: 'open', side: 'buy', quantity: 1, price: 21_000, multiplier: 20, time: '2026-11-24T00:00:00.000Z', etDate: '2026-11-23', orderId: '7770001',
  }]);
  const mon = new Date('2026-11-24T00:05:00Z');   // Mon 19:05 ET
  const tue = new Date('2026-11-24T15:00:00Z');   // Tue 10:00 ET
  assert.equal(buildDisciplineReport(null, mon).day.trades.count, 0, 'not Monday\'s');
  const t = buildDisciplineReport(null, tue).day.trades;
  assert.deepEqual([t.count, t.trades[0].symbol, t.trades[0].accountTag], [1, '/NQZ26', 'SC-M']);
  resetDayStateMemo();
  assert.equal(disciplineDayState(mon).trades.count, 0);
  resetDayStateMemo();
  const s = disciplineDayState(tue);
  assert.deepEqual([s.date, s.tradingDay, s.trades.count, s.stop.cap], ['2026-11-24', true, 1, 15_000]);
  assert.equal(s.stop.pnl, buildDisciplineReport(null, tue).day.realized, "no snapshot pass: the stop's realized reading from closed_trades");
  assert.equal(s.giveback.paused, null, 'no snapshot pass: never paused');
});
