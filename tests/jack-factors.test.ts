import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beta, compound, cumulative, formationIndices, meanReturn, momentum12_1, periodKey, pickLegs, realizedVol, scheduleReturns,
} from '../src/jack/factors';

const near = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} ≈ ${b}`);

test('factors: rebalance periods are calendar months and ISO weeks (Monday)', () => {
  assert.equal(periodKey('2026-10-15', 'month'), '2026-10');
  assert.equal(periodKey('2026-10-15', 'week'), '2026-10-12'); // Thursday → Monday
  assert.equal(periodKey('2026-10-12', 'week'), '2026-10-12');
  assert.equal(periodKey('2026-10-18', 'week'), '2026-10-12'); // Sunday stays in its week
  const dates = ['2026-09-28', '2026-09-29', '2026-09-30', '2026-10-01', '2026-10-02', '2026-10-05'];
  assert.deepEqual(formationIndices(dates, 'month', 1), [1, 3], 'the starting session, then the first session of October');
  assert.deepEqual(formationIndices(dates, 'week', 1), [1, 5], 'the starting session, then Monday 10-05');
});

test('factors: legs are the bottom and top 10% of scored names, never the unscored', () => {
  const scores = Array.from({ length: 100 }, (_, i) => i as number | null);
  scores[0] = null; scores[99] = null;
  const { low, high } = pickLegs(scores, 0.1, 5);
  assert.equal(low.length, 10);
  assert.deepEqual([...low].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([...high].sort((a, b) => a - b), [89, 90, 91, 92, 93, 94, 95, 96, 97, 98]);
  assert.deepEqual(pickLegs([1, 2, 3], 0.1, 5), { low: [], high: [] }, 'too few names: no legs');
});

test('factors: a leg never earns the session whose close picked it', () => {
  // Stock 0 jumps 50% on session 2; stock 1 is flat. A momentum-style rule
  // at session 2 picks the jumper, but its +50% happened at that close.
  const close = [
    [10, 10, 15, 15, 15],
    [10, 10, 10, 10, 10],
  ];
  const formAt = (r: number) => (close[0][r] > close[1][r] ? { long: [0], short: [1] } : { long: [1], short: [0] });
  const { long } = scheduleReturns(close, [1, 2], formAt, 2, 5);
  assert.deepEqual(long, [0, 0, 0], 'session 2 is earned by the legs formed at 1 (stock 1, flat)');
  const early = scheduleReturns(close, [1], (r) => (r === 1 ? { long: [0], short: [1] } : { long: [], short: [] }), 2, 3);
  near(early.long[0], 0.5, 1e-12);
});

test('factors: returns skip names without both closes; compounding and cumulative %', () => {
  near(meanReturn([[10, 11], [NaN, 5], [20, 18]], [0, 1, 2], 1), (0.1 - 0.1) / 2);
  near(compound([0.1, 0.1], 2), 0.21);
  assert.equal(compound([0.1], 2), null);
  assert.deepEqual(cumulative([0.1, 0.1, -0.5]), [10, 21, -39.5]);
});

test('factors: 12-1 momentum, realized vol and beta', () => {
  const c = Array.from({ length: 260 }, (_, i) => 100 + i);
  near(momentum12_1(c, 259), c[238] / c[7] - 1);
  assert.equal(momentum12_1(c, 200), null, 'needs a year of history');
  const flat = Array.from({ length: 70 }, () => 50);
  near(realizedVol(flat, 69), 0);
  // A stock that moves exactly twice the benchmark each day has beta 2.
  const bench = [100], stock = [100];
  for (let i = 1; i < 300; i++) {
    const r = (i % 7) / 1000 - 0.003;
    bench.push(bench[i - 1] * (1 + r));
    stock.push(stock[i - 1] * (1 + 2 * r));
  }
  near(beta(stock, bench, 299), 2, 1e-9);
});
