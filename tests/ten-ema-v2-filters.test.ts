import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; src/ modules only via await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-v2-filt-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let T: typeof import('../src/strategies/ten-ema');
let EW: typeof import('../src/util/et-wall');
let MH: typeof import('../src/util/market-hours');

before(async () => {
  T = await import('../src/strategies/ten-ema');
  EW = await import('../src/util/et-wall');
  MH = await import('../src/util/market-hours');
});

type Bar = import('../src/strategies/ten-ema').TenEmaBar;
type Daily = import('../src/research/store/pack').DailyLike;
type RBar = import('../src/research/store/pack').RBar;

/** NYSE sessions from `from`, n of them (market-hours.ts's calendar). */
function sessions(from: string, n: number): string[] {
  const out: string[] = [];
  let d = MH.isTradingDay(from) ? from : MH.nextTradingDay(from);
  while (out.length < n) { out.push(d); d = MH.nextTradingDay(d); }
  return out;
}

/** Daily bars on a steady trend (pct a session), with a little range. */
function trendDaily(dates: string[], pct: number, start = 100): Daily[] {
  let c = start;
  return dates.map((date) => {
    const o = c;
    c *= 1 + pct;
    return { date, open: o, high: Math.max(o, c) * 1.003, low: Math.min(o, c) * 0.997, close: c, volume: 1e6 };
  });
}

// ── Higher timeframe alignment (look-ahead) ──

test('HTF alignment: a Wednesday daily bar uses the week before, never the week in progress; a Monday uses the week just ended', () => {
  const daily = trendDaily(sessions('2024-01-02', 400), 0.002);
  const D = T.timeframeBars('D', { daily, kind: 'stock' });
  const W = T.timeframeBars('W', { daily, kind: 'stock' });
  const align = T.alignHtf(D, W);
  let wed = 0;
  let mon = 0;
  for (let t = 30; t < D.length; t++) {
    const h = align[t];
    const day = new Date(`${D[t].first}T12:00:00Z`).getUTCDay();
    assert.ok(h >= 0);
    assert.ok((W[h].last as string) < (D[t].first as string), 'the week used ended before the setup bar');
    assert.notEqual(W[h].time, MH.isoWeekId(D[t].first as string), 'never the setup bar’s own week');
    if (h + 1 < W.length) assert.ok((W[h + 1].last as string) >= (D[t].first as string), 'and it is the latest such week');
    assert.equal(T.lastCompletedHtf(D, t, W), h, 'binary search agrees with the two-pointer pass');
    if (day === 3) {
      wed++;
      // The week in progress is the next weekly bar, unused (or, the data's own last week, not a bar at all).
      if (h + 1 < W.length) assert.equal(W[h + 1].time, MH.isoWeekId(D[t].first as string), 'Wednesday: the next weekly bar is the one in progress, unused');
      else assert.equal(MH.isoWeekId(D[D.length - 1].first as string), MH.isoWeekId(D[t].first as string));
    }
    if (day === 1) { mon++; assert.equal(W[h].last, D[t - 1].last, 'Monday: the week that ended on the previous session'); }
  }
  assert.ok(wed > 20 && mon > 20);
});

