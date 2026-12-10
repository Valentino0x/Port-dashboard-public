import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; every src/ module is loaded in
// `before` with await import() (a hoisted static import once ran a test
// against the live DB). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-research-store-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let P: typeof import('../src/research/store/pack');
let R: typeof import('../src/research/store/resample');
let C: typeof import('../src/research/store/coverage');
let S: typeof import('../src/research/store/store');
let DB: typeof import('../src/research/store/db');
let MH: typeof import('../src/util/market-hours');
let EW: typeof import('../src/util/et-wall');

before(async () => {
  P = await import('../src/research/store/pack');
  R = await import('../src/research/store/resample');
  C = await import('../src/research/store/coverage');
  S = await import('../src/research/store/store');
  DB = await import('../src/research/store/db');
  MH = await import('../src/util/market-hours');
  EW = await import('../src/util/et-wall');
  const file = DB.getResearchDb().name;
  assert.ok(path.resolve(file).startsWith(path.resolve(dir)), 'tests must not touch the live research store');
});

type RBar = import('../src/research/store/pack').RBar;
type Daily = import('../src/research/store/pack').DailyLike;

const et = (ymd: string, hhmm: string) => EW.etWallToUtcMs(ymd, hhmm);
const M15 = 15 * 60_000;

/** 15-minute bars from `fromMs` (bar starts) every 15 minutes while `keep(start)` holds, with a deterministic path. */
function bars15(fromMs: number, toMs: number, keep: (t: number) => boolean = () => true, base = 100): RBar[] {
  const out: RBar[] = [];
  let i = 0;
  for (let t = fromMs; t < toMs; t += M15) {
    if (!keep(t)) continue;
    const o = base + Math.sin(i / 5) * 2 + i * 0.01;
    const c = o + Math.cos(i / 3) * 0.5;
    out.push({ t, o, h: Math.max(o, c) + 0.25, l: Math.min(o, c) - 0.25, c, v: 1000 + i });
    i++;
  }
  return out;
}

const sameBits = (a: number, b: number) => Object.is(a, b);

// ── pack ──

test('pack: round trip is exact, bit for bit, on intraday and daily bars', () => {
  const tricky = [123456.789012345, 0.000123456789, 1e-300, 98765.4321, 5.005, 0.1 + 0.2, -0, 4321.987654321987];
  const bars: RBar[] = tricky.map((x, i) => ({ t: 1_700_000_000_000 + i * M15, o: x, h: x * 1.000001, l: x / 3, c: x + 1e-9, v: i === 0 ? Number.MAX_SAFE_INTEGER : i * 123_456_789 }));
  const back = P.unpackBars(P.packBars(bars, 'ms'));
  assert.equal(back.length, bars.length);
  bars.forEach((b, i) => {
    for (const k of ['t', 'o', 'h', 'l', 'c', 'v'] as const) assert.ok(sameBits(back[i][k], b[k]), `${k} at ${i}: ${back[i][k]} vs ${b[k]}`);
  });
  assert.equal(P.packedTimeKind(P.packBars(bars, 'ms')), 'ms');

  const daily: Daily[] = [
    { date: '1993-01-29', open: 43.96875, high: 43.96875, low: 43.75, close: 43.9375, volume: 1003200 },
    { date: '2026-11-24', open: 672.11, high: 675.99, low: 668.5, close: 671.87, volume: 81_234_567 },
  ];
  const packed = P.packBars(daily.map(P.dailyToRBar), 'date');
  assert.equal(P.packedTimeKind(packed), 'date');
  assert.deepEqual(P.unpackBars(packed).map(P.rbarToDaily), daily);
  assert.equal(P.dateInt('2026-11-24'), 20261124);
  assert.equal(P.intDate(20261124), '2026-11-24');
  assert.deepEqual(P.unpackBars(P.packBars([])), []);
});

test('pack: Float32 would not do (why the columns are Float64)', () => {
  const px = 123456.78;
  assert.notEqual(Math.fround(px), px, 'Float32 loses the cents on a six-figure price');
  const back = P.unpackBars(P.packBars([{ t: 1, o: px, h: px, l: px, c: px, v: 1 }]));
  assert.equal(back[0].c, px);
});

test('pack: rejects a time that is not a safe integer, and a blob that is not one', () => {
  assert.throws(() => P.packBars([{ t: 1.5, o: 1, h: 1, l: 1, c: 1, v: 1 }]), /safe integer/);
  assert.throws(() => P.unpackBars(Buffer.from('not gzip')));
});

