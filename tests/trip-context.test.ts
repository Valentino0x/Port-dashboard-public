import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoundTrips, groupLots, tripKeyOf, LotRow } from '../src/db/round-trips';
import { behaviorFor, biasOf, chartAt, classifyPattern, prepSeries, sessionOf, TripContext } from '../src/db/trip-context';
import { edgeFrom, CtxTrip, NA } from '../src/db/edge';
import { DailyBar } from '../src/ideas/types';

// October 2026 is EDT: ET = UTC − 4, so 14:00Z is 10:00 ET.
const lot = (over: Partial<LotRow>): LotRow => ({
  trade_id: Math.random().toString(), account_id: 'A1', account_tag: 'TS-R', broker: 'tradestation', symbol: 'AAA', description: null,
  asset_type: 'equity', quantity: 100, open_date: '2026-10-14', close_date: '2026-10-14', proceeds: 0, cost_basis: 1000, realized_pnl: 0,
  open_time: null, close_time: null, side: 'long', ...over,
});

test('session buckets follow the ET clock', () => {
  assert.equal(sessionOf(9 * 60 + 29), 'pre');
  assert.equal(sessionOf(9 * 60 + 30), 'open');
  assert.equal(sessionOf(10 * 60), 'morning');
  assert.equal(sessionOf(11 * 60 + 30), 'midday');
  assert.equal(sessionOf(14 * 60), 'afternoon');
  assert.equal(sessionOf(15 * 60 + 30), 'close');
  assert.equal(sessionOf(16 * 60), 'after');
});

test('bias: equities and futures by side, options by right × side', () => {
  assert.equal(biasOf('NVDA', 'equity', 'long'), 'bullish');
  assert.equal(biasOf('NVDA', 'equity', 'short'), 'bearish');
  assert.equal(biasOf('CCJ 270115C85', 'option', 'long'), 'bullish');
  assert.equal(biasOf('CCJ 270115P85', 'option', 'long'), 'bearish');
  assert.equal(biasOf('CCJ 270115P85', 'option', 'short'), 'bullish');
  assert.equal(biasOf('CCJ 270115C85', 'option', 'short'), 'bearish');
  assert.equal(biasOf('/ESZ26', 'future', 'short'), 'bearish');
  assert.equal(biasOf('NVDA', 'equity', 'mixed'), null);
  assert.equal(biasOf('NVDA', 'equity', null), null);
});

test('behavior: after a loss, re-entry after a stop-out, entry # and day P&L at entry', () => {
  const lots = [
    // AAA: in at 9:35, stopped at 10:00 for −500, back in at 10:10, out at 10:30 for +200 — one trip.
    lot({ symbol: 'AAA', open_time: '2026-10-14T13:35:00.000Z', close_time: '2026-10-14T14:00:00.000Z', realized_pnl: -500 }),
    lot({ symbol: 'AAA', open_time: '2026-10-14T14:10:00.000Z', close_time: '2026-10-14T14:30:00.000Z', realized_pnl: 200 }),
    // BBB, another account: in at 10:20 — 20 min after AAA's losing close.
    lot({ symbol: 'BBB', account_id: 'A2', open_time: '2026-10-14T14:20:00.000Z', close_time: '2026-10-14T15:00:00.000Z', realized_pnl: 100 }),
    // CCC: in at 11:00 — an hour after the loss; BBB's 11:00 close is not "before" it.
    lot({ symbol: 'CCC', open_time: '2026-10-14T15:00:00.000Z', close_time: '2026-10-14T19:00:00.000Z', realized_pnl: 50, cost_basis: 3000 }),
    // DDD: one closing fill closes two lots, −100 and +300 → a winning close, so EEE right after is not "after a loss".
    lot({ symbol: 'DDD', open_time: '2026-10-14T15:30:00.000Z', close_time: '2026-10-14T16:00:00.000Z', realized_pnl: -100 }),
    lot({ symbol: 'DDD', open_time: '2026-10-14T15:40:00.000Z', close_time: '2026-10-14T16:00:00.000Z', realized_pnl: 300 }),
    lot({ symbol: 'EEE', open_time: '2026-10-14T16:10:00.000Z', close_time: '2026-10-14T17:00:00.000Z', realized_pnl: 10 }),
    // FLP: opened short, then flipped long the same day — the trip is 'mixed', the first fill was short.
    lot({ symbol: 'FLP', side: 'short', open_time: '2026-10-14T18:00:00.000Z', close_time: '2026-10-14T18:30:00.000Z', realized_pnl: 40 }),
    lot({ symbol: 'FLP', side: 'long', open_time: '2026-10-14T18:40:00.000Z', close_time: '2026-10-14T19:30:00.000Z', realized_pnl: 40 }),
    // No fill times: nothing to say.
    lot({ symbol: 'OLD', open_date: '2026-03-02', close_date: '2026-03-03' }),
  ];
  const groups = groupLots(lots);
  const b = behaviorFor(groups);
  const of = (sym: string) => b.get(tripKeyOf(groups.find((g) => g[0].symbol === sym)!))!;

  assert.deepEqual(of('AAA').entryEt, { date: '2026-10-14', minutes: 9 * 60 + 35 });
  assert.equal(of('AAA').afterLoss, false);
  assert.equal(of('AAA').reentryAfterLoss, true);
  assert.equal(of('AAA').reentryPnl, 200, 'only the lot opened after the stop-out, not the −500 before it');
  assert.equal(of('AAA').entryOfDay, 1);
  assert.equal(of('AAA').closesBefore, 0);
  assert.equal(of('AAA').initialCost, 1000, 'first fill only');

  assert.equal(of('BBB').afterLoss, true);
  assert.equal(of('BBB').reentryAfterLoss, false);
  assert.equal(of('BBB').reentryPnl, 0);
  assert.equal(of('BBB').entryOfDay, 3, 'AAA 9:35 and AAA 10:10 came first');
  assert.equal(of('BBB').dayPnlAtEntry, -500);
  assert.equal(of('BBB').closesBefore, 1);

  assert.equal(of('CCC').afterLoss, false);
  assert.equal(of('CCC').dayPnlAtEntry, -300);
  assert.equal(of('CCC').closesBefore, 2);
  assert.equal(of('CCC').initialCost, 3000);

  assert.equal(of('EEE').afterLoss, false, 'a closing fill is judged on its net P&L');
  assert.equal(of('AAA').firstSide, 'long');
  assert.equal(of('FLP').firstSide, 'short');
  assert.equal(buildRoundTrips(lots).find((t) => t.symbol === 'FLP')!.side, 'mixed');
  assert.equal(of('OLD').entryEt, null);
  assert.equal(of('OLD').afterLoss, null);

  // Same keys as the round trips the table shows.
  assert.deepEqual(new Set(buildRoundTrips(lots).map((t) => t.key)), new Set(b.keys()));
});

