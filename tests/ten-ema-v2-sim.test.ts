import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; src/ modules only via await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-v2-sim-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let T: typeof import('../src/strategies/ten-ema');
let EW: typeof import('../src/util/et-wall');
let K: typeof import('../src/config/constants');

before(async () => {
  T = await import('../src/strategies/ten-ema');
  EW = await import('../src/util/et-wall');
  K = await import('../src/config/constants');
});

type Bar = import('../src/strategies/ten-ema').TenEmaBar;
type SimInput = import('../src/strategies/ten-ema').SimulateInput;

const bar = (time: string | number, open: number, high: number, low: number, close: number, extra: Partial<Bar> = {}): Bar =>
  ({ time, open, high, low, close, volume: 1000, ...extra });

const close = (a: number, b: number, eps = 1e-9) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

/**
 * A hand-made long: the limit for bar 1 is E(0) = 100, ATR14(0) = 2, so the
 * stop (k = 1) is 98 and 1R = $2 a share. ema[] is given directly: the
 * simulator reads E(j−1) for the close-through and nothing else.
 */
function longCase(rest: Bar[], ema: number[] = []): SimInput {
  const bars = [bar('d0', 101, 102, 100.5, 101), ...rest];
  const e = [100, ...ema];
  while (e.length < bars.length) e.push(e[e.length - 1]);
  return { bars, ema: e, fill: { t: 1, side: 'long', limit: 100, atr14: 2 }, timeframe: 'D' };
}
const NO_COSTS = { stock: { closeBps: 0, marketBps: 0, stopBps: 0, perShareUsd: 0 }, future: { exitTicks: 0, perSideUsd: 0 } };
const sim = (i: SimInput, over: Partial<SimInput> = {}) => T.simulate({ costs: NO_COSTS, ...i, ...over });

// ── Fills ──

test('fills: trade-through needs a print at least a tick under the limit; touch fills at the limit; no fill → no trade', () => {
  const atLimit = longCase([bar('d1', 101, 101.5, 100, 100.5), bar('d2', 100.5, 103, 100.2, 102.5)]);
  assert.equal(sim(atLimit), null, 'a low at the limit is not traded through');
  const touch = sim(atLimit, { variant: { fill: 'touch' } });
  assert.ok(touch);
  assert.equal(touch.entryPx, 100);
  assert.equal(touch.entryGap, false);
  const oneTick = sim(longCase([bar('d1', 101, 101.5, 99.99, 100.5)]));
  assert.ok(oneTick, 'one tick through fills');
  assert.equal(oneTick.entryPx, 100, 'a resting limit fills at its level, never better');
});

test('fills: a gap open through the limit fills at the open (better than the limit, never invented)', () => {
  const r = sim(longCase([bar('d1', 99.2, 101, 99, 100.8), bar('d2', 100.8, 101, 100.5, 100.9)]));
  assert.ok(r);
  assert.equal(r.entryPx, 99.2);
  assert.equal(r.entryGap, true);
  // A gap through the limit AND the stop: filled and stopped at the open, a scratch.
  const s = sim(longCase([bar('d1', 97, 97.5, 96, 97.2)]));
  assert.ok(s);
  assert.equal(s.entryPx, 97);
  assert.equal(s.exitPx, 97);
  assert.equal(s.exitReason, 'hard-stop');
  assert.equal(s.rGross, 0);
  assert.equal(s.bars, 1);
});

// ── Exits ──

test('exit X1 vs X2: X1 counts the entry bar’s own close through the line; X2 waits for the next one', () => {
  // The entry bar closes at 99.6 < E(0) = 100.
  const c = longCase(
    [bar('d1', 101, 101.2, 99.5, 99.6), bar('d2', 99.6, 101.5, 99.4, 101.2), bar('d3', 101.2, 101.4, 99.9, 100.1)],
    [99.95, 100.15],
  );
  const x1 = sim(c);
  assert.ok(x1);
  assert.equal(x1.exitReason, 'close-through');
  assert.equal(x1.exitBar, 1);
  assert.equal(x1.exitPx, 99.6);
  assert.equal(x1.bars, 1);
  assert.ok(close(x1.rGross, (99.6 - 100) / 2));
  const x2 = sim(c, { variant: { exit: 'X2' } });
  assert.ok(x2);
  assert.equal(x2.exitBar, 3, 'bar 2 closes above E(1) = 99.95; bar 3 closes 100.1 under E(2) = 100.15');
  assert.equal(x2.exitPx, 100.1);
  assert.equal(x2.bars, 3);
});

