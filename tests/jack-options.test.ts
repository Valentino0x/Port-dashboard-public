import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import: static imports are hoisted, so every
// src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-options-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

let O: typeof import('../src/jack/options');
let R: typeof import('../src/jack/iv-recorder');
let B: typeof import('../src/vol/black76');
let getDb: typeof import('../src/db/schema').getDb;
let schwabChainSymbol: typeof import('../src/brokers/schwab/options').schwabChainSymbol;

before(async () => {
  O = await import('../src/jack/options');
  R = await import('../src/jack/iv-recorder');
  B = await import('../src/vol/black76');
  ({ getDb } = await import('../src/db/schema'));
  ({ schwabChainSymbol } = await import('../src/brokers/schwab/options'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

// ── A synthetic chain priced from known vols ─────────────────────────────────

const NOW = Date.parse('2026-11-04T17:00:00Z');
const RATE = 0.04;
const DAY = 86_400_000;

/** Schwab's shape: maps keyed "date:days", then strike, with the contract in a list. */
function rawChain(spot: number, expiries: { date: string; iv: (k: number) => number; spread?: number; root?: string; nonStandard?: boolean }[]) {
  const calls: Record<string, Record<string, unknown[]>> = {};
  const puts: Record<string, Record<string, unknown[]>> = {};
  for (const e of expiries) {
    const settle = Date.parse(`${e.date}T21:00:00Z`);
    const T = (settle - NOW) / (365 * DAY);
    const F = spot * Math.exp(RATE * T);
    const key = `${e.date}:${Math.round(T * 365)}`;
    calls[key] = {};
    puts[key] = {};
    for (let k = Math.round(spot * 0.6); k <= spot * 1.4; k += spot / 40) {
      const strike = Math.round(k * 100) / 100;
      for (const isCall of [true, false]) {
        const px = B.black76(F, strike, T, e.iv(strike), RATE, isCall);
        const half = (e.spread ?? 0.02) / 2;
        const root = e.root ?? 'TEST';
        const contract = {
          symbol: `${root.padEnd(6)}${e.date.replace(/-/g, '').slice(2)}${isCall ? 'C' : 'P'}${String(Math.round(strike * 1000)).padStart(8, '0')}`,
          putCall: isCall ? 'CALL' : 'PUT',
          strikePrice: strike,
          expirationDate: `${e.date}T21:00:00.000+00:00`,
          bid: Math.max(0, px - half),
          ask: px + half,
          last: px,
          totalVolume: 10,
          openInterest: 100,
          nonStandard: e.nonStandard ?? false,
        };
        const map = isCall ? calls : puts;
        map[key][String(strike)] = [contract];
      }
    }
  }
  return { status: 'SUCCESS', underlyingPrice: spot, interestRate: RATE * 100, isDelayed: false, callExpDateMap: calls, putExpDateMap: puts };
}

const flat = (v: number) => () => v;

test('parseChain: spot, rate in decimals, and the failure Schwab reports', () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-12-18', iv: flat(0.3) }]));
  assert.equal(chain.spot, 100);
  assert.ok(Math.abs(chain.rate - 0.04) < 1e-12);
  assert.ok(chain.contracts.length > 50);
  assert.throws(() => O.parseChain({ status: 'FAILED' }), O.NoChain);
  assert.throws(() => O.parseChain(null), O.NoChain);
});

test('parseChain drops adjusted contracts: flagged, or under a minority root', () => {
  const flagged = rawChain(100, [{ date: '2026-12-18', iv: flat(0.3) }, { date: '2027-01-15', iv: flat(0.3), nonStandard: true }]);
  assert.ok(O.parseChain(flagged).contracts.every((c) => c.expiry === '2026-12-18'));

  const main = rawChain(100, [{ date: '2026-12-18', iv: flat(0.3) }, { date: '2027-01-15', iv: flat(0.3) }]);
  const adjusted = rawChain(100, [{ date: '2027-02-19', iv: flat(0.9), root: 'TEST1' }]);
  const mixed = { ...main, callExpDateMap: { ...main.callExpDateMap, ...adjusted.callExpDateMap }, putExpDateMap: { ...main.putExpDateMap, ...adjusted.putExpDateMap } };
  assert.ok(O.parseChain(mixed).contracts.every((c) => c.root === 'TEST'));
});

test('usableQuote: a wide market is not a market, but a cheap option can be a dime wide', () => {
  const q = (bid: number, ask: number) => ({ bid, ask } as Parameters<typeof O.usableQuote>[0]);
  assert.equal(O.usableQuote(q(1.0, 1.1)), true);
  assert.equal(O.usableQuote(q(1.0, 2.5)), false);
  assert.equal(O.usableQuote(q(0.05, 0.15)), true);
  assert.equal(O.usableQuote(q(0, 0.5)), false);
  assert.equal(O.usableQuote(q(1.1, 1.0)), false);
});

test('analyzeExpiries recovers the vols it was priced with, the forward, the skew and the straddle', () => {
  const skewed = (k: number) => 0.3 - 0.2 * Math.log(k / 100);
  const chain = O.parseChain(rawChain(100, [{ date: '2026-12-18', iv: skewed }]));
  const [e] = O.analyzeExpiries(chain, NOW, null);
  const T = e.days / 365;
  assert.ok(Math.abs(e.days - (Date.parse('2026-12-18T21:00:00Z') - NOW) / DAY) < 1e-9);
  assert.ok(Math.abs(e.forward - 100 * Math.exp(RATE * T)) < 0.05, `forward ${e.forward}`);
  assert.ok(Math.abs(e.atmIv! - skewed(e.forward)) < 0.005, `atm ${e.atmIv}`);
  assert.ok(e.rr25! < 0, 'puts over calls on a downward-sloping smile');
  assert.ok(e.put25Iv! > e.atmIv! && e.call25Iv! < e.atmIv!);
  assert.ok(e.monthly, '2026-12-18 is a third Friday');
  // ATM straddle ≈ 0.8 × σ√T of the forward.
  const expected = 0.8 * e.atmIv! * Math.sqrt(T) * 100;
  assert.ok(Math.abs(e.straddle!.pct - expected) < 0.5, `straddle ${e.straddle!.pct} vs ${expected}`);
  assert.equal(e.callVolume > 0 && e.putOi > 0, true);
});

test('an expiry closer than a day is left out of the term structure', () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-11-04', iv: flat(0.3) }, { date: '2026-11-20', iv: flat(0.3) }]));
  assert.deepEqual(O.analyzeExpiries(chain, NOW, null).map((e) => e.expiry), ['2026-11-20']);
});

test('a name with no usable market near the money reads as no IV', () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-12-18', iv: flat(0.3), spread: 40 }]));
  assert.deepEqual(O.analyzeExpiries(chain, NOW, null), []);
});

test('reactionSession: a pre-market report reacts that day; after the close or unknown, the next session', () => {
  assert.equal(O.reactionSession('2026-11-05', 'bmo'), '2026-11-05');
  assert.equal(O.reactionSession('2026-11-05', 'amc'), '2026-11-06');
  assert.equal(O.reactionSession('2026-11-05', null), '2026-11-06');
  assert.equal(O.reactionSession('2026-11-07', 'bmo'), '2026-11-09', 'a Saturday report reacts Monday');
});

test('earningsPricing recovers a planted report move and compares it with past reactions', () => {
  // Base vol 40%; the report adds a one-day move with a 10% standard deviation.
  const baseIv = 0.4, eventSd = 0.1;
  const T2 = (Date.parse('2026-11-20T21:00:00Z') - NOW) / (365 * DAY);
  const afterIv = Math.sqrt(baseIv ** 2 + eventSd ** 2 / T2);
  const chain = O.parseChain(rawChain(100, [{ date: '2026-11-13', iv: flat(baseIv) }, { date: '2026-11-20', iv: flat(afterIv) }]));
  const next = { date: '2026-11-17', time: 'amc' as const, days: 13, lastSession: '2026-11-17', fiscalQuarter: null, epsForecast: null, source: 'nasdaq' as const };
  const term = O.analyzeExpiries(chain, NOW, next);
  assert.deepEqual(term.map((e) => e.holdsEarnings), [false, true]);

  const p = O.earningsPricing(term, next, { mean: 5, n: 8 });
  assert.equal(p.before, '2026-11-13');
  assert.equal(p.after, '2026-11-20');
  const expected = eventSd * Math.sqrt(2 / Math.PI) * 100; // ≈ 7.98%
  assert.ok(Math.abs(p.impliedMove! - expected) < 0.4, `implied ${p.impliedMove} vs ${expected}`);
  assert.ok(p.straddleMove! > p.impliedMove!, 'the straddle also pays for the ordinary days');
  assert.ok(Math.abs(p.ratio! - p.impliedMove! / 5) < 1e-9);
});

test('earningsPricing: an expiry on the report date itself counts by the time of the report', () => {
  const term = [
    { expiry: '2026-11-20', days: 16, atmIv: 0.3, straddle: null },
    { expiry: '2026-11-27', days: 23, atmIv: 0.5, straddle: null },
  ] as unknown as import('../src/jack/options').OptionExpiry[];
  const at = (time: 'amc' | 'bmo' | null) => O.earningsPricing(term, { date: '2026-11-20', time, days: 16, lastSession: '', fiscalQuarter: null, epsForecast: null, source: 'nasdaq' }, { mean: null, n: 0 });
  // After the close on the 20th: that day's expiry closes first, so it's clean.
  assert.equal(at('amc').before, '2026-11-20');
  assert.equal(at('amc').after, '2026-11-27');
  // Before the open on the 20th: that day's expiry already holds the report.
  assert.equal(at('bmo').before, null);
  assert.equal(at('bmo').after, '2026-11-20');
  assert.equal(at('bmo').impliedMove, null, 'nothing clean to compare with');
  // Unknown time: neither assumption, so that expiry is on neither side.
  assert.equal(at(null).before, null);
  assert.equal(at(null).after, '2026-11-27');
});

test('earningsPricing: no premium visible reads as unknown, not as a negative move', () => {
  const term = [
    { expiry: '2026-11-13', days: 9, atmIv: 0.5, straddle: null },
    { expiry: '2026-11-20', days: 16, atmIv: 0.4, straddle: null },
  ] as unknown as import('../src/jack/options').OptionExpiry[];
  const p = O.earningsPricing(term, { date: '2026-11-17', time: 'amc', days: 13, lastSession: '', fiscalQuarter: null, epsForecast: null, source: 'nasdaq' }, { mean: 5, n: 8 });
  assert.equal(p.impliedMove, null);
  assert.equal(p.ratio, null);
});

test('chainRows pairs each strike\'s call and put with their own IV and delta', () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-12-18', iv: flat(0.3) }]));
  const [e] = O.analyzeExpiries(chain, NOW, null);
  const rows = O.chainRows(chain.contracts, e, chain.rate);
  assert.ok(rows.every((r, i) => i === 0 || r.strike > rows[i - 1].strike));
  const atm = rows.reduce((a, b) => (Math.abs(b.strike - e.forward) < Math.abs(a.strike - e.forward) ? b : a));
  assert.ok(Math.abs(atm.call!.iv! - 0.3) < 0.01);
  assert.ok(Math.abs(atm.put!.iv! - 0.3) < 0.01);
  assert.ok(atm.call!.delta! > 0.4 && atm.call!.delta! < 0.6);
  assert.ok(atm.put!.delta! < -0.4 && atm.put!.delta! > -0.6);
});