test('HTF look-ahead: changing the higher-timeframe bar still in progress at t−1 never changes the reading', () => {
  const dates = sessions('2023-01-03', 700);
  const daily = trendDaily(dates, 0.0015);
  // A Wednesday setup bar late in the series.
  let t = dates.length - 30;
  while (!(new Date(`${dates[t]}T12:00:00Z`).getUTCDay() === 3 && new Date(`${dates[t - 2]}T12:00:00Z`).getUTCDay() === 1)) t++;
  const read = (d: Daily[]) => {
    const D = T.timeframeBars('D', { daily: d, kind: 'stock' });
    const W = T.timeframeBars('W', { daily: d, kind: 'stock' });
    const ema = T.emaOf(W.map((b) => b.close));
    const h = T.alignHtf(D, W)[t];
    return T.htfAgrees({ side: 'long', htf: 'W', bars: W, ema, index: h });
  };
  const base = read(daily);
  assert.equal(base.verdict, 'pass');
  // Crash the setup bar's week (Monday and Tuesday before it, Wednesday on) and every later bar.
  const crashed = daily.map((b, i) => (i >= t - 2 ? { ...b, open: b.open * 0.5, high: b.high * 0.5, low: b.low * 0.4, close: b.close * 0.45 } : b));
  assert.deepEqual(read(crashed), base, 'the in-progress week and everything after t−1 are invisible');
  // Only the weeks before Monday: the same bar and reading.
  const Wcut = T.timeframeBars('W', { daily: daily.slice(0, t - 2), kind: 'stock' });
  const cut = T.htfAgrees({ side: 'long', htf: 'W', bars: Wcut, ema: T.emaOf(Wcut.map((b) => b.close)), index: Wcut.length - 1 });
  assert.deepEqual(cut, base);
});

test('HTF alignment: W→M, M→Q and Q→Y by session dates; the year needs 12 bars to be testable', () => {
  const daily = trendDaily(sessions('2000-01-03', 6400), 0.0004);
  for (const [tf, htf] of [['W', 'M'], ['M', 'Q'], ['Q', 'Y']] as const) {
    const S = T.timeframeBars(tf, { daily, kind: 'stock' });
    const H = T.timeframeBars(htf, { daily, kind: 'stock' });
    const al = T.alignHtf(S, H);
    for (let t = 1; t < S.length; t++) {
      if (al[t] < 0) continue;
      assert.ok((H[al[t]].last as string) < (S[t].first as string), `${tf}→${htf}`);
      if (al[t] + 1 < H.length) assert.ok((H[al[t] + 1].last as string) >= (S[t].first as string));
    }
  }
  const Q = T.timeframeBars('Q', { daily, kind: 'stock' });
  const Y = T.timeframeBars('Y', { daily, kind: 'stock' });
  const al = T.alignHtf(Q, Y);
  const yEma = T.emaOf(Y.map((b) => b.close));
  const early = Q.findIndex((b) => (b.first as string) >= '2008-01-01');
  const late = Q.findIndex((b) => (b.first as string) >= '2020-01-01');
  assert.equal(T.htfAgrees({ side: 'long', htf: 'Y', bars: Y, ema: yEma, index: al[early] }).verdict, 'untestable', '8 yearly bars');
  assert.equal(T.htfAgrees({ side: 'long', htf: 'Y', bars: Y, ema: yEma, index: al[late] }).verdict, 'pass', '20 yearly bars');
  const W = T.timeframeBars('W', { daily, kind: 'stock' });
  const M = T.timeframeBars('M', { daily, kind: 'stock' });
  const wEma = T.emaOf(W.map((b) => b.close));
  assert.equal(T.htfAgrees({ side: 'long', htf: 'W', bars: W, ema: wEma, index: 15 }).verdict, 'untestable', 'before the warm-up');
  assert.equal(T.htfAgrees({ side: 'long', htf: 'W', bars: W, ema: wEma, index: -1 }).verdict, 'untestable');
  assert.equal(T.htfAgrees({ side: 'long', htf: 'W', bars: W, ema: wEma, index: 20 }).verdict, 'pass');
  assert.equal(T.htfAgrees({ side: 'short', htf: 'W', bars: W, ema: wEma, index: 20 }).verdict, 'fail');
  assert.ok(M.length > 200);
});