test('execution: D/W/M/Q exit at the close-through bar’s close; 15m/60m/240m at the next bar’s open', () => {
  const rest = [bar('b1', 101, 101.5, 99.5, 100.5), bar('b2', 100.5, 103, 100.2, 102.5), bar('b3', 102.5, 102.6, 100.1, 100.3), bar('b4', 99.7, 100.4, 99.2, 100)];
  const ema = [100.1, 100.6, 100.55];
  for (const tf of ['D', 'W', 'M', 'Q'] as const) {
    const r = sim({ ...longCase(rest, ema), timeframe: tf });
    assert.ok(r);
    assert.equal(r.execution, 'close', tf);
    assert.equal(r.exitBar, 3);
    assert.equal(r.exitPx, 100.3);
  }
  for (const tf of ['15m', '60m', '240m'] as const) {
    const r = sim({ ...longCase(rest, ema), timeframe: tf });
    assert.ok(r);
    assert.equal(r.execution, 'next-open', tf);
    assert.equal(r.exitBar, 4);
    assert.equal(r.exitPx, 99.7);
    assert.equal(r.exitReason, 'close-through');
    assert.ok(close(r.maeR, (99.5 - 100) / 2), 'the next open (99.7) is above the entry bar’s low');
  }
  // A close-through on the last bar of intraday data has no next open: marked at the close.
  const last = sim({ ...longCase(rest.slice(0, 3), ema), timeframe: '15m' });
  assert.ok(last);
  assert.equal(last.exitReason, 'end-of-data');
  assert.equal(last.exitPx, 100.3);
  // Still open at the end.
  const open = sim(longCase(rest.slice(0, 2), ema));
  assert.ok(open);
  assert.equal(open.exitReason, 'end-of-data');
  assert.equal(open.exitPx, 102.5);
});

test('intraday flat variant: out at the close of the bar holding 15:55 ET (the session’s last bar on an early close); carry holds overnight', () => {
  const at = (d: string, hm: string) => EW.etWallToUtcMs(d, hm);
  const b15 = (d: string, hm: string, o: number, h: number, l: number, c: number): Bar => {
    const start = at(d, hm);
    return bar(start, o, h, l, c, { start, end: start + 15 * 60_000, session: d });
  };
  const day = '2026-11-23';
  const next = '2026-11-24';
  const bars = [
    b15(day, '15:15', 101, 101.5, 100.5, 101),
    b15(day, '15:30', 101, 101.4, 99.8, 100.6), // fill at 100
    b15(day, '15:45', 100.6, 101.8, 100.4, 101.6), // holds 15:55: flat here at 101.6
    b15(next, '09:30', 103, 104, 102.8, 103.5),
    b15(next, '09:45', 103.5, 103.6, 99.5, 99.8), // closes through
    b15(next, '10:00', 99.6, 100, 99.4, 99.9),
  ];
  const ema = [100, 100.1, 100.3, 100.9, 101.5, 101.2];
  const base: SimInput = { bars, ema, fill: { t: 1, side: 'long', limit: 100, atr14: 2 }, timeframe: '15m', costs: NO_COSTS };
  const flat = T.simulate({ ...base, variant: { intraday: 'flat' } });
  assert.ok(flat);
  assert.equal(flat.exitReason, 'eod');
  assert.equal(flat.execution, 'flat');
  assert.equal(flat.exitBar, 2);
  assert.equal(flat.exitPx, 101.6);
  const carry = T.simulate(base);
  assert.ok(carry);
  assert.equal(carry.exitReason, 'close-through');
  assert.equal(carry.exitBar, 5, 'carried overnight; the 09:45 bar closes through, out at the 10:00 open');
  assert.equal(carry.exitPx, 99.6);
  // The 15:30 bar ends at 15:45 < 15:55: not the flat bar; 15:45-16:00 is.
  assert.equal(T.isFlatBar(bars, 1), false);
  assert.equal(T.isFlatBar(bars, 2), true);
  // An NYSE early close (13:00): the session's last bar is the flat bar.
  const early = '2026-11-27';
  const eb = [b15(early, '12:30', 1, 1, 1, 1), b15(early, '12:45', 1, 1, 1, 1), b15('2026-11-30', '09:30', 1, 1, 1, 1)];
  assert.equal(T.isFlatBar(eb, 0), false);
  assert.equal(T.isFlatBar(eb, 1), true);
  assert.throws(() => T.isFlatBar([bar('x', 1, 1, 1, 1)], 0), /session and end/);
});

// ── Hard stop ──

