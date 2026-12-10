import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import {
  correlationReading, emaSeeded, episodeStarts, flagRecord, HORIZON, rsi2Replay, rsi2Stats, rsiEwm, sectorCorrelation,
  settledSession, stretchSeries, triggerClose, volOutlook, VolRow, WASHOUT, washoutState, wilderAtr,
} from '../src/stretch/math';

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
const flat = (cs: number[], spread = 1): DailyBar[] => {
  const ds = dates(cs.length);
  return cs.map((c, i) => ({ date: ds[i], open: c, high: c + spread / 2, low: c - spread / 2, close: c, volume: 0 }));
};

test('EMA10 is seeded with the SMA of its first 10 closes; ATR14 is Wilder seeded with the SMA of 14 ranges', () => {
  const cs = Array.from({ length: 12 }, (_, i) => i + 1);
  const e = emaSeeded(cs, 10);
  assert.ok(Number.isNaN(e[8]));
  near(e[9], 5.5);
  near(e[10], (2 / 11) * 11 + (9 / 11) * 5.5);
  const bars = flat(Array.from({ length: 16 }, () => 100), 2);
  const a = wilderAtr(bars, 14);
  assert.ok(Number.isNaN(a[12]));
  near(a[13], 2);
  near(a[15], 2);
});

test('the washout close puts the next bar exactly at −2 ATR on a plain down day', () => {
  const cs = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i / 3) * 4 + i * 0.1);
  const bars = flat(cs, 2);
  const n = bars.length - 1;
  const e = emaSeeded(bars.map((b) => b.close));
  const a = wilderAtr(bars);
  const c = triggerClose(e[n], a[n], bars[n].close);
  assert.ok(c < bars[n].close);
  const next = [...bars, { date: '2099-01-01', open: bars[n].close, high: bars[n].close, low: c, close: c, volume: 0 }];
  near(stretchSeries(next).at(-1) as number, WASHOUT, 1e-9);
});

test('episodes start more than 10 sessions after the last flagged close', () => {
  const flags = new Array(40).fill(false);
  for (const i of [5, 6, 10, 17, 28, 39]) flags[i] = true;
  // 6/10/17 are within 10 of the previous flag; 28 is 11 after 17; 39 is 11 after 28.
  assert.deepEqual(episodeStarts(flags, 10), [5, 28, 39]);
  assert.deepEqual(episodeStarts(flags, 10, 6), [6, 28, 39]);
});

test('washoutState: fresh on the first close of an episode, numbered repeats after', () => {
  const bars = flat(Array.from({ length: 30 }, () => 100));
  const st = new Array(30).fill(0);
  assert.equal(washoutState(bars, st).flagged, false);
  st[29] = -2.5;
  assert.deepEqual(washoutState(bars, st), { flagged: true, fresh: true, start: bars[29].date, closeNo: 1 });
  st[20] = -2.1; st[25] = -2.01; // 20 → 25 → 29: one run
  assert.deepEqual(washoutState(bars, st), { flagged: true, fresh: false, start: bars[20].date, closeNo: 3 });
  st[25] = 0; // 20 → 29 is 9 sessions: still the same episode
  assert.deepEqual(washoutState(bars, st), { flagged: true, fresh: false, start: bars[20].date, closeNo: 2 });
  st[20] = 0; st[18] = -3; // 18 → 29 is 11 sessions: a new episode
  assert.equal(washoutState(bars, st).fresh, true);
  st[29] = -2; // exactly −2 is not under it
  assert.equal(washoutState(bars, st).flagged, false);
});

test('flagRecord: complete episodes only in the stats, pending ones in recent, baseline over complete sessions', () => {
  const n = 320;
  const cs = Array.from({ length: n }, (_, i) => 100 + i * 0.05);
  const bars = flat(cs);
  const st = new Array(n).fill(0);
  st[260] = -2.5; // complete (20 sessions after)
  st[310] = -2.5; // pending (9 after)
  const r = flagRecord(bars, st, (x) => x < WASHOUT);
  assert.equal(r.episodes.n, 1);
  near(r.episodes.mean, cs[280] / cs[260] - 1);
  assert.equal(r.recent.length, 2);
  assert.equal(r.recent[1].pending, true);
  assert.equal(r.recent[1].sessions, n - 1 - 310);
  assert.equal(r.baseline.n, n - HORIZON - 250);
});

test('RSI is pandas ewm (alpha 1/n, adjust=False), as the survey computed it', () => {
  const r = rsiEwm([10, 11, 10.5, 10, 10.2], 2);
  assert.ok(Number.isNaN(r[0]));
  near(r[1], 100);
  near(r[2], 100 - 100 / 3);
  near(r[3], 40);
  near(r[4], 100 - 100 / 2.2);
});

test('SPY RSI2 rule: buy the close under RSI 10 above the 200-day, sell the first close above the 5-day', () => {
  const up = Array.from({ length: 230 }, (_, i) => 100 + i * 0.5); // last 214.5
  const dip = [210, 205, 204, 216, 218];
  const r = rsi2Replay(flat([...up, ...dip]));
  assert.equal(r.trades.length, 1);
  const t = r.trades[0];
  assert.equal(t.entry, 205); // RSI2 < 10 first on the second down close
  assert.equal(t.exit, 216);
  near(t.ret as number, 216 / 205 - 1 - 0.0002);
  assert.equal(r.open, null);
  // Still under the 5-day at the last bar: the trade is open.
  const r2 = rsi2Replay(flat([...up, 210, 205, 204]));
  assert.equal(r2.trades.length, 0);
  assert.equal(r2.open?.entry, 205);
  // A signal on the very last bar opens a trade (the survey's loop skipped it).
  const r3 = rsi2Replay(flat([...up, 210, 205]));
  assert.equal(r3.open?.entry, 205);
  assert.equal(r3.open?.sessions, 0);
  // Under the 200-day: no trade.
  const down = Array.from({ length: 230 }, (_, i) => 300 - i * 0.5);
  assert.equal(rsi2Replay(flat([...down, 180, 175, 174])).open, null);
  const s = rsi2Stats(r.trades, '0000');
  assert.equal(s.n, 1);
  near(s.mean, 216 / 205 - 1 - 0.0002);
});