test('HTF: primary = close on the trend side AND E(h) beyond E(h−3); the 1-bar variant is the close test alone (an XAverage identity), both reported', () => {
  assert.deepEqual(T.SPEC.higherTimeframe.slopeBars, [3, 1], 'the primary first, then the variant');
  let s = 7;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const bars: Bar[] = [];
  let c = 100;
  for (let i = 0; i < 3000; i++) { c *= 1 + (r() - 0.5) * 0.05; bars.push({ time: i, open: c, high: c, low: c, close: c, volume: 1 }); }
  const ema = T.emaOf(bars.map((b) => b.close));
  let differ = 0;
  for (let h = 20; h < bars.length; h++) {
    for (const side of ['long', 'short'] as const) {
      const rd = T.htfAgrees({ side, htf: 'D', bars, ema, index: h });
      const above = side === 'long' ? rd.closeSide === 'above' : rd.closeSide === 'below';
      // 1-bar: E(h) vs E(h−1) says nothing the close doesn't.
      assert.equal(rd.byLookback['1'].rising, above, `bar ${h} ${side}: 1-bar slope = close side`);
      assert.equal(rd.byLookback['1'].verdict === 'pass', above);
      assert.equal(rd.byLookback['1'].emaBack, ema[h - 1]);
      // 3-bar primary: the close test AND E(h) beyond E(h−3).
      assert.equal(rd.slopeBars, 3);
      assert.equal(rd.emaBack, ema[h - 3]);
      assert.equal(rd.rising, side === 'long' ? ema[h] > ema[h - 3] : ema[h] < ema[h - 3]);
      assert.equal(rd.verdict === 'pass', above && (rd.rising as boolean));
      assert.deepEqual(rd.byLookback['3'], { verdict: rd.verdict, emaBack: rd.emaBack, rising: rd.rising });
      if (rd.verdict !== rd.byLookback['1'].verdict) differ++;
    }
  }
  assert.ok(differ > 100, `the 3-bar test adds something: it disagrees with the 1-bar on ${differ} readings`);
  // A close back above a still-falling EMA: the 1-bar reading passes, the primary fails.
  const e = [10, 10, 10, 9, 8, 7, 7.1];
  const hb: Bar[] = e.map((_, i) => ({ time: i, open: 1, high: 1, low: 1, close: i === 6 ? 7.5 : 1, volume: 1 }));
  const rd = T.htfAgrees({ side: 'long', htf: 'D', bars: hb, ema: e, index: 6, warmup: 3 });
  assert.equal(rd.closeSide, 'above');
  assert.equal(rd.byLookback['1'].verdict, 'pass', 'E(6) = 7.1 ticked up from E(5) = 7');
  assert.equal(rd.verdict, 'fail', 'but E(6) = 7.1 is still under E(3) = 9');
  // The look-back can be chosen; too few bars behind h is untestable.
  assert.equal(T.htfAgrees({ side: 'long', htf: 'D', bars: hb, ema: e, index: 2, warmup: 1, slopeBars: 3 }).verdict, 'untestable');
  assert.equal(T.htfAgrees({ side: 'long', htf: 'D', bars: hb, ema: e, index: 2, warmup: 1, slopeBars: 1 }).byLookback['1'].verdict, 'fail');
});

test('HTF alignment, intraday: 15m→60m by bar end ≤ start; 60m→D by session, so today’s daily bar is never used', () => {
  const day1 = '2026-11-23';
  const day2 = '2026-11-24';
  const m15: RBar[] = [];
  for (const d of [day1, day2]) {
    for (let k = 0; k < 26; k++) {
      const t = EW.etWallToUtcMs(d, '09:30') + k * 15 * 60_000;
      m15.push({ t, o: 100 + k, h: 101 + k, l: 99 + k, c: 100.5 + k, v: 1000 });
    }
  }
  const b15 = T.timeframeBars('15m', { m15, kind: 'stock' });
  const b60 = T.timeframeBars('60m', { m15, kind: 'stock' });
  assert.equal(b15.length, 52);
  assert.equal(b60.length, 14, '6 full hours + the 15:30-16:00 half hour, each day');
  const al = T.alignHtf(b15, b60);
  const at = (d: string, hm: string) => b15.findIndex((b) => b.start === EW.etWallToUtcMs(d, hm));
  const h1030 = b60.findIndex((b) => b.end === EW.etWallToUtcMs(day2, '10:30'));
  assert.equal(al[at(day2, '10:30')], h1030, '09:30-10:30 ends as the 10:30 bar starts: complete');
  assert.equal(al[at(day2, '10:15')], h1030 - 1, 'at 10:15 the 9:30 hour is in progress: the previous session’s last hour');
  assert.equal(b60[h1030 - 1].session, day1);
  const daily: Daily[] = [day1, day2].map((date) => ({ date, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }));
  const D = T.timeframeBars('D', { daily, kind: 'stock' });
  const ad = T.alignHtf(b60, D);
  for (let i = 0; i < b60.length; i++) assert.equal(ad[i], b60[i].session === day1 ? -1 : 0, 'only the previous session');
  // Slots: minutes since the open.
  assert.equal(b15[0].slot, 0);
  assert.equal(b15[25].slot, 375);
});