test('pack: bad prices are counted', () => {
  assert.equal(P.isBadBar({ o: 1, h: 2, l: 0, c: 1 }), true);
  assert.equal(P.isBadBar({ o: 1, h: 2, l: -0.01, c: 1 }), true);
  assert.equal(P.isBadBar({ o: 1, h: 2, l: NaN, c: 1 }), true);
  assert.equal(P.isBadBar({ o: 1, h: 2, l: 0.5, c: 1 }), false);
  assert.equal(P.badBarCount([{ o: 1, h: 2, l: 0.5, c: 1 }, { o: 0, h: 2, l: 0.5, c: 1 }]), 1);
});

// ── resample: daily -> periods ──

function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = Date.parse(`${from}T12:00:00Z`); d <= Date.parse(`${to}T12:00:00Z`); d += 86_400_000) {
    const day = new Date(d).getUTCDay();
    if (day !== 0 && day !== 6) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
}
const dailyOf = (dates: string[]): Daily[] => dates.map((date, i) => ({ date, open: 100 + i, high: 101 + i + (i % 3), low: 99 + i - (i % 2), close: 100.5 + i, volume: 1000 * (i + 1) }));

test('resample: weekly, monthly, quarterly and yearly carry their id and both session dates', () => {
  const d = dailyOf(weekdays('2025-12-22', '2026-04-03'));
  const w = R.resampleDaily(d, 'W');
  // ISO week 1 of 2026 starts Monday 2025-12-29: it takes the year's last three sessions.
  const w1 = w.find((b) => b.id === '2026-W01')!;
  assert.equal(w1.first, '2025-12-29');
  assert.equal(w1.last, '2026-01-02');
  assert.equal(w1.sessions, 5);
  const inW1 = d.filter((b) => b.date >= '2025-12-29' && b.date <= '2026-01-02');
  assert.equal(w1.open, inW1[0].open);
  assert.equal(w1.close, inW1[inW1.length - 1].close);
  assert.equal(w1.high, Math.max(...inW1.map((b) => b.high)));
  assert.equal(w1.low, Math.min(...inW1.map((b) => b.low)));
  assert.equal(w1.volume, inW1.reduce((n, b) => n + b.volume, 0));
  assert.equal(w[0].id, '2025-W52');

  const m = R.resampleDaily(d, 'M');
  assert.deepEqual(m.map((b) => b.id), ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04']);
  assert.equal(m[1].first, '2026-01-01');
  assert.equal(m[1].last, '2026-01-30');

  const q = R.resampleDaily(d, 'Q');
  assert.deepEqual(q.map((b) => [b.id, b.first, b.last]), [['2025-Q4', '2025-12-22', '2025-12-31'], ['2026-Q1', '2026-01-01', '2026-03-31'], ['2026-Q2', '2026-04-01', '2026-04-03']]);
  const y = R.resampleDaily(d, 'Y');
  assert.deepEqual(y.map((b) => b.id), ['2025', '2026']);
  assert.equal(y[1].sessions, d.filter((b) => b.date >= '2026').length);

  // The two repo conventions, chosen explicitly.
  assert.equal(R.asDaily(m, 'last')[1].date, '2026-01-30');
  assert.equal(R.asDaily(m, 'first')[1].date, '2026-01-01');
});

// ── resample: 15m -> 60m / 240m ──

const STOCK_DAY = '2026-11-24'; // a Tuesday, EST
const regularDay = (ymd: string) => bars15(et(ymd, '04:00'), et(ymd, '20:00'));

test('resample: stock 60m is 9:30-10:30 … 15:30-16:00, the last bar 30 minutes', () => {
  const b = regularDay(STOCK_DAY);
  const h = R.resampleIntraday(b, 60, 'stock');
  const starts = h.map((x) => EW.etWallOf(x.t).slice(11));
  assert.deepEqual(starts, ['09:30', '10:30', '11:30', '12:30', '13:30', '14:30', '15:30']);
  assert.deepEqual(h.map((x) => x.n), [4, 4, 4, 4, 4, 4, 2]);
  assert.equal(EW.etWallOf(h[6].end).slice(11), '16:00');
  assert.equal(EW.etWallOf(h[0].end).slice(11), '10:30');
  assert.ok(h.every((x) => x.session === STOCK_DAY));
  // Aggregation of the first bar: the 9:30, 9:45, 10:00, 10:15 bars.
  const first = b.filter((x) => x.t >= et(STOCK_DAY, '09:30') && x.t < et(STOCK_DAY, '10:30'));
  assert.equal(first.length, 4);
  assert.equal(h[0].o, first[0].o);
  assert.equal(h[0].c, first[3].c);
  assert.equal(h[0].h, Math.max(...first.map((x) => x.h)));
  assert.equal(h[0].l, Math.min(...first.map((x) => x.l)));
  assert.equal(h[0].v, first.reduce((n, x) => n + x.v, 0));
  // Pre- and post-market bars are not in any stock bar.
  const rth = b.filter((x) => x.t >= et(STOCK_DAY, '09:30') && x.t < et(STOCK_DAY, '16:00'));
  assert.equal(h.reduce((n, x) => n + x.n, 0), rth.length);
});

test('resample: stock 240m is 9:30-13:30 and 13:30-16:00, in summer time too', () => {
  for (const day of [STOCK_DAY, '2026-07-15']) {
    const f = R.resampleIntraday(regularDay(day), 240, 'stock');
    assert.deepEqual(f.map((x) => [EW.etWallOf(x.t).slice(11), EW.etWallOf(x.end).slice(11), x.n]), [['09:30', '13:30', 16], ['13:30', '16:00', 10]], day);
  }
});

/** One Globex session's 15-minute bars: from the 18:00 ET open on `openDate` to 17:00 the next day. */
const globex = (openDate: string, closeDate: string) => bars15(et(openDate, '18:00'), et(closeDate, '17:00'), undefined, 20_000);

test('resample: futures anchor at the 18:00 ET open, sessions dated by the day they end', () => {
  // Monday 2026-11-23's session opens Sunday 18:00.
  const b = globex('2026-11-22', '2026-11-23');
  assert.equal(b.length, 92);
  const h = R.resampleIntraday(b, 60, 'future');
  assert.equal(h.length, 23);
  assert.equal(EW.etWallOf(h[0].t), '2026-11-22T18:00');
  assert.ok(h.every((x) => x.session === '2026-11-23'));
  const f = R.resampleIntraday(b, 240, 'future');
  assert.deepEqual(f.map((x) => [EW.etWallOf(x.t).slice(11), EW.etWallOf(x.end).slice(11), x.n]), [
    ['18:00', '22:00', 16], ['22:00', '02:00', 16], ['02:00', '06:00', 16], ['06:00', '10:00', 16], ['10:00', '14:00', 16], ['14:00', '17:00', 12],
  ]);
  // Every bar's session is futuresSessionOf's.
  for (const x of b) assert.equal(R.sessionOfBar(x.t, 'future'), MH.futuresSessionOf(new Date(x.t).toISOString()));
});

test('resample: a futures bucket never spans the 17:00-18:00 break or two opens dated the same session', () => {
  // Tuesday's session (opens Monday 18:00) right after Monday's: the 16:45 and 18:00 bars split.
  const both = [...globex('2026-11-22', '2026-11-23'), ...globex('2026-11-23', '2026-11-24')];
  const f = R.resampleIntraday(both, 240, 'future');
  assert.equal(f.length, 12);
  assert.deepEqual([...new Set(f.map((x) => x.session))], ['2026-11-23', '2026-11-24']);
  // Thanksgiving 2026 (Thu 11-26): the session opened Wednesday 18:00 and the one opened Thursday 18:00 are both
  // dated Friday 11-27 (futuresSessionOf), but they are two opens, so no bucket merges them.
  const wed = bars15(et('2026-11-25', '18:00'), et('2026-11-26', '13:00'), undefined, 20_000);
  const thu = bars15(et('2026-11-26', '18:00'), et('2026-11-27', '13:15'), undefined, 20_000);
  const g = R.resampleIntraday([...wed, ...thu], 240, 'future');
  assert.ok(g.every((x) => x.session === '2026-11-27'));
  assert.equal(EW.etWallOf(g[0].t), '2026-11-25T18:00');
  const thuFirst = g.find((x) => EW.etWallOf(x.t) === '2026-11-26T18:00');
  assert.ok(thuFirst, 'Thursday 18:00 opens its own bucket');
  assert.equal(g.reduce((n, x) => n + x.n, 0), wed.length + thu.length);
  for (const x of [...wed, ...thu]) assert.equal(R.sessionOfBar(x.t, 'future'), MH.futuresSessionOf(new Date(x.t).toISOString()));
});

test('resample: compareWithNative matches bars by their end stamp', () => {
  const h = R.resampleIntraday(regularDay(STOCK_DAY), 60, 'stock');
  const native = h.map((x) => ({ end: x.end, o: x.o, h: x.h, l: x.l, c: x.c, v: x.v }));
  const ok = R.compareWithNative(h, native);
  assert.equal(ok.matched, 7);
  assert.equal(ok.mismatched.length, 0);
  assert.equal(ok.unmatched.length, 0);
  const off = native.map((x, i) => (i === 2 ? { ...x, c: x.c + 0.01 } : i === 6 ? { ...x, end: x.end + 30 * 60_000 } : x));
  const bad = R.compareWithNative(h, off);
  assert.equal(bad.mismatched.length, 1);
  assert.equal(bad.mismatched[0].field, 'close');
  assert.equal(bad.unmatched.length, 0, 'a native bar past the local span is out of the comparison');
});

// ── coverage ──

test('coverage: daily gaps are measured inside the symbol\'s own span against the calendar', () => {
  const cal = weekdays('2026-11-02', '2026-11-20');
  const sym = cal.filter((d) => d >= '2026-11-04' && d !== '2026-11-10');
  const g = C.dailyGaps([...sym, '2026-11-21'].sort(), cal);
  assert.equal(g.from, '2026-11-04');
  assert.deepEqual(g.missing, ['2026-11-10']);
  assert.deepEqual(g.extra, [], 'a date past the calendar\'s span is not an extra');
  const g2 = C.dailyGaps(['2026-11-04', '2026-11-07', '2026-11-09'], cal);
  assert.deepEqual(g2.extra, ['2026-11-07'], 'a Saturday session is an extra');
  assert.deepEqual(g2.missing, ['2026-11-05', '2026-11-06']);
});

test('coverage: 15m sessions reconcile with daily, and mismatches are reported', () => {
  const days = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];
  const m15: RBar[] = [];
  const daily = new Map<string, Daily>();
  days.forEach((d, i) => {
    const b = bars15(et(d, '09:30'), et(d, '16:00'), undefined, 50 + i);
    if (d !== '2026-11-19') m15.push(...b); // 11-19: daily only
    const close = b[b.length - 1].c;
    daily.set(d, {
      date: d, open: b[0].o, high: Math.max(...b.map((x) => x.h)), low: Math.min(...b.map((x) => x.l)), close,
      volume: b.reduce((n, x) => n + x.v, 0),
    });
  });
  // 11-17: the daily close differs by more than a tick; 11-18: a 15m high above the daily high; 11-20: volume 30% off.
  daily.set('2026-11-17', { ...daily.get('2026-11-17')!, close: daily.get('2026-11-17')!.close + 0.05 });
  daily.set('2026-11-18', { ...daily.get('2026-11-18')!, high: daily.get('2026-11-18')!.high - 0.2 });
  daily.set('2026-11-20', { ...daily.get('2026-11-20')!, volume: daily.get('2026-11-20')!.volume * 1.3 });
  // A 15m session with no daily bar.
  const extraDay = bars15(et('2026-11-13', '09:30'), et('2026-11-13', '16:00'));
  const r = C.reconcileMonth('2026-11', [...extraDay, ...m15], daily, 'stock', { spanFrom: '2026-11-13', spanTo: '2026-11-20' });
  assert.equal(r.sessions, 5);
  assert.equal(r.compared, 4);
  assert.deepEqual(r.closeMismatches.map((x) => x.session), ['2026-11-17']);
  assert.deepEqual(r.rangeViolations.map((x) => x.session), ['2026-11-18']);
  assert.deepEqual(r.volumeMismatches.map((x) => x.session), ['2026-11-20']);
  assert.deepEqual(r.noDaily, ['2026-11-13']);
  assert.deepEqual(r.no15m, ['2026-11-19']);
  // Within a tick is a match.
  daily.set('2026-11-17', { ...daily.get('2026-11-17')!, close: daily.get('2026-11-17')!.close - 0.045 });
  assert.equal(C.reconcileMonth('2026-11', m15, daily, 'stock').closeMismatches.length, 0);
});

