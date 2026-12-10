import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DailyBar } from '../src/ideas/types';
import type { Inputs, State } from '../src/bottom-watch/math';

// Detectors are pure, but the monitor and the AAII log touch getDb(): keep
// every src import dynamic, behind a scratch database (a hoisted static import
// once ran a test file against the live DB).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-bottom-watch-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
const M = () => import('../src/bottom-watch/math');
const C = () => import('../src/bottom-watch/config');

/** Weekday dates from 2000-01-03. */
function dates(n: number, from = '2000-01-03'): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T12:00:00Z`);
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
/** Bars from closes: open = close, high/low ±0.5, volume 1000; `patch` overrides any bar's fields. */
function bars(closes: number[], patch: Record<number, Partial<DailyBar>> = {}, ds = dates(closes.length)): DailyBar[] {
  return closes.map((c, i) => ({ date: ds[i], open: c, high: c + 0.5, low: c - 0.5, close: c, volume: 1000, ...patch[i] }));
}
const flat = (n: number, v = 100) => new Array<number>(n).fill(v);
function inputs(spy: DailyBar[], extra: Partial<Inputs> & { bars?: Record<string, DailyBar[]> } = {}): Inputs {
  return { spy, bars: extra.bars ?? {}, aaii: extra.aaii ?? [], oas: extra.oas ?? [], breadth: extra.breadth ?? [] };
}
async function run(inp: Inputs, cfgPatch: (c: import('../src/bottom-watch/config').BottomWatchConfig) => void = () => {}) {
  const { computeSignals } = await M();
  const { DEFAULT_CONFIG } = await C();
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfgPatch(cfg);
  return computeSignals(inp, cfg);
}
const last = (s: (State | null)[]) => s[s.length - 1];

test('config: the committed file loads clean; a bad value keeps its default and says so', async () => {
  const { loadConfig, mergeConfig, DEFAULT_CONFIG, parseClock } = await C();
  const { config, problems } = loadConfig();
  assert.deepEqual(problems, []);
  assert.equal(config.sectors.symbols.length, 22);
  assert.equal(config.mcclellan.fire, -80);
  const p: string[] = [];
  const m = mergeConfig(DEFAULT_CONFIG, { yen: { fire: 'lots', near: -0.025 }, sectors: { symbols: [] } }, '', p);
  assert.equal(m.yen.fire, -0.03);
  assert.equal(m.yen.near, -0.025);
  assert.equal(m.sectors.symbols.length, 22);
  assert.equal(p.length, 2);
  assert.equal(parseClock('17:15'), 1035);
  assert.equal(parseClock('5pm'), null);
});

test('#1 blowout: all three parts fire, two are near, one is no', async () => {
  const day = (p: Partial<DailyBar>) => bars(flat(60), { 59: { volume: 1000, low: 99.6, high: 100.5, close: 100, ...p } });
  assert.equal(last((await run(inputs(day({ volume: 2500, low: 98, high: 101, close: 100.6 })))).out.blowout.states), 'fired');
  const near = await run(inputs(day({ volume: 2500, low: 98, high: 101, close: 98.5 })));
  assert.equal(last(near.out.blowout.states), 'near');
  assert.match(near.out.blowout.describe(59), /^SPY volume 2\.5× average; broke the prior low; closed at 17% of the day's range$/);
  assert.equal(last((await run(inputs(day({})))).out.blowout.states), 'no');
});

test('#2 sector washouts: a share of the names trading; volume-only names listed apart', async () => {
  const syms = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const wash = { open: 100, high: 100.5, low: 96, close: 96, volume: 3000 };
  const mk = (washed: number) => {
    const b: Record<string, DailyBar[]> = {};
    syms.forEach((s, k) => { b[s] = bars(flat(60), k < washed ? { 59: wash } : k === 7 ? { 59: { volume: 3000 } } : {}); });
    return b;
  };
  const cfg = (c: import('../src/bottom-watch/config').BottomWatchConfig) => { c.sectors.symbols = syms; c.sectors.fireCount = 2; c.sectors.nearCount = 1; };
  const two = await run(inputs(bars(flat(60)), { bars: mk(2) }), cfg);
  assert.equal(last(two.out.sectorWashouts.states), 'fired');
  assert.equal(two.out.sectorWashouts.describe(59), '2 of 8 (A, B); volume only: H');
  assert.equal(last((await run(inputs(bars(flat(60)), { bars: mk(1) }), cfg)).out.sectorWashouts.states), 'near');
  assert.equal(last((await run(inputs(bars(flat(60)), { bars: mk(0) }), cfg)).out.sectorWashouts.states), 'no');
  // Too few names with a reading: not scored.
  const few = await run(inputs(bars(flat(60)), { bars: { A: bars(flat(60)) } }), cfg);
  assert.equal(last(few.out.sectorWashouts.states), null);
  // A name whose bars stop a session short is lagging (not downloaded yet): the day isn't scored on the rest.
  const lag = { ...mk(2), H: bars(flat(59)) };
  const lagged = await run(inputs(bars(flat(60)), { bars: lag }), cfg);
  assert.equal(last(lagged.out.sectorWashouts.states), null);
  assert.equal(lagged.out.sectorWashouts.states[58], 'no');
});

test('#3 / #17 NYSE 90% days: down-volume and up-volume shares', async () => {
  const mk = (u: number, d: number) => ({ $UVOL: bars([50, u]), $DVOL: bars([50, d]) });
  const down = await run(inputs(bars([100, 100]), { bars: mk(8, 92) }));
  assert.equal(down.out.down90.states[1], 'fired');
  assert.equal(down.out.up90.states[1], 'no');
  assert.equal(down.out.down90.describe(1), 'NYSE up-volume 8% (down 92%)');
  assert.equal((await run(inputs(bars([100, 100]), { bars: mk(15, 85) }))).out.down90.states[1], 'near');
  const up = await run(inputs(bars([100, 100]), { bars: mk(92, 8) }));
  assert.equal(up.out.up90.states[1], 'fired');
  assert.equal((await run(inputs(bars([100, 100]), { bars: mk(85, 15) }))).out.up90.states[1], 'near');
});

test('#4 breadth washout: ratio-adjusted McClellan thresholds and zones', async () => {
  const { mcclellanRatio, mcclellanZone } = await M();
  const { DEFAULT_CONFIG } = await C();
  assert.ok(mcclellanRatio(flat(60, 1500), flat(60, 1500)).slice(38).every((x) => Math.abs(x) < 1e-9), 'even breadth reads 0');
  const run3 = (bad: number) => {
    const a = [...flat(80, 1500), ...flat(bad, 500)];
    const d = [...flat(80, 1500), ...flat(bad, 2500)];
    return run(inputs(bars(flat(a.length)), { bars: { $ADV: bars(a), $DECL: bars(d) } }));
  };
  const deep = await run3(3);
  assert.equal(last(deep.out.breadthWashout.states), 'fired');
  assert.match(deep.out.breadthWashout.describe(82), /^McClellan −8\d \(NYSE, ratio-adjusted\), zone WASHED$/);
  assert.equal(last((await run3(2)).out.breadthWashout.states), 'near');
  assert.equal(last((await run3(0)).out.breadthWashout.states), 'no');
  // A session with no counts (0 advances, 0 declines) is left out, not turned into a NaN that ends the series.
  const a = [...flat(40, 1500), 0, ...flat(39, 1500), ...flat(3, 500)];
  const d = [...flat(40, 1500), 0, ...flat(39, 1500), ...flat(3, 2500)];
  const gap = await run(inputs(bars(flat(a.length)), { bars: { $ADV: bars(a), $DECL: bars(d) } }));
  assert.equal(gap.out.breadthWashout.states[40], null);
  assert.equal(last(gap.out.breadthWashout.states), 'fired');
  assert.ok(gap.out.zweig.states.slice(41).every((s) => s !== null), 'Zweig carries on past the empty session');
  const z = DEFAULT_CONFIG.mcclellan.zones;
  assert.deepEqual([-90, -74, 0, 60].map((x) => mcclellanZone(x, z)), ['WASHED', 'WEAK', 'NEUTRAL', 'STRONG']);
});

test('#5 VIX curve: back under 1 after two closes over fires; armed in backwardation, near within 5% of 1', async () => {
  const mk = (ratios: number[]) => run(inputs(bars(flat(ratios.length)), { bars: { '$VIX.X': bars(ratios.map((r) => 20 * r)), '$VIX3M.X': bars(flat(ratios.length, 20)) } }));
  const base = flat(20, 0.9);
  assert.equal(last((await mk([...base, 1.05, 1.08, 1.02, 0.97])).out.vixCurve.states), 'fired');
  assert.equal(last((await mk([...base, 1.05, 1.03])).out.vixCurve.states), 'near');
  assert.equal(last((await mk([...base, 1.10, 1.12])).out.vixCurve.states), 'armed', 'deep backwardation: waiting for the trigger');
  assert.equal(last((await mk([...base, 1.10])).out.vixCurve.states), 'no', 'one close over 1 is not a run yet');
  assert.equal(last((await mk([...base, 1.02, 0.97])).out.vixCurve.states), 'no', 'one close over 1 is not a run');
  assert.equal(last((await mk(base)).out.vixCurve.states), 'no');
  // No detector cooldown: a second roll-over four sessions after the first still fires (the record groups them).
  const twice = await mk([...base, 1.05, 1.08, 0.97, 0.95, 1.02, 1.03, 0.98]);
  assert.equal(twice.out.vixCurve.states[22], 'fired');
  assert.equal(last(twice.out.vixCurve.states), 'fired');
});

test('#6 VVIX new 20-day high / #6b VVIX rolls over from a top-tenth spike', async () => {
  const hi = (x: number) => run(inputs(bars(flat(31)), { bars: { '$VVIX.X': bars([...flat(30), x]) } }));
  assert.equal(last((await hi(105)).out.vvixHigh.states), 'fired');
  assert.equal((await hi(105)).out.vvixHigh.describe(30), 'VVIX 105, a new 20-day high');
  assert.equal(last((await hi(98)).out.vvixHigh.states), 'near');
  assert.equal(last((await hi(90)).out.vvixHigh.states), 'no');
  const roll = (x: number) => {
    const v = [...flat(272), 150, 145, 145, 145, 145, x];
    return run(inputs(bars(flat(v.length)), { bars: { '$VVIX.X': bars(v) } }));
  };
  assert.equal(last((await roll(132)).out.vvixRollover.states), 'fired');
  assert.equal(last((await roll(141)).out.vvixRollover.states), 'near');
  assert.equal(last((await roll(148)).out.vvixRollover.states), 'armed');
  // The cooldown is off: a roll-over that holds on the next session fires again, never reads near.
  const held = [...flat(272), 150, 145, 145, 145, 145, 132, 131];
  const h2 = await run(inputs(bars(flat(held.length)), { bars: { '$VVIX.X': bars(held) } }));
  assert.deepEqual(h2.out.vvixRollover.states.slice(-2), ['fired', 'fired']);
  const calm = await run(inputs(bars(flat(280)), { bars: { '$VVIX.X': bars(flat(280)) } }));
  assert.equal(last(calm.out.vvixRollover.states), 'armed', 'a flat series sits at its own 90th percentile: a spike by the rule');
});

test('#7 implied correlation: the spread from over 0 to at or under 0', async () => {
  const mk = (spreads: number[]) => run(inputs(bars(flat(spreads.length)), {
    bars: { '$COR1M.X': bars(spreads.map((s) => 30 + s)), '$COR3M.X': bars(flat(spreads.length, 30)) },
  }));
  const f = await mk([5, 3, 0]);
  assert.equal(f.out.corrFlip.states[2], 'fired');
  assert.match(f.out.corrFlip.describe(2), /^COR1M 30\.0 vs COR3M 30\.0, spread 0\.0 \(COR1M at the \d+(st|nd|rd|th) percentile since 2000\)$/);
  assert.equal((await mk([5, 3, 1.5])).out.corrFlip.states[2], 'near');
  assert.equal((await mk([5, 3, 6])).out.corrFlip.states[2], 'armed', 'COR1M well over COR3M: waiting for the flip');
  assert.equal((await mk([-1, -2, -3])).out.corrFlip.states[2], 'no');
});

test('#8 everything sold together: 1.00 fires, 0.78 is near, a split market is no', async () => {
  const SECTORS = ['XLK', 'XLF', 'XLE', 'XLI', 'XLV', 'XLY', 'XLP', 'XLU', 'XLB'];
  const toCloses = (rets: number[]) => { const c = [100]; for (let t = 1; t < rets.length; t++) c.push(c[t - 1] * (1 + rets[t])); return c; };
  const ra = Array.from({ length: 40 }, (_, t) => 0.01 * Math.sin(t));
  const mk = (other: number[], nOther: number) => {
    const b: Record<string, DailyBar[]> = {};
    SECTORS.forEach((s, k) => { b[s] = bars(toCloses(k < SECTORS.length - nOther ? ra : other)); });
    return run(inputs(bars(flat(40)), { bars: b }));
  };
  const all = await mk(ra, 0);
  assert.equal(last(all.out.sectorCorr.states), 'fired');
  assert.equal(all.out.sectorCorr.describe(39), 'sector 10-day correlation 1.00');
  // One name uncorrelated with the other eight over the last 10 returns: (28 pairs at 1 + 8 at 0) / 36 = 0.78.
  const w = ra.slice(30);
  const mean = (x: number[]) => x.reduce((s, v) => s + v, 0) / x.length;
  const ac = w.map((v) => v - mean(w));
  const v = Array.from({ length: 10 }, (_, t) => 0.01 * Math.cos(2.7 * t));
  const k = v.reduce((s, x, t) => s + x * ac[t], 0) / ac.reduce((s, x) => s + x * x, 0);
  const orth = [...ra.slice(0, 30), ...v.map((x, t) => x - k * ac[t])];
  const near = await mk(orth, 1);
  assert.equal(last(near.out.sectorCorr.states), 'near');
  assert.equal(near.out.sectorCorr.describe(39), 'sector 10-day correlation 0.78');
  // Four names moving opposite to five: (10 + 6 − 20) / 36 < 0.
  assert.equal(last((await mk(ra.map((x) => -x), 4)).out.sectorCorr.states), 'no');
});

test('#9 carry: armed after a 3% AUDJPY drop, fired on AUDJPY up and USDMXN down the same day', async () => {
  const aud = (lastV: number) => [...flat(21), 99, 98, 97, 96.5, 96, lastV];
  const mk = (a: number, mxnLast: number, drop = true) => run(inputs(bars(flat(27)), {
    bars: { AUDJPY: bars(drop ? aud(a) : flat(27)), USDMXN: bars([...flat(26, 18), mxnLast]) },
  }));
  const f = await mk(96.5, 17.9);
  assert.equal(last(f.out.carry.states), 'fired');
  assert.match(f.out.carry.describe(26), /^AUDJPY \+0\.5% \(5-day −2\.5%\); USDMXN −0\.6%/);
  assert.equal(last((await mk(96.5, 18.1)).out.carry.states), 'near');
  assert.equal(last((await mk(95.5, 18.1)).out.carry.states), 'armed');
  assert.equal(last((await mk(0, 17.9, false)).out.carry.states), 'no');
});

test('#10 yen spike: USDJPY over three sessions', async () => {
  const mk = (xs: number[]) => run(inputs(bars(flat(xs.length)), { bars: { USDJPY: bars(xs) } }));
  const f = await mk([...flat(7, 150), 149, 147, 145.4]);
  assert.equal(last(f.out.yen.states), 'fired');
  assert.equal(f.out.yen.describe(9), 'USDJPY 145.40, −3.1% over 3 days');
  assert.equal(last((await mk([...flat(7, 150), 149, 148, 147])).out.yen.states), 'near');
  assert.equal(last((await mk([...flat(7, 150), 150, 150, 149])).out.yen.states), 'no');
  // Forex closes at 5 PM ET, after SPY: the record counts a firing from the next SPY close.
  const early = await mk([...flat(7, 150), 149, 147, 145.4, 145.4, 145.4]);
  assert.equal(early.out.yen.states[9], 'fired');
  const rec = early.out.yen.record!;
  assert.equal(rec.from, early.out.yen.states.findIndex((s) => s !== null) + 1);
  assert.deepEqual([rec.flags[9], rec.flags[10]], [false, true]);
  assert.match(rec.note, /next SPY close/);
});

test('#11 gold: armed while GLD and SPY fall together, fired when GLD turns up on a down SPY day', async () => {
  const down = Array.from({ length: 20 }, (_, i) => 100 * (1 - 0.01 * Math.max(0, i - 10)));
  const mk = (gLast: number) => run(inputs(bars([...down, down[19] - 1]), { bars: { GLD: bars([...down, gLast]) } }));
  assert.equal(last((await mk(down[19] + 0.5)).out.gold.states), 'fired');
  assert.equal(last((await mk(down[19] - 0.5)).out.gold.states), 'armed');
  const calm = await run(inputs(bars(flat(21)), { bars: { GLD: bars(flat(21)) } }));
  assert.equal(last(calm.out.gold.states), 'no');
});

test('#12 gap-down: opened ≥ 1% lower and closed above the open; near above the midpoint', async () => {
  const mk = (p: Partial<DailyBar>) => run(inputs(bars([100, 100], { 1: p })));
  const f = await mk({ open: 98.5, high: 99.5, low: 98, close: 99.2 });
  assert.equal(f.out.gapDown.states[1], 'fired');
  assert.equal(f.out.gapDown.describe(1), 'SPY opened 1.5% under the prior close and closed 0.7% above its open');
  assert.equal((await mk({ open: 98.5, high: 98.6, low: 97, close: 98.4 })).out.gapDown.states[1], 'near');
  assert.equal((await mk({ open: 98.5, high: 98.6, low: 97, close: 97.2 })).out.gapDown.states[1], 'no');
  assert.equal((await mk({ open: 99.5, high: 100, low: 99, close: 99.8 })).out.gapDown.states[1], 'no', 'a 0.5% gap is no gap-down');
});

test('#13 inverse ETFs: volume against the 50-day average; context names listed, not scored', async () => {
  const mk = (v: number, ctx = 1000) => run(inputs(bars(flat(51)), { bars: { SH: bars(flat(51), { 50: { volume: v } }), TQQQ: bars(flat(51), { 50: { volume: ctx } }) } }));
  const f = await mk(2500, 3000);
  assert.equal(last(f.out.inverse.states), 'fired');
  assert.equal(f.out.inverse.describe(50), 'SH 250% of average volume; TQQQ 300%');
  assert.equal(last((await mk(1600)).out.inverse.states), 'near');
  assert.equal(last((await mk(1000, 9000)).out.inverse.states), 'no', 'a context name alone fires nothing');
});

test('#14 high-beta de-gross: 15% under its 30-day high, then up two closes running', async () => {
  const hb = [...flat(35), 80, 81, 82];
  const r = await run(inputs(bars(flat(38)), { bars: { SPHB: bars(hb), SPLV: bars(flat(38)) } }));
  assert.deepEqual(r.out.degross.states.slice(35), ['armed', 'near', 'fired']);
  assert.match(r.out.degross.describe(35), /^SPHB\/SPLV −20\.0% today, 20% below its 30-day high$/);
});

test('#15 sentiment: AAII counts from the first session after its reported date', async () => {
  const ds = dates(30);
  const r = await run(inputs(bars(flat(30)), { aaii: [{ date: ds[20], bullish: 0.25, neutral: 0.23, bearish: 0.52 }] }));
  assert.equal(r.out.sentiment.states[20], null);
  assert.equal(r.out.sentiment.states[21], 'fired');
  assert.equal(r.out.sentiment.states[22], 'near');
  assert.equal(r.out.sentiment.describe(21), `AAII bears 52.0%, bulls 25.0% (${ds[20].slice(5)})`);
  const mild = await run(inputs(bars(flat(30)), { aaii: [{ date: ds[20], bullish: 0.4, neutral: 0.3, bearish: 0.3 }] }));
  assert.equal(mild.out.sentiment.states[21], 'no');
});

test('#16 Zweig: armed under 0.40, near on the way, fired over 0.615 within ten sessions', async () => {
  const x = [...flat(30, 0.3), ...flat(10, 0.9)];
  const r = await run(inputs(bars(flat(x.length)), { bars: { $ADV: bars(x.map((v) => v * 1000)), $DECL: bars(x.map((v) => (1 - v) * 1000)) } }));
  const s = r.out.zweig.states;
  assert.equal(s[29], 'armed');
  assert.equal(s[32], 'near');
  assert.equal(s[33], 'fired');
  assert.match(r.out.zweig.describe(33), /^10-day EMA 0\.63\d, from under 0\.4 4 sessions earlier: a breadth thrust$/);
  assert.equal(s[34], 'no', 'fires once, on the crossing');
});

test('#18 retest / #19 follow-through day off a selloff low', async () => {
  const cl = [...Array.from({ length: 60 }, (_, i) => 100 + i / 6), 108, 106, 104, 102, 101, 100, 103, 102.5, 101, 101.5, 103.1];
  const patch: Record<number, Partial<DailyBar>> = {
    65: { volume: 2000 },
    67: { low: 102.2 },
    68: { low: 101.5, volume: 1000 },
    70: { volume: 1500 },
  };
  const r = await run(inputs(bars(cl, patch)));
  const rt = r.out.retest;
  assert.equal(rt.states[65], 'no');
  assert.equal(rt.describe(65), 'new closing low, 100.00');
  assert.equal(rt.states[67], 'armed');
  assert.equal(rt.states[68], 'fired');
  assert.equal(rt.states[69], 'no');
  const noisy = await run(inputs(bars(cl, { ...patch, 68: { low: 101.5, volume: 2500 } })));
  assert.equal(noisy.out.retest.states[68], 'near', 'the test on more volume than the low day');
  const f = r.out.ftd;
  assert.equal(f.states[65], 'no');
  assert.equal(f.states[68], 'armed');
  assert.equal(f.describe(68), `day 3 of a rally attempt off the ${dates(66)[65].slice(5)} low 100.00`);
  assert.equal(f.states[70], 'fired', 'day 5, +2.1% on more volume');
  const quiet = await run(inputs(bars(cl, { ...patch, 70: { volume: 900 } })));
  assert.equal(quiet.out.ftd.states[70], 'near');
});

test('#18 / #19 selloff low lapses after the lookback or at a new closing high; other years carry the year', async () => {
  const { selloffLows } = await M();
  const rise = Array.from({ length: 60 }, (_, i) => 100 + i / 6);
  const drop = [108, 106, 104, 102, 101, 100];
  // Flat after the low: in force for 60 sessions, then gone.
  const flatAfter = selloffLows(bars([...rise, ...drop, ...flat(80, 101)]), 60, 0.05);
  assert.equal(flatAfter[65], 65);
  assert.equal(flatAfter[124], 65);
  assert.equal(flatAfter[125], -1);
  // A rally to a new 60-session closing high undoes the selloff.
  const rally = selloffLows(bars([...rise, ...drop, 103, 105, 107, 109, 111]), 60, 0.05);
  assert.equal(rally[68], 65);
  assert.equal(rally[70], -1);
  const r = await run(inputs(bars([...rise, ...drop, ...flat(80, 101)])));
  assert.match(r.out.retest.describe(124), /no retest within 15 sessions of the \d\d-\d\d low 100\.00/);
  assert.match(r.out.retest.describe(125), /^no selloff low/);
  // A low from the year before is dated in full (from Fri 2000-09-29 the low lands on Fri 12-29, session 67 on 2001-01-02).
  const ds68 = dates(68, '2000-09-29');
  assert.deepEqual([ds68[65], ds68[67]], ['2000-12-29', '2001-01-02']);
  const late = await run(inputs(bars([...rise, ...drop, 101, 101], {}, ds68)));
  assert.match(late.out.retest.describe(67), /^2000-12-29 low 100\.00; no 2% bounce yet/);
});

test('#20 vol normalizes: the first calm close after stress', async () => {
  const ratios = [...flat(25, 0.9), ...flat(5, 1.1)];
  const mk = (r: number, spy: number[] = flat(31)) => run(inputs(bars(spy), {
    bars: { '$VIX.X': bars([...ratios, r].map((x) => 20 * x)), '$VIX3M.X': bars(flat(31, 20)) },
  }));
  assert.equal(last((await mk(0.9)).out.volNormal.states), 'fired');
  assert.equal(last((await mk(0.97)).out.volNormal.states), 'near');
  const choppy = Array.from({ length: 31 }, (_, i) => (i % 2 ? 102 : 100));
  assert.equal(last((await mk(1.05, choppy)).out.volNormal.states), 'armed');
  // Without the session before, "the first close both hold" can't be told: no reading.
  const v3 = bars(flat(31, 20)).filter((_, i) => i !== 29);
  const gap = await run(inputs(bars(flat(31)), { bars: { '$VIX.X': bars([...ratios.slice(0, 29), 0.9, 0.9].map((x) => 20 * x)), '$VIX3M.X': v3 } }));
  assert.equal(gap.out.volNormal.states[30], null);
});

test('#21 credit: HY OAS 25 bp off its high and HYG beating SPY; the proxy threshold matches the overlap', async () => {
  const { calibrateProxy } = await M();
  const ds = dates(40);
  const oas = ds.slice(0, 35).map((d, k) => ({ date: d, value: k < 25 ? 4.0 : 3.7 }));
  const hyUp = bars(Array.from({ length: 40 }, (_, i) => 70 + i * 0.1));
  const r = await run(inputs(bars(flat(40)), { oas, bars: { HYG: hyUp } }));
  assert.equal(r.out.credit.states[27], 'fired');
  assert.match(r.out.credit.describe(27), /^HY OAS 3\.70% \(\d\d-\d\d\), 30 bp under its 20-day high 4\.00%; HYG \+0\.\d% vs SPY 0\.0% over 5 days$/);
  const flatHy = await run(inputs(bars(flat(40)), { oas, bars: { HYG: bars(flat(40, 70)) } }));
  assert.equal(flatHy.out.credit.states[27], 'near', 'the OAS leg alone');
  // HYG beating SPY is near only with OAS within 10 bp of the 25 bp threshold.
  const oasBy = (bp: number) => ds.slice(0, 35).map((d, k) => ({ date: d, value: k < 25 ? 4.0 : 4.0 - bp / 100 }));
  assert.equal((await run(inputs(bars(flat(40)), { oas: oasBy(20), bars: { HYG: hyUp } }))).out.credit.states[27], 'near');
  assert.equal((await run(inputs(bars(flat(40)), { oas: oasBy(10), bars: { HYG: hyUp } }))).out.credit.states[27], 'no', 'HYG alone beats SPY in most down weeks');
  assert.deepEqual(calibrateProxy([true, false, false, true, null], [0.05, 0.01, 0, 0.04, 0.09]), {
    threshold: 0.04, catches: 1, chanceCatch: 0.5, agreement: 1, chanceAgreement: 0.5, hits: 2, days: 4,
  });
  // Mostly-quiet overlap: agreement looks high on true negatives alone, the catch rate doesn't.
  const miss = calibrateProxy([true, false, false, false, false, false, false, false, false, false], [0, 0.1, 0, 0, 0, 0, 0, 0, 0, 0])!;
  assert.deepEqual([miss.catches, miss.agreement], [0, 0.8]);
  assert.ok(Math.abs(miss.chanceAgreement - 0.82) < 1e-12);
  assert.equal(calibrateProxy([false, false], [0.1, 0.2]), null);
});

test('#22 leadership: under 40% arms, back over 50% fires', async () => {
  const ds = dates(4);
  const breadth = [0.6, 0.38, 0.47, 0.52].map((v, k) => ({ date: ds[k], above20: null, above200: v, n200: 1800, n20: 1900 }));
  const r = await run(inputs(bars(flat(4)), { breadth }));
  assert.deepEqual(r.out.leadership.states, ['no', 'armed', 'near', 'fired']);
  assert.equal(r.out.leadership.describe(3), '52% of tracked stocks above their 200-day (1,800 names)');
});

test('status: FIRED with its date inside the window; otherwise the latest state, with lagging inputs read where they end', async () => {
  const { statusOf } = await M();
  const ds = dates(10);
  const s: (State | null)[] = ['no', 'no', 'no', 'no', 'no', 'no', 'fired', 'near', 'no', 'no'];
  assert.deepEqual(statusOf(s, ds, 5), { status: { kind: 'fired', date: ds[6] }, index: 9 });
  assert.deepEqual(statusOf(s, ds, 3), { status: { kind: 'no', date: null }, index: 9 });
  assert.deepEqual(statusOf([...s.slice(0, 8), null, null], ds, 1), { status: { kind: 'near', date: null }, index: 7 });
  assert.deepEqual(statusOf(new Array(3).fill(null), ds.slice(0, 3), 5), { status: { kind: 'na', date: null }, index: -1 });
});

test('record: episodes after 10+ quiet sessions, SPY next 5 / 20 against every session, verdicts', async () => {
  const { recordOf, forwardOf, upZ } = await M();
  const { DEFAULT_CONFIG } = await C();
  const n = 400;
  const spy = bars(Array.from({ length: n }, (_, i) => 100 + 5 * Math.sin(i / 7) + i * 0.01));
  const ds = spy.map((b) => b.date);
  const fwd = [forwardOf(spy, 5), forwardOf(spy, 20)];
  const none = recordOf(new Array(n).fill(false), 0, ds, fwd, DEFAULT_CONFIG);
  assert.equal(none!.verdict, 'none');
  const flags = new Array(n).fill(false);
  for (const i of [10, 11, 15, 40, 100]) flags[i] = true;
  const few = recordOf(flags, 0, ds, fwd, DEFAULT_CONFIG)!;
  assert.equal(few.episodes, 3, '10, 11 and 15 are one episode (gap ≤ 10); 40 and 100 are two more');
  assert.equal(few.verdict, 'too-few');
  assert.equal(few.text, 'too few to judge (3 episodes)');
  assert.equal(few.horizons[1].base.n, n - 20);
  const many = new Array(n).fill(false);
  for (let i = 0; i < n - 25; i += 22) many[i] = true;
  const rec = recordOf(many, 0, ds, fwd, DEFAULT_CONFIG)!;
  assert.equal(rec.episodes, 18);
  assert.equal(rec.independent, 18, '22 sessions apart: no two 20-session windows overlap');
  assert.ok(['better', 'no-better', 'worse'].includes(rec.verdict));
  assert.equal(rec.recent.length, 8);
  // Episodes 12 sessions apart overlap their neighbours' 20-session windows: the verdict counts every other one.
  const close = new Array(n).fill(false);
  for (let i = 0; i < n - 25; i += 12) close[i] = true;
  const thin = recordOf(close, 0, ds, fwd, DEFAULT_CONFIG)!;
  assert.equal(thin.episodes, 32);
  assert.equal(thin.independent, 16);
  const sparse = new Array(n).fill(false);
  for (let i = 0; i < 12 * 12; i += 12) sparse[i] = true;
  const t2 = recordOf(sparse, 0, ds, fwd, DEFAULT_CONFIG)!;
  assert.equal(t2.verdict, 'too-few');
  assert.equal(t2.text, 'too few to judge (6 of 12 episodes with separate windows)');
  assert.ok(Math.abs(upZ(15, 20, 0.5) - 2.236) < 1e-3);
  assert.ok(Number.isNaN(upZ(5, 5, 1)));
});

test('AAII page: rows parsed, years filled in across a new year, junk skipped, a missing table throws', async () => {
  const { parseAaiiPage } = await import('../src/bottom-watch/aaii');
  const row = (d: string, a: string, b: string, c: string) => `<tr><td>${d}</td><td>${a}</td><td>${b}</td><td>${c}</td></tr>`;
  const html = `<table><tr><td>Reported Date</td><td>Bullish</td><td>Neutral</td><td>Bearish</td></tr>${row('Jan 7', '33.3% ', '24.4%', '42.2% ')}${row('Dec 31', '30.8%', '17.8%', '51.4%')}${row('Total', '1', '2', '3')}${row('Dec 24', '34.1%', '17.5%', '48.4%')}</table>`;
  assert.deepEqual(parseAaiiPage(html, '2026-01-10'), [
    { date: '2026-01-07', bullish: 0.333, neutral: 0.244, bearish: 0.422 },
    { date: '2025-12-31', bullish: 0.308, neutral: 0.178, bearish: 0.514 },
    { date: '2025-12-24', bullish: 0.341, neutral: 0.175, bearish: 0.484 },
  ]);
  assert.equal(parseAaiiPage(row('Nov 18', '33.3%', '24.4%', '42.2%'), '2026-11-21')[0].date, '2026-11-18');
  assert.equal(parseAaiiPage(row('Dec 2', '33.3%', '24.4%', '42.2%'), '2026-11-21')[0].date, '2025-12-02', 'a date after today is last year');
  assert.throws(() => parseAaiiPage('<html>maintenance</html>', '2026-11-21'), /no sentiment rows/);
});

test('AAII log: weeks are kept, revisions rewritten in place, nothing duplicated', async () => {
  const { getDb } = await import('../src/db/schema');
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  const { storeAaii, loggedAaii } = await import('../src/bottom-watch/aaii');
  assert.deepEqual(storeAaii([{ date: '2026-11-18', bullish: 0.3, neutral: 0.3, bearish: 0.4 }]), { added: 1, changed: 0 });
  assert.deepEqual(storeAaii([{ date: '2026-11-18', bullish: 0.3, neutral: 0.3, bearish: 0.4 }, { date: '2026-11-11', bullish: 0.3, neutral: 0.2, bearish: 0.5 }]), { added: 1, changed: 0 });
  assert.deepEqual(storeAaii([{ date: '2026-11-18', bullish: 0.31, neutral: 0.29, bearish: 0.4 }]), { added: 0, changed: 1 });
  assert.deepEqual(loggedAaii().map((w) => [w.date, w.bullish]), [['2026-11-11', 0.3], ['2026-11-18', 0.31]]);
});

test('universe breadth: 20- and 200-day counts per date, a minimum of names per session', async () => {
  const { addSymbol, pointsOf } = await import('../src/bottom-watch/breadth');
  const acc = new Map<string, { n20: number; a20: number; n200: number; a200: number }>();
  const ds = dates(205);
  addSymbol(ds, Array.from({ length: 205 }, (_, i) => 100 + i), acc);
  addSymbol(ds.slice(0, 25), Array.from({ length: 25 }, (_, i) => 100 - i), acc);
  const p = pointsOf(acc, 1);
  assert.equal(p[0].date, ds[19]);
  assert.deepEqual([p[0].above20, p[0].n20], [0.5, 2]);
  assert.deepEqual([p.at(-1)!.above200, p.at(-1)!.n200], [1, 1]);
  assert.equal(pointsOf(acc, 3)[0].above20, null);
});

test('live: a quote becomes a provisional bar only for today; the Close from the bell', async () => {
  const { quoteBar, fxSettledSession, liveNote } = await import('../src/bottom-watch/monitor');
  assert.equal(liveNote(['SPY', 'AUDJPY'], 15 * 60, 17 * 60 + 15), 'settles 4:30; FX settles 5:15');
  assert.equal(liveNote(['SPY'], 16 * 60 + 10, 17 * 60 + 15), 'official close, settles 4:30');
  assert.equal(liveNote(['USDJPY'], 16 * 60 + 40, 17 * 60 + 15), 'FX settles 5:15', 'after 4:30 only forex is provisional; its close is 5 PM');
  assert.equal(liveNote(['USDJPY'], 17 * 60 + 5, 17 * 60 + 15), 'FX official close, settles 5:15');
  const q = { Symbol: 'SPY', Last: 101, Bid: 0, Ask: 0, Open: 100, High: 102, Low: 99, Close: 100.5, PreviousClose: 99, Volume: 5000, NetChange: 0, NetChangePct: 0, TradeTime: '2026-11-20T19:00:00Z' };
  assert.deepEqual(quoteBar(q, '2026-11-20', false), { date: '2026-11-20', open: 100, high: 102, low: 99, close: 101, volume: 5000 });
  assert.equal(quoteBar(q, '2026-11-20', true)!.close, 100.5);
  assert.equal(quoteBar(q, '2026-11-21', false), null);
  assert.equal(quoteBar({ ...q, Open: 0, High: 0, Low: 0, Volume: 0 }, '2026-11-20', false)!.open, 101);
  assert.equal(fxSettledSession(new Date('2026-11-20T22:00:00Z'), 17 * 60 + 15), '2026-11-19', '5:00 PM ET: Friday\'s FX bar is not final yet');
  assert.equal(fxSettledSession(new Date('2026-11-20T22:20:00Z'), 17 * 60 + 15), '2026-11-20');
  assert.equal(fxSettledSession(new Date('2026-11-21T15:00:00Z'), 17 * 60 + 15), '2026-11-20', 'Saturday');
});

test('stretch bars: a short download keeps the stored bars after it; a missing past session comes from its final quote', async () => {
  const { mergeDownload, quoteSessionBar } = await import('../src/stretch/bars');
  const ds = dates(5);
  const stored = bars([10, 11, 12, 13, 14], {}, ds);
  // TradeStation's history stops a session early (the 2026-11-22 $VIX.X case): the stored last bar stays.
  const short = bars([10.5, 11, 12, 13], {}, ds.slice(0, 4));
  const m = mergeDownload(short, stored, ds[4]);
  assert.deepEqual(m.map((b) => [b.date, b.close]), [[ds[0], 10.5], [ds[1], 11], [ds[2], 12], [ds[3], 13], [ds[4], 14]], 'the download wins where both have a date');
  assert.equal(mergeDownload(short, stored, ds[3]).length, 4, 'nothing past the settled session');
  assert.equal(mergeDownload(stored, stored.slice(0, 2), ds[4]), stored, 'a full download is taken as is');
  const q = { Symbol: '$VIX.X', Last: 35.89, Bid: 0, Ask: 0, Open: 29.1, High: 36.4, Low: 28.7, Close: 35.89, PreviousClose: 28.44, Volume: 0, NetChange: 0, NetChangePct: 0, TradeTime: '2026-11-20T21:15:01Z' };
  assert.deepEqual(quoteSessionBar(q, '2026-11-20', '2026-11-22'), { date: '2026-11-20', open: 29.1, high: 36.4, low: 28.7, close: 35.89, volume: 0 });
  assert.equal(quoteSessionBar(q, '2026-11-20', '2026-11-20'), null, 'on the session itself, wait for TradeStation\'s bar');
  assert.equal(quoteSessionBar({ ...q, TradeTime: '2026-11-19T21:15:01Z' }, '2026-11-20', '2026-11-22'), null, 'a quote from another session');
  assert.equal(quoteSessionBar({ ...q, Close: 0, Last: 0 }, '2026-11-20', '2026-11-22'), null);
});

test.after(async () => {
  const { closeDb } = await import('../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