test('hard stop: resting at limit − k·ATR; hit inside a bar fills at the stop, a gap through it fills at the open', () => {
  const intrabar = sim(longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 100.8, 97.5, 98.2)], [100.2]));
  assert.ok(intrabar);
  assert.equal(intrabar.exitReason, 'hard-stop');
  assert.equal(intrabar.stopPx, 98);
  assert.equal(intrabar.exitPx, 98);
  assert.ok(close(intrabar.rGross, -1), 'a fill at the limit stopped at the stop is −1R');
  const gap = sim(longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 96.5, 97, 95, 96)], [100.2]));
  assert.ok(gap);
  assert.equal(gap.exitReason, 'hard-stop');
  assert.equal(gap.exitPx, 96.5, 'the gap is kept: worse than the stop');
  assert.ok(close(gap.rGross, -1.75));
  assert.ok(close(gap.maeR, -1.75));
  // The fill bar reaching the stop: the fill came first (the limit sits above the stop), so it stopped.
  const same = sim(longCase([bar('d1', 101, 101.5, 97, 100.5)]));
  assert.ok(same);
  assert.equal(same.exitBar, 1);
  assert.equal(same.exitReason, 'hard-stop');
  assert.equal(same.exitPx, 98);
  // A stop beats the same bar's close-through.
  const both = sim(longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 100.8, 97.5, 99)], [100.2]));
  assert.equal(both?.exitReason, 'hard-stop');
  // k scales the stop and R.
  const k2 = sim(longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 100.8, 97.5, 98.2)], [100.2]), { variant: { stopK: 2 } });
  assert.ok(k2);
  assert.equal(k2.stopPx, 96);
  assert.equal(k2.riskPerUnit, 4);
  assert.equal(k2.exitReason, 'close-through', 'with k = 2 the stop at 96 is not reached; the close 98.2 is through E(1)');
});

test('hard stop on the tick grid, away from the entry: long down, short up; 1R = the limit-to-stop distance', () => {
  const rest = [bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 100.8, 98.7, 98.9)];
  const r = sim({ ...longCase(rest, [100.2]), fill: { t: 1, side: 'long', limit: 100, atr14: 1.234 } });
  assert.ok(r);
  assert.equal(r.stopPx, 98.76, '100 − 1.234 = 98.766, down to 98.76');
  assert.ok(close(r.riskPerUnit, 1.24));
  assert.equal(r.exitReason, 'hard-stop', 'the low 98.70 reaches 98.76');
  assert.equal(r.exitPx, 98.76);
  assert.ok(close(r.rGross, -1), 'a stop-out from the limit is exactly −1R');
  assert.equal(r.shares, Math.floor(3000 / 1.24));
  const bars = [bar('d0', 99, 99.5, 98, 99), bar('d1', 99, 100.5, 98.8, 99.4), bar('d2', 99.4, 101.3, 99.2, 101.1)];
  const sh = sim({ bars, ema: [100, 99.9, 99.9], fill: { t: 1, side: 'short', limit: 100, atr14: 1.234 }, timeframe: 'D' });
  assert.ok(sh);
  assert.equal(sh.stopPx, 101.24, '101.234 up to 101.24');
  assert.equal(sh.exitReason, 'hard-stop');
  // A low printing exactly at the grid stop is a hit (compared in ticks, never as raw floats).
  const exact = sim({ ...longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 100.8, 98.76, 99)], [100.2]), fill: { t: 1, side: 'long', limit: 100, atr14: 1.234 } });
  assert.equal(exact?.exitReason, 'hard-stop');
});

test('shorts mirror: limit above, stop above it, a close above E(j−1) exits', () => {
  const bars = [bar('d0', 99, 99.5, 98, 99), bar('d1', 99, 100.5, 98.8, 99.4), bar('d2', 99.4, 99.6, 97, 97.4), bar('d3', 97.4, 99.9, 97.2, 99.8)];
  const r = sim({ bars, ema: [100, 99.9, 99.2, 99.3], fill: { t: 1, side: 'short', limit: 100, atr14: 2 }, timeframe: 'D' });
  assert.ok(r);
  assert.equal(r.entryPx, 100);
  assert.equal(r.stopPx, 102);
  assert.equal(r.exitBar, 3);
  assert.equal(r.exitReason, 'close-through');
  assert.ok(close(r.rGross, (100 - 99.8) / 2));
  assert.ok(close(r.mfeR, (100 - 97) / 2));
});

// ── Finer bars ──