test('coverage: symbolCoverage reads the store, uses SPY as the calendar and saves its summary', async () => {
  const cal = weekdays('2026-10-01', '2026-11-20');
  S.upsertSymbol({ symbol: 'SPY', wire: 'SPY', kind: 'etf', tier: 't1', reasons: ['benchmark'] });
  S.replaceDaily('SPY', 'SPY', dailyOf(cal), '2026-11-20');
  S.upsertSymbol({ symbol: 'COVX', wire: 'COVX', kind: 'stock', tier: 't1', reasons: ['theme'] });
  const days = cal.filter((d) => d >= '2026-11-02');
  const m15 = days.flatMap((d) => bars15(et(d, '09:30'), et(d, '16:00')));
  const daily: Daily[] = days.filter((d) => d !== '2026-11-11').map((d) => {
    const b = m15.filter((x) => R.sessionOfBar(x.t, 'stock') === d);
    return { date: d, open: b[0].o, high: Math.max(...b.map((x) => x.h)), low: Math.min(...b.map((x) => x.l)), close: b[b.length - 1].c, volume: b.reduce((n, x) => n + x.v, 0) };
  });
  S.replaceDaily('COVX', 'COVX', daily, '2026-11-20');
  S.mergeM15('COVX', 'stock', m15);
  const rep = await C.symbolCoverage('COVX');
  assert.equal(rep.summary.daily?.missing, 1);
  assert.equal(rep.summary.daily?.firstMissing, '2026-11-11');
  assert.equal(rep.summary.m15?.sessions, days.length);
  assert.equal(rep.summary.m15?.noDaily, 1, 'the 15m session with no daily bar');
  assert.equal(rep.summary.m15?.closeMismatches, 0);
  assert.equal(rep.summary.m15?.rangeViolations, 0);
  assert.ok(JSON.parse(S.getSymbol('COVX')!.coverage!).m15.sessions === days.length, 'saved on the symbol');
  assert.ok(C.allDailyGaps().some((g) => g.symbol === 'COVX' && g.missing === 1));
});