test('realizedVol annualizes daily returns, and needs enough of them', () => {
  const closes = [100];
  for (let i = 0; i < 20; i++) closes.push(closes[i] * (i % 2 ? 1.01 : 0.99));
  const v = O.realizedVol(closes)!;
  assert.ok(Math.abs(v - 0.01 * Math.sqrt(252)) < 0.01, `realized ${v}`);
  assert.equal(O.realizedVol(closes.slice(0, 15)), null);
});

test('ivRank stays blank until there is enough history, then ranks today in it', () => {
  const days = (n: number, f: (i: number) => number | null) => Array.from({ length: n }, (_, i) => ({ date: `d${String(i).padStart(3, '0')}`, atmIv: f(i) }));
  const short = O.ivRank(days(10, () => 0.3), 0.5);
  assert.equal(short.n, 10);
  assert.equal(short.rank, null);
  assert.equal(short.from, 'd000');

  const h = days(O.RANK_MIN_SESSIONS + 40, (i) => 0.2 + (i % 11) * 0.02);
  const r = O.ivRank(h, 0.3);
  assert.ok(Math.abs(r.rank! - 50) < 1e-9, `rank ${r.rank}`);
  assert.ok(r.percentile! > 30 && r.percentile! < 60);
  assert.equal(O.ivRank(h, 1).rank, 100, 'above the range clamps');
  assert.equal(O.ivRank(h, 0.01).rank, 0, 'below the range clamps');
  assert.equal(O.ivRank(h, null).rank, null);

  const empty = O.ivRank(days(O.RANK_MIN_SESSIONS + 5, () => null), 0.3);
  assert.equal(empty.n, 0, 'days with no reading don\'t count');
});