test('volOutlook: the band is past sessions within ±2.5 vol pts of today\'s VIX, from 2004', () => {
  const ds = dates(800, '2003-06-02');
  const rows: VolRow[] = ds.map((d, i) => ({
    date: d, vix: i % 2 ? 0.2 : 0.3, rv20: 0.2, rv60: 0.2, next: i < 780 ? (i % 2 ? 0.18 : 0.33) : null,
  }));
  rows.push({ date: '2099-01-01', vix: 0.21, rv20: 0.2, rv60: 0.2, next: null });
  const v = volOutlook(rows);
  assert.ok(v);
  assert.equal(v.band?.median, 0.18);
  assert.ok(v.band && v.band.n < 400);
  assert.ok(v.from >= '2004-01-01');
});

test('sector correlation: identical series read 1, mirrored series read −1', () => {
  const cs = Array.from({ length: 60 }, (_, i) => 100 + Math.sin(i) * 3);
  const a = flat(cs);
  const b = flat(cs.map((c) => c * 2));
  near(sectorCorrelation([a, b]).at(-1)!.value, 1, 1e-9);
  const mirror = flat(cs.map((c, i) => (i ? 0 : c))); // rebuilt below from returns
  let p = 100;
  const rets = cs.map((c, i) => (i ? c / cs[i - 1] - 1 : 0));
  const m = rets.map((r, i) => (i ? (p *= 1 - r) : p));
  mirror.forEach((bar, i) => { bar.close = m[i]; });
  near(sectorCorrelation([a, mirror]).at(-1)!.value, -1, 1e-9);
  assert.equal(correlationReading([], a), null);
});

test('settledSession: a session counts from 4:30 PM ET; weekends and holidays roll back', () => {
  assert.equal(settledSession(new Date('2026-11-19T21:29:00Z')), '2026-11-18'); // 4:29 PM ET
  assert.equal(settledSession(new Date('2026-11-19T21:30:00Z')), '2026-11-19'); // 4:30 PM ET
  assert.equal(settledSession(new Date('2026-11-21T15:00:00Z')), '2026-11-20'); // Saturday
  assert.equal(settledSession(new Date('2026-11-26T22:00:00Z')), '2026-11-25'); // Thanksgiving
});

test('median follows pandas: the two middles averaged for an even count', async () => {
  const { median } = await import('../src/stretch/math');
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.ok(Number.isNaN(median([])));
});

test('rsi2Stats: the yearly rate is over the named window, not the span between trades', () => {
  const t = (entryDate: string, ret: number) => ({ entryDate, entry: 100, nextOpen: 100, exitDate: entryDate, exit: 100 * (1 + ret), ret, retNextOpen: ret, sessions: 2 });
  const s = rsi2Stats([t('2015-01-02', 0.01), t('2016-01-04', -0.01), t('2008-05-01', 0.02)], '2009-01-01', '2019-01-01');
  assert.equal(s.n, 2);
  near(s.perYear, 2 / ((Date.parse('2019-01-01') - Date.parse('2009-01-01')) / (365.25 * 86_400_000)), 1e-9);
});

test('washout alerts: a push for each episode\'s first close (late within 3 sessions), in-app for later closes', async () => {
  const { washoutAlerts } = await import('../src/stretch/alert');
  const bars = flat(Array.from({ length: 40 }, (_, i) => 100 + i * 0.1));
  const rec = flagRecord(bars, new Array(40).fill(0), (x) => x < WASHOUT);
  const st = new Array(40).fill(0);
  const keys = (s: number[]) => washoutAlerts(bars, s, rec).map((a) => `${a.relay ? 'push' : 'app'} ${a.dedupeKey}`);
  assert.deepEqual(keys(st), []);
  // First close on the latest bar: one push, not marked late.
  st[39] = -2.3;
  const fresh = washoutAlerts(bars, st, rec);
  assert.deepEqual(fresh.map((a) => [a.relay, a.dedupeKey]), [[true, `qqq-washout:${bars[39].date}`]]);
  assert.ok(!fresh[0].body.includes('Sent late'));
  assert.match(fresh[0].body, /Context, not a buy signal/);
  // First close two sessions back, latest close also flagged: the late push plus an in-app line for close #2.
  st[37] = -2.1;
  assert.deepEqual(keys(st), [`push qqq-washout:${bars[37].date}`, `app qqq-washout:${bars[37].date}:${bars[39].date}`]);
  assert.match(washoutAlerts(bars, st, rec)[0].body, /Sent late/);
  // First close two sessions back, latest close not flagged: the late push alone.
  st[39] = -1;
  assert.deepEqual(keys(st), [`push qqq-washout:${bars[37].date}`]);
  // First close four sessions back is past the late window; a later close only gets its in-app line.
  st[37] = 0; st[35] = -2.4; st[39] = -2.2;
  assert.deepEqual(keys(st), [`app qqq-washout:${bars[35].date}:${bars[39].date}`]);
});