// ── store: bad prices, replace guards, 15m merge ──

test('store: a symbol whose TradeStation history has a price <= 0 is stored but flagged bad-prices', () => {
  S.upsertSymbol({ symbol: 'VISN', wire: 'VISN', kind: 'stock', tier: null, reasons: ['universe'] });
  const d = dailyOf(weekdays('2026-11-02', '2026-11-20'));
  d[3] = { ...d[3], low: 0 };
  const r = S.replaceDaily('VISN', 'VISN', d, '2026-11-20');
  assert.equal(r.bad, 1);
  assert.equal(S.readDaily('VISN').length, d.length, 'stored as sent');
  S.recordOutcome('VISN', '1d', { ok: true });
  let row = S.getSymbol('VISN')!;
  assert.equal(row.status, 'bad-prices');
  assert.equal(row.daily_bad, 1);
  assert.match(row.error ?? '', /price <= 0/);
  // A later failure doesn't hide the flag.
  S.recordOutcome('VISN', '1d', { ok: false, status: 'failed', error: 'HTTP 500' });
  row = S.getSymbol('VISN')!;
  assert.equal(row.status, 'bad-prices');

  // A bad 15-minute bar flags too.
  S.upsertSymbol({ symbol: 'LPG', wire: 'LPG', kind: 'stock', tier: 't2', reasons: ['dollar-volume'] });
  const b = bars15(et(STOCK_DAY, '09:30'), et(STOCK_DAY, '16:00'));
  b[5] = { ...b[5], o: -1 };
  S.mergeM15('LPG', 'stock', b);
  S.recordOutcome('LPG', '15m', { ok: true });
  assert.equal(S.getSymbol('LPG')!.m15_bad, 1);
  assert.equal(S.getSymbol('LPG')!.status, 'bad-prices');
});

