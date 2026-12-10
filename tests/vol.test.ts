import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import { black76, forwardDelta, impliedVol, normCdf } from '../src/vol/black76';
import { chainSkew, ChainQuote, constantMaturity, expirySkew, impliedForward, interpolate } from '../src/vol/skew';
import {
  backwardationEnds, backwardationStarts, DatedValue, firedWithin, forwardStats, percentileRank,
  ratioSeries, skewInversions, vvixRollovers,
} from '../src/vol/signals';
import { settledSkew, toChainQuote } from '../src/vol/monitor';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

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

const series = (values: number[]): DatedValue[] => {
  const ds = dates(values.length);
  return values.map((value, i) => ({ date: ds[i], value }));
};
const barsFrom = (cs: number[], ds = dates(cs.length)): DailyBar[] =>
  cs.map((c, i) => ({ date: ds[i], open: c, high: c, low: c, close: c, volume: 0 }));

// ── Black-76 ──

test('normCdf matches known values', () => {
  close(normCdf(0), 0.5, 1e-7);
  close(normCdf(1.96), 0.9750021, 1e-6);
  close(normCdf(-1), 0.1586553, 1e-6);
});

test('black76: put-call parity holds and implied vol round-trips', () => {
  const F = 20, K = 22, T = 30 / 365, r = 0.04, s = 0.9;
  const c = black76(F, K, T, s, r, true);
  const p = black76(F, K, T, s, r, false);
  close(c - p, Math.exp(-r * T) * (F - K), 1e-9);
  close(impliedVol(c, F, K, T, r, true) as number, s, 1e-5);
  close(impliedVol(p, F, K, T, r, false) as number, s, 1e-5);
});

test('impliedVol rejects prices outside the no-arbitrage band', () => {
  const F = 20, T = 0.1, r = 0.04;
  // Deep ITM call at intrinsic → no time value to solve for.
  assert.equal(impliedVol(Math.exp(-r * T) * 10, F, 10, T, r, true), null);
  assert.equal(impliedVol(0, F, 25, T, r, true), null);
  assert.equal(impliedVol(F, F, 25, T, r, true), null);
});

test('forward delta: ATM call a bit over 0.5, put = call − 1', () => {
  const dc = forwardDelta(20, 20, 0.1, 1, true);
  assert.ok(dc > 0.5 && dc < 0.6);
  close(forwardDelta(20, 20, 0.1, 1, false), dc - 1, 1e-12);
});

// ── Chain → skew ──

const NOW = Date.parse('2026-10-22T15:00:00Z');
const DAY = 86_400_000;

/**
 * A synthetic expiry priced off forward F with a linear smile in log
 * moneyness: σ(K) = atm + slope·ln(K/F). slope > 0 is the usual VIX call
 * skew; slope < 0 puts the premium on puts. Bid/ask straddle the model price.
 */
function synthExpiry(F: number, days: number, atm: number, slope: number, r = 0.04, root = 'VIX'): ChainQuote[] {
  const settleMs = NOW + days * DAY;
  const T = days / 365;
  const out: ChainQuote[] = [];
  for (let k = 10; k <= 60; k += 1) {
    const sigma = Math.max(0.2, atm + slope * Math.log(k / F));
    for (const isCall of [true, false]) {
      const px = black76(F, k, T, sigma, r, isCall);
      out.push({ expiry: new Date(settleMs).toISOString().slice(0, 10), settleMs, root, isCall, strike: k, bid: px * 0.99, ask: px * 1.01 });
    }
  }
  return out;
}

test('impliedForward recovers F from put-call parity', () => {
  const qs = synthExpiry(19.14, 30, 0.9, 0.5);
  const calls = new Map(qs.filter((q) => q.isCall).map((q) => [q.strike, q]));
  const puts = new Map(qs.filter((q) => !q.isCall).map((q) => [q.strike, q]));
  close(impliedForward(calls, puts, 0.04, 30 / 365) as number, 19.14, 1e-3);
});

test('expirySkew: call skew gives a positive RR25, put skew a negative one', () => {
  const up = expirySkew(synthExpiry(20, 30, 0.9, 0.6), 0.04, NOW);
  assert.ok(up);
  close(up.forward, 20, 1e-3);
  close(up.atmIv as number, 0.9, 0.02);
  assert.ok((up.rr25 as number) > 0.1, `rr25 ${up.rr25}`);
  assert.ok((up.call25Iv as number) > (up.put25Iv as number));
  // OTM side only: puts under the forward, calls over it.
  assert.ok(up.smile.every((p) => (p.strike < up.forward ? !p.isCall : p.isCall)));

  const down = expirySkew(synthExpiry(20, 30, 0.9, -0.3), 0.04, NOW);
  assert.ok(down);
  assert.ok((down.rr25 as number) < 0, `rr25 ${down.rr25}`);
});

test('expirySkew skips expiries inside two days and unquoted strikes', () => {
  assert.equal(expirySkew(synthExpiry(20, 1, 0.9, 0.5), 0.04, NOW), null);
  const qs = synthExpiry(20, 30, 0.9, 0.5).map((q) => (q.strike > 40 ? { ...q, bid: 0 } : q));
  const e = expirySkew(qs, 0.04, NOW);
  assert.ok(e);
  assert.ok(e.smile.every((p) => p.strike <= 40));
});

test('chainSkew groups by root + expiry and constantMaturity interpolates to 30 days', () => {
  const chain = [...synthExpiry(19, 20, 1.0, 0.8, 0.04, 'VIXW'), ...synthExpiry(21, 40, 0.8, 0.4)];
  const exps = chainSkew(chain, 0.04, NOW);
  assert.deepEqual(exps.map((e) => [e.root, e.monthly]), [['VIXW', false], ['VIX', true]]);
  const cm = constantMaturity(exps, (e) => e.forward) as number;
  close(cm, (exps[0].forward + exps[1].forward) / 2, 1e-3);
  assert.equal(constantMaturity(exps, (e) => e.forward, 90), null);
});