/** Weekday dates from 2025-09-01. */
function dates(n: number): string[] {
  const out: string[] = [];
  const d = new Date('2025-09-01T12:00:00Z');
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

test('chart at entry: prior session only, direction-aware, gap gated on the open', () => {
  const ds = dates(261);
  const bars: DailyBar[] = ds.map((date, i) => {
    const c = 100 + i * 0.5;
    return { date, open: c, high: c + 1, low: c - 1, close: c, volume: 1 };
  });
  const entryDate = ds[260];
  const prev = bars[259].close;
  bars[260] = { ...bars[260], open: prev * 1.05 }; // entry day gaps up 5%
  const spy = prepSeries(ds.map((date) => ({ date, open: 100, high: 101, low: 99, close: 100, volume: 1 })));
  const s = prepSeries(bars);

  const long = chartAt(s, spy, entryDate, 10 * 60, 'bullish')!;
  assert.equal(long.session, ds[259], 'reads the last bar before the entry date');
  assert.equal(long.trend, 'up');
  assert.equal(long.withTrend, 'with');
  assert.ok(long.extensionAtr! > 0.5 && long.extensionAtr! < 2, `steady climb sits a little above the 10 EMA (${long.extensionAtr})`);
  assert.ok(Math.abs(long.gapPct! - 5) < 1e-9);
  assert.ok(long.rsVsSpy! > 0);
  assert.equal(long.nearExtreme, true);
  assert.equal(long.pattern, 'breakout');

  const short = chartAt(s, spy, entryDate, 10 * 60, 'bearish')!;
  assert.equal(short.withTrend, 'against');
  assert.ok(Math.abs(short.extensionAtr! + long.extensionAtr!) < 1e-9);
  assert.ok(Math.abs(short.gapPct! + 5) < 1e-9);
  assert.equal(short.pattern, 'counter-trend');

  assert.equal(chartAt(s, spy, entryDate, 9 * 60, 'bullish')!.gapPct, null, 'a pre-market entry did not see the open');
  assert.equal(chartAt(s, spy, ds[30], 10 * 60, 'bullish'), null, 'fewer than 50 bars before entry');
  assert.equal(chartAt(s, spy, entryDate, 10 * 60, null)!.pattern, null);
});

test('pattern: first match wins', () => {
  assert.equal(classifyPattern({ withTrend: 'against', extensionAtr: 3, nearExtreme: true }), 'counter-trend');
  assert.equal(classifyPattern({ withTrend: 'with', extensionAtr: 3, nearExtreme: true }), 'breakout');
  assert.equal(classifyPattern({ withTrend: 'mixed', extensionAtr: 2.5, nearExtreme: false }), 'extended');
  assert.equal(classifyPattern({ withTrend: 'with', extensionAtr: -0.8, nearExtreme: false }), 'pullback');
  assert.equal(classifyPattern({ withTrend: 'with', extensionAtr: 1.5, nearExtreme: false }), 'trend');
  assert.equal(classifyPattern({ withTrend: 'mixed', extensionAtr: 0, nearExtreme: false }), 'choppy');
  assert.equal(classifyPattern({ withTrend: null, extensionAtr: null, nearExtreme: null }), null);
});

const baseCtx: TripContext = {
  entryEt: { date: '2026-10-14', minutes: 9 * 60 + 45 }, session: 'open', weekday: 'Wed', afterLoss: false, reentryAfterLoss: false, reentryPnl: 0,
  entryOfDay: 1, dayPnlAtEntry: 0, closesBefore: 0, sizeVsUsual: 1, bias: 'bullish', chart: null, market: null,
  idea: null, ideaCovered: true, screens: [], flow: null, flowCovered: false,
};
let n = 0;
const trip = (pnl: number, daysHeld: number, ctx: Partial<TripContext> = {}): CtxTrip => ({
  key: `A|S${n++}|2026-10-14`, accountId: 'A', accountTag: 'TS-R', broker: 'tradestation', symbol: `S${n}`, underlying: `S${n}`, description: null,
  assetType: 'equity', openDate: '2026-10-14', closeDate: '2026-10-14', daysHeld, lots: 1, quantity: 1, proceeds: 0, costBasis: 1, pnl, pnlPct: 0,
  rMultiple: null, journal: null, suggestedSetup: null, suggestedFrom: null, ideaHit: null, flow: null, side: 'long', entryTime: null, exitTime: null,
  context: { ...baseCtx, ...ctx },
});
const coverage = { ideasFrom: null, screensFrom: null, flowFrom: null };

test('edge: buckets, filters, overlapping screens, and leaks that skip no-data, whole-slice and outcome buckets', () => {
  const trips = [
    trip(-1000, 0, { reentryAfterLoss: true, reentryPnl: -300, screens: ['new_highs', 'emerging_rs'] }),
    trip(-500, 0, { reentryAfterLoss: true, reentryPnl: 100, screens: ['new_highs'] }),
    trip(200, 0, { screens: null }),
    trip(3000, 7, { session: 'midday', flowCovered: true }),
    trip(1000, 7, { session: 'midday', flowCovered: true }),
  ];
  const r = edgeFrom(trips, { year: 2026, dim: 'reentry', coverage, minN: 2 });
  assert.equal(r.slice.n, 5);
  assert.deepEqual(r.buckets.map((b) => [b.value, b.n, b.pnl]), [
    ['re-entered after its own loss', 2, -1500],
    ['no re-entry after a loss', 3, 4200],
  ]);

  const screens = edgeFrom(trips, { year: 2026, dim: 'screens', coverage, minN: 2 });
  assert.deepEqual(screens.buckets.map((b) => [b.value, b.n]), [['in no screen', 2], ['new_highs', 2], ['emerging_rs', 1], [NA.screens, 1]]);
  assert.equal(screens.buckets.at(-1)!.na, true);

  assert.deepEqual(r.reentries, { trips: 2, pnl: -200, wins: 1 }, 'what the re-entries themselves made');
  assert.ok(!r.leaks.concat(r.edges).some((c) => c.dim === 'reentry' || c.dim === 'hold'), 'outcomes are not ranked');
  assert.deepEqual(r.leaks.slice(0, 2).map((c) => [c.value, c.pnl]), [['new_highs', -1500], ['9:30–10:00', -1300]]);
  assert.ok(r.dims.find((d) => d.key === 'hold')!.outcome);
  assert.ok(r.leaks.every((c) => !c.na && c.n >= 2));
  assert.ok(!r.leaks.concat(r.edges).some((c) => c.dim === 'asset'), 'every trip is equity: that bucket is the whole slice');
  assert.ok(!r.edges.some((c) => c.value === NA.flow));

  const intraday = edgeFrom(trips, { year: 2026, dim: 'session', filters: [{ dim: 'hold', value: '< 1 day' }], coverage, minN: 1 });
  assert.equal(intraday.slice.n, 3);
  assert.equal(intraday.slice.pnl, -1300);
  assert.ok(!intraday.leaks.some((c) => c.dim === 'hold'), 'a filtered dimension is not re-ranked');
  assert.deepEqual(intraday.trips.map((t) => t.pnl), [-1000, -500, 200], 'largest P&L either way first');

  const unknown = edgeFrom(trips, { year: 2026, dim: 'nope', filters: [{ dim: 'nope', value: 'x' }], coverage });
  assert.equal(unknown.dim, 'session');
  assert.equal(unknown.slice.n, 5, 'unknown filters are dropped');
});