test('store: the daily replace keeps series-heal\'s guards (MIN_KEEP, mergeDownload) and heals a split', () => {
  S.upsertSymbol({ symbol: 'GRD', wire: 'GRD', kind: 'stock', tier: null, reasons: ['universe'] });
  const dates = weekdays('2026-06-01', '2026-11-20');
  const stored = dailyOf(dates);
  S.replaceDaily('GRD', 'GRD', stored, '2026-11-20');
  const before = JSON.stringify(S.readDaily('GRD'));

  // Too short: refused, nothing written.
  assert.throws(() => S.replaceDaily('GRD', 'GRD', stored.slice(-Math.floor(stored.length * 0.8)), '2026-11-20'), S.ReplaceRefusedError);
  assert.equal(JSON.stringify(S.readDaily('GRD')), before);
  // Empty: refused.
  assert.throws(() => S.replaceDaily('GRD', 'GRD', [], '2026-11-20'), S.ReplaceRefusedError);

  // A download that stops two sessions short keeps the stored bars after its end (up to the settled session).
  const short = stored.slice(0, -2);
  const r = S.replaceDaily('GRD', 'GRD', short, '2026-11-20');
  assert.equal(r.keptAfter, 2);
  assert.equal(S.readDaily('GRD').length, stored.length);

  // A 2:1 split TradeStation applied to the history: the whole series is replaced by the adjusted one.
  const adjusted = stored.map((b) => ({ ...b, open: b.open / 2, high: b.high / 2, low: b.low / 2, close: b.close / 2, volume: b.volume * 2 }));
  S.replaceDaily('GRD', 'GRD', adjusted, '2026-11-20');
  assert.deepEqual(S.readDaily('GRD'), adjusted);
  const row = S.getSymbol('GRD')!;
  assert.equal(row.daily_count, stored.length);
  assert.equal(row.daily_first, dates[0]);
  assert.equal(row.daily_last, dates[dates.length - 1]);
});

