import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import (none of these modules opens one,
// but the rule holds); every src/ module is loaded with await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-v2-det-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let T: typeof import('../src/strategies/ten-ema');
let IND: typeof import('../src/ideas/indicators');
let OLD: typeof import('../src/ideas/setups/ten-ema');
let STRETCH: typeof import('../src/stretch/math');

before(async () => {
  T = await import('../src/strategies/ten-ema');
  IND = await import('../src/ideas/indicators');
  OLD = await import('../src/ideas/setups/ten-ema');
  STRETCH = await import('../src/stretch/math');
});

type Bar = import('../src/strategies/ten-ema').TenEmaBar;
const A = 2 / 11;
const TICK = 0.01;

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A bar builder that tracks the XAverage exactly as src/ideas/indicators.ts
 * computes it (E = E + a·(C − E), seeded with the first close), so a test can
 * place a bar's low against the EMA it will have.
 */
class Path {
  bars: Bar[] = [];
  ema: number[] = [];
  get n() { return this.bars.length; }
  get e() { return this.ema[this.ema.length - 1]; }
  get c() { return this.bars[this.bars.length - 1].close; }
  /** The EMA a bar closing at c would have. */
  next(c: number): number { return this.ema.length ? this.e + A * (c - this.e) : c; }
  push(b: { open: number; high: number; low: number; close: number; volume?: number }): number {
    this.ema.push(this.next(b.close));
    this.bars.push({ time: `b${this.bars.length}`, volume: 1000, ...b });
    return this.bars.length - 1;
  }
  /** Bars at a flat price whose range straddles it: each touches the EMA. */
  flat(k: number, px = 100): this {
    for (let i = 0; i < k; i++) this.push({ open: px, high: px * 1.01, low: px * 0.99, close: px });
    return this;
  }
  /** An away bar on `side`: closes `pct` beyond the last close, its whole range clear of its own EMA. */
  away(side: 'long' | 'short', pct = 0.01): number {
    const c = side === 'long' ? this.c * (1 + pct) : this.c * (1 - pct);
    const e = this.next(c);
    if (side === 'long') {
      const low = Math.max(e * 1.0005, Math.min(c, this.c) * 0.999);
      return this.push({ open: Math.max(this.c, low), high: Math.max(this.c, c) * 1.002, low, close: c });
    }
    const high = Math.min(e * 0.9995, Math.max(c, this.c) * 1.001);
    return this.push({ open: Math.min(this.c, high), high, low: Math.min(this.c, c) * 0.998, close: c });
  }
  aways(side: 'long' | 'short', k: number, pct = 0.01): this {
    for (let i = 0; i < k; i++) this.away(side, pct);
    return this;
  }
  /** A bar whose low (long) / high (short) is `low`, closing at `close`, opening at the last close. */
  touch(low: number, close: number, opts: { side?: 'long' | 'short'; open?: number } = {}): number {
    const side = opts.side ?? 'long';
    const open = opts.open ?? this.c;
    if (side === 'long') return this.push({ open, high: Math.max(open, close) * 1.002, low, close });
    return this.push({ open, high: low, low: Math.min(open, close) * 0.998, close });
  }
}

const detect = (bars: Bar[], over: Partial<import('../src/strategies/ten-ema').DetectOptions> = {}) => T.detect(bars, { tick: TICK, ...over });
/** A long's limit on the grid (rounded down), a short's (rounded up). */
const down = (x: number) => T.roundToTick(x, TICK, 'long');
const up = (x: number) => T.roundToTick(x, TICK, 'short');
const tagsOf = (r: ReturnType<typeof detect>) => r.events.filter((e) => e.kind !== 'armed');

// ── EMA and ATR ──

test('ema: reuses src/ideas/indicators xAverage bit for bit (seeded with the first close), and the builder matches it', () => {
  const p = new Path().flat(22).aways('long', 9).aways('short', 4);
  const closes = p.bars.map((b) => b.close);
  const mine = T.emaOf(closes);
  const theirs = IND.xAverage(closes, 10);
  assert.equal(mine.length, closes.length);
  for (let i = 0; i < closes.length; i++) assert.ok(Object.is(mine[i], theirs[i]) && Object.is(mine[i], p.ema[i]), `bar ${i}`);
  assert.equal(mine[0], closes[0], 'seeded with the first close, not an SMA');
  assert.equal(T.alphaOf(), 2 / 11);
});

test('atr: Wilder ATR14 equals src/stretch/math wilderAtr (SMA seed at index 13, TR(0) = high − low)', () => {
  const r = rng(7);
  const bars: Bar[] = [];
  let c = 50;
  for (let i = 0; i < 300; i++) {
    const o = c * (1 + (r() - 0.5) * 0.02);
    c = o * (1 + (r() - 0.5) * 0.04);
    bars.push({ time: i, open: o, high: Math.max(o, c) * (1 + r() * 0.01), low: Math.min(o, c) * (1 - r() * 0.01), close: c, volume: 1 });
  }
  const mine = T.wilderAtr(bars);
  const theirs = STRETCH.wilderAtr(bars.map((b) => ({ date: '', ...b })));
  for (let i = 0; i < bars.length; i++) {
    if (i < 13) assert.ok(Number.isNaN(mine[i]) && Number.isNaN(theirs[i]));
    else assert.ok(Math.abs(mine[i] - theirs[i]) <= 1e-12 * theirs[i], `bar ${i}`);
  }
});

test('property: Cₜ < Eₜ ⇔ Cₜ < Eₜ₋₁ and Cₜ > Eₜ ⇔ Cₜ > Eₜ₋₁ for the XAverage, on 10,000 random series: the close-through line is the exact Eₜ₋₁ (the limit is only its grid rounding)', () => {
  const r = rng(20261125);
  let checks = 0;
  for (let s = 0; s < 10_000; s++) {
    const n = 20 + Math.floor(r() * 60);
    const scale = 10 ** (r() * 5 - 1); // 0.1 … 10,000
    const closes: number[] = [];
    let c = scale * (1 + r());
    for (let i = 0; i < n; i++) {
      const u = r();
      // A mix of moves, repeats of the last close, and closes landing exactly on the previous EMA.
      if (u < 0.05 && closes.length) c = closes[closes.length - 1];
      else c = c * (1 + (r() - 0.5) * (u < 0.5 ? 0.002 : 0.08));
      closes.push(c);
    }
    const e = IND.xAverage(closes, 10);
    for (let i = 1; i < n; i++) {
      // Every few bars, put the close exactly on E(t−1): neither side, both ways.
      const ci = i % 7 === 0 ? e[i - 1] : closes[i];
      if (ci !== closes[i]) {
        closes[i] = ci;
        for (let j = i; j < n; j++) e[j] = e[j - 1] + A * (closes[j] - e[j - 1]);
      }
      assert.equal(closes[i] < e[i], closes[i] < e[i - 1], `series ${s} bar ${i}: below`);
      assert.equal(closes[i] > e[i], closes[i] > e[i - 1], `series ${s} bar ${i}: above`);
      checks++;
    }
  }
  assert.ok(checks > 300_000);
});

// ── Streak ──

test('streak: away bars count up, a touch resets to 0, nothing counts before the warm-up', () => {
  const p = new Path().flat(25);
  const ups = [p.away('long'), p.away('long'), p.away('long'), p.away('long')];
  const t = p.touch(p.next(p.c) * 0.999, p.c); // the low under its own EMA: a touch
  const more = [p.away('long'), p.away('long'), p.away('long')];
  const r = detect(p.bars);
  assert.deepEqual(ups.map((i) => r.streakAfter[i]), [1, 2, 3, 4]);
  assert.equal(r.streakAfter[t], 0);
  assert.equal(r.sideAfter[t], null);
  assert.deepEqual(more.map((i) => r.streakAfter[i]), [1, 2, 3]);
  assert.deepEqual(more.map((i) => r.sideAfter[i]), ['long', 'long', 'long']);
  assert.equal(r.events.length, 0, 'a touch after a 4-bar streak is no tag, and nothing armed');
});

test('streak: a side change (an away bar on the other side) restarts at 1 as a new instance', () => {
  const p = new Path().flat(25).aways('long', 4);
  // A bar gapping wholly under its EMA: away on the short side, no touch.
  const e = p.next(p.c * 0.9);
  const g = p.push({ open: e * 0.98, high: e * 0.99, low: p.c * 0.88, close: p.c * 0.9 });
  const r = detect(p.bars);
  assert.equal(r.streakAfter[g - 1], 4);
  assert.equal(r.sideAfter[g - 1], 'long');
  assert.equal(r.streakAfter[g], 1);
  assert.equal(r.sideAfter[g], 'short');
  assert.equal(r.final.instance, 2);
  assert.equal(r.final.streakStart, g);
});

test('warm-up: away bars from bar 0 count only from index 20, so the first armed limit rests on bar 26', () => {
  const p = new Path();
  p.push({ open: 100, high: 100.2, low: 99.8, close: 100 });
  for (let i = 0; i < 40; i++) p.away('long', 0.004);
  const r = detect(p.bars);
  assert.equal(r.streakAfter[19], 0);
  assert.equal(r.streakAfter[20], 1);
  assert.equal(r.streakAfter[25], 6);
  const armed = r.events.filter((e) => e.kind === 'armed');
  assert.equal(armed.length, 1);
  assert.equal(armed[0].t, 26, 'armed by bar 25 (the 6th usable away bar): the limit rests on bar 26');
  assert.equal(armed[0].streakStart, 20);
  // With warm-up 0 the same series arms after bar 6.
  assert.equal(detect(p.bars, { warmup: 0 }).events.find((e) => e.kind === 'armed')?.t, 7);
});

test('armed: at ≥ 6 bars, not at 5; the event names the first bar the limit rests on and its limit E(t−1)', () => {
  const five = new Path().flat(25).aways('long', 5);
  five.touch(five.e - 0.5, five.e + 0.2);
  const r5 = detect(five.bars);
  assert.equal(r5.events.length, 0, 'five away bars arm nothing and their touch is no tag');

  const p = new Path().flat(25).aways('long', 6);
  const r = detect(p.bars);
  const armed = r.events.filter((e) => e.kind === 'armed');
  assert.equal(armed.length, 1);
  assert.equal(armed[0].t, p.n, 'the limit rests on the bar that has not printed yet');
  assert.equal(armed[0].time, null);
  assert.equal(armed[0].streak, 6);
  assert.equal(armed[0].limitExact, p.ema[p.n - 1]);
  assert.equal(armed[0].limit, down(p.ema[p.n - 1]), 'on the grid, rounded down');
  assert.equal(armed[0].emaPrev, p.ema[p.n - 1]);
  assert.equal(armed[0].ordinal, 1);
  assert.equal(r.final.armed, true);
  assert.equal(r.final.nextLimit, down(p.ema[p.n - 1]));
  // One armed event per instance, however long the streak runs.
  p.aways('long', 5);
  assert.equal(detect(p.bars).events.filter((e) => e.kind === 'armed').length, 1);
});

// ── Limit and fills ──

test('limit: E(t−1) rounded DOWN to the tick for a long (UP for a short); rounding moves the fill price, the close-through line stays the exact E(t−1)', () => {
  const p = new Path().flat(25).aways('long', 8);
  const e = p.e;
  const t = p.touch(e - 0.4, e + 0.1);
  const r = detect(p.bars);
  const [ev] = tagsOf(r);
  assert.equal(ev.kind, 'fill');
  assert.equal(ev.t, t);
  assert.equal(ev.limitExact, r.ema[t - 1]);
  assert.equal(ev.emaPrev, r.ema[t - 1], 'the close-through line: exact');
  assert.equal(ev.limit, down(e));
  assert.ok(ev.limit <= e && e - ev.limit < TICK, 'within a tick under E(t−1), never above it');
  assert.ok(Number.isInteger(Math.round(ev.limit * 100)) && Math.abs(ev.limit * 100 - Math.round(ev.limit * 100)) < 1e-6, 'on the cent grid');
  assert.equal(ev.emaAtClose, r.ema[t]);
  assert.equal(ev.atr14, r.atr[t - 1]);
  assert.equal(ev.fillPx, ev.limit, 'filled at the grid limit');
  assert.equal(ev.gap, false);
  assert.equal(ev.streak, 8);
  assert.ok(p.bars[t].close > r.ema[t]);

  // A close between the grid limit and E(t−1) is a close-through (C < E(t−1)) though above the fill:
  // the X1 exit fires on the entry bar's close, a small gross gain from the rounding.
  const q = new Path().flat(25).aways('long', 8);
  const eq = q.e;
  assert.ok(down(eq) < eq, 'E(t−1) is off the grid here');
  const closeBetween = (down(eq) + eq) / 2;
  const tq = q.touch(eq - 0.4, closeBetween);
  const run = T.runSeries(q.bars, { timeframe: 'D' });
  assert.equal(run.trades.length, 1);
  const res = run.trades[0].result;
  assert.equal(res.entryPx, down(eq));
  assert.equal(res.exitBar, tq);
  assert.equal(res.exitReason, 'close-through');
  assert.equal(res.exitPx, closeBetween);
  assert.ok(res.rGross > 0);
});

test('roundToTick: long down, short up, onto the grid, never past the level, a grid price unchanged (cents, /ES, /ZN, /6E ticks)', () => {
  assert.equal(T.roundToTick(100.03, 0.01, 'long'), 100.03);
  assert.equal(T.roundToTick(100.03, 0.01, 'short'), 100.03);
  assert.equal(T.roundToTick(100.0299999, 0.01, 'long'), 100.02);
  assert.equal(T.roundToTick(100.0299999, 0.01, 'short'), 100.03);
  assert.equal(T.roundToTick(100.031, 0.01, 'short'), 100.04);
  assert.equal(T.roundToTick(5012.6, 0.25, 'long'), 5012.5);
  assert.equal(T.roundToTick(5012.6, 0.25, 'short'), 5012.75);
  assert.equal(T.roundToTick(112.51, 0.015625, 'long'), 112.5);
  assert.equal(T.roundToTick(1.15562, 0.00005, 'long'), 1.1556);
  assert.equal(T.roundToTick(1.15562, 0.00005, 'short'), 1.15565);
  const r = rng(31);
  for (const tick of [0.01, 0.25, 0.1, 0.005, 0.0005, 0.015625, 0.03125, 0.00005]) {
    const d = T.tickDecimals(tick);
    for (let i = 0; i < 2000; i++) {
      const x = (r() * 5000 + 0.01) * (tick < 0.001 ? 0.001 : 1);
      const lo = T.roundToTick(x, tick, 'long');
      const hi = T.roundToTick(x, tick, 'short');
      assert.ok(lo <= x && x - lo < tick * (1 + 1e-9), `long ${x} → ${lo} (tick ${tick})`);
      assert.ok(hi >= x && hi - x < tick * (1 + 1e-9), `short ${x} → ${hi} (tick ${tick})`);
      for (const v of [lo, hi]) {
        assert.equal(Number(v.toFixed(d)), v, 'prints exactly at the tick’s decimals');
        assert.ok(Math.abs(v / tick - Math.round(v / tick)) < 1e-6, 'on the grid');
      }
      assert.equal(T.roundToTick(lo, tick, 'long'), lo, 'a grid price stays');
      assert.equal(T.roundToTick(hi, tick, 'short'), hi);
    }
  }
});

test('band variant: the live touch of the near band is E(t−1)·(1+b)(1−a)/(1−(1+b)a): 1.00612 / 0.99390 at b = 0.5%, derived', () => {
  const fl = T.limitFactor('long', 0.005);
  const fs_ = T.limitFactor('short', 0.005);
  assert.equal(fl.toFixed(5), '1.00612');
  assert.equal(fs_.toFixed(5), '0.99390');
  assert.equal(T.limitFactor('long', 0), 1);
  assert.equal(T.limitFactor('short', 0), 1);
  // Derivation check: at P = λ the live EMA's band passes through P.
  for (const ePrev of [12.34, 100, 4321.5]) {
    const lamL = ePrev * fl;
    assert.ok(Math.abs((1.005) * (ePrev + A * (lamL - ePrev)) - lamL) < 1e-9 * ePrev, 'long: λ on the live upper band');
    const lamS = ePrev * fs_;
    assert.ok(Math.abs((0.995) * (ePrev + A * (lamS - ePrev)) - lamS) < 1e-9 * ePrev, 'short: λ on the live lower band');
  }
  // The detector rests the long at E(t−1)·1.00612, rounded down to the tick, with the band variant.
  const p = new Path().flat(25).aways('long', 8, 0.015);
  const ePrev = p.e;
  p.touch(ePrev * 1.0058, ePrev * 1.02);
  const r = detect(p.bars, { variant: { band: 0.005 } });
  const [ev] = tagsOf(r);
  assert.ok(ev, 'a band touch');
  assert.equal(ev.limitExact, ePrev * fl);
  assert.equal(ev.limit, down(ePrev * fl));
  assert.equal(ev.emaPrev, ePrev, 'the close-through line is still the EMA itself');
  assert.equal(ev.kind, 'fill', 'the low 0.58% over E(t−1) is under the 0.612% live band less a tick');
  // Short side: up.
  const s = new Path().flat(25).aways('short', 8, 0.015);
  const eS = s.e;
  s.touch(eS * 0.9942, eS * 0.98, { side: 'short' });
  const [es] = tagsOf(detect(s.bars, { variant: { band: 0.005 } }));
  assert.equal(es.limitExact, eS * fs_);
  assert.equal(es.limit, up(eS * fs_));
});

test('fills: trade-through needs the low at least one tick through the limit, touch needs low ≤ limit; a gap open through the limit fills at the open', () => {
  const base = () => new Path().flat(25).aways('long', 8);
  // The order's limit is E(t−1) on the grid. Low exactly one tick under it: traded through by one tick, filled.
  let p = base();
  let lim = down(p.e);
  p.touch(Number((lim - TICK).toFixed(2)), lim + 0.3);
  assert.equal(tagsOf(detect(p.bars))[0].kind, 'fill');
  assert.equal(tagsOf(detect(p.bars))[0].fillPx, lim);
  assert.equal(tagsOf(detect(p.bars, { variant: { fill: 'touch' } }))[0].kind, 'fill');
  // Half a tick under (an adjusted, off-grid price): not a tick through, touched.
  p = base();
  lim = down(p.e);
  p.touch(lim - TICK / 2, lim + 0.3);
  assert.equal(tagsOf(detect(p.bars))[0].kind, 'missed');
  assert.equal(tagsOf(detect(p.bars, { variant: { fill: 'touch' } }))[0].kind, 'fill');
  // Low exactly at the limit: touch fills, trade-through doesn't.
  p = base();
  lim = down(p.e);
  p.touch(lim, lim + 0.3);
  assert.equal(tagsOf(detect(p.bars))[0].kind, 'missed');
  const touchFill = tagsOf(detect(p.bars, { variant: { fill: 'touch' } }))[0];
  assert.equal(touchFill.kind, 'fill');
  assert.equal(touchFill.fillPx, lim);
  // Gap open under the limit: fills at the open, flagged.
  p = base();
  lim = down(p.e);
  p.touch(lim - 2, lim - 0.5, { open: lim - 1 });
  const g = tagsOf(detect(p.bars))[0];
  assert.equal(g.kind, 'fill');
  assert.equal(g.fillPx, lim - 1);
  assert.equal(g.gap, true);
  // liveFill directly, shorts mirrored.
  assert.deepEqual(T.liveFill({ open: 99, high: 100.5, low: 98 }, 100, 'short', 'trade-through', TICK), { filled: true, price: 100, gap: false });
  assert.deepEqual(T.liveFill({ open: 101, high: 101.5, low: 99 }, 100, 'short', 'trade-through', TICK), { filled: true, price: 101, gap: true });
  assert.equal(T.liveFill({ open: 99, high: 100.01, low: 98 }, 100, 'short', 'trade-through', TICK).filled, true, 'a short one tick through');
  assert.equal(T.liveFill({ open: 99, high: 100.005, low: 98 }, 100, 'short', 'trade-through', TICK).filled, false, 'half a tick');
  assert.equal(T.liveFill({ open: 99, high: 100, low: 98 }, 100, 'short', 'trade-through', TICK).filled, false);
  assert.equal(T.liveFill({ open: 99, high: 100, low: 98 }, 100, 'short', 'touch', TICK).filled, true);
});

/** Grid prices built the way an exchange prints them: k ticks, at the tick's decimals. */
const grid = (k: number, tick: number) => Number((k * tick).toFixed(T.tickDecimals(tick)));

test('fills in tick units: one tick through always fills, at the limit never does, whatever the float (real A and AAL tags, futures ticks)', () => {
  // Real daily tags from the research store whose low printed exactly one tick under the limit. The old float
  // rule (low < limit − tick, i.e. two ticks) filled A 2015-12-02 and missed the other three.
  const real: [string, number, number, number][] = [
    ['A 2003-11-21', 18.04, 18.03, 18.35],
    ['A 2015-12-02', 40.38, 40.37, 40.99],
    ['A 2021-02-19', 126.5, 126.49, 128.41],
    ['AAL 2021-06-07', 24.19, 24.18, 24.49],
  ];
  for (const [name, limit, low, open] of real) {
    const f = T.liveFill({ open, high: open + 1, low }, limit, 'long', 'trade-through', TICK);
    assert.deepEqual(f, { filled: true, price: limit, gap: false }, name);
    assert.equal(T.liveFill({ open, high: open + 1, low: limit }, limit, 'long', 'trade-through', TICK).filled, false, `${name}: a print at the limit`);
  }
  // Every grid price, three tick sizes: cents, /ES quarters, /ZN 64ths.
  for (const tick of [0.01, 0.25, 1 / 64]) {
    let checked = 0;
    for (let k = 2; k < 2_000_000; k += tick === 0.01 ? 97 : 13) {
      const limit = grid(k, tick);
      const oneThrough = grid(k - 1, tick);
      const openAbove = grid(k + 40, tick);
      assert.equal(T.liveFill({ open: openAbove, high: openAbove, low: oneThrough }, limit, 'long', 'trade-through', tick).filled, true, `long ${limit} / ${oneThrough} (tick ${tick})`);
      assert.equal(T.liveFill({ open: openAbove, high: openAbove, low: limit }, limit, 'long', 'trade-through', tick).filled, false);
      assert.equal(T.liveFill({ open: openAbove, high: openAbove, low: limit }, limit, 'long', 'touch', tick).filled, true);
      const shortThrough = grid(k + 1, tick);
      const openBelow = grid(k - 1 > 40 ? k - 40 : 1, tick);
      assert.equal(T.liveFill({ open: openBelow, high: shortThrough, low: openBelow }, limit, 'short', 'trade-through', tick).filled, true, `short ${limit} / ${shortThrough}`);
      assert.equal(T.liveFill({ open: openBelow, high: limit, low: openBelow }, limit, 'short', 'trade-through', tick).filled, false);
      checked++;
    }
    assert.ok(checked > 10_000);
  }
});

test('opening cross: an open strictly through the limit fills at the open, whatever the rule (limit 100, open 99.99)', () => {
  assert.deepEqual(T.liveFill({ open: 99.99, high: 100.2, low: 99.99 }, 100, 'long', 'trade-through', TICK), { filled: true, price: 99.99, gap: true });
  assert.deepEqual(T.liveFill({ open: 99.99, high: 100.2, low: 99.99 }, 100, 'long', 'touch', TICK), { filled: true, price: 99.99, gap: true });
  // Off-grid (adjusted) prices: half a tick through at the open is still through; the low alone would not be.
  assert.deepEqual(T.liveFill({ open: 99.995, high: 100.3, low: 99.995 }, 100, 'long', 'trade-through', TICK), { filled: true, price: 99.995, gap: true });
  assert.equal(T.liveFill({ open: 100.2, high: 100.3, low: 99.995 }, 100, 'long', 'trade-through', TICK).filled, false);
  // Shorts: open above the limit.
  assert.deepEqual(T.liveFill({ open: 100.01, high: 100.01, low: 99.5 }, 100, 'short', 'trade-through', TICK), { filled: true, price: 100.01, gap: true });
  // An open AT the limit is not through: the rule decides; a fill there is at the open.
  assert.equal(T.liveFill({ open: 100, high: 100.2, low: 100 }, 100, 'long', 'trade-through', TICK).filled, false);
  assert.deepEqual(T.liveFill({ open: 100, high: 100.2, low: 99.99 }, 100, 'long', 'trade-through', TICK), { filled: true, price: 100, gap: true });
  assert.throws(() => T.liveFill({ open: 1, high: 1, low: 1 }, 1, 'long', 'touch', 0), /tick/);
});

test('touchesSinceFlip: every return to the EMA since the last close on the far side, armed or not; the ordinal counts only the armed ones', () => {
  const p = new Path().flat(25);
  p.aways('long', 2);
  let e = p.e;
  p.touch(e - 0.1, e + 0.5); // an unarmed touch after a 2-bar run: touches 1, no tag
  p.aways('long', 7);
  e = p.e;
  const t1 = p.touch(e - 0.3, e + 0.6); // the armed tag: ordinal 1, touches 2
  p.aways('long', 3);
  e = p.e;
  p.touch(e - 0.1, e + 0.5); // unarmed: touches 3
  p.aways('long', 6);
  e = p.e;
  const t2 = p.touch(e - 0.3, e + 0.6); // armed: ordinal 2, touches 4
  // A close under its EMA resets both, then a fresh run.
  p.push({ open: p.c, high: p.c * 1.001, low: p.e * 0.97, close: p.e * 0.98 });
  p.flat(2, p.c);
  p.aways('long', 6);
  e = p.e;
  const t3 = p.touch(e - 0.3, e + 0.6);
  const r = detect(p.bars);
  const tags = tagsOf(r);
  assert.deepEqual(tags.map((x) => x.t), [t1, t2, t3]);
  assert.deepEqual(tags.map((x) => x.ordinal), [1, 2, 1]);
  assert.deepEqual(tags.map((x) => x.touchesSinceFlip), [2, 4, 1]);
  const ft = T.firstTouch(tags[0].ordinal, tags[0].touchesSinceFlip);
  assert.equal(ft.pass, true, 'primary: the ordinal');
  assert.equal(ft.rule, 'ordinal');
  assert.deepEqual(ft.byRule, { ordinal: true, touchesSinceFlip: false });
  assert.equal(T.firstTouch(tags[0].ordinal, tags[0].touchesSinceFlip, 'touchesSinceFlip').pass, false);
  assert.deepEqual(T.SPEC.filters.firstTouch.rules, ['ordinal', 'touchesSinceFlip']);
  // The armed events carry the counts the next tag would get.
  assert.deepEqual(r.events.filter((x) => x.kind === 'armed').map((x) => [x.ordinal, x.touchesSinceFlip]), [[1, 2], [2, 4], [1, 1]]);
});

test('fill-unsimulated: a fill the simulator cannot run is flagged, so fills equal trades', () => {
  const p = new Path().flat(25).aways('long', 8);
  const e = p.e;
  p.touch(e - 0.3, e + 0.6);
  const viaDetect = detect(p.bars, { openUntil: () => null });
  assert.deepEqual(tagsOf(viaDetect).map((x) => x.kind), ['fill-unsimulated']);
  const run = T.runSeries(p.bars, { timeframe: 'D', variant: { stopK: 0 } });
  assert.deepEqual(tagsOf(run).map((x) => x.kind), ['fill-unsimulated']);
  assert.equal(run.trades.length, 0);
  const ok = T.runSeries(p.bars, { timeframe: 'D' });
  assert.equal(tagsOf(ok).filter((x) => x.kind === 'fill').length, ok.trades.length);
});

test('minSlope variant: once armed, a streak stays armed until a touch or a flip (the slope is not re-taken each bar)', () => {
  // A steep run arms it; then wide-range bars that stay away blow up the ATR, so the slope in ATR falls under 1.
  const p = new Path().flat(25).aways('long', 7, 0.03);
  for (let i = 0; i < 6; i++) {
    const c = p.c * 1.002;
    const e = p.next(c);
    p.push({ open: c, high: c * 1.6, low: Math.max(e * 1.001, c * 0.999), close: c });
  }
  const e = p.e;
  const t = p.touch(e - 0.3, e + 0.2);
  const r = detect(p.bars, { variant: { minSlope: 'atr' } });
  const tag = tagsOf(r).find((x) => x.t === t);
  assert.ok(tag, 'the touch is a tag');
  assert.ok((tag.slopeAtr as number) < 1, `the slope fell to ${tag.slopeAtr} ATR before the touch`);
  assert.equal(r.events.filter((x) => x.kind === 'armed').length, 1);
});

test('partial bars: a bar flagged partial and everything after it are never read', () => {
  const p = new Path().flat(25).aways('long', 8);
  const e = p.e;
  p.touch(e - 0.3, e + 0.6);
  const complete = p.bars.slice(0, -1);
  const withPartial = [...complete, { ...p.bars[p.bars.length - 1], partial: true }];
  const a = detect(complete);
  const b = detect(withPartial);
  assert.deepEqual(b.events, a.events.map((x) => (x.kind === 'armed' && x.t === complete.length ? { ...x, time: withPartial[x.t].time } : x)));
  assert.equal(b.final.completed, complete.length);
  assert.deepEqual(b.ema, a.ema);
  assert.equal(tagsOf(b).length, 0, 'the partial bar\'s touch is not a tag');
  assert.equal(b.final.armed, true, 'still armed for the bar in progress');
});

test('missed touch: a low between E(t−1) and E(t) is a chart touch without a fill: no trade, the streak resets', () => {
  const p = new Path().flat(25).aways('long', 7);
  const ePrev = p.e;
  const close = ePrev * 1.03;
  const eT = p.next(close);
  const t = p.touch((ePrev + eT) / 2, close);
  const r = detect(p.bars, { openUntil: () => 1e9 });
  const [ev] = tagsOf(r);
  assert.equal(ev.kind, 'missed');
  assert.equal(ev.filled, false);
  assert.equal(ev.fillPx, null);
  assert.equal(ev.touchAtClose, 'band');
  assert.equal(r.streakAfter[t], 0, 'it is a touch');
  assert.equal(r.final.openUntil, -1, 'no trade opened');
});

test('gap-through: a bar wholly on the other side is a tag for the armed side (the limit fills at the open) and restarts the streak at 1', () => {
  const p = new Path().flat(25).aways('long', 7);
  const ePrev = p.e;
  const close = ePrev * 0.95;
  const eT = p.next(close);
  const t = p.push({ open: ePrev * 0.97, high: Math.min(eT * 0.999, ePrev * 0.975), low: ePrev * 0.94, close });
  const r = detect(p.bars);
  const [ev] = tagsOf(r);
  assert.equal(ev.kind, 'fill');
  assert.equal(ev.touchAtClose, 'gap-through');
  assert.equal(ev.gap, true);
  assert.equal(ev.fillPx, ePrev * 0.97);
  assert.equal(r.streakAfter[t], 1);
  assert.equal(r.sideAfter[t], 'short');
});

test('property: a live fill is always a chart touch, so the streak never carries on through a filled bar (random series, both bands)', () => {
  const r = rng(99);
  let fills = 0;
  for (let s = 0; s < 400; s++) {
    const bars: Bar[] = [];
    let c = 100;
    const drift = (r() - 0.5) * 0.01;
    for (let i = 0; i < 160; i++) {
      const o = c * (1 + (r() - 0.5) * 0.01);
      c = o * (1 + drift + (r() - 0.5) * 0.03);
      bars.push({ time: i, open: o, high: Math.max(o, c) * (1 + r() * 0.01), low: Math.min(o, c) * (1 - r() * 0.01), close: c, volume: 1 });
    }
    for (const band of [0, 0.005]) {
      for (const fill of ['trade-through', 'touch'] as const) {
        const d = detect(bars, { variant: { band, fill } });
        for (const ev of tagsOf(d)) {
          if (!ev.filled) continue;
          fills++;
          const e = d.ema[ev.t];
          assert.equal(ev.emaPrev, d.ema[ev.t - 1], 'the close-through line is the exact E(t−1)');
          if (ev.side === 'long') assert.ok(ev.limit <= ev.limitExact && ev.limitExact - ev.limit < TICK, 'a long limit: rounded down, within a tick');
          else assert.ok(ev.limit >= ev.limitExact && ev.limit - ev.limitExact < TICK, 'a short limit: rounded up, within a tick');
          if (ev.side === 'long') assert.ok(bars[ev.t].low <= e * (1 + band), 'a filled long is not away long');
          else assert.ok(bars[ev.t].high >= e * (1 - band), 'a filled short is not away short');
          assert.ok(!(d.sideAfter[ev.t] === ev.side && d.streakAfter[ev.t] > ev.streak), 'the streak ended on the fill');
        }
      }
    }
  }
  assert.ok(fills > 100, `fills seen: ${fills}`);
});

// ── Ordinal, add-candidates ──

test('ordinal: counts tags since the last close on the opposite side; the tag bar itself is counted before its close resets', () => {
  const p = new Path().flat(25).aways('long', 7);
  // Tag 1: closes above its EMA (held).
  let lim = p.e;
  p.touch(lim - 0.3, lim + 0.6);
  p.aways('long', 7);
  // Tag 2: no close below in between → ordinal 2; it closes below its EMA → reset.
  lim = p.e;
  const t2 = p.touch(lim - 0.3, lim - 0.2);
  p.aways('long', 7);
  // Tag 3: after the reset → ordinal 1.
  lim = p.e;
  p.touch(lim - 0.3, lim + 0.6);
  const r = detect(p.bars);
  const tags = tagsOf(r);
  assert.deepEqual(tags.map((e) => e.ordinal), [1, 2, 1]);
  assert.ok(p.bars[t2].close < r.ema[t2], 'tag 2 closed below its EMA');
  assert.ok(T.firstTouch(tags[0].ordinal).pass && !T.firstTouch(tags[1].ordinal).pass && T.firstTouch(tags[2].ordinal).pass);
  assert.deepEqual(tags.map((e) => e.touchesSinceFlip), [1, 2, 1], 'no unarmed touches here: the two counts agree');
  // armed events carry the ordinal the next tag would get.
  assert.deepEqual(r.events.filter((e) => e.kind === 'armed').map((e) => e.ordinal), [1, 2, 1]);
});

test('ordinal: an opposite close anywhere between two streaks resets it, a missed touch counts as a tag', () => {
  const p = new Path().flat(25).aways('long', 6);
  let lim = p.e;
  const close1 = lim * 1.03;
  p.touch((lim + p.next(close1)) / 2, close1); // missed, ordinal 1, closes above
  p.aways('long', 6);
  lim = p.e;
  p.touch(lim - 0.3, lim + 0.5); // ordinal 2
  // A dip that closes under its EMA, then a fresh trend.
  p.push({ open: p.c, high: p.c * 1.001, low: p.e * 0.97, close: p.e * 0.98 });
  p.flat(2, p.c);
  p.aways('long', 6);
  lim = p.e;
  p.touch(lim - 0.3, lim + 0.5); // ordinal 1 again
  const tags = tagsOf(detect(p.bars));
  assert.deepEqual(tags.map((e) => [e.kind, e.ordinal]), [['missed', 1], ['fill', 2], ['fill', 1]]);
});

test('add-candidate: a tag while a trade is open is reported apart, with whether its limit would have filled', () => {
  const p = new Path().flat(25).aways('long', 7);
  let lim = p.e;
  const t1 = p.touch(lim - 0.3, lim + 0.6);
  p.aways('long', 7);
  lim = p.e;
  const t2 = p.touch(lim - 0.3, lim + 0.6);
  const seen: number[] = [];
  const open = detect(p.bars, { openUntil: (f) => { seen.push(f.t); return f.t + 100; } });
  assert.deepEqual(tagsOf(open).map((e) => e.kind), ['fill', 'add-candidate']);
  assert.deepEqual(seen, [t1], 'openUntil is asked for fills only');
  const add = tagsOf(open)[1];
  assert.equal(add.t, t2);
  assert.equal(add.ordinal, 2);
  assert.equal(add.filled, true);
  assert.equal(add.fillPx, down(lim));
  assert.ok(open.final.openUntil >= t2);
  // The first trade closed before the second tag: both open trades.
  const closed = detect(p.bars, { openUntil: (f) => f.t + 2 });
  assert.deepEqual(tagsOf(closed).map((e) => e.kind), ['fill', 'fill']);
  // Without openUntil no trade is tracked.
  assert.deepEqual(tagsOf(detect(p.bars)).map((e) => e.kind), ['fill', 'fill']);
});

test('runSeries: the simulator decides how long a trade is open, so a 2nd touch before the close-through is an add-candidate', () => {
  const p = new Path().flat(25).aways('long', 7);
  let lim = p.e;
  p.touch(lim - 0.3, lim + 0.6); // fill; holds above
  p.aways('long', 7);
  lim = p.e;
  p.touch(lim - 0.3, lim + 0.6); // still open: add-candidate
  p.push({ open: p.c, high: p.c, low: p.e * 0.95, close: p.e * 0.97 }); // closes through: exit
  p.flat(1, p.c);
  const run = T.runSeries(p.bars, { timeframe: 'D' });
  assert.deepEqual(tagsOf(run).map((e) => e.kind), ['fill', 'add-candidate']);
  assert.equal(run.trades.length, 1);
  assert.equal(run.trades[0].result.exitReason, 'close-through');
});

test('minSlope variant: arms only once the EMA has moved ≥ 1 ATR over the streak; slope is reported either way', () => {
  // A very slow drift: 6 away bars, but the EMA barely moves against the bars' range.
  const p = new Path().flat(25);
  for (let i = 0; i < 6; i++) {
    const c = p.c * 1.0004;
    const e = p.next(c);
    p.push({ open: c, high: c * 1.03, low: Math.max(e * 1.00001, c * 0.99995), close: c });
  }
  const lim = p.e;
  p.touch(lim - 0.2, lim + 0.1);
  const off = detect(p.bars);
  const on = detect(p.bars, { variant: { minSlope: 'atr' } });
  assert.equal(tagsOf(off).length, 1);
  assert.ok((tagsOf(off)[0].slopeAtr as number) < 1, 'slope under 1 ATR');
  assert.equal(on.events.length, 0, 'the slope variant does not arm');
  // A steep trend passes both.
  const q = new Path().flat(25).aways('long', 8, 0.03);
  const l2 = q.e;
  q.touch(l2 - 0.2, l2 + 0.1);
  const steep = tagsOf(detect(q.bars, { variant: { minSlope: 'atr' } }));
  assert.equal(steep.length, 1);
  assert.ok((steep[0].slopeAtr as number) >= 1);
});

test('shorts mirror: a rally into a falling EMA tags at E(t−1) rounded UP and fills on a trade-through above it', () => {
  const p = new Path().flat(25).aways('short', 8);
  const lim = p.e;
  const t = p.touch(lim + 0.3, lim - 0.4, { side: 'short' });
  const r = detect(p.bars);
  const [ev] = tagsOf(r);
  assert.equal(ev.side, 'short');
  assert.equal(ev.t, t);
  assert.equal(ev.limit, up(lim));
  assert.ok(ev.limit >= lim && ev.limit - lim < TICK);
  assert.equal(ev.emaPrev, lim);
  assert.equal(ev.kind, 'fill');
  assert.equal(ev.fillPx, up(lim));
});

// ── Parity with today's scanner ──

test('parity: daily band touches agree with src/ideas/setups/ten-ema.ts (band 0.5%) where they should', () => {
  let compared = 0;
  let tagsSeen = 0;
  let gapThroughSeen = 0;
  let ambiguousSeen = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const r = rng(seed * 7919);
    const bars: Bar[] = [];
    const daily: import('../src/ideas/types').DailyBar[] = [];
    let c = 50 + seed * 10;
    let drift = 0.004;
    const d0 = Date.UTC(2023, 0, 2);
    for (let i = 0; i < 420; i++) {
      if (i % 35 === 0) drift = (r() - 0.45) * 0.02;
      const gapped = r() < 0.03;
      const o = c * (1 + (gapped ? (r() - 0.5) * 0.12 : (r() - 0.5) * 0.006));
      c = o * (1 + drift + (r() - 0.5) * 0.02);
      const b = { open: o, high: Math.max(o, c) * (1 + r() * 0.006), low: Math.min(o, c) * (1 - r() * 0.006), close: c, volume: 1e6 };
      const date = new Date(d0 + i * 86_400_000).toISOString().slice(0, 10);
      bars.push({ time: date, ...b });
      daily.push({ date, ...b });
    }
    const det = T.detect(bars, { tick: TICK, variant: { band: 0.005 } });
    const byT = new Map(tagsOf(det).map((e) => [e.t, e]));
    // Both streaks agree from the first band touch after the warm-up (the old one counts from bar 0).
    const ema = det.ema;
    let sync = -1;
    for (let i = 20; i < bars.length; i++) {
      if (bars[i].low <= ema[i] * 1.005 && bars[i].high >= ema[i] * 0.995) { sync = i; break; }
    }
    assert.ok(sync > 0);
    for (let i = Math.max(sync + 1, 40); i < bars.length; i++) {
      const hit = OLD.tenEmaTag.scan('X', daily.slice(0, i + 1));
      const ambiguous = !!hit && hit.stats['direction ambiguous'] !== undefined;
      const oldTag = !!hit && !ambiguous;
      const ev = byT.get(i);
      const newBand = !!ev && ev.touchAtClose === 'band';
      assert.equal(newBand, oldTag, `seed ${seed} bar ${i}: old ${hit ? (ambiguous ? 'ambiguous tag' : 'tag') : 'none'}, new ${ev ? ev.touchAtClose : 'none'}`);
      if (oldTag && ev) {
        assert.equal(ev.side, hit!.stats['direction'], 'same direction');
        if (hit!.stats['streak just ended'] === ev.streak) tagsSeen++;
        else assert.ok((hit!.stats['streak just ended'] as number) > ev.streak, 'old counts across a side change, new restarts');
      }
      if (ev && ev.touchAtClose === 'gap-through') { assert.equal(hit, null, 'the old scanner never calls a gap a touch'); gapThroughSeen++; }
      if (ambiguous) { assert.equal(ev, undefined, 'an ambiguous old tag is no new tag'); ambiguousSeen++; }
      compared++;
    }
    // tagDirection agrees on every new band tag.
    for (const ev of tagsOf(det)) {
      if (ev.t > Math.max(sync, 40) && ev.touchAtClose === 'band') assert.equal(OLD.tagDirection(daily.slice(0, ev.t + 1), 'daily'), ev.side);
    }
  }
  assert.ok(compared > 2000);
  assert.ok(tagsSeen >= 10, `matching tags: ${tagsSeen}`);
  assert.ok(gapThroughSeen >= 1, `gap-through tags seen: ${gapThroughSeen}`);
  assert.ok(ambiguousSeen >= 1, `ambiguous old tags seen: ${ambiguousSeen}`);
});