test('finer bars: a weekly stop gapped through on a Wednesday fills at that open; without them the conservative stop level is booked', () => {
  // Weekly bars: the limit for week 1 is 100, ATR 2 → stop 98.
  const weeks = [bar('2026-W01', 101, 102, 100.5, 101, { first: '2026-01-05', last: '2026-01-09' }),
    bar('2026-W02', 100.8, 101.5, 99.5, 100.6, { first: '2026-01-12', last: '2026-01-16' }),
    bar('2026-W03', 100.6, 101, 96.4, 97, { first: '2026-01-19', last: '2026-01-23' })];
  const days: Record<number, Bar[]> = {
    2: [bar('2026-01-19', 100.6, 101, 100.2, 100.4), bar('2026-01-20', 100.4, 100.6, 100, 100.1), bar('2026-01-21', 97.2, 97.6, 96.4, 96.8), bar('2026-01-22', 96.8, 97.3, 96.6, 97), bar('2026-01-23', 97, 97.1, 96.8, 97)],
  };
  const c: SimInput = { bars: weeks, ema: [100, 100.1, 100.2], fill: { t: 1, side: 'long', limit: 100, atr14: 2 }, timeframe: 'W', costs: NO_COSTS };
  const coarse = T.simulate(c);
  assert.ok(coarse);
  assert.equal(coarse.exitReason, 'hard-stop');
  assert.equal(coarse.exitPx, 98, 'one weekly bar can only say the stop was reached');
  assert.equal(coarse.finerUsed, false);
  const fine = T.simulate({ ...c, finer: (j) => days[j] ?? null });
  assert.ok(fine);
  assert.equal(fine.exitPx, 97.2, 'Wednesday opened through the stop');
  assert.equal(fine.finerUsed, true);
});

test('finer bars: excursions follow the order inside the bar; the default never counts a high that may follow the fill or the stop', () => {
  // Entry bar: opens 101, falls to 99.5 (fill at 100), then rallies to 103 and closes 102.
  const c = longCase([bar('d1', 101, 103, 99.5, 102), bar('d2', 102, 104, 97.5, 98.5)], [100.4]);
  const coarse = sim(c);
  assert.ok(coarse);
  assert.equal(coarse.exitReason, 'hard-stop');
  assert.ok(close(coarse.mfeR, (102 - 100) / 2), 'entry bar: only its close counts (its high may predate the fill); the stop bar: only its open');
  const sub: Record<number, Bar[]> = {
    1: [bar(1, 101, 101.2, 99.5, 99.8), bar(2, 99.8, 103, 99.7, 102)], // filled in the first, the high after
    2: [bar(3, 102, 104, 101.5, 103.8), bar(4, 103.8, 103.9, 97.5, 98.5)], // the high, then the stop
  };
  const fine = sim(c, { finer: (j) => sub[j] ?? null });
  assert.ok(fine);
  assert.equal(fine.exitReason, 'hard-stop');
  assert.equal(fine.exitPx, 98);
  assert.ok(close(fine.mfeR, (104 - 100) / 2), 'with the order known, the 104 high came before the stop');
  // Stop first, then the high: the finer path keeps the high out.
  const sub2: Record<number, Bar[]> = { ...sub, 2: [bar(3, 102, 102.2, 97.5, 98), bar(4, 98, 104, 97.8, 98.5)] };
  const fine2 = sim(c, { finer: (j) => sub2[j] ?? null });
  assert.ok(fine2);
  assert.ok(close(fine2.mfeR, (103 - 100) / 2));
  // A finer path that never fills (inconsistent with its parent) is ignored for that bar.
  const bad = sim(c, { finer: (j) => (j === 1 ? [bar(1, 101, 103, 100.5, 102)] : null) });
  assert.ok(bad);
  assert.equal(bad.entryPx, 100);
  assert.ok(close(bad.mfeR, coarse.mfeR));
});

test('finer bars are used only when they reconcile with their bar; otherwise the bar itself decides (a stop the finer bars miss)', () => {
  // The review's case: a daily bar with a low of 97.5 under the 98 stop, offered 15m bars that end at noon with a low of 99.6.
  const c = longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 100.5, 101, 97.5, 98.2)], [100.2]);
  const day = '2026-11-23';
  const m = (hm: string, o: number, h: number, l: number, cl: number) => {
    const start = EW.etWallToUtcMs(day, hm);
    return bar(start, o, h, l, cl, { start, end: start + 15 * 60_000, session: day });
  };
  const morning = [m('09:30', 100.5, 101, 100.1, 100.3), m('09:45', 100.3, 100.6, 99.8, 99.9), m('11:45', 99.9, 100.2, 99.6, 99.8)];
  const r = sim(c, { finer: (j) => (j === 2 ? morning : null) });
  assert.ok(r);
  assert.equal(r.exitReason, 'hard-stop', 'the bar\'s own low reached the stop');
  assert.equal(r.exitPx, 98);
  assert.equal(r.finerUsed, false);
  assert.equal(r.finerRejected, 1);
  assert.equal(T.finerAgrees(c.bars[2], morning, 0.01), false);
  // A full session that reconciles is used.
  const full = [m('09:30', 100.5, 101, 100.1, 100.3), m('12:00', 100.3, 100.4, 97.5, 97.8), m('15:45', 97.8, 98.4, 97.7, 98.2)];
  assert.equal(T.finerAgrees(c.bars[2], full, 0.01), true);
  const used = sim(c, { finer: (j) => (j === 2 ? full : null) });
  assert.equal(used?.finerUsed, true);
  assert.equal(used?.finerRejected, 0);
  assert.equal(used?.exitReason, 'hard-stop');
  // Within a tick is close enough; two ticks off is not; a daily-family parent needs its first and last session.
  assert.equal(T.finerAgrees(bar('p', 100, 101, 99, 100.5), [bar('a', 100.01, 101, 99.01, 100.5)], 0.01), true);
  assert.equal(T.finerAgrees(bar('p', 100, 101, 99, 100.5), [bar('a', 100, 101, 99.02, 100.5)], 0.01), false);
  const week = bar('W', 100, 101, 99, 100.5, { first: '2026-01-05', last: '2026-01-09' });
  assert.equal(T.finerAgrees(week, [bar('2026-01-05', 100, 101, 99, 100.5, { first: '2026-01-05', last: '2026-01-08' })], 0.01), false, 'stops a day short');
  assert.equal(T.finerAgrees(week, [], 0.01), false);
});

