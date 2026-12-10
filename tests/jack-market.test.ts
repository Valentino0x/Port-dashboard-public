import { test } from 'node:test';
import assert from 'node:assert/strict';
import { breadthFromRows, breadthHistory, toMonitorQuote } from '../src/jack/market';
import { TSQuote } from '../src/brokers/tradestation/quotes';
import { DailyBar } from '../src/ideas/types';
import { ScreenerRow } from '../src/jack/types';

const q = (over: Partial<TSQuote>): TSQuote => ({
  Symbol: 'X', Last: 0, Bid: 0, Ask: 0, Open: 0, High: 0, Low: 0, Close: 0, PreviousClose: 0, Volume: 0, NetChange: 0, NetChangePct: 0, ...over,
});

test('market: the 10-year yield comes back in percent with a basis-point change', () => {
  const m = toMonitorQuote({ symbol: '$TNX.X', label: '10Y', kind: 'yield' }, q({ Last: 52.27, PreviousClose: 52.4 }), 'rth');
  assert.equal(m.last, 5.227);
  assert.equal(m.changeBp, -1.3);
});

test('market: equities use the official close after the bell, futures keep trading', () => {
  const quote = q({ Last: 101, Close: 100, PreviousClose: 98 });
  const etf = toMonitorQuote({ symbol: 'SPY', label: 'S&P', kind: 'equity' }, quote, 'post');
  assert.equal(etf.last, 100, 'after-hours prints are not the session close');
  const fut = toMonitorQuote({ symbol: '@ES', label: 'ES', kind: 'future' }, quote, 'closed');
  assert.equal(fut.last, 101, 'the overnight futures move is the point');
  const rth = toMonitorQuote({ symbol: 'SPY', label: 'S&P', kind: 'equity' }, quote, 'rth');
  assert.equal(rth.last, 101);
  assert.ok(Math.abs(rth.changePct! - (3 / 98) * 100) < 1e-9);
});

test('market: a missing or zero quote yields nulls, not zeros', () => {
  const m = toMonitorQuote({ symbol: '@CL', label: 'Crude', kind: 'future' }, undefined, 'rth');
  assert.equal(m.last, null);
  assert.equal(m.changePct, null);
  const z = toMonitorQuote({ symbol: 'X', label: 'X', kind: 'equity' }, q({ Last: 0 }), 'rth');
  assert.equal(z.last, null);
});

const row = (symbol: string, over: Partial<ScreenerRow>): ScreenerRow => ({
  symbol, name: null, sector: null, industry: null, kind: 'stock', mcap: null, barDate: null, live: false, bars: 300,
  last: 10, chg1d: 0, chg1w: null, chg1m: null, chg3m: null, chg6m: null, ytd: null, rsi14: null, atrPct: null, adrPct: null,
  rvol: null, avgVol: null, dollarVol: null, distSma20: null, distSma50: null, distSma200: null, distHigh52: null, distLow52: null,
  rs1m: null, rs3m: null, rs6m: null, rsRank: null, rsRank1m: null, rsRank3m: null, atRegime: null, atLine: null,
  heat: 0, ai: null, screens: [], lists: [], ...over,
});

test('market: breadth counts stocks only, and shares are over names with data', () => {
  const b = breadthFromRows([
    row('A', { chg1d: 2, distSma50: 5, distSma200: 10, atRegime: 1, distHigh52: -0.5 }),
    row('B', { chg1d: -1, distSma50: -3, distSma200: 4, atRegime: -1, distLow52: 0.4 }),
    row('C', { chg1d: 1, distSma50: 1, distSma200: null }),
    row('SPY', { chg1d: 9, distSma50: 9 }),               // benchmark
    row('XLK', { kind: 'etf', chg1d: -9, distSma50: -9 }), // ETF
  ]);
  assert.equal(b.names, 3);
  assert.equal(b.advancers, 2);
  assert.equal(b.decliners, 1);
  assert.equal(b.above50, 66.7);
  assert.equal(b.above200, 100, 'C has no 200d yet, so it is not counted either way');
  assert.equal(b.atUp, 50);
  assert.equal(b.nearHighs, 1);
  assert.equal(b.nearLows, 1);
  assert.equal(b.medianChg, 1);
});

test('market: breadth history reads each session from completed bars', () => {
  // Sortable synthetic session ids — only ordering and equality matter here.
  const ds = Array.from({ length: 60 }, (_, i) => `d${String(i).padStart(3, '0')}`);
  const bars = (closes: number[]): DailyBar[] => closes.map((c, i) => ({ date: ds[i], open: c, high: c, low: c, close: c, volume: 1 }));
  const rising = bars(Array.from({ length: 60 }, (_, i) => 100 + i));
  const falling = bars(Array.from({ length: 60 }, (_, i) => 200 - i));
  const last = ds[59];
  const [p] = breadthHistory([rising, falling], [last]);
  assert.equal(p.date, last);
  assert.equal(p.above50, 50, 'one above its 50d, one below');
  assert.equal(p.above200, null, 'not enough history for a 200d');
  assert.equal(p.up, 50);
});