test('the 30-day reading interpolates, falls back to a near lone expiry, and refuses a far one', () => {
  const e = (days: number, atmIv: number | null) => ({ days, atmIv, put25Iv: null, call25Iv: null, rr25: null }) as unknown as import('../src/jack/options').OptionExpiry;
  assert.ok(Math.abs(O.constantMaturityReading([e(20, 0.2), e(40, 0.4)], 100).atmIv! - 0.3) < 1e-9);
  assert.equal(O.constantMaturityReading([e(34, 0.5), e(62, 0.4)], 100).atmIv, 0.5, 'only expiries past 30 days, the nearest is close');
  assert.equal(O.constantMaturityReading([e(50, 0.5)], 100).atmIv, null, '50 days is not a 30-day reading');
  assert.equal(O.constantMaturityReading([e(29, null), e(31, null)], 100).atmIv, null);
});

test('saved readings come back in order, excluding the day asked about', () => {
  const empty = { spot: null, atmIv: null, put25Iv: null, call25Iv: null, rr25: null };
  O.saveIvReading('AAA', '2026-11-03', { ...empty, spot: 10, atmIv: 0.31, rr25: -0.04 });
  O.saveIvReading('AAA', '2026-11-02', { ...empty, spot: 10, atmIv: 0.3 });
  O.saveIvReading('AAA', '2026-11-04', { ...empty, spot: 10, atmIv: 0.9 });
  O.saveIvReading('AAA', '2026-11-03', { ...empty, spot: 10, atmIv: 0.32, rr25: -0.05 }); // same day rewrites
  O.saveIvReading('BBB', '2026-11-04', empty);
  assert.deepEqual(O.ivHistory('AAA', '2026-11-04'), [
    { date: '2026-11-02', atmIv: 0.3, rr25: null },
    { date: '2026-11-03', atmIv: 0.32, rr25: -0.05 },
  ]);
  assert.deepEqual([...O.symbolsRecorded('2026-11-04')].sort(), ['AAA', 'BBB']);
});