test('partial bars: the simulator never walks a bar still in progress', () => {
  const rest = [bar('b1', 101, 101.5, 99.5, 100.5), bar('b2', 100.5, 103, 100.2, 102.5), bar('b3', 102.5, 102.6, 95, 96, { partial: true })];
  const r = sim(longCase(rest, [100.1, 100.6]));
  assert.ok(r);
  assert.equal(r.exitReason, 'end-of-data', 'the partial bar\'s stop and close-through are not read');
  assert.equal(r.exitBar, 2);
  assert.equal(r.exitPx, 102.5);
  assert.equal(sim({ ...longCase(rest, [100.1, 100.6]), fill: { t: 3, side: 'long', limit: 100, atr14: 2 } }), null, 'no fill on a partial bar');
});

test('finer bars: a weekly limit filled by a Wednesday gap under it fills at that open', () => {
  const weeks = [bar('W1', 101, 102, 100.5, 101, { first: '2026-01-05', last: '2026-01-09' }),
    bar('W2', 101, 101.5, 99, 100.8, { first: '2026-01-12', last: '2026-01-16' })];
  const days = [bar('2026-01-12', 101, 101.5, 100.6, 100.8), bar('2026-01-13', 100.8, 101, 100.5, 100.6), bar('2026-01-14', 99.4, 100.2, 99, 100), bar('2026-01-15', 100, 100.9, 99.8, 100.7), bar('2026-01-16', 100.7, 101, 100.5, 100.8)];
  const c: SimInput = { bars: weeks, ema: [100, 100.1], fill: { t: 1, side: 'long', limit: 100, atr14: 2 }, timeframe: 'W', costs: NO_COSTS };
  assert.equal(T.simulate(c)?.entryPx, 100, 'one weekly bar: at the limit');
  const fine = T.simulate({ ...c, finer: (j) => (j === 1 ? days : null) });
  assert.equal(fine?.entryPx, 99.4);
  assert.equal(fine?.entryGap, true);
});

// ── Costs ──

test('costs: stocks 2 bps at a D+ close, 5 bps on intraday market exits and on stops, $0.005 a share each side', () => {
  const rest = [bar('b1', 101, 101.5, 99.5, 100.5), bar('b2', 100.5, 103, 100.2, 102.5), bar('b3', 102.5, 102.6, 100.1, 100.3), bar('b4', 99.7, 100.4, 99.2, 100)];
  const ema = [100.1, 100.6, 100.55];
  const d = T.simulate(longCase(rest, ema));
  assert.ok(d);
  const dCost = 100.3 * 2 / 1e4 + 2 * 0.005;
  assert.ok(close(d.costR, dCost / 2));
  assert.ok(close(d.rNet, d.rGross - d.costR));
  assert.ok(close(d.rNet, (100.3 - 100 - dCost) / 2));
  const m = T.simulate({ ...longCase(rest, ema), timeframe: '60m' });
  assert.ok(m);
  assert.ok(close(m.costR, (99.7 * 5 / 1e4 + 0.01) / 2), 'next-open market exit: 5 bps');
  const s = T.simulate(longCase([bar('d1', 101, 101.5, 99.5, 100.5), bar('d2', 96.5, 97, 95, 96)], [100.2]));
  assert.ok(s);
  assert.ok(close(s.costR, (96.5 * 5 / 1e4 + 0.01) / 2), 'stop: 5 bps beyond the gapped open');
  assert.ok(close(s.rNet, (96.5 - 100 - (96.5 * 5 / 1e4 + 0.01)) / 2));
  // The intraday 15:55 flat is a market-on-close-style exit: the close rate, 2 bps.
  const day = '2026-11-23';
  const b15 = (hm: string, o: number, h: number, l: number, c: number) => {
    const start = EW.etWallToUtcMs(day, hm);
    return bar(start, o, h, l, c, { start, end: start + 15 * 60_000, session: day });
  };
  const flat = T.simulate({
    bars: [b15('15:15', 101, 101.5, 100.5, 101), b15('15:30', 101, 101.4, 99.8, 100.6), b15('15:45', 100.6, 101.8, 100.4, 101.6)],
    ema: [100, 100.1, 100.3], fill: { t: 1, side: 'long', limit: 100, atr14: 2 }, timeframe: '15m', variant: { intraday: 'flat' },
  });
  assert.ok(flat);
  assert.equal(flat.exitReason, 'eod');
  assert.ok(close(flat.costR, (101.6 * 2 / 1e4 + 0.01) / 2), 'eod: 2 bps');
});

