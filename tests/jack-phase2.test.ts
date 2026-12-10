import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import { compileFormula, matchesSetup } from '../src/jack/formula';
import { computeRow } from '../src/jack/metrics';
import { dojiTags } from '../src/jack/setups';
import { tradeStats } from '../src/jack/position';
import { intradayLevels, sessionVwap } from '../src/jack/chart';

// ── B1: setups ──────────────────────────────────────────────────────────────

test('setups: exact tags and namespaces match; hyphenated keys do not prefix-match', () => {
  assert.ok(matchesSetup('ten-ema-tag', 'ten-ema-tag'));
  assert.ok(!matchesSetup('ten-ema-tag-weekly', 'ten-ema-tag'), 'daily tag must not match the weekly one');
  assert.ok(matchesSetup('doji:trigger', 'doji'), 'namespace');
  assert.ok(matchesSetup('doji:trigger', 'DOJI:TRIGGER'), 'case-insensitive');
  assert.ok(!matchesSetup('coil:trigger', 'doji'));
  assert.ok(matchesSetup('shadow:open', 'shadow'));
});

test('setups: Doji & Coil rows tag each pattern with its strongest state, highest timeframe first', () => {
  const tags = dojiTags({
    doji: [
      { tf: 'WK', state: 'Watch', hi: 10, lo: 9 },
      { tf: '4H', state: 'Trigger', hi: 10.5, lo: 9.8 },
      { tf: 'MO', state: 'Trigger', hi: 11, lo: 9.5 },
    ],
    coil: [{ tf: '2D', state: 'Pullback', hi: 20, lo: 19 }],
  });
  assert.deepEqual(tags.map((t) => t.tag), ['doji:trigger', 'coil:pullback']);
  assert.match(tags[0].detail, /Trigger on MO\/4H — trigger 11\.00, invalid below 9\.50/, 'strongest = MO trigger; levels from it');
  assert.deepEqual(dojiTags({ doji: [], coil: [] }), []);
});

test('setups: formula setup() reads the row\'s tags', () => {
  const bars: DailyBar[] = Array.from({ length: 60 }, (_, i) => ({ date: `2024-01-${String(i + 1).padStart(2, '0')}`, open: 10, high: 11, low: 9, close: 10, volume: 1e6 }));
  const row = computeRow({ symbol: 'X', bars, live: false, meta: null, bench: null, setups: ['ten-ema-tag-weekly', 'shadow:open'] });
  const run = (src: string) => {
    const c = compileFormula(src);
    if (!c.ok) throw new Error(c.error);
    return c.formula.test({ bars, row });
  };
  assert.equal(run('setup("ten-ema-tag-weekly")'), true);
  assert.equal(run('setup("ten-ema-tag")'), false);
  assert.equal(run('setup("shadow") and not setup("doji")'), true);
  const bad = compileFormula('setup(5)');
  assert.equal(bad.ok, false, 'setup() needs a string');
});

// ── B2: trade history ───────────────────────────────────────────────────────

test('position: stats, R over journaled trips only, and the current streak', () => {
  const s = tradeStats([
    { pnl: 500, rMultiple: 2, daysHeld: 3, closeDate: '2026-01-10' },
    { pnl: -200, rMultiple: -1, daysHeld: 1, closeDate: '2026-02-10' },
    { pnl: -100, rMultiple: null, daysHeld: 0, closeDate: '2026-03-10' },
    { pnl: -50, rMultiple: null, daysHeld: 0, closeDate: '2026-04-10' },
  ]);
  assert.equal(s.trips, 4);
  assert.equal(s.winRate, 0.25);
  assert.equal(s.totalPnl, 150);
  assert.equal(s.avgPnl, 37.5);
  assert.equal(s.avgR, 0.5, 'mean of the two trips with a journaled risk');
  assert.equal(s.rTrips, 2);
  assert.equal(s.streak, -3, 'three losers in a row, newest first');
  assert.equal(s.best, 500);
  assert.equal(s.worst, -200);
  assert.equal(tradeStats([]).winRate, null);
});

// ── C1: intraday levels ─────────────────────────────────────────────────────

const bar = (date: string, o: number, h: number, l: number, c: number, v = 100): DailyBar => ({ date, open: o, high: h, low: l, close: c, volume: v });

test('chart: VWAP anchors at 09:30, resets each session, and skips pre/post-market', () => {
  const bars = [
    bar('2026-10-12T09:25', 10, 10, 10, 10, 1000), // premarket — excluded
    bar('2026-10-12T09:30', 10, 12, 8, 10, 100),    // tp 10
    bar('2026-10-12T09:35', 10, 22, 18, 20, 100),   // tp 20 → vwap 15
    bar('2026-10-12T16:05', 30, 30, 30, 30, 1000),  // post — excluded
    bar('2026-10-13T09:30', 50, 52, 48, 50, 100),   // new session resets
  ];
  const v = sessionVwap(bars);
  assert.ok(Number.isNaN(v[0]));
  assert.equal(v[1], 10);
  assert.equal(v[2], 15);
  assert.ok(Number.isNaN(v[3]));
  assert.equal(v[4], 50);
});

test('chart: premarket, opening range and prior day for the newest session', () => {
  const bars = [
    bar('2026-10-12T15:55', 9, 9, 9, 9),
    bar('2026-10-13T04:00', 10, 10.5, 9.9, 10.2),
    bar('2026-10-13T08:00', 10.2, 11, 10, 10.8),
    bar('2026-10-13T09:30', 10.8, 11.4, 10.6, 11),
    bar('2026-10-13T09:40', 11, 11.6, 10.9, 11.5),
    bar('2026-10-13T09:45', 11.5, 13, 11.4, 12.9), // after the 15-min OR
  ];
  const daily = [bar('2026-10-09', 1, 2, 1, 1), bar('2026-10-12', 9, 9.6, 8.7, 9)];
  const lv = intradayLevels(bars, daily, { intervalMin: 5, extended: true, prevSession: () => '2026-10-12' })!;
  assert.equal(lv.session, '2026-10-13');
  assert.deepEqual([lv.pmHigh, lv.pmLow], [11, 9.9]);
  assert.deepEqual([lv.orHigh, lv.orLow], [11.6, 10.6]);
  assert.deepEqual([lv.prevHigh, lv.prevLow, lv.prevClose], [9.6, 8.7, 9]);
});

test('chart: coarse bars get no opening range, RTH-only charts no premarket, stale daily no prior day', () => {
  const bars = [bar('2026-10-13T09:30', 10, 12, 9, 11)];
  const hourly = intradayLevels(bars, [bar('2026-10-12', 1, 2, 1, 1)], { intervalMin: 60, extended: false, prevSession: () => '2026-10-12' })!;
  assert.equal(hourly.orHigh, null, 'a 60m bar spans past the 15-min range');
  assert.equal(hourly.pmHigh, null);
  assert.equal(hourly.prevHigh, 2);
  // Daily cache stops at 10-09 but the prior session is 10-12: refuse rather than mislead.
  const stale = intradayLevels(bars, [bar('2026-10-09', 1, 2, 1, 1)], { intervalMin: 5, extended: true, prevSession: () => '2026-10-12' })!;
  assert.equal(stale.prevClose, null);
  assert.equal(intradayLevels([], [], { intervalMin: 5, extended: true, prevSession: () => '' }), null);
});
