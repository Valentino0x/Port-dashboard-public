import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DailyBar } from '../src/ideas/types';
import type { Day } from '../src/crash-risk/math';

// The math is pure, but keep src imports behind a temp DB like every other suite.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-crash-risk-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
const load = () => import('../src/crash-risk/math');

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

/** Weekday dates from 2000-01-03, n of them. */
function dates(n: number, from = '2000-01-03'): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T12:00:00Z`);
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}
const bars = (cs: number[], ds = dates(cs.length)): DailyBar[] =>
  cs.map((c, i) => ({ date: ds[i], open: c, high: c, low: c, close: c, volume: 0 }));

/** A synthetic day for the record tests: only what the record reads. */
const mkDay = (date: string, spy: number, spyLow = spy, x: Partial<Day> = {}): Day => ({
  date, spy, spyLow, sma100: 100, belowMa: NaN, rv20: 0.1, vix: 20, vixRoc5: 0, vvix: 100, cor1m: 30, cor1mChg5: 0,
  pVix: 0.5, pVvix: 0.5, pCorr: 0.5, pBelowMa: 0.5, pVixRoc: 0.5, ...x,
});

test('mid-rank percentile: ties count half, a new high reads just under 1', async () => {
  const { rankIn } = await load();
  assert.equal(rankIn([1, 2, 3, 4], 2.5), 0.5);
  assert.equal(rankIn([1, 2, 2, 4], 2), 0.5);
  assert.equal(rankIn([1, 2, 3, 4], 4), 0.875);
  assert.ok(Number.isNaN(rankIn([], 1)));
});

test('expanding percentile is point-in-time: a later high never re-ranks an earlier day', async () => {
  const { expandingPercentile, rankAppended } = await load();
  const v = [...Array.from({ length: 10 }, (_, i) => i), 100, NaN, 5];
  const r = expandingPercentile(v, 5);
  assert.ok(Number.isNaN(r.pct[3])); // fewer than 5 values so far
  near(r.pct[4], 4.5 / 5); // 4 among 0..4 only, not among the later, higher values
  near(r.pct[9], 9.5 / 10);
  near(r.pct[10], 10.5 / 11);
  assert.ok(Number.isNaN(r.pct[11]));
  near(r.pct[12], 6 / 12); // 5 among 0..9, 100, 5: five below, two ties
  assert.equal(r.sorted.length, 12);
  // Ranking a value as if appended gives exactly what the expanding window gives it.
  const before = expandingPercentile(v.slice(0, 12), 5);
  assert.equal(rankAppended(before.sorted, 5, 5), r.pct[12]);
  assert.ok(Number.isNaN(rankAppended([1, 2, 3], 2, 5))); // 3 + 1 < 5
});

test('roc and realized vol match pandas: log returns, rolling(20).std(ddof=1) × √252', async () => {
  const { realizedVol, rocSeries, changeSeries } = await load();
  near(rocSeries([100, 101, 102, 103, 104, 110], 5)[5], 0.1);
  near(changeSeries([10, 11, 12, 13, 14, 25], 5)[5], 15);
  const cs = [100];
  for (let i = 1; i <= 21; i++) cs.push(cs[i - 1] * (i % 2 ? 1.01 : 0.99));
  const rv = realizedVol(cs, 20);
  assert.ok(Number.isNaN(rv[19])); // 19 returns so far
  // pandas 3.1: (np.log(s / s.shift(1)).rolling(20).std() * np.sqrt(252)).iloc[-1]
  near(rv[21], 0.1628744435020925, 1e-12);
  const cs2 = [100, 101.2, 99.8, 100.5, 102.3, 101.1, 100.9, 98.7, 99.5, 101.0, 102.2, 103.1, 101.7, 100.2, 99.9, 101.4, 102.8, 104.0, 103.2, 102.5, 101.9, 103.3];
  const rv2 = realizedVol(cs2, 20);
  near(rv2[20], 0.19676653194122745, 1e-12);
  near(rv2[21], 0.19812773979020437, 1e-12);
});

test('percentile score (the alternative): four percentiles × 25, momentum the mean of its two; bands at 40 / 60 / 80', async () => {
  const { bandOf, scoreExCorr, scoreOf } = await load();
  const s = scoreOf({ pVix: 0.9, pVvix: 0.6, pCorr: 0.5, pBelowMa: 1, pVixRoc: 0.8 });
  assert.ok(s);
  near(s.total, 25 * (0.9 + 0.6 + 0.5 + 0.9));
  assert.equal(s.band, 'high');
  assert.deepEqual(s.components.map((c) => c.key), ['vix', 'vvix', 'corr', 'momentum']);
  near(s.components[3].pct, 0.9);
  assert.equal(scoreOf({ pVix: 0.9, pVvix: NaN, pCorr: 0.5, pBelowMa: 1, pVixRoc: 0.8 }), null);
  // Without COR1M: three components × 100/3, and a missing COR1M doesn't matter.
  const x = scoreExCorr({ pVix: 0.9, pVvix: 0.6, pCorr: NaN, pBelowMa: 1, pVixRoc: 0.8 });
  assert.ok(x);
  near(x.total, (100 / 3) * (0.9 + 0.6 + 0.9));
  assert.equal(x.components.length, 3);
  assert.deepEqual(
    [bandOf(0), bandOf(39.9), bandOf(40), bandOf(59.99), bandOf(60), bandOf(79.99), bandOf(80), bandOf(100)],
    ['low', 'low', 'elevated', 'elevated', 'high', 'high', 'critical', 'critical'],
  );
});

test('fixed scoring (the headline): linear ramps, clamped, momentum = SPY under its 100-day only', async () => {
  const { ramp, scoreFixed, FIXED_ANCHORS } = await load();
  assert.equal(ramp(25, FIXED_ANCHORS.vix), 0.5); // 12 → 38
  assert.equal(ramp(8, FIXED_ANCHORS.vix), 0);
  assert.equal(ramp(55, FIXED_ANCHORS.vix), 1);
  assert.ok(Number.isNaN(ramp(NaN, FIXED_ANCHORS.vix)));
  const s = scoreFixed({ vix: 25, vvix: 170, cor1m: 10, belowMa: 0.05 });
  assert.ok(s);
  near(s.components[0].score, 12.5);
  near(s.components[1].score, 25); // VVIX at its top anchor
  near(s.components[2].score, 0); // COR1M at its floor
  near(s.components[3].score, 12.5); // 5% under the 100-day
  near(s.total, 12.5 + 25 + 0 + 12.5);
  assert.equal(s.band, 'elevated');
  // SPY above its average is 0, not negative; anything past the top anchor is 25.
  near(scoreFixed({ vix: 12, vvix: 80, cor1m: 10, belowMa: -0.04 })!.total, 0);
  near(scoreFixed({ vix: 50, vvix: 200, cor1m: 90, belowMa: 0.3 })!.total, 100);
  assert.equal(scoreFixed({ vix: 20, vvix: NaN, cor1m: 30, belowMa: 0 }), null);
});

test('fixed-threshold anchors reproduce the owner\'s reference reading: 72 High', async () => {
  const { scoreFixed } = await load();
  // The reference screenshot: VIX 34.70, VVIX 136.13, COR1M 38.44, SPY 8.53% under its
  // 100-day MA (VIX +78.1% over 5 sessions, which the ramps don't use) → 21.8 / 15.7 / 13.1 / 21.3 = 72.
  const s = scoreFixed({ vix: 34.7, vvix: 136.13, cor1m: 38.44, belowMa: 0.0853 });
  assert.ok(s);
  near(s.total, 71.9, 0.2);
  assert.equal(s.band, 'high');
  const [vix, vvix, corr, momentum] = s.components.map((c) => c.score);
  near(vix, 21.8, 0.15);
  near(vvix, 15.6, 0.15);
  near(corr, 13.2, 0.15);
  near(momentum, 21.3, 0.15);
});

test('fixed scoring without COR1M (the long record): the same ramps × 100/3, COR1M ignored', async () => {
  const { scoreFixed, scoreFixedExCorr } = await load();
  const s = scoreFixedExCorr({ vix: 25, vvix: 170, belowMa: 0.05 });
  assert.ok(s);
  assert.deepEqual(s.components.map((c) => c.key), ['vix', 'vvix', 'momentum']);
  near(s.components[0].score, 0.5 * (100 / 3));
  near(s.components[1].score, 100 / 3); // VVIX at its top anchor
  near(s.components[2].score, 0.5 * (100 / 3)); // 5% under the 100-day
  near(s.total, (0.5 + 1 + 0.5) * (100 / 3));
  assert.equal(s.band, 'high'); // 66.7
  // Each component is the full index's × 4/3: same ramp positions, 100/3 points instead of 25.
  const day = { vix: 31.4, vvix: 121, cor1m: 99, belowMa: 0.0377 };
  const full = scoreFixed(day)!;
  const ex = scoreFixedExCorr(day)!;
  for (const c of ex.components) {
    const f = full.components.find((x) => x.key === c.key)!;
    assert.equal(c.pct, f.pct, c.key);
    near(c.score, f.score * 4 / 3);
  }
  // COR1M plays no part, missing or not; clamps at 0 and 100; a missing VVIX is no score.
  const noCorr = { ...day, cor1m: NaN };
  assert.deepEqual(scoreFixedExCorr(noCorr), ex);
  near(scoreFixedExCorr({ vix: 10, vvix: 70, belowMa: -0.02 })!.total, 0);
  near(scoreFixedExCorr({ vix: 60, vvix: 220, belowMa: 0.4 })!.total, 100);
  assert.equal(scoreFixedExCorr({ vix: 20, vvix: NaN, belowMa: 0 }), null);
});

test('fixed scoring on VIX and momentum only (the longest record): the same ramps × 50, VVIX and COR1M ignored', async () => {
  const { scoreFixed, scoreFixedVixMom } = await load();
  const s = scoreFixedVixMom({ vix: 25, belowMa: 0.05 });
  assert.ok(s);
  assert.deepEqual(s.components.map((c) => c.key), ['vix', 'momentum']);
  near(s.components[0].score, 25); // halfway up 12 → 38: 0.5 × 50
  near(s.components[1].score, 25); // 5% under the 100-day: 0.5 × 50
  near(s.total, 50);
  assert.equal(s.band, 'elevated');
  // Each component is the full index's × 2: same ramp positions, 50 points instead of 25.
  const day = { vix: 31.4, vvix: 121, cor1m: 33, belowMa: 0.0377 };
  const full = scoreFixed(day)!;
  const vm = scoreFixedVixMom(day)!;
  for (const c of vm.components) {
    const f = full.components.find((x) => x.key === c.key)!;
    assert.equal(c.pct, f.pct, c.key);
    near(c.score, f.score * 2);
  }
  // VVIX and COR1M play no part, missing or not (the 1990s had neither).
  const noIndexes = { ...day, vvix: NaN, cor1m: NaN };
  assert.deepEqual(scoreFixedVixMom(noIndexes), vm);
  // The reference reading on this scale: VIX 34.70 and SPY 8.53% under its 100-day.
  near(scoreFixedVixMom({ vix: 34.7, belowMa: 0.0853 })!.total, 50 * ((34.7 - 12) / 26 + 0.853));
  // Clamps at 0 and 100; a missing VIX or 100-day average is no score.
  near(scoreFixedVixMom({ vix: 9, belowMa: -0.05 })!.total, 0);
  near(scoreFixedVixMom({ vix: 80, belowMa: 0.5 })!.total, 100);
  assert.equal(scoreFixedVixMom({ vix: NaN, belowMa: 0.02 }), null);
  assert.equal(scoreFixedVixMom({ vix: 20, belowMa: NaN }), null);
});

test('triggers: all three needed, strict inequalities, a missing input never holds', async () => {
  const { triggersOf } = await load();
  assert.deepEqual(triggersOf({ spy: 99, sma100: 100, rv20: 0.26, cor1m: 61 }), { spyBelowMa: true, rvAbove: true, corrAbove: true, all: true });
  assert.equal(triggersOf({ spy: 99, sma100: 100, rv20: 0.25, cor1m: 61 }).all, false);
  assert.equal(triggersOf({ spy: 100, sma100: 100, rv20: 0.3, cor1m: 61 }).all, false);
  assert.equal(triggersOf({ spy: 99, sma100: 100, rv20: 0.3, cor1m: 60 }).all, false);
  assert.equal(triggersOf({ spy: 99, sma100: NaN, rv20: 0.3, cor1m: 61 }).spyBelowMa, false);
  assert.equal(triggersOf({ spy: 99, sma100: 100, rv20: 0.3, cor1m: NaN }).corrAbove, false);
});

test('model: each index ranked in its own history, aligned on SPY dates; a missing index day has no score', async () => {
  const { buildModel, bandRecord, rankIn, scoreDays, scoreOf } = await load();
  const n = 700;
  const all = dates(n + 300);
  const ds = all.slice(300); // SPY starts 300 sessions after VIX
  const spy = bars(Array.from({ length: n }, (_, i) => 100 + i * 0.1 + Math.sin(i / 7) * 3), ds);
  const wave = (len: number, k: number) => Array.from({ length: len }, (_, i) => 20 + 10 * Math.sin(i / k) + i * 0.001);
  const vix = bars(wave(n + 300, 11), all);
  // VVIX misses one SPY day; COR1M starts later and misses another.
  const vvix = bars(wave(n, 13).map((x) => x * 5).filter((_, i) => i !== 600), ds.filter((_, i) => i !== 600));
  const corDs = ds.slice(100).filter((_, i) => i !== 450);
  const cor1m = bars(wave(corDs.length, 17).map((x) => x * 2), corDs);
  const m = buildModel({ spy, vix, vvix, cor1m });
  assert.equal(m.days.length, n);
  assert.equal(m.since.vix, all[0]);
  assert.equal(m.since.cor1m, ds[100]);
  // SPY's first day: VIX already has 301 bars of its own, so it ranks among them.
  near(m.days[0].pVix, rankIn([...vix.slice(0, 301).map((b) => b.close)].sort((a, b) => a - b), vix[300].close));
  const scores = scoreDays(m.days, scoreOf);
  assert.equal(scores[100 + 250], null); // COR1M's 251st bar: fewer than 252 to rank against
  assert.ok(scores[100 + 251]);
  assert.equal(scores[550], null); // the missing COR1M day (ds[100 + 450])
  assert.ok(scores[551]);
  assert.equal(scores[600], null); // the missing VVIX day
  assert.ok(Number.isNaN(m.days[600].vvix));
  assert.ok(scores[n - 1]);
  const record = bandRecord(m.days, scores);
  assert.equal(record.from, ds[100 + 251]);
  assert.equal(record.to, ds[n - 1]);
  assert.equal(record.bands.reduce((a, b) => a + b.n, 0), record.all.n);
  near(record.bands.reduce((a, b) => a + b.share, 0), 1);
  // Outcomes need 20 later sessions: the last 20 scored days have none.
  assert.equal(record.measured, record.scored - 20);
  assert.equal(record.measuredTo, ds[n - 21]);
});

test('outcome window: the close 20 sessions later and the lowest low in sessions 1–20, nothing after', async () => {
  const { bandRecord, CRASH_DRAWDOWN, outcomeAt, scoreOf } = await load();
  const ds = dates(30);
  const days = ds.map((d) => mkDay(d, 100));
  days[0] = mkDay(ds[0], 100, 50); // the session's own low doesn't count
  days[20] = mkDay(ds[20], 110, 89.9); // session 20: in the window
  days[21] = mkDay(ds[21], 100, 50); // session 21: outside it
  const o = outcomeAt(days, 0);
  assert.ok(o);
  near(o.fwd, 0.1);
  near(o.worst, -0.101);
  assert.ok(o.worst <= CRASH_DRAWDOWN);
  assert.ok(outcomeAt(days, 9)); // 9 + 20 = 29, the last index
  assert.equal(outcomeAt(days, 10), null); // one session short
  // In the record: day 0 fell 10%+, day 1 (its window reaches session 21) also did.
  const scores = days.map((d) => scoreOf(d));
  const r = bandRecord(days, scores);
  assert.equal(r.measured, 10);
  assert.equal(r.all.n, 10);
  near(r.all.crashRate, 1);
});

test('trigger episodes: a new one after 10+ sessions without, one episode across a shorter gap', async () => {
  const { triggerRecord } = await load();
  const ds = dates(60);
  const on = (i: number) => (i <= 2 || i === 13 || i === 14 || i === 15 || i === 25);
  const days = ds.map((d, i) =>
    mkDay(d, on(i) ? 99 : 101, on(i) ? 99 : 101, { rv20: 0.3, cor1m: on(i) ? 61 : i < 40 ? 50 : NaN }));
  const t = triggerRecord(days, days.map(() => null));
  // 0–2 on; 3–12 off (10 sessions) → 13 starts a new episode; 16–24 off (9) → 25 is the same episode.
  assert.deepEqual(t.episodes.map((e) => e.date), [ds[0], ds[13]]);
  assert.equal(t.held.all, 7);
  assert.equal(t.sessions, 40); // COR1M missing from day 40: those sessions can't be read
  assert.equal(t.from, ds[0]);
  assert.equal(t.to, ds[39]);
  assert.deepEqual(t.maxCor1m, { value: 61, date: ds[0] });
  assert.equal(t.n, 2); // both have 20 sessions after them
  // No episode at all: an empty record, not a missing one.
  const none = triggerRecord(days.map((d) => ({ ...d, cor1m: 57 })), days.map(() => null));
  assert.equal(none.episodes.length, 0);
  assert.equal(none.n, 0);
  assert.ok(Number.isNaN(none.medianFwd));
  assert.equal(none.held.corrAbove, 0);
});

test('live day: the session 5 back on each series\' own bars, ranked as if appended', async () => {
  const { buildModel, liveDay, MIN_HISTORY } = await load();
  const n = 400;
  const ds = dates(n + 1);
  const spyC = Array.from({ length: n + 1 }, (_, i) => Math.round(100 + 10 * Math.sin(i / 9) + i * 0.05));
  // VIX trades one extra bar on a Saturday among the last five (a date SPY doesn't have),
  // so VIX's own "5 back" is a different session from SPY's.
  const fri = ds.slice(0, n).reverse().find((x) => new Date(`${x}T12:00:00Z`).getUTCDay() === 5)!;
  const sat = new Date(Date.parse(`${fri}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const k = ds.indexOf(fri) + 1;
  assert.ok(k >= n - 5); // among the last five settled bars
  const vixDs = [...ds.slice(0, k), sat, ...ds.slice(k)];
  const vixC = vixDs.map((_, i) => 10 + (i % 23)); // integers: plenty of ties
  const corC = ds.map((_, i) => 20 + (i % 17));
  const full = {
    spy: bars(spyC, ds), vix: bars(vixC, vixDs), vvix: bars(vixC.map((x) => x * 5), vixDs), cor1m: bars(corC, ds),
  };
  const today = ds[n];
  const before = (b: DailyBar[]) => b.filter((x) => x.date < today);
  const m = buildModel({ spy: before(full.spy), vix: before(full.vix), vvix: before(full.vvix), cor1m: before(full.cor1m) });
  const px = { spy: spyC[n], spyLow: spyC[n], vix: vixC.at(-1)!, vvix: vixC.at(-1)! * 5, cor1m: corC[n] };
  const d = liveDay(m, today, px);
  const vixSettled = before(full.vix);
  near(d.vixRoc5, px.vix / vixSettled[vixSettled.length - 5].close - 1);
  assert.notEqual(vixSettled[vixSettled.length - 5].date, ds[n - 5]); // not SPY's calendar
  near(d.cor1mChg5, px.cor1m - corC[n - 5]);
  assert.equal(d.date, today);
  assert.ok(m.sorted.vix.length + 1 >= MIN_HISTORY);
  // The next settled day, built the slow way, reads exactly what the live day did.
  const next = buildModel(full).days.at(-1)!;
  assert.equal(next.date, today);
  for (const k of ['pVix', 'pVvix', 'pCorr', 'pBelowMa', 'pVixRoc', 'vixRoc5', 'cor1mChg5', 'sma100', 'belowMa', 'rv20'] as const) {
    assert.equal(d[k], next[k], k);
  }
});

