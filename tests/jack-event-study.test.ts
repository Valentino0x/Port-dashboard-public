import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-study-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { DailyBar } from '../src/ideas/types';

let S: typeof import('../src/jack/event-study');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  S = await import('../src/jack/event-study');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

// ── Synthetic market ─────────────────────────────────────────────────────────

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

const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(Math.max(r(), 1e-12))) * Math.cos(2 * Math.PI * r());

function calendarOf(n: number, start = '2022-01-03'): string[] {
  const out: string[] = [];
  const d = new Date(`${start}T12:00:00Z`);
  while (out.length < n) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function walk(calendar: string[], vol: number, r: () => number): DailyBar[] {
  let close = 100;
  return calendar.map((date) => {
    const open = close * (1 + 0.1 * vol * gauss(r));
    close = open * (1 + vol * gauss(r));
    return { date, open, high: Math.max(open, close) * (1 + 0.3 * vol), low: Math.min(open, close) * (1 - 0.3 * vol), close, volume: 1e6 };
  });
}

/** Five distinct volatility groups of 60 names; five buckets, so matching is near-perfect. */
function market(sessions = 756, seed = 7) {
  const r = rng(seed);
  const calendar = calendarOf(sessions);
  const levels = [0.005, 0.01, 0.02, 0.035, 0.06];
  const universe = Array.from({ length: 300 }, (_, i) => ({ group: Math.floor(i / 60), bars: walk(calendar, levels[Math.floor(i / 60)], r) }));
  const bench = walk(calendar, 0.008, r).map((b) => b.close);
  const builder = new S.StudyBuilder(calendar, bench, universe.length, { horizons: [5], buckets: 5, minBucket: 10 });
  universe.forEach((u, s) => builder.addBars(s, u.bars));
  return { calendar, universe, builder, r };
}

const eventOf = (key: string, dir = 1) => ({ key, type: key, screen: null, dir });

// ── Pure pieces ──────────────────────────────────────────────────────────────

test('forwardReturn: next open to the close h sessions later, on the shared calendar', () => {
  const calendar = calendarOf(8);
  const bars = calendar.map((date, i): DailyBar => ({ date, open: 100 + i, high: 200, low: 50, close: 110 + i, volume: 1 }));
  // Event at i = 1: entry is bar 2's open (102), exit is bar 4's close (114).
  assert.equal(S.forwardReturn(bars, 1, calendar, 1, 3), 114 / 102 - 1);
  assert.equal(S.forwardReturn(bars, 6, calendar, 6, 3), null, 'runs off the end');

  const skipped = bars.filter((_, i) => i !== 3);
  assert.equal(S.forwardReturn(skipped, 1, calendar, 1, 3), null, 'a missed session misaligns the window');

  const badPrint = bars.map((b, i) => (i === 4 ? { ...b, close: b.close * 50 } : b));
  assert.equal(S.forwardReturn(badPrint, 1, calendar, 1, 3), null, 'a 50x move is a bad print');
});

test('studyKey splits volume surges by the day\'s direction and leaves the rest alone', () => {
  assert.equal(S.studyKey('volume_surge', 1), 'volume_surge_up');
  assert.equal(S.studyKey('volume_surge', -1), 'volume_surge_dn');
  assert.equal(S.studyKey('gap_up', 1), 'gap_up');
});

test('quantile interpolates', () => {
  assert.equal(S.quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(S.quantile([1, 2, 3], 0.5), 2);
  assert.equal(S.quantile([10], 0.9), 10);
  assert.ok(Number.isNaN(S.quantile([], 0.5)));
});

test('clusterZ: observations piled into few months earn far less confidence', () => {
  // The same 20 observations, 10 ones and 10 zeros, tested against 0.4.
  const piled = S.clusterZ([10, 0], [10, 10], 0.4)!;
  const spread = S.clusterZ(Array.from({ length: 20 }, (_, i) => (i < 10 ? 1 : 0)), Array(20).fill(1), 0.4)!;
  assert.ok(Math.abs(piled - 0.1 / (Math.sqrt(50) / 20)) < 1e-9);
  assert.ok(Math.abs(spread - 0.1 / (Math.sqrt(5) / 20)) < 1e-9);
  assert.ok(piled < spread);
  assert.equal(S.clusterZ([5], [10], 0), null, 'one cluster can\'t estimate an error');
});

test('signalOf needs the mean and the beat rate to agree, across most years', () => {
  const years = (...pcts: number[]) => pcts.map((beatPct, i) => ({ year: String(2021 + i), beatPct, n: 100 }));
  assert.equal(S.signalOf({ tMean: 3, zBeat: 3, byYear: years(52, 53, 51) }), 1);
  assert.equal(S.signalOf({ tMean: -3, zBeat: -3, byYear: years(48, 47, 49) }), -1);
  assert.equal(S.signalOf({ tMean: 4, zBeat: 1, byYear: years(52, 53, 51) }), 0, 'skew: the mean alone isn\'t enough');
  assert.equal(S.signalOf({ tMean: 3, zBeat: -3, byYear: years(48, 47, 49) }), 0, 'mean and beat rate disagree');
  assert.equal(S.signalOf({ tMean: 3, zBeat: 3, byYear: years(49, 49, 60) }), 0, 'one good year is an episode');
  assert.equal(S.signalOf({ tMean: null, zBeat: null, byYear: years(60, 60) }), 0, 'too short to judge');
});

// ── The measurement ──────────────────────────────────────────────────────────

test('control: every stock-session reads as nothing', () => {
  const { builder } = market();
  const { control } = builder.build();
  const c = control['5']!;
  assert.ok(Math.abs(c.beatPct - 50) < 0.3, `beat ${c.beatPct}`);
  assert.ok(Math.abs(c.top10 - 10) < 0.3, `top ${c.top10}`);
  assert.ok(Math.abs(c.bot10 - 10) < 0.3, `bot ${c.bot10}`);
  assert.ok(Math.abs(c.meanExcess) < 0.01, `mean ${c.meanExcess}`);
  assert.equal(c.signal, 0);
});

test('a volatile stock isn\'t an edge: events on the jumpiest names read as nothing', () => {
  const { builder, universe, calendar, r } = market();
  universe.forEach((u, s) => {
    if (u.group !== 4) return;
    for (let i = 0; i < 40; i++) builder.addEvent(s, calendar[Math.floor(r() * (calendar.length - 10))], eventOf('jumpy'));
  });
  const row = builder.build().rows.find((x) => x.key === 'jumpy')!;
  const s = row.byHorizon['5']!;
  assert.ok(s.n > 1500);
  // Against the whole universe these names would fill both extreme deciles.
  assert.ok(Math.abs(s.top10 - 10) < 2.5, `top ${s.top10}`);
  assert.ok(Math.abs(s.bot10 - 10) < 2.5, `bot ${s.bot10}`);
  assert.ok(Math.abs(s.beatPct - 50) < 3, `beat ${s.beatPct}`);
  assert.equal(s.signal, 0);
});

test('an event\'s own range doesn\'t choose its peers', () => {
  const r = rng(13);
  const calendar = calendarOf(1500);
  const levels = [0.005, 0.01, 0.02, 0.035, 0.06];
  const universe = Array.from({ length: 300 }, (_, i) => ({ group: Math.floor(i / 60), bars: walk(calendar, levels[Math.floor(i / 60)], r) }));
  const builder = new S.StudyBuilder(calendar, calendar.map(() => 100), universe.length, { horizons: [5], buckets: 5, minBucket: 10 });
  const events: [number, string][] = [];
  universe.forEach((u, s) => {
    // Only some of the calm names, so the ones with an inflated ATR don't change who the calm bucket holds.
    if (u.group !== 0 || s >= 20) return;
    // A wild intraday range on a calm name, with its later returns left calm. Spaced for its ATR to settle.
    for (let i = 60 + s * 3; i < calendar.length - 10; i += 60) {
      const b = u.bars[i];
      u.bars[i] = { ...b, high: b.close * 1.15, low: b.close * 0.85 };
      events.push([s, calendar[i]]);
    }
  });
  universe.forEach((u, s) => builder.addBars(s, u.bars));
  for (const [s, date] of events) builder.addEvent(s, date, eventOf('wild_day'));

  const stat = builder.build().rows.find((x) => x.key === 'wild_day')!.byHorizon['5']!;
  assert.ok(stat.n > 300);
  // Among the jumpier names its inflated ATR would place it with, it would almost never reach either tail.
  assert.ok(Math.abs(stat.top10 - 10) < 3.5, `top ${stat.top10}`);
  assert.ok(Math.abs(stat.bot10 - 10) < 3.5, `bot ${stat.bot10}`);
});

test('planted edges are found in the right direction, and randomness isn\'t', () => {
  const { builder, universe, calendar, r } = market();
  universe.forEach((u, s) => {
    for (let k = 0; k < 40; k++) {
      const i = 30 + Math.floor(r() * (calendar.length - 60));
      const fwd = S.forwardReturn(u.bars, i, calendar, i, 5);
      if (fwd === null) continue;
      builder.addEvent(s, calendar[i], eventOf('noise'));
      // Fires on 70% of the coming winners but only 30% of the losers.
      const skew = fwd > 0 ? 0.7 : 0.3;
      if (r() < skew) builder.addEvent(s, calendar[i], eventOf('winner'));
      else builder.addEvent(s, calendar[i], eventOf('loser', -1));
    }
  });
  const rows = builder.build().rows;
  const stat = (key: string) => rows.find((x) => x.key === key)!.byHorizon['5']!;

  assert.equal(stat('winner').signal, 1);
  assert.ok(stat('winner').beatPct > 60);
  assert.ok(stat('winner').meanExcess > 0);
  assert.equal(stat('loser').signal, -1);
  assert.ok(stat('loser').beatPct < 40);
  assert.equal(stat('noise').signal, 0);
  assert.ok(Math.abs(stat('noise').beatPct - 50) < 2);
  assert.ok(stat('winner').byYear.length >= 3);
  assert.ok(stat('winner').spyUp || stat('winner').spyDown);
});

test('a short history never earns a verdict, however good it looks', () => {
  const { builder, universe, calendar } = market();
  const recent = calendar.length - 45;
  universe.forEach((u, s) => {
    for (let i = recent; i < calendar.length - 6; i++) {
      const fwd = S.forwardReturn(u.bars, i, calendar, i, 5);
      if (fwd !== null && fwd > 0) builder.addEvent(s, calendar[i], eventOf('short_winner'));
    }
  });
  const s = builder.build().rows.find((x) => x.key === 'short_winner')!.byHorizon['5']!;
  assert.ok(s.beatPct > 70);
  assert.ok(s.months < 12);
  assert.equal(s.zBeat, null);
  assert.equal(s.tMean, null);
  assert.equal(s.signal, 0);
});

test('events off the calendar are ignored, and screen events count once', () => {
  const calendar = calendarOf(40);
  const builder = new S.StudyBuilder(calendar, calendar.map(() => 100), 2);
  builder.addEvent(0, '1999-01-04', eventOf('old'));
  assert.deepEqual(builder.eventKeys(), []);
  builder.addEvent(0, calendar[5], { key: 'screen_enter', type: 'screen_enter', screen: null, dir: 1 });
  builder.addEvent(0, calendar[5], { key: 'screen_enter|momo', type: 'screen_enter', screen: 'momo', dir: 1 });
  assert.equal(builder.eventCount(), 1);
  assert.deepEqual(builder.eventKeys(), ['screen_enter', 'screen_enter|momo']);
});

// ── End to end, on the scratch database ──────────────────────────────────────

test('runEventStudy: replays stored bars, adds stored screen events, saves, and feeds the brief', async () => {
  const db = getDb();
  const r = rng(11);
  const calendar = calendarOf(620);
  const addBars = db.prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const addTicker = db.prepare('INSERT INTO idea_universe (ticker) VALUES (?)');
  const symbols = Array.from({ length: 170 }, (_, i) => `T${i}`);
  db.transaction(() => {
    for (const b of walk(calendar, 0.009, r)) addBars.run('SPY', b.date, b.open, b.high, b.low, b.close, b.volume);
    symbols.forEach((s, i) => {
      addTicker.run(s);
      for (const b of walk(calendar, 0.008 + 0.0002 * i, r)) addBars.run(s, b.date, b.open, b.high, b.low, b.close, b.volume);
    });
    const addEvent = db.prepare(`INSERT INTO jack_events (symbol, date, type, key, severity, title, data_json) VALUES (?, ?, ?, ?, 2.5, 't', '{"dir":1}')`);
    for (let i = 0; i < 40; i++) addEvent.run(symbols[i], calendar[580], 'screen_enter', 'momo');
  })();

  assert.equal(S.loadEventStudy(), null);
  assert.equal(S.studyIsStale(null), true);

  const study = (await S.runEventStudy())!;
  assert.equal(study.version, S.STUDY_VERSION);
  assert.equal(study.from, calendar[0]);
  assert.equal(study.asOf, calendar[calendar.length - 1]);
  assert.equal(study.symbols, 170, 'benchmarks are not part of the universe');
  assert.ok(study.events > 1000);
  assert.ok(Math.abs(study.control['5']!.beatPct - 50) < 0.5);

  const keys = new Set(study.rows.map((x) => x.key));
  for (const k of ['reclaim_sma50', 'lose_sma50', 'at_flip_up', 'screen_enter', 'screen_enter|momo']) assert.ok(keys.has(k), `missing ${k}`);
  assert.ok(!keys.has('volume_surge'), 'volume surges are always split');

  const screen = study.rows.find((x) => x.key === 'screen_enter|momo')!;
  assert.equal(screen.screen, 'momo');
  assert.equal(screen.byHorizon['5']!.zBeat, null, 'one day of screen events can\'t be judged');
  assert.equal(screen.byHorizon['5']!.signal, 0);

  // Saved, and survives a read.
  assert.equal((db.prepare('SELECT COUNT(*) AS c FROM jack_event_study').get() as { c: number }).c, 1);
  assert.equal(S.loadEventStudy()!.computedAt, study.computedAt);

  // Fresh for a week.
  const at = Date.parse(study.computedAt);
  assert.equal(S.studyIsStale(study, at + 86_400_000), false);
  assert.equal(S.studyIsStale(study, at + 8 * 86_400_000), true);

  // The brief's block: measured types only, and per-screen rows stay out of it.
  const lines = S.baseRateLines(['reclaim_sma50', 'screen_enter']);
  assert.equal(lines.length, 2);
  const line = lines.find((l) => l.startsWith('reclaim_sma50'))!;
  assert.match(line, /next 5 sessions beat peers [\d.]+% of the time, mean excess [+-]?[\d.]+%; next 20 sessions/);
  assert.match(line, /no reliable direction|reliably/);
  assert.match(lines.find((l) => l.startsWith('screen_enter'))!, /history too short to judge/);
  assert.deepEqual(S.baseRateLines(['never_seen']), []);

  // A result from an older method isn't shown.
  S.saveEventStudy({ ...study, version: S.STUDY_VERSION - 1 });
  assert.equal(S.loadEventStudy(), null);
  assert.deepEqual(S.baseRateLines(['reclaim_sma50']), []);
});