test('store: 15m pages merge by month, idempotently, skipping a stock\'s pre/post market', () => {
  S.upsertSymbol({ symbol: 'MRG', wire: 'MRG', kind: 'stock', tier: 't1', reasons: ['theme'] });
  const oct = regularDay('2026-10-30');
  const nov = regularDay('2026-11-02');
  const m1 = S.mergeM15('MRG', 'stock', [...oct, ...nov]);
  assert.equal(m1.months, 2);
  assert.equal(m1.added, 52);
  assert.equal(m1.skipped, oct.length + nov.length - 52, 'pre/post-market bars are not stored');
  assert.deepEqual(S.m15Months('MRG'), ['2026-10', '2026-11']);
  const m2 = S.mergeM15('MRG', 'stock', nov);
  assert.equal(m2.added, 0);
  assert.equal(m2.replaced, 26);
  const row = S.getSymbol('MRG')!;
  assert.equal(row.m15_count, 52);
  assert.equal(row.m15_first, et('2026-10-30', '09:30'));
  assert.equal(row.m15_last, et('2026-11-02', '15:45'));
  // A revised bar replaces the stored one.
  const fix = { ...nov[40], c: 999 };
  S.mergeM15('MRG', 'stock', [fix]);
  assert.equal(S.readM15('MRG').find((b) => b.t === fix.t)!.c, 999);
  assert.equal(S.readM15('MRG', et('2026-11-02', '00:00')).length, 26);
  // A futures Sunday-evening bar is stored in its session's month: Monday 2026-06-01's session opens Sunday 05-31.
  S.upsertSymbol({ symbol: '/ESX', wire: '@ES', kind: 'future', tier: 't1', reasons: ['futures-root'] });
  S.mergeM15('/ESX', 'future', bars15(et('2026-05-31', '18:00'), et('2026-05-31', '19:00')));
  assert.deepEqual(S.m15Months('/ESX'), ['2026-06']);
});

test('db: the research store refuses to be the main database', async () => {
  DB.closeResearchDb();
  const saved = process.env.RESEARCH_DB_PATH;
  process.env.RESEARCH_DB_PATH = process.env.DB_PATH;
  try {
    assert.throws(() => DB.getResearchDb(), /main database/);
  } finally {
    process.env.RESEARCH_DB_PATH = saved;
  }
  assert.ok(DB.getResearchDb().name.startsWith(path.join(dir, 'research')));
  assert.ok(S.getSymbol('MRG'), 'reopened the same store');
});

// ── The probe's fixtures (written by the backend on the live machine; skipped until they are in the repo) ──

// The probe writes them to data/research/probe/ on the live machine (never the repo's tracked tree). Point
// RESEARCH_PROBE_FIXTURES at that folder, or copy a small set into tests/fixtures/research-probe/ deliberately.
const FIXTURES = process.env.RESEARCH_PROBE_FIXTURES || path.join(__dirname, 'fixtures', 'research-probe');

test('resample: parity with TradeStation\'s native 60m / 240m bars (probe fixtures)', { skip: !fs.existsSync(path.join(FIXTURES, 'SPY-15m.json')) && 'no probe fixtures yet' }, async () => {
  const F = await import('../src/research/fetch/tradestation');
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')) as { kind: string; bars: import('../src/research/fetch/tradestation').RawBar[] };
  for (const tag of ['SPY', 'NQ']) {
    if (!fs.existsSync(path.join(FIXTURES, `${tag}-15m.json`))) continue;
    const m15 = read(`${tag}-15m.json`);
    const kind = R.sessionKindOf(m15.kind);
    const bars = F.parseIntraday(m15.bars, 15, Date.now());
    for (const iv of [60, 240]) {
      const file = `${tag}-${iv}m.native.json`;
      if (!fs.existsSync(path.join(FIXTURES, file))) continue;
      const native = read(file).bars
        .map((r) => ({ end: Date.parse(String(r.TimeStamp)), o: Number(r.Open), h: Number(r.High), l: Number(r.Low), c: Number(r.Close), v: Number(r.TotalVolume) }))
        .filter((b) => b.end > (bars[0]?.t ?? Infinity));
      const rep = R.compareWithNative(R.resampleIntraday(bars, iv, kind), native);
      assert.ok(rep.matched > 0, `${file}: some bars compared`);
      assert.equal(rep.unmatched.length, 0, `${file}: ${JSON.stringify(rep.unmatched.slice(0, 3))}`);
      assert.equal(rep.mismatched.length, 0, `${file}: ${JSON.stringify(rep.mismatched.slice(0, 3))}`);
    }
  }
});

test('store: a symbol the plan dropped loses its tier (hand-added ones keep theirs)', () => {
  S.upsertSymbol({ symbol: 'KEEP1', wire: 'KEEP1', kind: 'stock', tier: 't1', reasons: ['theme'] });
  S.upsertSymbol({ symbol: 'GONE1', wire: 'GONE1', kind: 'stock', tier: 't2', reasons: ['dollar-volume'] });
  S.upsertSymbol({ symbol: 'HAND1', wire: 'HAND1', kind: 'stock', tier: 't1', reasons: ['requested'] });
  const n = S.clearTiersExcept(new Set(['KEEP1']));
  assert.ok(n >= 1);
  assert.equal(S.getSymbol('KEEP1')!.tier, 't1');
  assert.equal(S.getSymbol('GONE1')!.tier, null);
  assert.equal(S.getSymbol('HAND1')!.tier, 't1');
});