test('record episodes: a band\'s days in clusters (10+ sessions between), and the clusters that fell 10%+', async () => {
  const { bandRecord } = await load();
  const ds = dates(60);
  const days = ds.map((d) => mkDay(d, 100));
  days[5] = mkDay(ds[5], 100, 85); // a 15% low inside the windows of days 0–4
  const critical = new Set([0, 1, 2, 13, 23]); // 2 → 13: 10 sessions without, a new cluster; 13 → 23: 9, the same one
  const scores = days.map((_, i) => (critical.has(i)
    ? { total: 90, band: 'critical' as const, components: [] }
    : { total: 10, band: 'low' as const, components: [] }));
  const r = bandRecord(days, scores);
  const crit = r.bands.find((b) => b.band === 'critical')!;
  assert.equal(crit.n, 5);
  assert.equal(crit.episodes, 2);
  near(crit.crashRate, 3 / 5);
  assert.equal(crit.crashEpisodes, 1); // three crash days, one cluster
  const low = r.bands.find((b) => b.band === 'low')!;
  assert.equal(low.n, 35); // 40 measured (days 0–39) less the 5 critical ones
  assert.equal(low.episodes, 1);
  assert.equal(low.crashEpisodes, 1); // days 3 and 4
  assert.equal(r.bands.find((b) => b.band === 'high')!.episodes, 0);
  assert.equal(r.all.episodes, 1);
});

