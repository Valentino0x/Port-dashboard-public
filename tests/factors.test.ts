import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import { basketReturns, factorStat, latestZ, R20_WINDOW, trailingReturns, Z_WINDOW } from '../src/factors/math';
import { headlineRegime, qualityFor, RegimeDef, scoreRegimes, softmax } from '../src/factors/score';
import { loadFactorConfig, parseFactors, parseRegimes } from '../src/factors/config';

/** Weekday dates from 2024-01-02, n of them. */
function dates(n: number): string[] {
  const out: string[] = [];
  const d = new Date('2024-01-02T12:00:00Z');
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function barsFrom(closes: number[], ds = dates(closes.length)): DailyBar[] {
  return closes.map((c, i) => ({ date: ds[i], open: c, high: c, low: c, close: c, volume: 1 }));
}

/** Closes from daily returns, starting at 100. */
function walk(rets: number[]): number[] {
  const out = [100];
  for (const r of rets) out.push(out[out.length - 1] * (1 + r));
  return out;
}

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('basket returns: equal weight across members, rebalanced daily', () => {
  const bars = { A: barsFrom([100, 110, 99]), B: barsFrom([50, 50, 55]) };
  const single = basketReturns(['A'], bars);
  assert.deepEqual(single.dates, dates(3).slice(1));
  close(single.returns[0], 0.1);
  close(single.returns[1], -0.1);

  const pair = basketReturns(['A', 'B'], bars);
  close(pair.returns[0], (0.1 + 0) / 2);
  close(pair.returns[1], (-0.1 + 0.1) / 2);
});

test('basket returns: a member joins from its first bar, sits out gaps, and is ignored with no bars', () => {
  const ds = dates(5);
  const bars = {
    OLD: barsFrom([100, 101, 102, 103, 104], ds),
    IPO: barsFrom([10, 12, 15], ds.slice(2)), // lists on ds[2]
    GAP: barsFrom([50, 55, 60, 66], [ds[0], ds[1], ds[3], ds[4]]), // no bar on ds[2]
  };
  const r = basketReturns(['OLD', 'IPO', 'GAP', 'NOBARS'], bars);
  assert.deepEqual(r.dates, ds.slice(1));
  close(r.returns[0], (101 / 100 - 1 + 0.1) / 2); // OLD + GAP
  close(r.returns[1], 102 / 101 - 1); // IPO has no prior close; GAP has no bar
  close(r.returns[2], (103 / 102 - 1 + 0.2) / 2); // GAP sits out ds[2]→ds[3] too
  close(r.returns[3], (104 / 103 - 1 + 0.25 + 0.1) / 3);
  assert.deepEqual(basketReturns(['NOBARS'], bars), { dates: [], returns: [] });
});

test('trailing returns compound over the window', () => {
  const r = trailingReturns(Array(25).fill(0.01));
  assert.equal(r[R20_WINDOW - 2], null);
  close(r[R20_WINDOW - 1]!, 1.01 ** 20 - 1);
  close(r[24]!, 1.01 ** 20 - 1);
});

test('latest z: sample sd over the trailing window, null until seeded or flat', () => {
  const ramp = Array.from({ length: Z_WINDOW }, (_, i) => i + 1);
  const n = Z_WINDOW;
  const sd = Math.sqrt((n * (n + 1)) / 12); // sample sd of 1..n
  close(latestZ(ramp).z!, (n - (n + 1) / 2) / sd);
  assert.equal(latestZ(ramp).obs, Z_WINDOW);
  // Older values fall out of the window.
  close(latestZ([1e6, ...ramp]).z!, latestZ(ramp).z!);
  assert.deepEqual(latestZ(ramp.slice(1)), { z: null, obs: Z_WINDOW - 1 });
  assert.equal(latestZ([null, ...ramp.slice(1)]).z, null);
  assert.equal(latestZ(Array(Z_WINDOW).fill(0.02)).z, null);
});

test('factor z20: a late rally scores strongly positive; a flat basket has none', () => {
  const n = Z_WINDOW + R20_WINDOW + 40;
  const rets = Array.from({ length: n }, (_, i) => (i >= n - R20_WINDOW ? 0.01 : (i % 2 ? 0.004 : -0.004)));
  const bars = { X: barsFrom(walk(rets)) };
  const stat = factorStat(['X'], bars);
  assert.equal(stat.asOf, dates(n + 1)[n]);
  close(stat.r20!, 1.01 ** 20 - 1);
  assert.equal(stat.obs, Z_WINDOW);
  assert.ok(stat.z20! > 2, `z20 ${stat.z20}`);

  const flat = factorStat(['F'], { F: barsFrom(Array(n + 1).fill(42)) });
  close(flat.r20!, 0);
  assert.equal(flat.z20, null);

  const short = factorStat(['X'], { X: bars.X.slice(-100) });
  assert.equal(short.z20, null);
  assert.ok(short.obs < Z_WINDOW);
});

const regimes: RegimeDef[] = [
  {
    name: 'Up', tagline: 'a',
    indicators: [
      { factor: 'f1', direction: 1, core: true, label: 'f1 up' },
      { factor: 'f2', direction: -1, core: true, label: 'f2 down' },
      { factor: 'f3', direction: 1, core: false, label: 'f3 up' },
    ],
  },
  {
    name: 'Down', tagline: 'b',
    indicators: [
      { factor: 'f1', direction: -1, core: true, label: 'f1 down' },
      { factor: 'f2', direction: 1, core: false, label: 'f2 up' },
    ],
  },
  { name: 'Dark', tagline: 'c', indicators: [{ factor: 'gone', direction: 1, core: true, label: 'no data' }] },
];

test('regime scoring: aligned, counts, strength, softmax probability, quality', () => {
  const z = { f1: 1.5, f2: -0.5, f3: -0.2 };
  const [up, down, dark] = scoreRegimes(regimes, z);

  assert.deepEqual(up.indicators.map((i) => i.aligned), [1.5, 0.5, -0.2]);
  assert.equal(up.available, 3);
  assert.equal(up.confirming, 2);
  assert.equal(up.diverging, 1);
  assert.equal(up.strong, 1);
  close(up.strength!, (1.5 + 0.5 - 0.2) / 3);
  assert.equal(up.quality, 'Med'); // 2 of 3 confirming = 67%

  assert.deepEqual(down.indicators.map((i) => i.aligned), [-1.5, -0.5]);
  assert.equal(down.confirming, 0);
  assert.equal(down.diverging, 2);
  close(down.strength!, -1);
  assert.equal(down.quality, 'Low');

  // A regime with no data sits out of the softmax entirely.
  assert.equal(dark.available, 0);
  assert.equal(dark.strength, null);
  assert.equal(dark.probability, null);
  assert.equal(dark.quality, null);

  const [pUp, pDown] = softmax([up.strength!, down.strength!]);
  close(up.probability!, pUp);
  close(down.probability!, pDown);
  close(up.probability! + down.probability!, 1);
  assert.equal(headlineRegime([up, down, dark])?.name, 'Up');
});

test('regime scoring: a factor with no z20 drops out of the denominator', () => {
  const [up] = scoreRegimes(regimes, { f1: 0.4, f2: null });
  assert.equal(up.available, 1);
  assert.equal(up.indicators[1].aligned, null);
  assert.equal(up.indicators[2].z20, null);
  close(up.strength!, 0.4);
  assert.equal(up.quality, 'High');
});

test('quality thresholds are strict: >80% High, >60% Med', () => {
  assert.equal(qualityFor(5, 6), 'High');
  assert.equal(qualityFor(4, 5), 'Med'); // exactly 80%
  assert.equal(qualityFor(2, 3), 'Med');
  assert.equal(qualityFor(3, 5), 'Low'); // exactly 60%
  assert.equal(qualityFor(0, 0), null);
});

test('softmax is stable for large inputs and ties pick the first regime', () => {
  const p = softmax([1000, 1000, 999]);
  close(p[0], p[1]);
  close(p.reduce((a, b) => a + b, 0), 1);
  const tied = scoreRegimes(regimes.slice(0, 2), { f1: 0, f2: 0, f3: 0 });
  assert.equal(headlineRegime(tied)?.name, 'Up');
});

test('config: unknown factors are reported and dropped; structural errors throw', () => {
  const factors = parseFactors([
    { name: 'a', tickers: ['spy', 'SPY '] },
    { name: 'b', category: 'Risk', tickers: ['IWM'] },
  ]);
  assert.deepEqual(factors[0], { name: 'a', category: 'Other', tickers: ['SPY'] });
  assert.equal(factors[1].category, 'Risk');

  const problems: string[] = [];
  const [r] = parseRegimes(
    [{ name: 'R', indicators: [{ factor: 'a', direction: -1 }, { factor: 'nope', direction: 1, core: true }] }],
    new Set(['a', 'b']),
    problems,
  );
  assert.deepEqual(r.indicators, [{ factor: 'a', direction: -1, core: false, label: 'a' }]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unknown factor "nope"/);

  assert.throws(() => parseFactors([{ name: 'a', tickers: ['X'] }, { name: 'a', tickers: ['Y'] }]), /duplicate name/);
  assert.throws(() => parseFactors([{ name: 'a', tickers: [] }]), /at least one symbol/);
  assert.throws(() => parseFactors([{ tickers: ['X'] }]), /needs a "name"/);
  assert.throws(() => parseRegimes([{ name: 'R', indicators: [{ factor: 'a', direction: 2 }] }], new Set(['a']), []), /direction/);
});

test('config: the shipped factors.json and regimes.json load cleanly', () => {
  const { factors, regimes: defs, problems } = loadFactorConfig();
  assert.ok(factors.length > 0);
  assert.ok(defs.length > 0);
  assert.deepEqual(problems, []);
  for (const d of defs) assert.ok(d.indicators.some((i) => i.core), `${d.name} has no core indicators`);
});
