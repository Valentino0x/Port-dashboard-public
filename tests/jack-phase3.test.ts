import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diffMatches } from '../src/jack/alert-rules';
import { rankMovers, toMover } from '../src/jack/movers';
import { summarize, toFill, unitMultiplier } from '../src/jack/review';
import { placeFills } from '../src/jack/chart';
import { buildRoundTrips } from '../src/db/round-trips';
import { isoUtc } from '../src/history/trade-sync';
import { LiveQuote, ScreenerRow } from '../src/jack/types';

// ── C3: alert edge semantics ────────────────────────────────────────────────

test('alerts: first pass arms silently, then only NEW matches fire', () => {
  const first = diffMatches(undefined, 'v1', ['AAPL', 'NVDA']);
  assert.deepEqual(first, { arming: true, fresh: [] }, 'existing matches never flood on enable');
  const prev = { version: 'v1', matches: new Set(['AAPL', 'NVDA']) };
  assert.deepEqual(diffMatches(prev, 'v1', ['AAPL', 'NVDA', 'TSLA']).fresh, ['TSLA']);
  assert.deepEqual(diffMatches(prev, 'v1', ['AAPL']).fresh, [], 'dropping out is not an alert');
  assert.equal(diffMatches(prev, 'v2', ['TSLA']).arming, true, 'an edited rule re-arms');
});

// ── C2: movers ──────────────────────────────────────────────────────────────

const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

const row = (symbol: string, over: Partial<ScreenerRow> = {}): ScreenerRow => ({
  symbol, name: null, sector: null, industry: null, kind: 'stock', mcap: null, barDate: null, live: true, bars: 300,
  last: null, chg1d: null, chg1w: null, chg1m: null, chg3m: null, chg6m: null, ytd: null, rsi14: null, atrPct: null, adrPct: null,
  rvol: 2.5, avgVol: null, dollarVol: 50e6, distSma20: null, distSma50: null, distSma200: null, distHigh52: null, distLow52: null,
  rs1m: null, rs3m: null, rs6m: null, rsRank: null, rsRank1m: null, rsRank3m: null, atRegime: null, atLine: null,
  heat: 0, ai: null, screens: [], lists: [], setups: [], ...over,
});
const quote = (over: Partial<LiveQuote>): LiveQuote => ({
  symbol: 'X', last: 0, open: 0, high: 0, low: 0, prevClose: 0, volume: 1000, tradeDate: '2026-10-13', tradeTime: null, fetchedAt: 0, ...over,
});

test('movers: regular session — gap from the open, fade from open, range position, HOD', () => {
  const m = toMover(row('UP'), quote({ last: 110, open: 105, high: 110, low: 104, prevClose: 100 }), 'rth', false)!;
  near(m.chgPct, 10);
  near(m.gapPct, 5);
  assert.ok(Math.abs(m.fromOpenPct! - (110 / 105 - 1) * 100) < 1e-9);
  assert.equal(m.rangePos, 1);
  assert.equal(m.atHigh, true);
  assert.equal(m.atLow, false);
});

test('movers: pre-market — the premarket move is the gap; no range, HOD or RVOL yet', () => {
  const m = toMover(row('PM'), quote({ last: 106, open: 0, high: 0, low: 0, prevClose: 100 }), 'pre', true)!;
  near(m.gapPct, 6);
  assert.equal(m.rangePos, null);
  assert.equal(m.atHigh, false);
  assert.equal(m.rvol, null);
  assert.equal(m.held, true);
  const lists = rankMovers([m], 'pre');
  assert.deepEqual(lists.gaps.map((x) => x.symbol), ['PM']);
  assert.deepEqual(lists.rvol, [], 'no RVOL list before the open');
});

test('movers: lists rank and split by direction', () => {
  const mk = (s: string, chg: number) => toMover(row(s), quote({ last: 100 + chg, open: 100, high: Math.max(100, 100 + chg), low: Math.min(100, 100 + chg), prevClose: 100 }), 'rth', false)!;
  const lists = rankMovers([mk('A', 3), mk('B', 8), mk('C', -5), mk('D', 0.5)], 'rth');
  assert.deepEqual(lists.gainers.map((m) => m.symbol), ['B', 'A', 'D']);
  assert.deepEqual(lists.losers.map((m) => m.symbol), ['C']);
  assert.deepEqual(lists.highs.map((m) => m.symbol), ['B', 'A', 'D']);
  assert.deepEqual(lists.lows.map((m) => m.symbol), ['C']);
  assert.equal(toMover(row('Z'), quote({ last: 0, prevClose: 100 }), 'rth', false), null, 'no price, no mover');
});

// ── D2: review + fills ──────────────────────────────────────────────────────