test('costs: futures 1 tick on every exit and $2.50 a contract each side, in points over the point value', () => {
  const es = T.FUTURES_CONTRACTS['/ES'];
  const bars = [bar('d0', 5010, 5020, 5005, 5012), bar('d1', 5012, 5015, 4995, 5008), bar('d2', 5008, 5040, 5004, 5035), bar('d3', 5035, 5036, 4990, 4996)];
  const r = T.simulate({
    bars, ema: [5000, 5002, 5006, 5005], fill: { t: 1, side: 'long', limit: 5000, atr14: 20 }, timeframe: 'D',
    instrument: { kind: 'future', tick: es.tick, pointValue: es.pointValue },
  });
  assert.ok(r);
  assert.equal(r.exitPx, 4996);
  const costPts = 0.25 + (2 * 2.5) / 50;
  assert.ok(close(r.costR, costPts / 20));
  assert.ok(close(r.rNet, (4996 - 5000 - costPts) / 20));
  // Contracts: D max loss $3,000 / (20 points × $50) = 3.
  assert.equal(r.shares, 3);
  assert.equal(r.rUsd, 3000);
  assert.ok(close(r['pnl$'], Math.round(((4996 - 5000 - costPts) * 50 * 3) * 100) / 100));
});

test('contract table: point values agree with src/config/constants multipliers (TradeStation quotes /6J per 100 yen)', () => {
  for (const [root, spec] of Object.entries(T.FUTURES_CONTRACTS)) {
    const m = K.getFuturesMultiplier(root);
    if (root === '/6J') assert.equal(spec.pointValue * K.TS_QUOTE_SCALE['/JY'], m, root);
    else assert.equal(spec.pointValue, m, root);
    assert.ok(spec.tick > 0);
  }
  assert.deepEqual(T.contractOf('NVDA', 'stock'), { tick: 0.01, pointValue: 1 });
  assert.equal(T.contractOf('/ES', 'future')?.tick, 0.25);
  assert.equal(T.contractOf('/XX', 'future'), null);
});

// ── R and sizing ──

test('R math: 1R = k·ATR a share; shares = floor(max loss / 1R) from the owner’s per-timeframe table; pnl$ = rNet × R$', () => {
  const rest = [bar('b1', 101, 101.5, 99.5, 100.5), bar('b2', 100.5, 103, 100.2, 102.5), bar('b3', 102.5, 102.6, 100.1, 100.3)];
  const ema = [100.1, 100.6];
  const table = { '15m': 1000, '60m': 2000, '240m': 2000, D: 3000, W: 5000, M: 5000, Q: 5000 } as const;
  assert.deepEqual(T.SPEC.maxLossUsd, table);
  for (const [tf, maxLoss] of Object.entries(table) as [keyof typeof table, number][]) {
    const r = T.simulate({ ...longCase(rest, ema), timeframe: tf });
    assert.ok(r, tf);
    assert.equal(r.riskPerUnit, 2);
    assert.equal(r.shares, Math.floor(maxLoss / 2), tf);
    assert.equal(r.rUsd, maxLoss);
    assert.ok(Math.abs(r['pnl$'] - r.rNet * r.rUsd) <= 0.006, tf);
  }
  // k = 1.5 with ATR 2: 1R = $3 a share → 1,000 shares on D.
  const k = T.simulate({ ...longCase(rest, ema), variant: { stopK: 1.5 } });
  assert.equal(k?.riskPerUnit, 3);
  assert.equal(k?.shares, 1000);
  assert.equal(k?.stopPx, 97);
  // A max loss below 1R: no shares, the R still stands.
  const tiny = T.simulate({ ...longCase(rest, ema), maxLossUsd: 1 });
  assert.equal(tiny?.shares, 0);
  assert.equal(tiny?.['pnl$'], 0);
  assert.ok(Number.isFinite(tiny?.rNet));
  // Invalid inputs: no ATR, no fill bar.
  assert.equal(T.simulate({ ...longCase(rest, ema), fill: { t: 1, side: 'long', limit: 100, atr14: NaN } }), null);
  assert.equal(T.simulate({ ...longCase(rest, ema), fill: { t: 9, side: 'long', limit: 100, atr14: 2 } }), null);
});

