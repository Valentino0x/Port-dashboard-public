import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import; every src/ module is loaded in
// `before` with await import() (a hoisted static import once ran against the
// live DB). No network: the COT fetcher is injected.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-futures-context-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let FC: typeof import('../src/jack/futures-context');
let COT: typeof import('../src/jack/cot');
let F: typeof import('../src/jack/futures');
let MH: typeof import('../src/util/market-hours');
let IDEAS: typeof import('../src/db/ideas');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  FC = await import('../src/jack/futures-context');
  COT = await import('../src/jack/cot');
  F = await import('../src/jack/futures');
  MH = await import('../src/util/market-hours');
  IDEAS = await import('../src/db/ideas');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

type Bar = import('../src/ideas/types').DailyBar;
const day = (i: number) => new Date(Date.UTC(2024, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
/** Bars from closes with a fixed ±half-range, open at the previous close. */
const barsFrom = (closes: number[], half = 1): Bar[] =>
  closes.map((c, i) => ({ date: day(i), open: i ? closes[i - 1] : c, high: Math.max(c, i ? closes[i - 1] : c) + half, low: Math.min(c, i ? closes[i - 1] : c) - half, close: c, volume: 1 }));
const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

// ── Trend ────────────────────────────────────────────────────────────────────

test('trend signs: steady rise = +3, steady fall = −3, and a mixed tape', () => {
  const up = FC.trendReading(barsFrom(Array.from({ length: 300 }, (_, i) => 100 + i * 0.5)))!;
  assert.deepEqual(up.legs.map((l) => l.sign), [1, 1, 1]);
  assert.equal(up.sum, 3);
  assert.equal(up.score, 1);

  const down = FC.trendReading(barsFrom(Array.from({ length: 300 }, (_, i) => 500 - i * 0.5)))!;
  assert.equal(down.sum, -3);
  assert.equal(down.score, -1);

  // Up for a year, down for the last ~2 months, a bounce in the last 2 weeks.
  const closes: number[] = [];
  for (let i = 0; i < 300; i++) {
    if (i < 250) closes.push(100 + i);                       // 100 → 349
    else if (i < 290) closes.push(349 - (i - 249) * 2);      // → 267
    else closes.push(267 + (i - 289) * 1.5);                  // → 282
  }
  const mixed = FC.trendReading(barsFrom(closes))!;
  assert.deepEqual(mixed.legs.map((l) => [l.label, l.sign]), [['1M', -1], ['3M', -1], ['12M', 1]]);
  assert.equal(mixed.sum, -1);
  near(mixed.score!, -1 / 3);

  // Too few bars for 12 months: legs that fit, no combined score.
  const short = FC.trendReading(barsFrom(Array.from({ length: 100 }, (_, i) => 100 + i)))!;
  assert.deepEqual(short.legs.map((l) => l.label), ['1M', '3M']);
  assert.equal(short.score, null);
  assert.equal(short.sum, null);
});

test('flip distance in ATRs, the vol-scaled signal, and the next-close flip level', () => {
  // Close +0.5 a day, high/low ±1 around the bar's body → true range 2 every day → ATR14 = 2 exactly.
  const closes = Array.from({ length: 300 }, (_, i) => 1000 + i * 0.5);
  const bars = closes.map((c, i) => ({ date: day(i), open: c, high: c + 1, low: c - 1, close: c, volume: 1 }));
  const r = FC.trendReading(bars)!;
  near(r.atr, 2);
  const m1 = r.legs.find((l) => l.label === '1M')!;
  near(m1.change, 10.5);
  near(m1.flipAtr, 5.25);
  near(m1.s, 10.5 / (2 * Math.sqrt(21)));
  assert.equal(m1.fromDate, bars[299 - 21].date);
  near(m1.nextFlipLevel, closes[299 - 20]);
  const y = r.legs.find((l) => l.label === '12M')!;
  near(y.flipAtr, 126 / 2);
  assert.deepEqual(r.nearest, { label: '1M', flipAtr: 5.25 });
});

test('a consistently back-adjusted series: re-shifting history never flips the ATR-scaled trend; a % return on the shifted level can', () => {
  // Two contracts. A drifts down 10 points over 200 sessions; at the roll B
  // trades 150 points under A (deep backwardation), then drifts down 4 more.
  // What a held, rolled contract made: −14. TradeStation's back-adjusted
  // series shifts every bar before the roll by B − A = −150.
  const A = Array.from({ length: 200 }, (_, i) => 160 - (i * 10) / 199);        // 160 → 150
  const K = -150;
  const B = Array.from({ length: 100 }, (_, i) => 150 + K - (i * 4) / 99);        // 0 → −4: an adjusted level can go negative
  const adjusted = [...A.map((c) => c + K), ...B];
  const r = FC.trendReading(barsFrom(adjusted))!;
  const y = r.legs.find((l) => l.label === '12M')!;
  // The window starts inside contract A: the change is A's move to the roll plus B's move after it.
  const tFrom = 299 - 252;
  near(y.change, (A[199] - A[tFrom]) + (B[99] - B[0]), 1e-9);
  assert.equal(y.sign, -1, 'down: both contracts fell');
  // A later roll shifts the whole history 20 lower: the window's base is now
  // a negative "price", and a % return on it reads up while the change still reads down.
  const deeper = adjusted.map((c) => c - 20);
  const naive = (deeper[299] - deeper[tFrom]) / deeper[tFrom];
  assert.ok(deeper[tFrom] < 0 && naive > 0, 'the % return on a negative, shifted base reads up');
  assert.equal(FC.trendReading(barsFrom(deeper))!.legs.find((l) => l.label === '12M')!.sign, -1);

  // Re-adjusting the whole history by any constant (the next roll shifts everything older) changes nothing.
  for (const shift of [-500, 37.25, 1e4]) {
    const s = FC.trendReading(barsFrom(adjusted.map((c) => c + shift)))!;
    for (const [i, l] of s.legs.entries()) {
      near(l.change, r.legs[i].change, 1e-6);
      near(l.s, r.legs[i].s, 1e-9);
      near(l.flipAtr, r.legs[i].flipAtr, 1e-9);
      assert.equal(l.sign, r.legs[i].sign);
    }
  }

  // An offset confined to bars before the window doesn't touch it at all.
  const older = adjusted.map((c, i) => (i < tFrom ? c + 999 : c));
  const o = FC.trendReading(barsFrom(older))!;
  assert.deepEqual(o.legs.map((l) => l.sign), r.legs.map((l) => l.sign));
});

test('estimated rolls: GC six a year before first notice, ES quarterly in the contract month', () => {
  assert.deepEqual(FC.estimatedRolls('/GC', '2025-11-20', '2026-11-20'), ['2025-11-25', '2026-01-25', '2026-03-25', '2026-05-25', '2026-07-25', '2026-09-25']);
  assert.deepEqual(FC.estimatedRolls('/ES', '2025-11-20', '2026-11-20'), ['2025-12-12', '2026-03-12', '2026-06-12', '2026-09-12']);
  assert.deepEqual(FC.estimatedRolls('/ZN', '2025-11-20', '2026-11-20'), ['2025-11-25', '2026-02-25', '2026-05-25', '2026-08-25']);
  assert.deepEqual(FC.estimatedRolls('/XX', '2025-11-20', '2026-11-20'), []);
  const info = FC.rollInfo('/GC', '2026-11-19')!;
  assert.equal(info.perYear, 6);
  assert.equal(info.latest, '2026-09-25');
  assert.match(info.note, /@GC .*additively back-adjusted/);
});

// ── Stored bars after a roll (futures.ts refresh) ────────────────────────────

/** Trading sessions from a date (weekdays less market holidays). */
const sessionsFrom = (from: string, n: number): string[] => {
  const out: string[] = [];
  for (let d = new Date(`${from}T12:00:00Z`); out.length < n; d = new Date(d.getTime() + 86_400_000)) {
    const ymd = d.toISOString().slice(0, 10);
    if (MH.isTradingDay(ymd)) out.push(ymd);
  }
  return out;
};
/** Bars on those sessions, ±0.5 around each close. */
const barsOn = (dates: string[], close: (i: number) => number): Bar[] =>
  dates.map((date, i) => ({ date, open: close(i), high: close(i) + 0.5, low: close(i) - 0.5, close: close(i), volume: 1 }));
const toRaw = (b: Bar) => ({ TimeStamp: `${b.date}T22:00:00Z`, Open: b.open, High: b.high, Low: b.low, Close: b.close, TotalVolume: b.volume });
/** A fake TradeStation daily-bars call over a series: the newest `barsback` bars, every request recorded. */
const fakeTs = (series: Bar[], calls: number[]) => async (_wire: string, barsback: number) => {
  calls.push(barsback);
  return series.slice(-barsback).map(toRaw);
};
/** 17:15+ ET on a session: that session is settled. */
const settledAt = (ymd: string) => new Date(`${ymd}T23:00:00Z`);

test('refresh sizing and re-shift detection (pure)', () => {
  assert.equal(F.refreshBarsback(100, '2026-11-18', '2026-11-19'), 800, 'short history: full load');
  assert.equal(F.refreshBarsback(300, null, '2026-11-19'), 800);
  assert.equal(F.refreshBarsback(300, '2026-11-18', '2026-11-19'), 15, 'daily: the 15-bar tail');
  // Seven weeks away: 35 weekdays after 10-01 through 11-19, plus 5 stored sessions of overlap.
  assert.equal(F.refreshBarsback(300, '2026-10-01', '2026-11-19'), 40);
  const stored = barsOn(sessionsFrom('2026-01-05', 30), (i) => 100 + i);
  assert.equal(F.seriesReshifted(stored, stored.slice(-15)), false);
  assert.equal(F.seriesReshifted(stored, stored.slice(-15).map((b) => ({ ...b, close: b.close + 0.25 }))), true, 'a quarter-point roll gap');
  assert.equal(F.seriesReshifted(stored, barsOn(sessionsFrom('2027-01-04', 5), () => 100)), true, 'no overlap: reload');
  assert.equal(F.seriesReshifted([], stored), false);
});

test('the first refresh in a run fetches everything stored, healing a step an older build left', async () => {
  // Stored before the roll: 300 sessions drifting down 0.02 a day (ATR ≈ 1).
  // At session 295 TradeStation rolled to a contract 1.5 higher (contango) and
  // shifted every older bar up 1.5; the true rolled move keeps drifting down.
  const D = sessionsFrom('2025-01-06', 320);
  const f = (i: number) => 1000 - 0.02 * i;
  const G = 1.5;
  const ts = barsOn(D, (i) => f(i) + G);                     // today's frame
  // What an older build's 15-bar tail refresh left: the newest 15 in the new frame, the rest in the old.
  const stale = [...barsOn(D.slice(0, 295), f), ...ts.slice(295, 310)];
  const staleLeg = FC.trendReading(stale)!.legs.find((l) => l.label === '1M')!;
  assert.equal(staleLeg.sign, 1, 'the stale step (+1.5) outweighs the true 1M move (−0.42) and flips the leg');
  IDEAS.upsertBars('/ZB', stale);
  // The tail check alone can't see it: the next tail overlaps only new-frame bars.
  assert.equal(F.seriesReshifted(stale, ts.slice(296, 311)), false);

  // Bars already current (through D[309]), first refresh this run: one whole-series request.
  const calls: number[] = [];
  await F.refreshOne(F.futureSpec('/ZB')!, settledAt(D[309]), fakeTs(ts, calls));
  assert.equal(calls.length, 1);
  assert.ok(calls[0] >= 310, `reaches the oldest stored bar (barsback ${calls[0]})`);
  const healed = IDEAS.getBars('/ZB', 1000);
  assert.equal(healed.length, 310);
  assert.ok(healed.every((b, i) => b.date === D[i] && Math.abs(b.close - (f(i) + G)) < 1e-9), 'every stored bar in one frame');
  assert.deepEqual(FC.trendReading(healed)!.legs.map((l) => l.sign), [-1, -1, -1]);
  near(FC.trendReading(healed)!.legs[0].change, -0.02 * 21, 1e-9);
});

test('a roll re-shifts the continuous series: the tail sees it and the refresh reloads it all', async () => {
  // /ZB continues from the test above (already fetched whole this run).
  const D = sessionsFrom('2025-01-06', 320);
  const f = (i: number) => 1000 - 0.02 * i;
  const ts = barsOn(D, (i) => f(i) + 1.5);

  // The next day, nothing re-shifted: one tail request, no reload.
  const next: number[] = [];
  await F.refreshOne(F.futureSpec('/ZB')!, settledAt(D[310]), fakeTs(ts, next));
  assert.deepEqual(next, [15]);
  assert.equal(IDEAS.getBars('/ZB', 1000).length, 311);

  // Another roll at session 312, 0.8 higher: every older bar shifts again.
  const shifted = barsOn(D, (i) => f(i) + 1.5 + (i < 312 ? 0.8 : 0));
  const calls: number[] = [];
  await F.refreshOne(F.futureSpec('/ZB')!, settledAt(D[312]), fakeTs(shifted, calls));
  assert.equal(calls.length, 2, 'the tail, then the reload');
  assert.equal(calls[0], 15);
  assert.ok(calls[1] >= 313, `reload reaches the oldest stored bar (barsback ${calls[1]})`);
  const after = IDEAS.getBars('/ZB', 1000);
  assert.equal(after.length, 313, 'through the settled session only');
  assert.ok(after.every((b, i) => b.date === D[i] && Math.abs(b.close - shifted[i].close) < 1e-9), 'every stored bar in the new frame');
});

test('a refresh after weeks away fetches enough bars to leave no hole', async () => {
  const D = sessionsFrom('2025-01-06', 331);
  const series = barsOn(D, (i) => 500 + 0.1 * i);
  IDEAS.upsertBars('/ZN', series.slice(0, 300));
  const first: number[] = [];
  await F.refreshOne(F.futureSpec('/ZN')!, settledAt(D[299]), fakeTs(series.slice(0, 300), first));
  assert.equal(first.length, 1, 'the run\'s whole-series pass');
  const calls: number[] = [];
  await F.refreshOne(F.futureSpec('/ZN')!, settledAt(D[329]), fakeTs(series, calls));
  assert.equal(calls.length, 1, 'no re-shift: no reload');
  assert.ok(calls[0] >= 35 && calls[0] < 100, `barsback ${calls[0]} covers the 30 missing sessions plus overlap`);
  assert.deepEqual(IDEAS.getBars('/ZN', 1000).map((b) => b.date), D.slice(0, 330), 'every session, none missing');
});

test('changed closes: counts only overlapping sessions whose close moved', () => {
  const a = barsOn(sessionsFrom('2026-01-05', 10), (i) => 100 + i);
  assert.equal(F.changedCloses(a, a), 0);
  assert.equal(F.changedCloses(a, a.slice(5).map((b) => ({ ...b, close: b.close + 0.25 }))), 5);
  assert.equal(F.changedCloses(a, []), 0);
});

// ── COT ──────────────────────────────────────────────────────────────────────

type Row = import('../src/jack/cot').CotRow;
const cotRow = (i: number, mmLong: number, mmShort: number, oi = 1000): Row => ({
  reportDate: day(i * 7), marketCode: '088691', market: 'GOLD', report: 'disagg',
  long: mmLong, short: mmShort, openInterest: oi, net: mmLong - mmShort,
  mmLong, mmShort, mmSpread: 0, levLong: null, levShort: null, levSpread: null, amLong: null, amShort: null, amSpread: null,
});

test('percentile rank: ties count half, extremes read 0 and 100', () => {
  assert.equal(COT.percentileRank([1, 2, 2, 3], 2), 50);
  assert.equal(COT.percentileRank([1, 2, 3], 4), 100);
  assert.equal(COT.percentileRank([1, 2, 3], 0), 0);
  assert.equal(COT.percentileRank([5, 5, 5, 5], 5), 50);
  assert.equal(COT.percentileRank([], 5), null);
});

test('COT reading: net % of OI over the last 156 reports, ties, and the week-over-week change', () => {
  // 200 reports. The oldest 44 sit far above everything (outside the window: must not count).
  // In the window the 155 earlier reports are net % OI 0..154 % of 1000 contracts... spelled out below.
  const rows: Row[] = [];
  for (let i = 0; i < 44; i++) rows.push(cotRow(i, 900, 0));                    // +90% net: excluded
  // 155 earlier in-window reports: net % = (k − 77) / 10 for k = 0..154 → −7.7 … +7.7, with 5 at exactly +2.0.
  for (let k = 0; k < 155; k++) {
    const pct = k < 5 ? 2 : (k - 77) / 10;
    rows.push(cotRow(44 + k, 500 + pct * 10, 500));
  }
  rows.push(cotRow(199, 520, 500));                                               // current: +2.0%
  const r = COT.cotReading(rows, ['mm'])!;
  const g = r.groups[0];
  assert.equal(g.label, 'MM');
  assert.equal(g.weeks, 156);
  near(g.netPctOi, 2);
  // History values: k=0..4 → 2 (5 ties); k=5..154 → (k−77)/10: below 2 for k < 97 (k=5..96 → 92), equal at k=97 (1 more tie).
  near(g.pct!, ((92 + 0.5 * 6) / 155) * 100);
  near(g.chgWw!, 2 - (154 - 77) / 10);
  assert.equal(g.netChg, 20 - (577 - 500));
  assert.equal(r.reportDate, day(199 * 7));
  assert.equal(r.prevDate, day(198 * 7));

  // Highest in the window → 100; too little history → no percentile.
  const top = COT.cotReading([...rows.slice(0, -1), cotRow(199, 600, 0)], ['mm'])!;
  assert.ok(top.groups[0].pct! > 99.9 && top.groups[0].pct! <= 100);
  const young = COT.cotReading(rows.slice(-40), ['mm'])!;
  assert.equal(young.groups[0].pct, null);
  assert.equal(young.groups[0].weeks, 40);
});

const fixture = {
  disagg: { report_date_as_yyyy_mm_dd: '2026-11-10T00:00:00.000', cftc_contract_market_code: '088691', market_and_exchange_names: 'GOLD - COMMODITY EXCHANGE INC.', open_interest_all: '404725', m_money_positions_long_all: '127406', m_money_positions_short_all: '15065', m_money_positions_spread: '40900' },
  tff: { report_date_as_yyyy_mm_dd: '2026-11-10T00:00:00.000', cftc_contract_market_code: '209742', market_and_exchange_names: 'NASDAQ MINI - CHICAGO MERCANTILE EXCHANGE', open_interest_all: '288717', lev_money_positions_long: '58721', lev_money_positions_short: '44754', lev_money_positions_spread: '7829', asset_mgr_positions_long: '107927', asset_mgr_positions_short: '35142', asset_mgr_positions_spread: '5087' },
};

test('parsing CFTC rows: managed money for disagg, leveraged funds + asset managers for TFF', () => {
  const d = COT.parseCotRow('disagg', fixture.disagg)!;
  assert.deepEqual([d.reportDate, d.marketCode, d.long, d.short, d.net, d.openInterest, d.mmSpread], ['2026-11-10', '088691', 127406, 15065, 112341, 404725, 40900]);
  const t = COT.parseCotRow('tff', fixture.tff)!;
  assert.deepEqual([t.long, t.short, t.amLong, t.amShort], [58721, 44754, 107927, 35142]);
  assert.equal(COT.parseCotRow('disagg', { ...fixture.disagg, open_interest_all: '0' }), null);
  assert.equal(COT.parseCotRow('tff', { ...fixture.tff, lev_money_positions_long: undefined }), null);
  const url = decodeURIComponent(COT.cotUrl('tff', ['209742', '13874A'], '2016-01-01'));
  assert.match(url, /gpe5-46if\.json\?/);
  assert.match(url, /cftc_contract_market_code in\('209742','13874A'\) AND report_date_as_yyyy_mm_dd >= '2016-01-01T00:00:00'/);
  assert.match(url, /\$limit=5000/);
});

test('refresh: backfill from 2016 into cot_weekly, then only the last four weeks; idempotent; micros read the big contract', async () => {
  const seen: string[] = [];
  const weeks = (code: string, report: 'disagg' | 'tff', n: number, base: Record<string, string>) =>
    Array.from({ length: n }, (_, i) => ({ ...base, cftc_contract_market_code: code, report_date_as_yyyy_mm_dd: `${new Date(Date.UTC(2016, 0, 5) + i * 7 * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000`, ...(report === 'disagg' ? { m_money_positions_long_all: String(1000 + i) } : { lev_money_positions_long: String(1000 + i) }) }));
  const fetcher = async (url: string) => {
    seen.push(decodeURIComponent(url));
    const since = /report_date_as_yyyy_mm_dd >= '(\d{4}-\d{2}-\d{2})/.exec(decodeURIComponent(url))![1];
    const all = url.includes('72hh-3qpy')
      ? COT.COT_MARKETS.filter((m) => m.report === 'disagg').flatMap((m) => weeks(m.code, 'disagg', 200, fixture.disagg))
      : COT.COT_MARKETS.filter((m) => m.report === 'tff').flatMap((m) => weeks(m.code, 'tff', 200, fixture.tff));
    return all.filter((r) => r.report_date_as_yyyy_mm_dd.slice(0, 10) >= since);
  };
  const first = await COT.refreshCot({ fetcher, pageGapMs: 0, trigger: 'test' });
  assert.equal(first.error, null);
  assert.equal(first.rows, 1200);
  assert.equal(seen.length, 2);
  assert.ok(seen.every((u) => u.includes(">= '2016-01-01T00:00:00'")), 'first run backfills from 2016');
  const n = () => (getDb().prepare('SELECT COUNT(*) AS n FROM cot_weekly').get() as { n: number }).n;
  assert.equal(n(), 1200);

  const second = await COT.refreshCot({ fetcher, pageGapMs: 0, trigger: 'test' });
  assert.equal(second.error, null);
  const newest = new Date(Date.UTC(2016, 0, 5) + 199 * 7 * 86_400_000);
  const since = new Date(newest.getTime() - 28 * 86_400_000).toISOString().slice(0, 10);
  assert.ok(seen.slice(2).every((u) => u.includes(`>= '${since}T00:00:00'`)), 'later runs re-read four weeks');
  assert.equal(second.rows, 2 * 3 * 5);
  assert.equal(n(), 1200, 'no duplicates');

  const gc = COT.cotForRoot('/GC', new Date('2026-11-20T16:00:00Z'))!;
  assert.equal(gc.code, '088691');
  assert.equal(gc.groups[0].label, 'MM');
  assert.equal(gc.groups[0].weeks, 156);
  assert.equal(gc.behind, true);
  const mgc = COT.cotForRoot('/MGC')!;
  assert.equal(mgc.via, '/GC');
  const nq = COT.cotForRoot('/NQ')!;
  assert.deepEqual(nq.groups.map((g) => g.label), ['LF', 'AM']);
  assert.match(nq.caveat!, /hedges of long stock books/);
  assert.match(COT.cotForRoot('/ZN')!.caveat!, /basis trade/);
  assert.equal(gc.caveat, null, 'managed money in metals carries no caveat');
  assert.equal(COT.cotForRoot('/ZC'), null);

  // A failing fetch is reported, not thrown.
  const bad = await COT.refreshCot({ fetcher: async () => ({ message: 'boom' }), pageGapMs: 0 });
  assert.match(bad.error!, /boom/);
});

test('refresh due: Friday 3:30 PM ET release, 30-minute retries until 7 PM, Monday for a holiday week', () => {
  // November 2026 is EST: ET = UTC − 5.
  const et = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00-05:00`);
  const due = COT.cotRefreshDue;

  // Friday 11-20 before the release: the 11-10 report is the newest due.
  assert.equal(COT.expectedCotReport(et('2026-11-20', '15:29')), '2026-11-10');
  assert.equal(due(et('2026-11-20', '15:29'), '2026-11-10', null).due, false);
  // After 3:30 the 11-17 report is due: never tried → fetch.
  assert.equal(COT.expectedCotReport(et('2026-11-20', '15:31')), '2026-11-17');
  assert.equal(due(et('2026-11-20', '15:31'), '2026-11-10', null).due, true);
  // Tried at 15:31 and CFTC isn't out yet: wait 30 minutes, then again; stop at 7 PM.
  assert.equal(due(et('2026-11-20', '15:50'), '2026-11-10', et('2026-11-20', '15:31')).due, false);
  const retry = due(et('2026-11-20', '16:02'), '2026-11-10', et('2026-11-20', '15:31'));
  assert.deepEqual([retry.due, retry.reason], [true, 'release']);
  assert.equal(due(et('2026-11-20', '19:05'), '2026-11-10', et('2026-11-20', '18:31')).due, false);
  // Weekend: nothing.
  assert.equal(due(et('2026-11-21', '16:00'), '2026-11-10', et('2026-11-20', '18:31')).due, false);
  // Holiday week: Monday morning nothing, Monday 3:30 PM again.
  assert.equal(due(et('2026-11-23', '10:00'), '2026-11-10', et('2026-11-20', '18:31')).due, false);
  const mon = due(et('2026-11-23', '15:31'), '2026-11-10', et('2026-11-20', '18:31'));
  assert.deepEqual([mon.due, mon.reason], [true, 'late release']);
  // Up to date: never due, whatever the hour.
  assert.equal(due(et('2026-11-20', '16:00'), '2026-11-17', null).due, false);
  assert.equal(due(et('2026-11-24', '16:00'), '2026-11-17', null).due, false, 'Tuesday 11-24: its report is out Friday');
  // The real Veterans Day week: 11-10 data released Monday 11-16.
  assert.equal(due(et('2026-11-13', '16:00'), '2026-11-03', null).expected, '2026-11-10');
  assert.equal(due(et('2026-11-16', '15:35'), '2026-11-03', et('2026-11-13', '18:40')).due, true);
  // Startup catch-up while behind, even on a weekend.
  assert.deepEqual([due(et('2026-11-22', '11:00'), '2026-11-10', null).due, due(et('2026-11-22', '11:00'), '2026-11-10', null).reason], [true, 'catch-up']);
  // Empty table: backfill now, retry no sooner than 30 minutes.
  assert.equal(due(et('2026-11-22', '11:00'), null, null).due, true);
  assert.equal(due(et('2026-11-22', '11:00'), null, et('2026-11-22', '10:50')).due, false);
  assert.equal(due(et('2026-11-22', '11:00'), null, et('2026-11-22', '10:20')).due, true);
  // Sunday / Monday read the previous Tuesday.
  assert.equal(COT.expectedCotReport(et('2026-11-22', '09:00')), '2026-11-17');
  assert.equal(COT.expectedCotReport(et('2026-11-24', '16:00')), '2026-11-17');
});

test('a holiday-dated report (Monday as-of) counts as that week\'s report', () => {
  const et = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00-05:00`);
  // Veterans Day 2025 fell on Tuesday 11-11, so CFTC dated the report Monday 11-10.
  assert.equal(COT.expectedCotReport(et('2025-11-14', '16:00')), '2025-11-11');
  assert.equal(COT.cotCurrent('2025-11-10', '2025-11-11'), true);
  const fri = COT.cotRefreshDue(et('2025-11-14', '16:00'), '2025-11-10', et('2025-11-14', '15:31'));
  assert.deepEqual([fri.due, fri.reason], [false, 'current'], 'no 30-minute refetching all week');
  assert.equal(COT.cotRefreshDue(et('2025-11-20', '16:00'), '2025-11-10', et('2025-11-14', '15:31')).due, false);
  // The next Friday the 11-18 report is due as usual.
  assert.equal(COT.cotRefreshDue(et('2025-11-21', '16:00'), '2025-11-10', et('2025-11-14', '15:31')).due, true);
  assert.equal(COT.cotCurrent('2025-11-04', '2025-11-11'), false, 'the week before is behind');
  assert.equal(COT.cotCurrent('2007-01-03', '2007-01-02'), true, 'the one Wednesday as-of date');
  assert.equal(COT.cotCurrent(null, '2025-11-11'), false);
  // The panel's view: a Monday-dated row isn't "behind".
  COT.upsertCotRows([{ ...cotRow(0, 600, 100), reportDate: '2025-11-10' }]);
  const gc = COT.cotForRoot('/GC', et('2025-11-14', '16:00'))!;
  assert.equal(gc.reportDate, '2025-11-10');
  assert.equal(gc.behind, false);
  assert.equal(COT.cotForRoot('/GC', et('2025-11-21', '16:00'))!.behind, true);
});

// ── The view ────────────────────────────────────────────────────────────────

test('futures context view: trend from stored bars, COT where mapped, no broker calls', () => {
  const closes = Array.from({ length: 300 }, (_, i) => 2000 + i * 3);
  IDEAS.upsertBars('/HG', barsFrom(closes));
  const v = FC.futuresContext(new Date('2026-11-20T16:00:00Z'));
  assert.match(v.note, /no tested edge/);
  const hg = v.rows.find((r) => r.symbol === '/HG')!;
  assert.equal(hg.trend!.sum, 3);
  assert.equal(hg.cot!.code, '085692');
  assert.ok(hg.roll!.note.includes('@HG'));
  const zc = v.rows.find((r) => r.symbol === '/ZC')!;
  assert.equal(zc.trend, null, 'no bars, no trend');
  assert.equal(zc.cot, null);
  assert.equal(v.cot.newest, new Date(Date.UTC(2016, 0, 5) + 199 * 7 * 86_400_000).toISOString().slice(0, 10));
});