test('snapshot: a series behind the settled session is named, and there is no live reading on top of the gap', async () => {
  const { lateSeries, getCrashRiskSnapshot, SPY, VIX, VVIX, COR1M } = await import('../src/crash-risk/monitor');
  const { replaceStretchBars } = await import('../src/stretch/bars');
  assert.deepEqual(lateSeries({ a: '2026-11-19', b: '2026-11-18', c: null }, '2026-11-19'), ['b']);
  // Friday 2026-11-20, 10:00 AM ET: the last settled session is Thursday the 19th.
  const now = new Date('2026-11-20T15:00:00Z');
  const ds = dates(303, '2025-09-23');
  assert.equal(ds.at(-1), '2026-11-19');
  const wave = (k: number, base: number) => ds.map((_, i) => base + Math.sin(i / k) * base * 0.1);
  replaceStretchBars(SPY, bars(wave(9, 600), ds));
  replaceStretchBars(VIX, bars(wave(7, 20), ds));
  replaceStretchBars(VVIX, bars(wave(5, 100).slice(0, -1), ds.slice(0, -1))); // no bar for the 19th yet
  replaceStretchBars(COR1M, bars(wave(11, 30), ds));
  const s = await getCrashRiskSnapshot(now);
  assert.equal(s.asOf, '2026-11-19');
  assert.equal(s.live, null);
  assert.ok(s.settled && Number.isNaN(s.settled.values.vvix) && s.settled.score === null);
  assert.equal(s.settled.times, null); // quote times belong to a live reading only
  const p = s.problems.find((x) => x.includes(VVIX));
  assert.ok(p && p.includes('behind the 2026-11-19 close') && p.includes(`${VVIX} ends 2026-11-18`) && p.includes('no live reading'), s.problems.join(' | '));
  assert.ok(!s.problems.some((x) => x.includes(COR1M) || x.includes(VIX + ' ')));
  // Caught up: the problem goes.
  replaceStretchBars(VVIX, bars(wave(5, 100), ds));
  const s2 = await getCrashRiskSnapshot(now);
  assert.ok(!s2.problems.some((x) => x.includes('History behind')), s2.problems.join(' | '));
  assert.equal(s2.settled?.values.vvix, wave(5, 100).at(-1));
});