test('spec: a stable hash over the canonical JSON of every parameter; the primary and the enumerated variants', () => {
  const h = T.specHash();
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(T.specHash(), h);
  const json = T.specJson();
  assert.deepEqual(JSON.parse(json).primary, { band: 0, exit: 'X1', fill: 'trade-through', intraday: 'carry', minSlope: 'off', stopK: 1 });
  assert.equal(T.canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
  assert.deepEqual(T.VARIANT_AXES.band, [0, 0.005]);
  assert.deepEqual(T.VARIANT_AXES.stopK, [1, 0.5, 1.5, 2]);
  assert.deepEqual(T.VARIANT_AXES.fill, ['trade-through', 'touch']);
  assert.deepEqual(T.VARIANT_AXES.exit, ['X1', 'X2']);
  assert.deepEqual(T.VARIANT_AXES.intraday, ['carry', 'flat']);
  assert.deepEqual(T.VARIANT_AXES.minSlope, ['off', 'atr']);
  assert.equal(T.variantKey(T.PRIMARY), 'b0|tt|X1|carry|k1|s-off');
  assert.ok(Object.isFrozen(T.SPEC) && Object.isFrozen(T.SPEC.maxLossUsd) && Object.isFrozen(T.VARIANT_AXES.band));
  assert.equal(JSON.parse(json).version, T.SPEC_VERSION);
});

test('codeHash: sha256 over the strategy folder’s .ts sources (LF-normalized, sorted) and the spec version; checked on a fixture copy', () => {
  const src = T.STRATEGY_SOURCE_DIR;
  assert.ok(fs.existsSync(path.join(src, 'spec.ts')), 'the real source folder');
  const h = T.codeHash();
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(T.codeHash(), h, 'stable');
  const fixture = fs.mkdtempSync(path.join(dir, 'code-'));
  const names = fs.readdirSync(src).filter((f) => f.endsWith('.ts'));
  assert.ok(names.includes('detector.ts') && names.includes('fingerprint.ts'));
  for (const f of names) fs.copyFileSync(path.join(src, f), path.join(fixture, f));
  assert.equal(T.codeHash(fixture), h, 'a copy hashes the same');
  // CRLF line endings and a BOM: the same.
  const det = path.join(fixture, 'detector.ts');
  const text = fs.readFileSync(det, 'utf8');
  fs.writeFileSync(det, '\uFEFF' + text.replace(/\r?\n/g, '\r\n'));
  assert.equal(T.codeHash(fixture), h, 'line endings and a BOM do not count');
  // Files that aren't top-level .ts sources don't count.
  fs.writeFileSync(path.join(fixture, 'NOTES.md'), 'x');
  fs.mkdirSync(path.join(fixture, 'sub'));
  fs.writeFileSync(path.join(fixture, 'sub', 'extra.ts'), 'export const x = 1;');
  assert.equal(T.codeHash(fixture), h);
  // One character of code does.
  fs.writeFileSync(det, text.replace('TICK_EPS = 1e-6', 'TICK_EPS = 1e-5'));
  assert.notEqual(T.codeHash(fixture), h);
  fs.writeFileSync(det, text);
  assert.equal(T.codeHash(fixture), h);
  fs.writeFileSync(path.join(fixture, 'zz-new.ts'), 'export {};');
  assert.notEqual(T.codeHash(fixture), h, 'a new source file');
  const fp = T.fingerprint();
  assert.deepEqual(fp, { specVersion: T.SPEC_VERSION, specHash: T.specHash(), codeHash: h });
  assert.throws(() => T.codeHash(path.join(fixture, 'sub', 'none')), /ENOENT|no \.ts/);
});

test('price modes: the research mode trades through 1 bp of the limit and pays commission in bps of notional; the live mode keeps $0.01 and $0.005 a share', () => {
  const bar = (time: string, open: number, high: number, low: number, close: number) => ({ time, open, high, low, close, volume: 1e6, first: time, last: time });
  const bars = [bar('2020-01-02', 10.2, 10.3, 10.1, 10.2), bar('2020-01-03', 10.05, 10.1, 9.998, 10.04), bar('2020-01-06', 10.05, 10.1, 9.9, 9.95)];
  const ema = [10, 10, 10];
  const fill = { t: 1, side: 'long' as const, limit: 10, atr14: 0.2 };
  // 9.998 is two ticks through in the research mode (1 bp = 0.001), not even one in the live mode ($0.01).
  assert.equal(T.simulate({ bars, ema, fill, timeframe: 'D', instrument: T.STOCK_INSTRUMENT }), null);
  const r = T.simulate({ bars, ema, fill, timeframe: 'D', instrument: T.RESEARCH_STOCK_INSTRUMENT })!;
  assert.ok(r, 'filled in the research mode');
  assert.equal(r.exitReason, 'close-through');
  assert.equal(r.stopPx, 9.8, 'the research stop is the exact level');
  const slip = (9.95 * T.SPEC.costs.stock.closeBps) / 1e4;
  const commission = ((10 + 9.95) * T.SPEC.costs.stock.commissionBpsPerSide) / 1e4;
  assert.ok(Math.abs(r.costR - (slip + commission) / r.riskPerUnit) < 1e-12, `${r.costR}`);
  // The same trade at $0.005 a share would have cost ~10x the commission.
  assert.ok(commission / r.riskPerUnit < (2 * T.SPEC.costs.stock.perShareUsd) / r.riskPerUnit / 4);
  // The grid: research limits are the exact level; live limits round down to the cent.
  assert.equal(T.roundToGrid(10.123456, T.tickAt(0.01, 1, 10.123456), 1, 'long'), 10.123456);
  assert.equal(T.roundToGrid(10.123456, 0.01, undefined, 'long'), 10.12);
  assert.ok(Math.abs(T.tickAt(0.01, 1, 250) - 0.025) < 1e-12);
  assert.deepEqual(T.SPEC.priceModes.live.stockTick, 0.01);
});

test('finer bars in the research mode reconcile within max($0.01, 1 bp of the price): a cent of rounding below $100 is accepted, more is not', () => {
  const bar = (time: string, open: number, high: number, low: number, close: number) => ({ time, open, high, low, close, volume: 1e6, first: time, last: time });
  const recon = T.SPEC.priceModes.research.reconcile;
  assert.deepEqual(recon, { minUsd: 0.01, bps: 1 });
  const tk20 = T.tickAt(0.01, 1, 20); // 1 bp of $20 = $0.002
  // $20 stock: a daily close and its last finer close a cent apart (5 bp) agree in the research mode, not on 1 bp alone.
  const p20 = bar('2020-01-02', 20, 20.5, 19.5, 20.2);
  const k20 = [bar('2020-01-02', 20.01, 20.5, 19.5, 20.19)];
  assert.equal(T.finerAgrees(p20, k20, tk20), false, '1 bp alone rejects a cent of rounding');
  assert.equal(T.finerAgrees(p20, k20, tk20, recon), true, 'the research tolerance accepts it');
  assert.equal(T.finerAgrees(p20, [bar('2020-01-02', 20, 20.5, 19.52, 20.2)], tk20, recon), false, 'two cents off at $20 is not rounding');
  // $500 stock: 1 bp is $0.05, so 4 cents off still agrees in the research mode; the live $0.01 tick would reject it.
  const p500 = bar('2020-01-02', 500, 505, 495, 502);
  const k500 = [bar('2020-01-02', 500, 505, 495.04, 502)];
  assert.equal(T.finerAgrees(p500, k500, 0.01), false);
  assert.equal(T.finerAgrees(p500, k500, T.tickAt(0.01, 1, 500), recon), true);
  assert.equal(T.finerAgrees(p500, [bar('2020-01-02', 500, 505, 494.9, 502)], T.tickAt(0.01, 1, 500), recon), false, '10 cents at $500 is 2 bp');
  // Through simulate: the research instrument walks the finer bars that are a cent off; a tighter tolerance would have used the bar alone.
  const bars = [bar('2020-01-02', 20.4, 20.5, 20.3, 20.4), bar('2020-01-03', 20.3, 20.35, 19.7, 20.1), bar('2020-01-06', 20.1, 20.2, 19.9, 19.95)];
  const finer = (j: number) => (j === 1 ? [bar('2020-01-03', 20.31, 20.35, 20.05, 20.08), bar('2020-01-03', 20.08, 20.2, 19.7, 20.11)] : null);
  const r = T.simulate({ bars, ema: [20, 20, 20], fill: { t: 1, side: 'long', limit: 20, atr14: 0.5 }, timeframe: 'D', instrument: T.RESEARCH_STOCK_INSTRUMENT, finer })!;
  assert.ok(r);
  assert.equal(r.finerUsed, true, 'reconciled within a cent');
  assert.equal(r.finerRejected, 0);
});
