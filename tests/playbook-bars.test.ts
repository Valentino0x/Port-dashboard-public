import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/daily-five.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-bars-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { Bar, BarFetcher, RawBar } from '../src/playbook/bars';

let B: typeof import('../src/playbook/bars');
let C: typeof import('../src/playbook/chart');
let W: typeof import('../src/util/et-wall');
let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;

before(async () => {
  B = await import('../src/playbook/bars');
  C = await import('../src/playbook/chart');
  W = await import('../src/util/et-wall');
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
});

after(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A UTC instant from an ET wall time. */
const et = (ymd: string, hhmm: string) => new Date(W.etWallToUtcMs(ymd, hhmm));
const sec = (ymd: string, hhmm: string) => W.etWallToUtcMs(ymd, hhmm) / 1000;

/** Minute bars over a request window, stamped with their END, as TradeStation sends them. */
function minuteRaw(first: string, last: string, price = 100): RawBar[] {
  const out: RawBar[] = [];
  for (let end = Date.parse(first) + 60_000; end <= Date.parse(last); end += 60_000) {
    const p = price + ((end / 60_000) % 7) * 0.01;
    out.push({ TimeStamp: new Date(end).toISOString().replace('.000Z', 'Z'), Open: String(p), High: String(p + 0.05), Low: String(p - 0.05), Close: String(p + 0.01), TotalVolume: '100' });
  }
  return out;
}

/** One daily bar per weekday in [first, last] (and whatever `extraTo` adds past it). */
function dailyRaw(first: string, last: string, extraTo?: string): RawBar[] {
  const out: RawBar[] = [];
  const end = extraTo && extraTo > last.slice(0, 10) ? extraTo : last.slice(0, 10);
  for (let d = first.slice(0, 10); d <= end; d = new Date(Date.parse(`${d}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    const dow = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    out.push({ TimeStamp: `${d}T21:00:00Z`, Open: '100', High: '101', Low: '99', Close: '100.5', TotalVolume: '1000' });
  }
  return out;
}

type Call = { wire: string; params: Record<string, string> };

/** A fake barcharts fetcher: `answer` decides per wire; the default answers every window with bars. */
function fake(answer?: (wire: string, params: Record<string, string>) => RawBar[] | Promise<RawBar[]>): { fetcher: BarFetcher; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: BarFetcher = async (wire, params) => {
    calls.push({ wire, params });
    if (answer) return answer(wire, params);
    return params.unit === 'Daily' ? dailyRaw(params.firstdate, params.lastdate) : minuteRaw(params.firstdate, params.lastdate);
  };
  return { fetcher, calls };
}

const rowOf = (symbol: string, interval: string, session: string) =>
  getDb().prepare('SELECT * FROM trade_chart_bars WHERE symbol = ? AND interval = ? AND session_date = ?').get(symbol, interval, session) as
    { n: number; source: string; wire: string; covered_from: string | null; covered_to: string | null; fetched_at: string; bars: Buffer } | undefined;

/** 2026-11-20 21:00 ET: every session through 11-20 has settled. */
const AFTER_CLOSE = new Date('2026-11-21T02:00:00Z');
const FAST = [1, 1];

// ── Pure helpers ──

test('pack / unpack round-trips the bars, rounding to 2 decimals from 1,000 up and 6 below', () => {
  const bars: Bar[] = [
    { t: 1_790_000_000, o: 1234.5678, h: 1300.004, l: 1200.1, c: 1250.555, v: 12345 },
    { t: 1_790_000_060, o: 145.123456789, h: 146.0000004, l: 0.62495, c: 2.455, v: 0 },
  ];
  const out = B.unpackBars(B.packBars(bars));
  assert.deepEqual(out, [
    { t: 1_790_000_000, o: 1234.57, h: 1300, l: 1200.1, c: 1250.56, v: 12345 },
    { t: 1_790_000_060, o: 145.123457, h: 146, l: 0.62495, c: 2.455, v: 0 },
  ]);
  assert.deepEqual(B.unpackBars(B.packBars([])), []);
});

test('foldBars(m1, 5) is ET-aligned, keeps a gap minute out, and folds a futures session from 18:00', () => {
  const m = (ymd: string, hhmm: string, o: number, h: number, l: number, c: number, v: number): Bar => ({ t: sec(ymd, hhmm), o, h, l, c, v });
  // 09:33 is missing.
  const m1 = [
    m('2026-11-20', '09:30', 10, 11, 9, 10.5, 1), m('2026-11-20', '09:31', 10.5, 12, 10, 11, 2), m('2026-11-20', '09:32', 11, 11.5, 8, 9, 3),
    m('2026-11-20', '09:34', 9, 10, 8.5, 9.5, 4), m('2026-11-20', '09:35', 9.5, 9.6, 9.4, 9.45, 5), m('2026-11-20', '09:39', 9.45, 13, 9, 12, 6),
    m('2026-11-20', '09:40', 12, 12.5, 11.5, 12.2, 7),
  ];
  assert.deepEqual(B.foldBars(m1, 5), [
    m('2026-11-20', '09:30', 10, 12, 8, 9.5, 10),
    m('2026-11-20', '09:35', 9.5, 13, 9, 12, 11),
    m('2026-11-20', '09:40', 12, 12.5, 11.5, 12.2, 7),
  ]);
  // A Globex session opening at 18:00 ET (EDT date, so the UTC offset differs from above).
  const fut = [
    m('2026-09-14', '18:00', 1, 2, 0.5, 1.5, 1), m('2026-09-14', '18:01', 1.5, 1.6, 1.4, 1.55, 1),
    m('2026-09-14', '18:04', 1.55, 3, 1.5, 2.5, 1), m('2026-09-14', '18:05', 2.5, 2.6, 2.4, 2.45, 2),
  ];
  assert.deepEqual(B.foldBars(fut, 5), [m('2026-09-14', '18:00', 1, 3, 0.5, 2.5, 3), m('2026-09-14', '18:05', 2.5, 2.6, 2.4, 2.45, 2)]);
});

test('etWallFast equals etWallOf, across both daylight-saving changes', () => {
  const spans: [string, number][] = [['2026-03-08T04:00:00Z', 8 * 60], ['2026-11-01T03:00:00Z', 8 * 60], ['2026-07-01T00:00:00Z', 30], ['2026-11-20T00:00:00Z', 30]];
  for (const [start, minutes] of spans) {
    for (let i = 0; i < minutes; i++) {
      const ms = Date.parse(start) + i * 60_000 + (i % 3) * 17_000;
      assert.equal(B.etWallFast(ms), W.etWallOf(ms), new Date(ms).toISOString());
    }
  }
});

test('index 1-minute requests use 09:30–16:15 ET and no session template', async () => {
  const f = fake();
  const r = await B.sessionMinutes('$SPX.X', '2026-11-11', { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.equal(f.calls[0].wire, '$SPX.X');
  assert.deepEqual(f.calls[0].params, { interval: '1', unit: 'Minute', firstdate: '2026-11-11T14:30:00Z', lastdate: '2026-11-11T21:15:00Z' });
  assert.equal(r.bars.length, 405);
  assert.equal(r.bars[0].t, sec('2026-11-11', '09:30'));
});

test('sessionWindow: EST and EDT equity dates, the index session, a Monday futures session and the session after Thanksgiving', () => {
  assert.deepEqual(B.sessionWindow('equity', '2026-11-20'), { first: '2026-11-20T09:00:00Z', last: '2026-11-21T01:00:00Z' });
  assert.deepEqual(B.sessionWindow('equity', '2026-07-01'), { first: '2026-07-01T08:00:00Z', last: '2026-07-02T00:00:00Z' });
  assert.deepEqual(B.sessionWindow('index', '2026-11-20'), { first: '2026-11-20T14:30:00Z', last: '2026-11-20T21:15:00Z' });
  // Monday's Globex session starts Friday 18:00 ET (the weekend has no bars; Sunday 18:00 is its open).
  assert.deepEqual(B.sessionWindow('future', '2026-11-23'), { first: '2026-11-20T23:00:00Z', last: '2026-11-23T22:00:00Z' });
  // Thanksgiving (11-26) is closed: Friday's session starts Wednesday 18:00 ET.
  assert.deepEqual(B.sessionWindow('future', '2026-11-27'), { first: '2026-11-25T23:00:00Z', last: '2026-11-27T22:00:00Z' });
});

test('sessionSettled: equity 20:05, index 16:20, futures 17:15 ET; an earlier date is settled', () => {
  const S = '2026-11-20';
  assert.equal(B.sessionSettled('equity', S, et(S, '20:04')), false);
  assert.equal(B.sessionSettled('equity', S, et(S, '20:06')), true);
  assert.equal(B.sessionSettled('index', S, et(S, '16:19')), false);
  assert.equal(B.sessionSettled('index', S, et(S, '16:21')), true);
  assert.equal(B.sessionSettled('future', S, et(S, '17:14')), false);
  assert.equal(B.sessionSettled('future', S, et(S, '17:16')), true);
  for (const k of ['equity', 'index', 'future'] as const) assert.equal(B.sessionSettled(k, '2026-11-19', et(S, '09:00')), true, k);
  assert.equal(B.sessionSettled('equity', '2026-11-23', et(S, '21:00')), false);
});

test('wireFor: the contract, a micro\'s full-size month, then the continuous series through its stand-in', () => {
  assert.deepEqual(B.wireFor('/6JU26'), [
    { wire: 'JYU26', scale: 100, source: 'ts' },
    { wire: '@JY', scale: 100, source: 'ts-continuous' },
  ]);
  assert.deepEqual(B.wireFor('/SILZ26').map((w) => [w.wire, w.source]), [['SILZ26', 'ts'], ['SIZ26', 'ts-sibling'], ['@SI', 'ts-continuous']]);
  assert.ok(!B.wireFor('/SILZ26').some((w) => w.wire === '@SIL'), '@SIL answers 400');
  assert.equal(B.wireFor('/ZWZ26')[0].wire, 'WZ26');
  assert.deepEqual(B.wireFor('/MNQZ26').map((w) => w.wire), ['MNQZ26', 'NQZ26', '@MNQ']);
  assert.deepEqual(B.wireFor('NVDA'), [{ wire: 'NVDA', scale: 1, source: 'ts' }]);
  assert.deepEqual(B.wireFor('$SPX.X'), [{ wire: '$SPX.X', scale: 1, source: 'ts' }]);
});

test('chartSymbolFor: NYMEX futures are never charted; a share-class option root charts the stock', () => {
  const cl = C.chartSymbolFor('/CLX26', 'future');
  assert.equal(cl.symbol, null);
  assert.equal(cl.note, "NYMEX futures aren't charted: TradeStation isn't entitled to NYMEX data here.");
  assert.deepEqual(C.chartSymbolFor('BRKB 260717C510', 'option'), { symbol: 'BRK.B', basis: 'underlying', kind: 'equity', note: null });
  assert.deepEqual(C.chartSymbolFor('SPXW  261218C07800000', 'option'), { symbol: '$SPX.X', basis: 'underlying', kind: 'index', note: null });
  assert.deepEqual(C.chartSymbolFor('/NQZ26', 'future'), { symbol: '/NQZ26', basis: 'same', kind: 'future', note: null });
  assert.equal(C.chartSymbolFor('/LOX26_P95', 'option').symbol, null);
  assert.equal(C.chartSymbolFor('/LOX26_P95', 'option').note, "Futures options aren't charted.");
});

// ── Fetching and the cache ──

test('an unsettled session is live and not stored; a settled one is stored once and served from the cache', async () => {
  const S = '2026-11-18';
  const f = fake();
  const live = await B.sessionMinutes('AAPL', S, { now: et(S, '12:00'), fetcher: f.fetcher });
  assert.equal(live.source, 'live');
  assert.ok(live.bars.length > 900, `${live.bars.length} bars`);
  assert.equal(rowOf('AAPL', '1m', S), undefined, 'never stored before it settles');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].params.sessiontemplate, 'USEQPreAndPost');
  assert.equal(f.calls[0].params.firstdate, '2026-11-18T09:00:00Z');
  assert.equal(f.calls[0].params.lastdate, '2026-11-19T01:00:00Z');
  // A repeat open within a minute is served from memory.
  await B.sessionMinutes('AAPL', S, { now: et(S, '12:00'), fetcher: f.fetcher });
  assert.equal(f.calls.length, 1);

  const done = await B.sessionMinutes('AAPL', S, { now: et(S, '20:30'), fetcher: f.fetcher });
  assert.equal(done.source, 'fetched');
  assert.equal(f.calls.length, 2);
  const row = rowOf('AAPL', '1m', S)!;
  assert.equal(row.n, done.bars.length);
  assert.equal(row.source, 'ts');
  // 04:00 → 20:00 ET, one bar a minute: the bar ending at 04:00 (starting 03:59) is outside.
  assert.equal(done.bars.length, 960);
  assert.equal(done.bars[0].t, sec(S, '04:00'));
  assert.equal(done.bars[done.bars.length - 1].t, sec(S, '19:59'));

  const again = await B.sessionMinutes('AAPL', S, { now: et('2026-11-22', '10:00'), fetcher: f.fetcher });
  assert.equal(again.source, 'cache');
  assert.equal(f.calls.length, 2, 'no fetch for a stored session');
  assert.deepEqual(again.bars, done.bars);
});

test('ts-empty: an empty settled session is stored and refetched only after 7 days', async () => {
  const S = '2026-11-17';
  const f = fake(() => []);
  const first = await B.sessionMinutes('MSFT', S, { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.equal(first.bars.length, 0);
  assert.equal(first.note, `No 1-minute bars from TradeStation for ${S}.`);
  assert.equal(rowOf('MSFT', '1m', S)!.source, 'ts-empty');
  assert.equal(f.calls.length, 1);
  const sixDays = await B.sessionMinutes('MSFT', S, { now: new Date(AFTER_CLOSE.getTime() + 6 * 86_400_000), fetcher: f.fetcher });
  assert.equal(sixDays.source, 'cache');
  assert.equal(sixDays.note, `No 1-minute bars from TradeStation for ${S}.`);
  assert.equal(f.calls.length, 1);
  await B.sessionMinutes('MSFT', S, { now: new Date(AFTER_CLOSE.getTime() + 8 * 86_400_000), fetcher: f.fetcher });
  assert.equal(f.calls.length, 2, 'asked again after 7 days');
});

test('/6JU26: packing keeps the wire value exactly, and the panels read it ÷100', async () => {
  const S = '2026-09-15';
  const f = fake((wire, p) => (wire === 'JYU26' ? minuteRaw(p.firstdate, p.lastdate).map((b) => ({ ...b, Open: '0.62495', High: '0.62495', Low: '0.62495', Close: '0.62495' })) : []));
  const r = await B.sessionMinutes('/6JU26', S, { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.deepEqual(f.calls.map((c) => c.wire), ['JYU26']);
  assert.equal(f.calls[0].params.firstdate, '2026-09-14T22:00:00Z');
  assert.equal(f.calls[0].params.lastdate, '2026-09-15T21:00:00Z');
  assert.equal(f.calls[0].params.sessiontemplate, undefined);
  assert.equal(r.scale, 100);
  const cached = await B.sessionMinutes('/6JU26', S, { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.equal(cached.source, 'cache');
  assert.equal(cached.bars[0].c, 0.62495);
  assert.equal(B.toDailyBars(cached.bars, { intraday: true, scale: cached.scale })[0].close, 0.0062495);
  assert.equal(B.toDailyBars(cached.bars, { intraday: true, scale: 100 })[0].date, '2026-09-14T18:00');
});

test('wire chain: an empty contract falls back to the continuous series, labelled', async () => {
  const S = '2026-11-19';
  const f = fake((wire, p) => (wire === '@NQ' ? minuteRaw(p.firstdate, p.lastdate, 21000) : []));
  const r = await B.sessionMinutes('/NQZ26', S, { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.deepEqual(f.calls.map((c) => c.wire), ['NQZ26', '@NQ']);
  assert.equal(r.wire, '@NQ');
  assert.equal(r.note, B.CONTINUOUS_NOTE);
  assert.equal(rowOf('/NQZ26', '1m', S)!.source, 'ts-continuous');
  const sib = fake((wire, p) => (wire === 'SIZ26' ? minuteRaw(p.firstdate, p.lastdate, 30) : []));
  const s = await B.sessionMinutes('/SILZ26', S, { now: AFTER_CLOSE, fetcher: sib.fetcher });
  assert.deepEqual(sib.calls.map((c) => c.wire), ['SILZ26', 'SIZ26']);
  assert.equal(rowOf('/SILZ26', '1m', S)!.source, 'ts-sibling');
  assert.ok(s.note && s.note.includes('SIZ26'), String(s.note));
});

test('a refused wire is never stored: the next one is tried, and all refused is missing, remembered for 6 hours', async () => {
  const S = '2026-11-19';
  const r400 = fake((wire, p) => {
    if (wire === 'GCZ26') throw { response: { status: 400, headers: {} } };
    return minuteRaw(p.firstdate, p.lastdate, 4000);
  });
  const gc = await B.sessionMinutes('/GCZ26', S, { now: AFTER_CLOSE, fetcher: r400.fetcher, backoff: FAST });
  assert.deepEqual(r400.calls.map((c) => c.wire), ['GCZ26', '@GC']);
  assert.equal(gc.wire, '@GC');

  const r403 = fake((wire, p) => {
    if (wire === 'ESZ26') throw { response: { status: 403, headers: {}, data: { Error: 'NotEntitled' } } };
    return minuteRaw(p.firstdate, p.lastdate, 6000);
  });
  const es = await B.sessionMinutes('/ESZ26', S, { now: AFTER_CLOSE, fetcher: r403.fetcher, backoff: FAST });
  assert.deepEqual(r403.calls.map((c) => c.wire), ['ESZ26', '@ES']);
  assert.equal(es.wire, '@ES');

  const none = fake(() => { throw { response: { status: 400, headers: {} } }; });
  const hg = await B.sessionMinutes('/HGZ26', S, { now: AFTER_CLOSE, fetcher: none.fetcher, backoff: FAST });
  assert.equal(hg.source, 'missing');
  assert.equal(hg.note, 'TradeStation has no bars for /HGZ26 (400).');
  assert.equal(hg.error, undefined, 'a refusal is not a failure');
  assert.equal(rowOf('/HGZ26', '1m', S), undefined);
  assert.equal(none.calls.length, 2);
  const again = await B.sessionMinutes('/HGZ26', '2026-11-18', { now: AFTER_CLOSE, fetcher: none.fetcher, backoff: FAST });
  assert.equal(again.source, 'missing');
  assert.equal(none.calls.length, 2, 'no request within 6 hours');
  assert.equal(B.refusedRecently('HGZ26', '1m'), '400');
  assert.equal(B.refusedRecently('HGZ26', '1d'), null, 'remembered per interval');
});

test('a 5xx is a failure: missing with the error, nothing stored or remembered', async () => {
  const S = '2026-11-19';
  const f = fake(() => { throw Object.assign(new Error('Request failed with status code 503'), { response: { status: 503, headers: {} } }); });
  const r = await B.sessionMinutes('AMZN', S, { now: AFTER_CLOSE, fetcher: f.fetcher, backoff: FAST });
  assert.equal(r.source, 'missing');
  assert.equal(r.note, 'TradeStation bars failed: Request failed with status code 503');
  assert.equal(r.error, 'Request failed with status code 503');
  assert.equal(rowOf('AMZN', '1m', S), undefined);
  assert.equal(B.refusedRecently('AMZN', '1m'), null);
});

test('a 401 is a failure, not a refusal: a rejected token never blocks a symbol for 6 hours', async () => {
  const S = '2026-11-19';
  const f = fake(() => { throw Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, headers: {} } }); });
  const r = await B.sessionMinutes('NFLX', S, { now: AFTER_CLOSE, fetcher: f.fetcher, backoff: FAST });
  assert.deepEqual([r.source, r.note, r.error], ['missing', 'TradeStation bars failed: Request failed with status code 401', 'Request failed with status code 401']);
  assert.equal(B.refusedRecently('NFLX', '1m'), null);
  assert.equal(rowOf('NFLX', '1m', S), undefined);
  const ok = fake();
  assert.equal((await B.sessionMinutes('NFLX', S, { now: AFTER_CLOSE, fetcher: ok.fetcher })).source, 'fetched');
  assert.equal(ok.calls.length, 1, 'asked again once the token works');
});

test('dailyRange: only the uncovered part is fetched, and nothing after the last settled session is stored', async () => {
  const now = et('2026-11-20', '18:00'); // futures settle 17:15: 11-20 is settled
  const f = fake((_w, p) => dailyRaw(p.firstdate, p.lastdate, '2026-11-24'));
  const a = await B.dailyRange('/NQZ26', '2026-10-01', '2026-11-24', { now, fetcher: f.fetcher });
  assert.equal(a.source, 'fetched');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].params.unit, 'Daily');
  assert.equal(f.calls[0].params.firstdate, '2026-10-01T00:00:00Z');
  assert.equal(f.calls[0].params.lastdate, '2026-11-20T23:59:59Z');
  assert.equal(a.bars[a.bars.length - 1].date, '2026-11-20');

  const b = await B.dailyRange('/NQZ26', '2026-08-01', '2026-11-20', { now, fetcher: f.fetcher });
  assert.equal(f.calls.length, 2, 'one more request, for the gap');
  assert.equal(f.calls[1].params.firstdate, '2026-08-01T00:00:00Z');
  assert.equal(f.calls[1].params.lastdate, '2026-09-30T23:59:59Z');
  assert.equal(b.bars[0].date, '2026-08-03');

  const c = await B.dailyRange('/NQZ26', '2026-09-01', '2026-10-15', { now, fetcher: f.fetcher });
  assert.equal(f.calls.length, 2, 'inside the covered range: no request');
  assert.equal(c.source, 'cache');
  assert.equal(c.bars[0].date, '2026-09-01');
  assert.equal(c.bars[c.bars.length - 1].date, '2026-10-15');

  const row = rowOf('/NQZ26', '1d', '*')!;
  assert.equal(row.covered_from, '2026-08-01');
  assert.equal(row.covered_to, '2026-11-20');
  const dates = B.unpackBars(row.bars).map((x) => new Date(x.t * 1000).toISOString().slice(0, 10));
  assert.ok(dates.every((d) => d <= '2026-11-20'), `stored past the settled session: ${dates.at(-1)}`);
  assert.equal(row.wire, 'NQZ26');
});

test('dailyRange: /6J daily reads ÷100; a gap fetch keeps the row\'s wire', async () => {
  const now = et('2026-11-20', '18:00');
  const f = fake((wire, p) => (wire === 'JYZ26' ? [] : dailyRaw(p.firstdate, p.lastdate).map((b) => ({ ...b, Close: '0.6424' }))));
  const a = await B.dailyRange('/6JZ26', '2026-11-02', '2026-11-20', { now, fetcher: f.fetcher });
  assert.deepEqual(f.calls.map((c) => c.wire), ['JYZ26', '@JY']);
  assert.equal(a.bars[0].close, 0.006424);
  assert.equal(a.note, B.CONTINUOUS_NOTE);
  await B.dailyRange('/6JZ26', '2026-10-01', '2026-11-20', { now, fetcher: f.fetcher });
  assert.deepEqual(f.calls.map((c) => c.wire), ['JYZ26', '@JY', '@JY'], 'one price frame per row');
});

test('dailyRange: newest sessions TradeStation hasn\'t sent yet are asked again; a series that stopped long ago isn\'t', async () => {
  const now = et('2026-11-20', '20:10'); // futures settled through 11-20
  let through = '2026-11-19'; // TradeStation's daily history a session behind (it stopped at Thursday over a 2026-11 weekend)
  const f = fake((_w, p) => dailyRaw(p.firstdate, p.lastdate.slice(0, 10) < through ? p.lastdate : through));
  const a = await B.dailyRange('/ESH27', '2026-10-01', '2026-11-20', { now, fetcher: f.fetcher });
  assert.equal(a.bars.at(-1)!.date, '2026-11-19');
  assert.equal(rowOf('/ESH27', '1d', '*')!.covered_to, '2026-11-19', 'the missing session is not marked covered');
  const soon = await B.dailyRange('/ESH27', '2026-10-01', '2026-11-20', { now: et('2026-11-20', '20:50'), fetcher: f.fetcher });
  assert.deepEqual([f.calls.length, soon.bars.at(-1)!.date], [1, '2026-11-19'], 'within the hour: not asked again yet');
  const later = et('2026-11-20', '21:15');
  const still = await B.dailyRange('/ESH27', '2026-10-01', '2026-11-20', { now: later, fetcher: f.fetcher });
  assert.deepEqual([f.calls.length, f.calls[1].params.firstdate, still.bars.at(-1)!.date], [2, '2026-11-20T00:00:00Z', '2026-11-19']);
  through = '2026-11-20';
  const caught = await B.dailyRange('/ESH27', '2026-10-01', '2026-11-20', { now: et('2026-11-20', '22:20'), fetcher: f.fetcher });
  assert.deepEqual([f.calls.length, caught.bars.at(-1)!.date, rowOf('/ESH27', '1d', '*')!.covered_to], [3, '2026-11-20', '2026-11-20']);
  await B.dailyRange('/ESH27', '2026-10-01', '2026-11-20', { now: et('2026-11-20', '23:30'), fetcher: f.fetcher });
  assert.equal(f.calls.length, 3, 'covered now');

  // An expired month (last bar 09-18) charted in November: covered as asked, never asked again.
  const dead = fake((_w, p) => dailyRaw(p.firstdate, p.lastdate.slice(0, 10) < '2026-09-18' ? p.lastdate : '2026-09-18'));
  await B.dailyRange('/ESU26', '2026-08-03', '2026-10-15', { now, fetcher: dead.fetcher });
  assert.equal(rowOf('/ESU26', '1d', '*')!.covered_to, '2026-10-15');
  await B.dailyRange('/ESU26', '2026-08-03', '2026-10-15', { now, fetcher: dead.fetcher });
  assert.equal(dead.calls.length, 1);
});

test('dailyRange: a window ending on a weekend or holiday is covered once the session before it has its bar', async () => {
  // A swing trade exited 2026-10-20: its daily window ends exit + 32 days = Saturday 2026-11-21.
  const tue = et('2026-11-24', '20:10'); // stocks settled through 11-24
  const f = fake();
  for (let i = 0; i < 4; i++) await B.dailyRange('ZZSAT', '2024-10-21', '2026-11-21', { now: tue, fetcher: f.fetcher });
  assert.equal(f.calls.length, 1, f.calls.map((c) => `${c.params.firstdate}..${c.params.lastdate}`).join(' '));
  assert.equal(rowOf('ZZSAT', '1d', '*')!.covered_to, '2026-11-21');
  // Thanksgiving (no session): its Wednesday's bar covers it.
  const fri = et('2026-11-27', '20:10');
  const g = fake();
  for (let i = 0; i < 3; i++) await B.dailyRange('ZZHOL', '2026-10-01', '2026-11-26', { now: fri, fetcher: g.fetcher });
  assert.equal(g.calls.length, 1);
  assert.equal(rowOf('ZZHOL', '1d', '*')!.covered_to, '2026-11-26');
});

test('dailyRange: a month that stopped trading is asked for its missing tail at most hourly, then covered as asked', async () => {
  // /YMZ26's bars stop at 11-20 (as an expired month's do); every chart open after that would ask for 11-23.. again.
  const f = fake((_w, p) => dailyRaw(p.firstdate, p.lastdate.slice(0, 10) < '2026-11-20' ? p.lastdate : '2026-11-20'));
  const tue = et('2026-11-24', '18:00'); // futures settled through 11-24
  for (let i = 0; i < 4; i++) await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: tue, fetcher: f.fetcher });
  assert.equal(f.calls.length, 1, 'one request for four opens');
  assert.equal(rowOf('/YMZ26', '1d', '*')!.covered_to, '2026-11-20', 'held back: TradeStation may still be catching up');
  // An hour on: the tail is asked once more.
  await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: et('2026-11-24', '19:05'), fetcher: f.fetcher });
  await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: et('2026-11-24', '19:10'), fetcher: f.fetcher });
  assert.equal(f.calls.length, 2);
  assert.deepEqual([f.calls[1].params.firstdate, f.calls[1].params.lastdate], ['2026-11-21T00:00:00Z', '2026-11-24T23:59:59Z']);
  // A new session settled: asked for (within the hour, since the session is new).
  await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: et('2026-11-25', '17:20'), fetcher: f.fetcher });
  assert.equal(f.calls.length, 3);
  // Five sessions on, the last bar is no longer a tail: covered as asked, never asked again.
  const dec = et('2026-12-01', '18:00');
  await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: dec, fetcher: f.fetcher });
  assert.equal(rowOf('/YMZ26', '1d', '*')!.covered_to, '2026-12-01');
  const n = f.calls.length;
  await B.dailyRange('/YMZ26', '2026-09-01', '2026-12-31', { now: et('2026-12-01', '18:05'), fetcher: f.fetcher });
  assert.equal(f.calls.length, n);
});

test('dailyRange: a continuous-series row is fetched again whole, never patched across a roll\'s back-adjustment', async () => {
  const now = et('2026-11-20', '18:00');
  const continuous = B.wireFor('/RTYU26').at(-1)!;
  assert.equal(continuous.source, 'ts-continuous');
  let level = 2000;
  const f = fake((wire, p) => (wire === continuous.wire ? dailyRaw(p.firstdate, p.lastdate).map((b) => ({ ...b, Close: String(level) })) : []));
  await B.dailyRange('/RTYU26', '2026-10-01', '2026-10-30', { now, fetcher: f.fetcher });
  assert.equal(rowOf('/RTYU26', '1d', '*')!.source, 'ts-continuous');
  const before = f.calls.length;
  level = 2025; // a roll shifted every older bar
  const later = await B.dailyRange('/RTYU26', '2026-10-01', '2026-11-20', { now, fetcher: f.fetcher });
  assert.equal(f.calls.length, before + 1, 'one request');
  assert.deepEqual([f.calls.at(-1)!.wire, f.calls.at(-1)!.params.firstdate, f.calls.at(-1)!.params.lastdate],
    [continuous.wire, '2026-10-01T00:00:00Z', '2026-11-20T23:59:59Z']);
  assert.ok(later.bars.every((b) => b.close === 2025), 'one price frame, no step at the seam');
  const row = rowOf('/RTYU26', '1d', '*')!;
  assert.deepEqual([row.covered_from, row.covered_to], ['2026-10-01', '2026-11-20']);
  await B.dailyRange('/RTYU26', '2026-10-05', '2026-11-20', { now, fetcher: f.fetcher });
  assert.equal(f.calls.length, before + 1, 'inside the covered range: no request');
});

test('the daily settle: an equity bar for today is stored from 16:31 ET, not at 16:29', async () => {
  const f = fake();
  await B.dailyRange('ZZZQ', '2026-11-02', '2026-11-20', { now: et('2026-11-20', '16:29'), fetcher: f.fetcher });
  assert.equal(f.calls[0].params.lastdate, '2026-11-19T23:59:59Z');
  let row = rowOf('ZZZQ', '1d', '*')!;
  assert.equal(row.covered_to, '2026-11-19');
  assert.equal(new Date(B.unpackBars(row.bars).at(-1)!.t * 1000).toISOString().slice(0, 10), '2026-11-19');
  const r = await B.dailyRange('ZZZQ', '2026-11-02', '2026-11-20', { now: et('2026-11-20', '16:31'), fetcher: f.fetcher });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].params.firstdate, '2026-11-20T00:00:00Z');
  row = rowOf('ZZZQ', '1d', '*')!;
  assert.equal(row.covered_to, '2026-11-20');
  assert.equal(r.bars.at(-1)!.date, '2026-11-20');
});

test('dailyRange reads idea_bars when it covers the window, with no request', async () => {
  const ins = getDb().prepare('INSERT OR REPLACE INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, 1, 2, 0.5, 1.5, 10)');
  for (const b of dailyRaw('2026-01-02', '2026-11-20')) ins.run('IDEAX', b.TimeStamp.slice(0, 10));
  const f = fake();
  const r = await B.dailyRange('IDEAX', '2026-03-02', '2026-11-25', { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.equal(r.source, 'idea_bars');
  assert.equal(f.calls.length, 0);
  assert.equal(r.bars[0].date, '2026-03-02');
  assert.equal(r.bars.at(-1)!.date, '2026-11-20');
  assert.equal(rowOf('IDEAX', '1d', '*'), undefined, 'nothing copied out of idea_bars');
});

test('dailyRange: idea_bars a session short is still drawn when TradeStation can\'t fill the window', async () => {
  const ins = getDb().prepare('INSERT OR REPLACE INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, 1, 2, 0.5, 1.5, 10)');
  for (const b of dailyRaw('2024-01-02', '2026-11-19')) ins.run('SHORTX', b.TimeStamp.slice(0, 10));
  // 17:00 ET: 11-20 has settled, and the Idea Engine's 8 PM refresh hasn't added it yet.
  const now = et('2026-11-20', '17:00');
  const window = ['2024-11-10', '2026-12-12'] as const;
  const cached = await B.dailyRange('SHORTX', ...window, { now, cachedOnly: true });
  assert.deepEqual([cached.source, cached.note, cached.bars[0].date, cached.bars.at(-1)!.date], ['idea_bars', null, '2024-11-11', '2026-11-19']);
  const unauthorized = await B.dailyRange('SHORTX', ...window, { now });
  assert.deepEqual([unauthorized.source, unauthorized.note, unauthorized.bars.length], ['idea_bars', B.NOT_AUTHORIZED_NOTE, cached.bars.length]);
  const gone = fake(() => { throw { response: { status: 404, headers: {} } }; });
  const refused = await B.dailyRange('SHORTX', ...window, { now, fetcher: gone.fetcher, backoff: FAST });
  assert.deepEqual([refused.source, refused.note, refused.bars.length], ['idea_bars', 'TradeStation has no bars for SHORTX (404).', cached.bars.length]);
  assert.equal(rowOf('SHORTX', '1d', '*'), undefined);
});

// ── Throttle ──

test('throttle: a 429 twice then bars, with the real backoff', async () => {
  let n = 0;
  const f = fake((_w, p) => {
    n++;
    if (n <= 2) throw { response: { status: 429, headers: {} } };
    return minuteRaw(p.firstdate, p.lastdate);
  });
  const r = await B.sessionMinutes('META', '2026-11-19', { now: AFTER_CLOSE, fetcher: f.fetcher, backoff: FAST });
  assert.equal(f.calls.length, 3);
  assert.equal(r.source, 'fetched');
  assert.ok(r.bars.length > 0);
});

test('throttle: two concurrent calls for one session make one fetch; five sessions keep at most 2 in flight', async () => {
  const slow = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const one = fake(async (_w, p) => { await slow(20); return minuteRaw(p.firstdate, p.lastdate); });
  const [a, b] = await Promise.all([
    B.sessionMinutes('AMD', '2026-11-19', { now: AFTER_CLOSE, fetcher: one.fetcher }),
    B.sessionMinutes('AMD', '2026-11-19', { now: AFTER_CLOSE, fetcher: one.fetcher }),
  ]);
  assert.equal(one.calls.length, 1);
  assert.equal(a.bars.length, b.bars.length);

  let active = 0;
  let peak = 0;
  const many = fake(async (_w, p) => {
    active++;
    peak = Math.max(peak, active);
    await slow(25);
    active--;
    return minuteRaw(p.firstdate, p.lastdate);
  });
  const sessions = ['2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19'];
  const rs = await Promise.all(sessions.map((s) => B.sessionMinutes('INTC', s, { now: AFTER_CLOSE, fetcher: many.fetcher })));
  assert.equal(many.calls.length, 5);
  assert.ok(peak <= 2, `${peak} in flight`);
  assert.ok(rs.every((r) => r.source === 'fetched'));
});

// ── Authorization ──

test('authorization: without a TradeStation token nothing is fetched or stored; an injected fetcher still fetches', async () => {
  const S = '2026-11-19';
  const r = await B.sessionMinutes('ORCL', S, { now: AFTER_CLOSE });
  assert.equal(r.source, 'missing');
  assert.equal(r.note, 'TradeStation not authorized: cached bars only.');
  assert.equal(rowOf('ORCL', '1m', S), undefined);
  const d = await B.dailyRange('ORCL', '2026-10-01', '2026-11-19', { now: AFTER_CLOSE });
  assert.equal(d.source, 'missing');
  assert.equal(d.note, 'TradeStation not authorized: cached bars only.');
  assert.equal(rowOf('ORCL', '1d', '*'), undefined);
  const f = fake();
  const ok = await B.sessionMinutes('ORCL', S, { now: AFTER_CLOSE, fetcher: f.fetcher });
  assert.equal(ok.source, 'fetched');
  assert.equal(f.calls.length, 1);
});

test('cachedOnly makes no request', async () => {
  const f = fake();
  const r = await B.sessionMinutes('CSCO', '2026-11-19', { now: AFTER_CLOSE, fetcher: f.fetcher, cachedOnly: true });
  const d = await B.dailyRange('CSCO', '2026-10-01', '2026-11-19', { now: AFTER_CLOSE, fetcher: f.fetcher, cachedOnly: true });
  assert.equal(r.source, 'missing');
  assert.equal(d.source, 'missing');
  assert.equal(f.calls.length, 0);
});

test('chartCacheStatus reports rows and bytes per interval', () => {
  const s = B.chartCacheStatus();
  assert.deepEqual(Object.keys(s).sort(), ['by_interval', 'bytes', 'capturing', 'last_capture', 'rows']);
  assert.deepEqual(Object.keys(s.by_interval).sort(), ['1d', '1m']);
  assert.equal(s.rows, s.by_interval['1m'].rows + s.by_interval['1d'].rows);
  assert.ok(s.by_interval['1m'].rows > 0 && s.by_interval['1m'].bytes > 0);
  const total = getDb().prepare('SELECT SUM(LENGTH(bars)) AS b FROM trade_chart_bars').get() as { b: number };
  assert.equal(s.bytes, total.b);
});