test('snapshot: fixed records from each series\' first bar (no warm-up), the longest takes in 2008; percentile records on their own sessions', async () => {
  const { getCrashRiskSnapshot, SPY, VIX, VVIX, COR1M } = await import('../src/crash-risk/monitor');
  const { replaceStretchBars, stretchBars } = await import('../src/stretch/bars');
  const m = await load();
  // SPY and VIX from 2006, VVIX from its real first session (2012-03-14), COR1M from its (2022-03-18).
  const ds = dates(5600, '2006-01-02').filter((d) => d <= '2026-11-19');
  assert.equal(ds.at(-1), '2026-11-19');
  const wave = (from: number, k: number, base: number, amp: number) =>
    ds.slice(from).map((_, j) => base + Math.sin((from + j) / k) * base * amp);
  const vvixFrom = ds.indexOf('2012-03-14');
  const corFrom = ds.indexOf('2022-03-18');
  assert.ok(vvixFrom > 0 && corFrom > vvixFrom);
  // One VIX day missing in 2008 and one VVIX day in 2015: those sessions get no score.
  const noVix = ds.indexOf('2008-06-02');
  const noVvix = ds.indexOf('2015-06-01');
  assert.ok(noVix > 0 && noVvix > 0);
  replaceStretchBars(SPY, bars(wave(0, 37, 600, 0.12), ds));
  replaceStretchBars(VIX, bars(wave(0, 23, 24, 0.55), ds).filter((_, i) => i !== noVix));
  replaceStretchBars(VVIX, bars(wave(vvixFrom, 17, 110, 0.3), ds.slice(vvixFrom)).filter((b) => b.date !== ds[noVvix]));
  replaceStretchBars(COR1M, bars(wave(corFrom, 13, 35, 0.4), ds.slice(corFrom)));
  const s = await getCrashRiskSnapshot(new Date('2026-11-20T15:00:00Z'));
  const { days } = m.buildModel({ spy: stretchBars(SPY), vix: stretchBars(VIX), vvix: stretchBars(VVIX), cor1m: stretchBars(COR1M) });
  const last = days.at(-1)!;
  assert.equal(days.length, ds.length);
  assert.equal(s.asOf, last.date);
  assert.equal(s.live, null); // not signed in: no live reading
  assert.deepEqual(s.scoring, { method: 'fixed', anchors: m.FIXED_ANCHORS });

  // Headline = fixed: the settled reading, the past year, and today on the two narrower scales.
  const fixed = m.scoreDays(days, m.scoreFixed);
  const fixedEx = m.scoreDays(days, m.scoreFixedExCorr);
  const fixedVm = m.scoreDays(days, m.scoreFixedVixMom);
  assert.ok(s.settled?.score);
  assert.deepEqual(s.settled.score, m.scoreFixed(last));
  assert.deepEqual(s.exCorr.settled, m.scoreFixedExCorr(last));
  assert.deepEqual(s.vixMom.settled, m.scoreFixedVixMom(last));
  assert.equal(s.vixMom.live, null);
  const fromI = days.length - 252;
  const year = days.slice(fromI).flatMap((d, j) => (fixed[fromI + j] ? [{ date: d.date, score: fixed[fromI + j]!.total }] : []));
  assert.equal(s.history.length, 252);
  assert.deepEqual(s.history, year);
  assert.equal(s.settled.pct.vix, last.pVix); // the percentiles behind the alternative

  // Fixed records: every session the scoring can score, from the latest input's first bar.
  assert.deepEqual(s.record, m.bandRecord(days, fixed));
  assert.deepEqual(s.recordExCorr, m.bandRecord(days, fixedEx));
  assert.deepEqual(s.recordLongest, m.bandRecord(days, fixedVm));
  assert.ok(s.record && s.recordExCorr && s.recordLongest);
  assert.equal(s.record.from, '2022-03-18'); // COR1M's first bar, no year of warm-up
  assert.equal(s.recordExCorr.from, '2012-03-14'); // VVIX's first bar
  assert.equal(s.recordLongest.from, ds[99]); // SPY's first 100-day SMA
  assert.equal(fixedVm[98], null);
  for (const r of [s.record, s.recordExCorr, s.recordLongest]) {
    assert.equal(r.to, '2026-11-19');
    assert.equal(r.measured, r.scored - 20);
    assert.equal(r.bands.reduce((a, b) => a + b.n, 0), r.measured);
  }
  // Each scores every session from its start except the ones missing an input.
  assert.equal(s.recordLongest.scored, ds.length - 99 - 1); // less the day without VIX
  assert.equal(s.recordExCorr.scored, ds.length - vvixFrom - 1); // less the day without VVIX
  assert.equal(s.record.scored, ds.length - corFrom);
  // The longest record takes in 2008; the narrower ones can't.
  const in2008 = days.map((_, i) => i).filter((i) => days[i].date.startsWith('2008'));
  assert.ok(in2008.length > 250);
  const measured2008 = in2008.filter((i) => fixedVm[i] && m.outcomeAt(days, i));
  assert.equal(measured2008.length, in2008.length - 1); // all but the day VIX has no bar
  assert.ok(s.recordExCorr.from! > '2008-12-31');
  // A missing input is no score on every scale that uses it, and only there.
  const iNoVix = days.findIndex((d) => d.date === '2008-06-02');
  assert.ok(Number.isNaN(days[iNoVix].vix));
  assert.equal(fixedVm[iNoVix], null);
  const iNoVvix = days.findIndex((d) => d.date === '2015-06-01');
  assert.equal(fixedEx[iNoVvix], null);
  assert.ok(fixedVm[iNoVvix]);
  // The synthetic swings reach every band on the longest scale.
  assert.ok(s.recordLongest.bands.every((b) => b.n > 0), JSON.stringify(s.recordLongest.bands.map((b) => b.n)));

  // Percentile records unchanged: their own sessions, from the latest input's 252nd bar.
  const pct = m.scoreDays(days, m.scoreOf);
  const pctEx = m.scoreDays(days, m.scoreExCorr);
  const p = s.alternatives.percentile;
  assert.deepEqual(p.settled, m.scoreOf(last));
  assert.deepEqual(p.exCorr.settled, m.scoreExCorr(last));
  assert.deepEqual(p.record, m.bandRecord(days, pct));
  assert.deepEqual(p.recordLong, m.bandRecord(days, pctEx));
  assert.equal(p.record?.from, ds[corFrom + m.MIN_HISTORY - 1]);
  assert.ok(ds[noVvix] > ds[vvixFrom + m.MIN_HISTORY - 1]); // the missing VVIX day is after its 252nd bar
  assert.equal(p.recordLong?.from, ds[vvixFrom + m.MIN_HISTORY - 1]);
  assert.ok(p.record!.from! > s.record.from! && p.recordLong!.from! > s.recordExCorr.from!);
});