test('schwabChainSymbol maps class shares to Schwab\'s form', () => {
  assert.equal(schwabChainSymbol('NVDA'), 'NVDA');
  assert.equal(schwabChainSymbol('BRKB'), 'BRK/B');
  assert.equal(schwabChainSymbol('brk.b'), 'BRK/B');
  assert.equal(schwabChainSymbol('MOG.A'), 'MOG/A');
});

// ── The recorder ─────────────────────────────────────────────────────────────

test('the recording window is the weekday afternoon, and never a holiday', () => {
  const et = (s: string) => new Date(`${s}-05:00`);
  assert.equal(R.inRecordingWindow(et('2026-11-04T12:59:00')), false);
  assert.equal(R.inRecordingWindow(et('2026-11-04T13:00:00')), true);
  assert.equal(R.inRecordingWindow(et('2026-11-04T15:59:00')), true);
  assert.equal(R.inRecordingWindow(et('2026-11-04T16:00:00')), false);
  assert.equal(R.inRecordingWindow(et('2026-11-07T14:00:00')), false, 'Saturday');
  assert.equal(R.inRecordingWindow(et('2026-11-26T14:00:00')), false, 'Thanksgiving');
});

function deps(fetch: (s: string) => Promise<import('../src/jack/options').ParsedChain>, keep = () => true) {
  const saved: [string, number | null][] = [];
  const slept: number[] = [];
  return {
    saved,
    slept,
    d: {
      fetch,
      save: (s: string, r: import('../src/jack/options').IvReading) => { saved.push([s, r.atmIv]); },
      sleep: async (ms: number) => { slept.push(ms); },
      keepGoing: keep,
      now: () => NOW,
    },
  };
}