test('the research store never travels: a hand-off / backup carries nothing from data/research', async () => {
  const { collectCarryFiles } = await import('../src/transfer/collect');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-research-carry-'));
  const data = path.join(root, 'data');
  fs.mkdirSync(path.join(data, 'research'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, '.env'), 'X=1\n');
  fs.writeFileSync(path.join(root, 'config', 'factors.json'), '[]');
  fs.writeFileSync(path.join(data, 'earnings.json'), '{}');
  for (const f of ['bars.db', 'bars.db-wal', 'bars.db-shm']) fs.writeFileSync(path.join(data, 'research', f), 'x');
  const { files } = collectCarryFiles({ root, dataDir: data, envPath: path.join(root, '.env'), memoryDir: null });
  assert.deepEqual(files.map((f) => f.path).sort(), ['.env', 'config/factors.json', 'data/earnings.json']);
  const { DEFAULT_MACHINE_KEYS } = await import('../src/transfer/envfile');
  assert.ok(DEFAULT_MACHINE_KEYS.includes('RESEARCH_DB_PATH'), 'each computer keeps its own research store path');
});

// ── Review fixes (2026-11-25) ──

test('calendar: NYSE 1 PM early closes by rule', async () => {
  const M = await import('../src/calendar/mechanics');
  assert.deepEqual([...M.nyseEarlyCloses(2026).keys()].sort(), ['2026-11-27', '2026-12-24'], '07-03-2026 is a Friday: the observed holiday');
  assert.deepEqual([...M.nyseEarlyCloses(2025).keys()].sort(), ['2025-07-03', '2025-11-28', '2025-12-24']);
  assert.ok(!M.isEarlyClose('2021-12-24'), 'Christmas observed (a Friday)');
  assert.ok(M.isEarlyClose('2024-07-03'));
});

test('resample: on an NYSE early close the last bar ends at 13:00', () => {
  const day = '2026-11-27';
  const b = bars15(et(day, '09:30'), et(day, '13:00'));
  assert.equal(b.length, 14);
  const h = R.resampleIntraday(b, 60, 'stock');
  assert.deepEqual(h.map((x) => [EW.etWallOf(x.t).slice(11), EW.etWallOf(x.end).slice(11), x.n]), [
    ['09:30', '10:30', 4], ['10:30', '11:30', 4], ['11:30', '12:30', 4], ['12:30', '13:00', 2],
  ]);
  const f = R.resampleIntraday(b, 240, 'stock');
  assert.deepEqual(f.map((x) => [EW.etWallOf(x.t).slice(11), EW.etWallOf(x.end).slice(11), x.n]), [['09:30', '13:00', 14]]);
});

test('coverage: bars per session (26, 14 on an early close, 92 a Globex day; holiday-adjacent futures sessions not counted)', () => {
  const daily = new Map<string, Daily>();
  const days = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'];
  const m15: RBar[] = [];
  for (const d of days) {
    const close = d === '2026-11-27' ? '13:00' : '16:00';
    let b = bars15(et(d, '09:30'), et(d, close));
    if (d === '2026-11-24') b = b.filter((_, i) => i !== 7); // a bar missing inside the session: a lost page edge would look like this
    m15.push(...b);
  }
  const r = C.reconcileMonth('2026-11', m15, daily, 'stock', { spanFrom: '2026-11-23', spanTo: '2026-11-30' });
  assert.deepEqual(r.barCountMismatches, [{ session: '2026-11-24', bars: 25, expected: 26 }], 'the early close has its 14; the span edges are not counted');
  assert.equal(C.expectedBars('2026-11-27', 'stock'), 14);
  assert.equal(C.expectedBars('2026-11-24', 'stock'), 26);
  assert.equal(C.expectedBars('2026-11-24', 'future'), 92);
  assert.equal(C.expectedBars('2026-11-27', 'future'), null, 'the Friday after Thanksgiving');
  assert.equal(C.expectedBars('2026-01-20', 'future'), null, 'the Tuesday after MLK day');
  assert.equal(C.expectedBars('2026-11-26', 'stock'), null, 'a holiday');
  // A whole Globex day has 92; one short is reported.
  const g = [...globex('2026-11-22', '2026-11-23'), ...globex('2026-11-23', '2026-11-24').slice(1), ...globex('2026-11-24', '2026-11-25')];
  const fr = C.reconcileMonth('2026-11', g, new Map(), 'future', { spanFrom: '2026-11-23', spanTo: '2026-11-25' });
  assert.deepEqual(fr.barCountMismatches, [{ session: '2026-11-24', bars: 91, expected: 92 }]);
});