test('review: per-unit prices from matched lots — shares, option contracts, futures', () => {
  assert.equal(unitMultiplier('AAPL', 'equity'), 1);
  assert.equal(unitMultiplier('AAPL 261218C200', 'option'), 100);
  assert.equal(unitMultiplier('/NQU26', 'future'), 20);
  const short = toFill({ symbol: 'AAPL', asset_type: 'equity', quantity: 500, cost_basis: 154013.35, proceeds: 153334.9, realized_pnl: 678.45, open_time: 'a', close_time: 'b', side: 'short' });
  assert.ok(Math.abs(short.entry! - 308.0267) < 1e-9);
  assert.ok(Math.abs(short.exit! - 306.6698) < 1e-9);
  assert.equal(short.side, 'short');
  const opt = toFill({ symbol: 'X 261218C50', asset_type: 'option', quantity: 3, cost_basis: 3300, proceeds: 5214, realized_pnl: 1914, open_time: null, close_time: null, side: 'long' });
  assert.equal(opt.entry, 11, '$3,300 for 3 contracts = $11.00 per share');
  const nq = toFill({ symbol: '/NQU26', asset_type: 'future', quantity: 1, cost_basis: 597215, proceeds: 596000, realized_pnl: 1207.72, open_time: null, close_time: null, side: 'short' });
  assert.equal(nq.entry, 29860.75);
});

test('review: day summary splits daytrades from swings and counts untagged', () => {
  const s = summarize([
    { pnl: 678, daytrade: true, journal: null },
    { pnl: -200, daytrade: true, journal: { setup: 'ORB' } as never },
    { pnl: 1914, daytrade: false, journal: null },
  ]);
  assert.equal(s.trips, 3);
  assert.equal(s.net, 2392);
  assert.deepEqual(s.daytrades, { count: 2, net: 478 });
  assert.deepEqual(s.swings, { count: 1, net: 1914 });
  assert.equal(s.untagged, 2);
  assert.equal(s.largestLoss, -200);
});

test('chart: fills land on the bar that contains them, and after-hours fills on an RTH chart are dropped', () => {
  // 13:43:25Z = 09:43 ET (EDT) → inside the 09:40 5-minute bar.
  const times = ['2026-10-13T09:30', '2026-10-13T09:35', '2026-10-13T09:40', '2026-10-13T15:55'];
  const fills = [
    { time: '2026-10-13T13:43:25.000Z', tag: 'a' },
    { time: '2026-10-13T21:15:00.000Z', tag: 'afterhours' }, // 17:15 ET
    { time: '2026-10-12T14:00:00.000Z', tag: 'yesterday' },
  ];
  const placed = placeFills(times, fills, 5);
  assert.deepEqual(placed.map((p) => [p.tag, p.barTime]), [['a', '2026-10-13T09:40']]);
  const daily = placeFills(['2026-10-12', '2026-10-13'], fills, null);
  assert.deepEqual(daily.map((p) => [p.tag, p.barTime]), [['a', '2026-10-13'], ['afterhours', '2026-10-13'], ['yesterday', '2026-10-12']]);
});

test('round trips: side and entry/exit times come from the lots', () => {
  const lot = (over: Record<string, unknown>) => ({
    trade_id: Math.random().toString(), account_id: 'A', account_tag: 'TS-M', broker: 'tradestation', symbol: 'SPCX', description: null,
    asset_type: 'equity', quantity: 1000, open_date: '2026-10-10', close_date: '2026-10-10', proceeds: 100, cost_basis: 90, realized_pnl: -10,
    ...over,
  });
  const [t] = buildRoundTrips([
    lot({ open_time: '2026-10-10T13:40:07.000Z', close_time: '2026-10-10T13:40:42.000Z', side: 'short' }),
    lot({ open_time: '2026-10-10T16:10:24.000Z', close_time: '2026-10-10T16:40:23.000Z', side: 'short' }),
  ] as never);
  assert.equal(t.side, 'short');
  assert.equal(t.entryTime, '2026-10-10T13:40:07.000Z');
  assert.equal(t.exitTime, '2026-10-10T16:40:23.000Z');
  const [legacy] = buildRoundTrips([lot({})] as never);
  assert.equal(legacy.side, null, 'lots synced before direction was recorded');
});

test('sync: fill timestamps normalize to UTC ISO across broker formats', () => {
  assert.equal(isoUtc('2026-10-13T13:43:25Z'), '2026-10-13T13:43:25.000Z');
  assert.equal(isoUtc('2026-08-10T19:44:11+0000'), '2026-08-10T19:44:11.000Z');
  assert.equal(isoUtc('2026-08-10T15:44:11-0400'), '2026-08-10T19:44:11.000Z');
  assert.equal(isoUtc('2026-08-10'), null, 'a bare date has no time of day');
  assert.equal(isoUtc(null), null);
});