test('multi-tf: the period still in progress is dropped (a week holding Mon–Wed only), or kept flagged partial and never read', () => {
  // Sessions through Wednesday 2026-11-18: that week holds Mon–Wed only.
  const dates = sessions('2025-06-02', 400).filter((d) => d <= '2026-11-18');
  assert.equal(dates[dates.length - 1], '2026-11-18');
  const daily = trendDaily(dates, 0.002);
  const W = T.timeframeBars('W', { daily, kind: 'stock' });
  assert.equal(W[W.length - 1].time, '2026-W46', 'the last complete week (Nov 9–13)');
  assert.ok(W.every((b) => !b.partial));
  const Wp = T.timeframeBars('W', { daily, kind: 'stock' }, { keepPartial: true });
  assert.equal(Wp.length, W.length + 1);
  const last = Wp[Wp.length - 1];
  assert.equal(last.time, '2026-W47');
  assert.equal(last.partial, true);
  assert.equal(last.first, '2026-11-16');
  assert.equal(last.last, '2026-11-18');
  // The detector reads the same with or without the partial bar.
  const a = T.detect(W, { tick: 0.01 });
  const b = T.detect(Wp, { tick: 0.01 });
  assert.deepEqual(b.ema, a.ema);
  assert.equal(b.final.completed, W.length);
  assert.deepEqual(b.events.filter((e) => e.kind !== 'armed'), a.events.filter((e) => e.kind !== 'armed'));
  // A week ending on its Friday is complete; one cut by a holiday Friday too (Good Friday 2026-04-03).
  const toFri = trendDaily(sessions('2025-06-02', 400).filter((d) => d <= '2026-11-20'), 0.002);
  assert.equal(T.timeframeBars('W', { daily: toFri, kind: 'stock' }).at(-1)?.time, '2026-W47');
  const toThu = trendDaily(sessions('2025-06-02', 400).filter((d) => d <= '2026-04-02'), 0.002);
  assert.equal(T.timeframeBars('W', { daily: toThu, kind: 'stock' }).at(-1)?.time, '2026-W14', 'Thursday before Good Friday ends its week');
  // Months, quarters and years the same way.
  assert.equal(T.timeframeBars('M', { daily, kind: 'stock' }).at(-1)?.time, '2026-10');
  assert.equal(T.timeframeBars('Q', { daily, kind: 'stock' }).at(-1)?.time, '2026-Q3');
  assert.equal(T.timeframeBars('Y', { daily, kind: 'stock' }).at(-1)?.time, '2025');
  const toYearEnd = trendDaily(sessions('2025-06-02', 400).filter((d) => d <= '2025-12-31'), 0.002);
  assert.equal(T.timeframeBars('Y', { daily: toYearEnd, kind: 'stock' }).at(-1)?.time, '2025', 'the year ending on its last session is complete');
  assert.equal(T.timeframeBars('M', { daily: toYearEnd, kind: 'stock' }).at(-1)?.time, '2025-12');
  // Intraday: a 60m bucket the 15m bars stop inside of.
  const day = '2026-11-23';
  const m15: RBar[] = [0, 1, 2, 3, 4].map((k) => ({ t: EW.etWallToUtcMs(day, '09:30') + k * 15 * 60_000, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  const h60 = T.timeframeBars('60m', { m15, kind: 'stock' });
  assert.equal(h60.length, 1, '9:30–10:30 is complete; 10:30–11:30 holds one 15m bar and is dropped');
  const h60p = T.timeframeBars('60m', { m15, kind: 'stock' }, { keepPartial: true });
  assert.equal(h60p.length, 2);
  assert.equal(h60p[1].partial, true);
  assert.equal(T.timeframeBars('D', { daily, kind: 'stock' }).length, daily.length, 'daily bars are settled sessions');
});

test('multi-tf: periods follow resample.ts (ISO weeks, first and last session); finer bars fall inside their parent', () => {
  const daily = trendDaily(sessions('2025-12-22', 30), 0.001);
  const W = T.timeframeBars('W', { daily, kind: 'stock' });
  const w1 = W.find((b) => b.time === '2026-W01');
  assert.ok(w1, 'ISO week 1 of 2026');
  assert.equal(w1.first, '2025-12-29', 'starts on the Monday in December');
  assert.equal(w1.last, '2026-01-02');
  const D = T.timeframeBars('D', { daily, kind: 'stock' });
  const finer = T.finerOf(W, D);
  for (let j = 0; j < W.length; j++) {
    const kids = finer(j);
    assert.ok(kids.length >= 1);
    assert.equal(kids[0].first, W[j].first);
    assert.equal(kids[kids.length - 1].last, W[j].last);
    assert.equal(Math.max(...kids.map((k) => k.high)), W[j].high);
  }
  assert.deepEqual(finer(-1), []);
  assert.equal(T.htfOf('15m'), '60m');
  assert.equal(T.htfOf('240m'), 'D');
  assert.equal(T.htfOf('Q'), 'Y');
  assert.equal(T.finerTimeframeOf('D'), '15m');
  assert.equal(T.finerTimeframeOf('M'), 'D');
  assert.equal(T.finerTimeframeOf('15m'), null);
});

// ── First touch, leaders ──

test('firstTouch: ordinal 1 only', () => {
  assert.deepEqual(T.firstTouch(1), { pass: true, rule: 'ordinal', ordinal: 1, touchesSinceFlip: null, byRule: { ordinal: true, touchesSinceFlip: null } });
  assert.equal(T.firstTouch(2).pass, false);
  assert.equal(T.firstTouch(0).pass, false);
  assert.deepEqual(T.firstTouch(1, 3).byRule, { ordinal: true, touchesSinceFlip: false });
  assert.equal(T.firstTouch(1, 3).pass, true, 'the primary reads the ordinal');
  assert.equal(T.firstTouch(1, 3, 'touchesSinceFlip').pass, false);
  assert.equal(T.firstTouch(2, 1, 'touchesSinceFlip').pass, true);
});

test('leader filters: top 20% RS, and (themeLeader) a member of a basket that beats SPY and sits above its 50-day', () => {
  const working = { name: 'AI Servers', member: true, ret: 0.2, spyRet: 0.05, close: 130, sma: 120 };
  const lagging = { name: 'Solar', member: true, ret: 0.01, spyRet: 0.05, close: 90, sma: 100 };
  const notMine = { name: 'Banks', member: false, ret: 0.3, spyRet: 0.05, close: 1, sma: 0.5 };
  const a = T.leaderFilters({ rsPercentile: 85, baskets: [working, lagging, notMine] });
  assert.equal(a.leader, true);
  assert.equal(a.rsLeader, true);
  assert.equal(a.themeLeader, true);
  assert.deepEqual(a.memberOf, ['AI Servers', 'Solar']);
  assert.deepEqual(a.working, ['AI Servers']);
  assert.equal(a.baskets.find((b) => b.name === 'Solar')?.working, false);
  assert.equal(T.leaderFilters({ rsPercentile: 80, baskets: [working] }).leader, true, '80th percentile is the top 20%');
  assert.equal(T.leaderFilters({ rsPercentile: 79.9, baskets: [working] }).leader, false);
  const b = T.leaderFilters({ rsPercentile: 90, baskets: [lagging, notMine] });
  assert.equal(b.rsLeader, true);
  assert.equal(b.themeLeader, false);
  const c = T.leaderFilters({ rsPercentile: 90, baskets: [notMine] });
  assert.equal(c.themeLeader, false);
  assert.equal(c.reason, 'not a member of any theme basket');
  const d = T.leaderFilters({ rsPercentile: 40, baskets: [working] });
  assert.equal(d.themeLeader, false);
  assert.equal(d.rsLeader, false);
  const e = T.leaderFilters({ rsPercentile: null, baskets: [working] });
  assert.equal(e.leader, null);
  assert.equal(e.themeLeader, null);
  const f = T.leaderFilters({ rsPercentile: 95, baskets: [{ ...working, ret: null }] });
  assert.equal(f.themeLeader, null, 'a member basket that cannot be measured');
  const g = T.leaderFilters({ rsPercentile: 95, baskets: [{ ...working, close: 110 }] });
  assert.equal(g.themeLeader, false, 'beats SPY but under its 50-day: not working');
});

// ── Quiet pullback ──

/**
 * A long streak on bars 1..12 (bar 0 before it): an advance to the extreme at
 * bar `x`, then a pullback to bar 12; the touch is bar 13. ATR is given flat at
 * 2 so the ratios are plain.
 */
function streakCase(opts: { pullTr?: number; pullVol?: number; drop?: number; x?: number; open?: number; side?: 'long' | 'short' } = {}) {
  const x = opts.x ?? 8;
  const sgn = opts.side === 'short' ? -1 : 1;
  const bars: Bar[] = [];
  let c = 100;
  bars.push({ time: 0, open: c, high: c + 1, low: c - 1, close: c, volume: 1000 });
  for (let i = 1; i <= 12; i++) {
    const adv = i <= x;
    const step = adv ? 1.5 : -0.4;
    const o = c;
    c = c + sgn * (i === 11 && opts.drop ? -opts.drop : step);
    const range = adv ? 2 : opts.pullTr ?? 1;
    const hi = Math.max(o, c) + range / 2;
    const lo = Math.min(o, c) - range / 2;
    bars.push({ time: i, open: o, high: adv && i === x && sgn > 0 ? hi + 1 : hi, low: adv && i === x && sgn < 0 ? lo - 1 : lo, close: c, volume: adv ? 2000 : opts.pullVol ?? 1000 });
  }
  const limit = c - sgn * 3;
  bars.push({ time: 13, open: opts.open ?? c, high: c + 0.5, low: c - 0.5, close: c, volume: 1000 });
  const atr = bars.map(() => 2);
  return { bars, atr, t: 13, streakStart: 1, limit, side: (opts.side ?? 'long') as 'long' | 'short', intraday: false };
}

test('quiet pullback: an orderly pullback passes Q1–Q4 and reports what it measured', () => {
  const q = T.quietPullback(streakCase());
  assert.equal(q.extreme, 8);
  assert.equal(q.pullbackBars, 4, 'bars 9..12: the extreme bar 8 is the pivot');
  assert.equal(q.advanceBars, 7, 'bars 1..7');
  assert.equal(q.atr, 2);
  assert.equal(q.q1.pass, true);
  assert.ok(q.q1.ratio <= 1);
  assert.equal(q.q2.pass, true);
  assert.ok(q.q2.ratio !== null && q.q2.ratio < 0.8);
  assert.equal(q.q3.pass, true);
  assert.equal(q.q4.pass, true);
  assert.equal(q.pass, true);
});

test('quiet pullback: each sub-check fails on its own', () => {
  const wide = T.quietPullback(streakCase({ pullTr: 3 }));
  assert.equal(wide.q1.pass, false, 'Q1: wide pullback bars');
  assert.equal(wide.pass, false);
  const heavy = T.quietPullback(streakCase({ pullVol: 1900 }));
  assert.equal(heavy.q2.pass, false, 'Q2: pullback volume near the advance’s');
  assert.equal(heavy.pass, false);
  const dump = T.quietPullback(streakCase({ drop: 3.5 }));
  assert.equal(dump.q3.pass, false, 'Q3: a 3.5-point (1.75 ATR) close-to-close fall');
  assert.ok(dump.q3.worstDropAtr > 1.5);
  const one = T.quietPullback(streakCase({ x: 11 }));
  assert.equal(one.pullbackBars, 1);
  assert.equal(one.q3.pass, false, 'Q3: one pullback bar is not enough');
  const none = T.quietPullback(streakCase({ x: 12 }));
  assert.equal(none.pullbackBars, 0, 'the extreme on t−1');
  assert.equal(none.q1.pass, false);
  assert.equal(none.q1.meanTr, null);
  assert.equal(none.q3.pass, false);
  assert.equal(none.pass, false);
  const c0 = streakCase();
  const gapIn = T.quietPullback({ ...c0, bars: c0.bars.map((b, i) => (i === 13 ? { ...b, open: c0.limit - 0.1 } : b)) });
  assert.equal(gapIn.q4.pass, false, 'Q4: opened through the limit');
  assert.equal(gapIn.pass, false);
});

test('quiet pullback: Q2 is skipped, and says why, on intraday bars without a norm or with no advance bars', () => {
  const intraday = T.quietPullback({ ...streakCase(), intraday: true });
  assert.equal(intraday.q2.pass, null);
  assert.match(intraday.q2.skipped as string, /time-of-day/);
  assert.equal(intraday.pass, true, 'the other three hold');
  const noAdvance = T.quietPullback(streakCase({ x: 1 }));
  assert.equal(noAdvance.advanceBars, 0);
  assert.match(noAdvance.q2.skipped as string, /no advance bars/);
  // With a norm: each bar's volume over its slot's norm.
  const c = streakCase();
  const norm = c.bars.map((b, i) => (i <= 8 ? 2000 : 1000)); // the pullback trades exactly its norm, the advance its norm
  const normed = T.quietPullback({ ...c, intraday: true, volumeNorm: norm });
  assert.equal(normed.q2.skipped, null);
  assert.ok(Math.abs((normed.q2.ratio as number) - 1) < 1e-12);
  assert.equal(normed.q2.pass, false);
});

test('quiet pullback: shorts mirror (the extreme is the lowest low, a rally is the "drop")', () => {
  const q = T.quietPullback(streakCase({ side: 'short' }));
  assert.equal(q.extreme, 8);
  assert.equal(q.pass, true);
  const ramp = T.quietPullback(streakCase({ side: 'short', drop: 3.5 }));
  assert.equal(ramp.q3.pass, false);
});

test('timeOfDayVolume: the mean of the same slot over earlier sessions only, NaN until 5 sessions', () => {
  const bars: Bar[] = [];
  for (let s = 0; s < 30; s++) {
    for (let k = 0; k < 3; k++) bars.push({ time: s * 10 + k, open: 1, high: 1, low: 1, close: 1, volume: (k + 1) * 100 + s, session: `S${String(s).padStart(2, '0')}`, slot: k * 15 });
  }
  const norm = T.timeOfDayVolume(bars, 20, 5);
  for (let s = 0; s < 30; s++) {
    for (let k = 0; k < 3; k++) {
      const v = norm[s * 3 + k];
      if (s < 5) { assert.ok(Number.isNaN(v)); continue; }
      const prev = Array.from({ length: Math.min(20, s) }, (_, j) => (k + 1) * 100 + (s - 1 - j));
      assert.ok(Math.abs(v - prev.reduce((a, b) => a + b, 0) / prev.length) < 1e-9, `session ${s} slot ${k}`);
    }
  }
});