test('store: the study status follows the daily data; a 15-minute failure has its own status', () => {
  S.upsertSymbol({ symbol: 'STS', wire: 'STS', kind: 'stock', tier: 't1', reasons: ['theme'] });
  S.replaceDaily('STS', 'STS', dailyOf(weekdays('2026-11-02', '2026-11-20')), '2026-11-20');
  S.recordOutcome('STS', '1d', { ok: true });
  S.recordOutcome('STS', '15m', { ok: false, status: 'refused', error: 'HTTP 404' });
  let row = S.getSymbol('STS')!;
  assert.equal(row.status, 'ok', 'good daily data stays usable for the study');
  assert.equal(row.daily_status, 'ok');
  assert.equal(row.m15_status, 'refused');
  assert.equal(row.m15_error, 'HTTP 404');
  // A failed daily refresh over stored bars: still ok for the study, the fetch shows the failure.
  S.recordOutcome('STS', '1d', { ok: false, status: 'failed', error: 'HTTP 500' });
  row = S.getSymbol('STS')!;
  assert.equal(row.status, 'ok');
  assert.equal(row.daily_status, 'failed');
  // No daily bars and a refused daily fetch: the study can't use it.
  S.upsertSymbol({ symbol: 'STR', wire: 'STR', kind: 'stock', tier: null, reasons: ['universe'] });
  S.recordOutcome('STR', '1d', { ok: false, status: 'refused', error: 'HTTP 404' });
  assert.equal(S.getSymbol('STR')!.status, 'refused');
});

test('store: resetM15 drops a symbol\'s 15-minute rows and state and logs it; readM15 reads only the months in range', () => {
  S.upsertSymbol({ symbol: 'RST', wire: 'RST', kind: 'stock', tier: 't1', reasons: ['theme'] });
  S.mergeM15('RST', 'stock', [...regularDay('2026-09-30'), ...regularDay('2026-10-30'), ...regularDay('2026-11-02')]);
  S.patchSymbol('RST', { m15_done: 1 });
  assert.equal(S.readM15('RST', et('2026-10-30', '00:00'), et('2026-10-30', '23:59')).length, 26);
  assert.equal(S.readM15('RST').length, 78);
  const r = S.resetM15('RST', 'reshift', 'a test');
  assert.deepEqual(r, { months: 3, bars: 78 });
  const row = S.getSymbol('RST')!;
  assert.deepEqual([row.m15_count, row.m15_first, row.m15_last, row.m15_done, row.m15_resets], [0, null, null, 0, 1]);
  assert.deepEqual(S.m15Months('RST'), []);
  const log = DB.getResearchDb().prepare('SELECT reason, detail, months_dropped, bars_dropped FROM rb_heal_log WHERE symbol = ?').all('RST');
  assert.deepEqual(log, [{ reason: 'reshift', detail: 'a test', months_dropped: 3, bars_dropped: 78 }]);
});

test('store: the blob is the last column; the all-symbols gap report reads saved summaries, never a blob table', () => {
  const db = DB.getResearchDb();
  for (const t of ['rb_daily', 'rb_m15']) {
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    assert.equal(cols[cols.length - 1], 'blob', `${t}: blob last`);
  }
  // SPY (the calendar) is stored by the coverage test above; a symbol with a gap gets its summary on write.
  S.upsertSymbol({ symbol: 'GAPS', wire: 'GAPS', kind: 'stock', tier: null, reasons: ['universe'] });
  const cal = C.sessionCalendar();
  assert.ok(cal.length > 0);
  S.replaceDaily('GAPS', 'GAPS', dailyOf(cal.filter((d) => d !== cal[5])), cal[cal.length - 1]);
  const saved = C.saveDailyGaps('GAPS')!;
  assert.equal(saved.missing, 1);
  assert.equal(saved.firstMissing, cal[5]);
  const seen: string[] = [];
  const orig = db.prepare.bind(db);
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => { seen.push(sql); return orig(sql); };
  try {
    const all = C.allDailyGaps();
    assert.equal(all.find((g) => g.symbol === 'GAPS')!.missing, 1);
  } finally {
    (db as unknown as { prepare: unknown }).prepare = orig;
  }
  assert.ok(seen.length > 0 && seen.every((q) => !/rb_daily|rb_m15/.test(q)), seen.join(' | '));
});

test('db: the research store refuses a path under config/', () => {
  assert.match(DB.researchPathProblem(path.resolve('config', 'bars.db')) ?? '', /config/);
  assert.match(DB.researchPathProblem(path.resolve(process.env.DB_PATH!)) ?? '', /main database/);
  assert.equal(DB.researchPathProblem(path.join(dir, 'research', 'bars.db')), null);
});