test('interpolate: linear inside the range, null outside', () => {
  const pts = [{ x: 0, y: 0 }, { x: 10, y: 5 }];
  assert.equal(interpolate(pts, 4), 2);
  assert.equal(interpolate(pts, 11), null);
  assert.equal(interpolate([{ x: 3, y: 7 }], 3), 7);
});

test('toChainQuote reads the root and moves settlement to the morning', () => {
  const q = toChainQuote({
    symbol: 'VIXW  261028C00020000', putCall: 'CALL', strikePrice: 20,
    expirationDate: '2026-10-28T20:00:00.000+00:00', bid: 0.9, ask: 0.92,
  });
  assert.ok(q);
  assert.equal(q.root, 'VIXW');
  assert.equal(q.expiry, '2026-10-28');
  assert.equal(new Date(q.settleMs).toISOString(), '2026-10-28T13:30:00.000Z');
  assert.equal(toChainQuote({ symbol: 'VIX   261118P00018000', putCall: 'PUT', strikePrice: 18, expirationDate: '2026-11-18T21:00:00.000+00:00', bid: 1, ask: 1.1 })?.root, 'VIX');
});

// ── Signals ──

test('ratioSeries divides on shared dates only', () => {
  const ds = dates(3);
  const r = ratioSeries(barsFrom([20, 30, 25], ds), barsFrom([25, 25], [ds[0], ds[2]]));
  assert.deepEqual(r, [{ date: ds[0], value: 0.8 }, { date: ds[2], value: 1 }]);
});

test('percentileRank counts at-or-below', () => {
  assert.equal(percentileRank([1, 2, 3, 4], 3), 0.75);
  assert.equal(percentileRank([], 3), null);
});

test('backwardationEnds needs a run of inverted closes, then a cooldown', () => {
  const s = series([0.9, 1.02, 1.05, 0.97, 1.01, 0.98, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 0.9, 1.1, 1.2, 0.95]);
  // Day 3 ends a 2-day run; day 5 follows a 1-day run; day 16 ends a run 13 sessions later.
  assert.deepEqual(backwardationEnds(s), [s[3].date, s[16].date]);
  assert.deepEqual(backwardationEnds(s, 2, 20), [s[3].date]);
});

test('backwardationStarts needs a calm stretch first', () => {
  const s = series([...Array(10).fill(0.9), 1.05, 0.9, 1.02, ...Array(10).fill(0.9), 1.01]);
  assert.deepEqual(backwardationStarts(s), [s[10].date, s[23].date]);
});

test('vvixRollovers fires once when a spike fades ≥ 10%', () => {
  const values = [...Array(30).fill(90), 130, 125, 110, 108, 100, ...Array(15).fill(95)];
  const s = series(values);
  const opts = { window: 10, spikeQuantile: 0.9, drop: 0.1, year: 20, cooldown: 10 };
  assert.deepEqual(vvixRollovers(s, opts), [s[32].date]);
});

test('skewInversions fires on the flip, not while it stays inverted', () => {
  const ds = dates(6);
  const rows = [0.2, -0.01, -0.05, 0.1, null, -0.02].map((rr25, i) => ({ date: ds[i], rr25 }));
  assert.deepEqual(skewInversions(rows), [ds[1], ds[5]]);
  assert.deepEqual(skewInversions([{ date: ds[0], rr25: -0.1 }]), [ds[0]]);
});

test('forwardStats: returns, worst close and pending events', () => {
  // 100 → +1/day for 30 sessions; the event at day 0 sees +5% at 5d.
  const cs = Array.from({ length: 30 }, (_, i) => 100 + i);
  const ds = dates(30);
  const spx = barsFrom(cs, ds);
  const st = forwardStats(spx, [ds[0], ds[25], '1999-01-01']);
  assert.equal(st.events, 2);
  assert.equal(st.pending, 1);
  const h5 = st.horizons.find((h) => h.days === 5);
  assert.equal(h5?.n, 1);
  close(h5?.mean as number, 0.05);
  assert.equal(h5?.positive, 1);
  close(st.meanWorst as number, 0.01);
  assert.equal(st.lowerLow, 0);

  const dip = barsFrom([100, 96, ...Array(25).fill(101)], ds.slice(0, 27));
  assert.equal(forwardStats(dip, [ds[0]]).lowerLow, 1);
});

test('settledSkew: in session the live reading stands, outside it the last recorded one does', () => {
  const live = { rr25: 1.6, atmIv: 0.74, put25Iv: 0.64, call25Iv: 2.24, rate: 0.04, expiries: [] };
  const last = { rr25_30d: 0.53, atm_iv_30d: 0.75, put25_iv_30d: 0.61, call25_iv_30d: 1.14 };
  assert.deepEqual(settledSkew(live, last, true), live);
  const after = settledSkew(live, last, false)!;
  assert.equal(after.rr25, 0.53);
  assert.equal(after.atmIv, 0.75);
  assert.equal(after.put25Iv, 0.61);
  assert.equal(after.call25Iv, 1.14);
  assert.equal(after.rate, 0.04, 'the rest of the chain stays');
  assert.deepEqual(settledSkew(live, null, false), live, 'nothing recorded yet: the quotes are all there is');
  assert.equal(settledSkew(null, last, false), null);
});

test('firedWithin looks back over the series, not the calendar', () => {
  const s = series([1, 2, 3, 4, 5, 6]);
  assert.equal(firedWithin([s[0].date, s[3].date], s, 3), s[3].date);
  assert.equal(firedWithin([s[0].date], s, 3), null);
});