const httpError = (status: number) => Object.assign(new Error(`status ${status}`), { response: { status } });

test('sweep records each name, empty for one with no chain, and paces itself', async () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-11-20', iv: flat(0.3) }, { date: '2026-12-18', iv: flat(0.3) }]));
  const { d, saved, slept } = deps(async (s) => {
    if (s === 'NOPE') throw new O.NoChain('no chain');
    return chain;
  });
  const r = await R.sweep(['AAA', 'NOPE', 'BBB'], d);
  assert.equal(r.recorded, 2);
  assert.equal(r.noChain, 1);
  assert.equal(saved[1][0], 'NOPE');
  assert.equal(saved[1][1], null);
  assert.ok(Math.abs(saved[0][1]! - 0.3) < 0.01, `iv ${saved[0][1]}`);
  assert.equal(slept.length, 3);
  assert.ok(slept.every((ms) => ms >= 2_000), 'stays well under Schwab\'s limit');
});

test('sweep backs off a rate limit, and a passing failure doesn\'t write a false reading', async () => {
  const chain = O.parseChain(rawChain(100, [{ date: '2026-11-20', iv: flat(0.3) }, { date: '2026-12-18', iv: flat(0.3) }]));
  let n = 0;
  const { d, saved, slept } = deps(async () => {
    if (n++ === 0) throw httpError(429);
    return chain;
  });
  const r = await R.sweep(['AAA', 'BBB'], d);
  assert.equal(r.failed, 1);
  assert.equal(r.recorded, 1);
  assert.deepEqual(saved.map((x) => x[0]), ['BBB'], 'AAA stays due for the next pass');
  assert.ok(slept.includes(120_000));
});

test('sweep stops after repeated failures and when Schwab is disconnected, or when told to', async () => {
  const fails = deps(async () => { throw httpError(500); });
  const r1 = await R.sweep(Array.from({ length: 50 }, (_, i) => `S${i}`), fails.d);
  assert.equal(r1.gaveUp, true);
  assert.equal(r1.failed, 5);
  assert.equal(fails.saved.length, 0);

  const off = deps(async () => { throw new O.OptionsUnavailable('not connected'); });
  const r2 = await R.sweep(['AAA', 'BBB'], off.d);
  assert.equal(r2.disconnected, true);
  assert.equal(off.saved.length, 0);

  let budget = 2;
  const chain = O.parseChain(rawChain(100, [{ date: '2026-11-20', iv: flat(0.3) }]));
  const told = deps(async () => chain, () => budget-- > 0);
  const r3 = await R.sweep(['A', 'B', 'C', 'D'], told.d);
  assert.equal(r3.recorded, 2);
});
