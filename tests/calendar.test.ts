import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-calendar-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { UnifiedPosition } from '../src/brokers/types';

type Econ = typeof import('../src/calendar/econ');
type Mech = typeof import('../src/calendar/mechanics');
let E: Econ;
let M: Mech;

async function load(): Promise<void> {
  if (E) return;
  E = await import('../src/calendar/econ');
  M = await import('../src/calendar/mechanics');
}

const row = (gmt: string, eventName: string, country = 'United States', consensus = ' ', previous = '&nbsp;', actual = '&nbsp;') =>
  ({ gmt, country, eventName, actual, consensus, previous, description: '' });
const resp = (rows: ReturnType<typeof row>[]) => ({ data: { asOf: 'Fri, Nov 20, 2026', rows }, status: { rCode: 200 } });
const NO_RECORD = { data: null, status: { rCode: 200, bCodeMessage: [{ code: 1002, errorMessage: 'Economic Events Calendar: No record found.' }] } };

const pos = (over: Partial<UnifiedPosition>): UnifiedPosition => ({
  id: Math.random().toString(36).slice(2), accountId: 'A1', accountTag: 'SC-M', broker: 'schwab',
  assetType: 'future', symbol: '/MGCG27', description: '', quantity: 3, averageCost: 3500, currentPrice: 3575.5,
  marketValue: 0, dayPnL: 0, dayPnLPercent: 0, openPnL: 0, openPnLPercent: 0, contractMultiplier: 10, ...over,
});

// ── Calibration (canned responses shaped like the ones fetched 2026-11-20) ──

test('date= returns the previous day: calibrated from weekday anchors on every response', async () => {
  await load();
  // date=2026-11-19 (Thu) carried MBA Mortgage Applications (a Wednesday release) → Wed 11-18.
  const thu = E.calibrate('2026-11-19', resp([row('07:00', 'MBA Mortgage Applications'), row('08:30', 'Housing Starts')]), null);
  assert.equal(thu.shift, -1);
  assert.equal(thu.source, 'anchor');
  assert.equal(thu.eventsDate, '2026-11-18');
  // date=2026-11-11 (Wed) carried NFIB + Redbook + CPI → Tue 11-10, the November CPI day.
  const cpi = E.calibrate('2026-11-11', resp([
    row('06:00', 'NFIB Small Business Optimism', 'United States', '98.0', '97.9', '97.8'),
    row('08:30', 'CPI', 'United States', '0.3%', '0.6%', '0.4%'),
    row('08:55', 'Redbook'),
  ]), null);
  assert.equal(cpi.shift, -1);
  assert.equal(cpi.eventsDate, '2026-11-10');
  const c = cpi.events.find((e) => e.event === 'CPI')!;
  assert.deepEqual([c.date, c.time_et, c.release, c.importance, c.consensus, c.previous, c.actual], ['2026-11-10', '08:30', 'CPI', 3, '0.3%', '0.6%', '0.4%']);
  // date=2026-11-24 (Tue) carried the 3- and 6-month bill auctions (Monday) → Mon 11-23.
  const mon = E.calibrate('2026-11-24', resp([row('11:30', '3-Month Bill Auction'), row('11:30', '6-Month Bill Auction')]), null);
  assert.equal(mon.eventsDate, '2026-11-23');
  // The shift is inferred, not assumed: a response that matched its own date reads 0.
  const same = E.calibrate('2026-11-18', resp([row('07:00', 'MBA Mortgage Applications')]), null);
  assert.equal(same.shift, 0);
  // Secondary anchors alone (Thursday's claims → Thursday) are 'anchor2'.
  const fri = E.calibrate('2026-11-13', resp([row('08:30', 'Initial Jobless Claims', 'United States', '194K', '191K', '200K')]), null);
  assert.deepEqual([fri.shift, fri.source, fri.eventsDate], [-1, 'anchor2', '2026-11-12']);
  // Nasdaq's holiday rows sit on the holiday: an exact anchor (the early-close rows are not).
  const tg = E.calibrate('2026-11-27', resp([row('All Day', 'United States - Thanksgiving Day'), row('02:00', 'GDP', 'Germany')]), null);
  assert.deepEqual([tg.shift, tg.source, tg.eventsDate], [-1, 'anchor', '2026-11-26']);
  assert.equal(E.calibrate('2026-11-28', resp([row('All Day', 'United States - Thanksgiving Day - Early close at 13:00')]), null).shift, null);
  // No anchors: a neighbour's shift, else unresolved (stored without events and refetched later).
  const noAnchor = resp([row('10:00', 'Fed Waller Speaks'), row('02:00', 'GDP', 'Germany')]);
  const nb = E.calibrate('2026-11-27', noAnchor, -1);
  assert.deepEqual([nb.shift, nb.source, nb.eventsDate, nb.events.length], [-1, 'neighbor', '2026-11-26', 2]);
  const un = E.calibrate('2026-11-27', noAnchor, null);
  assert.deepEqual([un.shift, un.source, un.events.length], [null, null, 0]);
  // "No record found" (Saturdays) is empty, not an error.
  const empty = E.calibrate('2026-11-22', NO_RECORD, -1);
  assert.deepEqual([empty.source, empty.events.length, empty.nRows], ['empty', 0, 0]);
  // A non-200 status is an error.
  assert.throws(() => E.calibrate('2026-11-22', { data: null, status: { rCode: 400 } }, null));
});

test('gmt is a fixed UTC−5 clock: converted to ET with DST', async () => {
  await load();
  // FOMC: 13:00 in July (EDT) is 2 PM ET; 08:30 in November (EST) stays 8:30.
  assert.deepEqual(E.gmtToEt('2026-07-29', '13:00'), { date: '2026-07-29', time: '14:00' });
  assert.deepEqual(E.gmtToEt('2026-11-10', '08:30'), { date: '2026-11-10', time: '08:30' });
  // CPI 2024-06-12 printed 07:30 → 8:30 ET.
  assert.deepEqual(E.gmtToEt('2024-06-12', '07:30'), { date: '2024-06-12', time: '08:30' });
  // Late evening in DST rolls into the next ET day; the switch days themselves.
  assert.deepEqual(E.gmtToEt('2026-03-09', '23:30'), { date: '2026-03-10', time: '00:30' });
  assert.deepEqual(E.gmtToEt('2026-03-06', '23:30'), { date: '2026-03-06', time: '23:30' });
  assert.deepEqual(E.gmtToEt('2026-11-02', '10:00'), { date: '2026-11-02', time: '10:00' });
  assert.deepEqual(E.gmtToEt('2026-10-30', '10:00'), { date: '2026-10-30', time: '11:00' });
  assert.deepEqual(E.gmtToEt('2026-11-26', 'All Day'), { date: '2026-11-26', time: null });
  assert.deepEqual(E.gmtToEt('2026-11-26', '24H'), { date: '2026-11-26', time: null });
  // etInstant is DST-aware: 4 PM ET = 20:00Z in July, 21:00Z in December.
  assert.equal(new Date(E.etInstant('2026-07-17', '16:00')).toISOString(), '2026-07-17T20:00:00.000Z');
  assert.equal(new Date(E.etInstant('2026-12-18', '16:00')).toISOString(), '2026-12-18T21:00:00.000Z');
});

test('values: &nbsp; and blanks become null, entities decoded', async () => {
  await load();
  assert.equal(E.cleanValue('&nbsp;'), null);
  assert.equal(E.cleanValue(' '), null);
  assert.equal(E.cleanValue(''), null);
  assert.equal(E.cleanValue(undefined), null);
  assert.equal(E.cleanValue(' 1,697K '), '1,697K');
  assert.equal(E.cleanValue('S&amp;P Global PMI'), 'S&P Global PMI');
  assert.equal(E.clock12('08:30'), '8:30 AM');
  assert.equal(E.clock12('14:00'), '2:00 PM');
  assert.equal(E.clock12(null), 'All day');
});

test('release classification', async () => {
  await load();
  const k = (e: string, c = 'United States') => E.classify(c, e).release;
  assert.equal(k('Core CPI'), 'CPI');
  assert.equal(k('CPI Index, s.a'), null);
  assert.equal(k('Nonfarm Payrolls'), 'NFP');
  assert.equal(k('Private Nonfarm Payrolls'), null);
  assert.equal(k('Fed Interest Rate Decision'), 'FOMC');
  assert.equal(k('PCE price index'), 'PCE');
  assert.equal(k('Core PCE Prices'), null);
  assert.equal(k('ISM Non-Manufacturing PMI'), 'ISM_SVC');
  assert.equal(k('JOLTS Job Openings'), 'JOLTS');
  assert.equal(k('Initial Jobless Claims'), 'CLAIMS');
  assert.equal(k('CPI', 'Germany'), null);
  assert.equal(E.classify('United States', 'Fed Waller Speaks').importance, 2);
});

test('storage is idempotent and the planner resumes the backfill', async () => {
  await load();
  const { calendarDb } = await import('../src/calendar/schema');
  const db = calendarDb();
  const day = E.calibrate('2026-11-19', resp([row('07:00', 'MBA Mortgage Applications'), row('08:30', 'Housing Starts'), row('08:30', 'Housing Starts')]), null);
  E.storeCalibrated(db, day, '2026-11-20T15:00:00Z');
  E.storeCalibrated(db, day, '2026-11-20T15:00:00Z');
  const n = (db.prepare('SELECT COUNT(*) AS n FROM econ_events').get() as { n: number }).n;
  assert.equal(n, 3);
  assert.equal(E.neighborShift(db, '2026-11-22'), -1);
  assert.equal(E.neighborShift(db, '2026-12-22'), null);
  assert.equal(E.econEvents('2026-11-18', '2026-11-18', { usOnly: true }).length, 3);

  const known = E.knownDays(db);
  const plan = E.planRequests('2026-11-20', known, '2026-11-10');
  assert.equal(plan.forward.length, 17);
  assert.equal(plan.forward[0], '2026-11-19');
  assert.equal(plan.forward[16], '2026-12-05');
  // 11-18 back to 11-10, minus none (11-19 is in the forward window).
  assert.deepEqual(plan.backfill, ['2026-11-18', '2026-11-17', '2026-11-16', '2026-11-15', '2026-11-14', '2026-11-13', '2026-11-12', '2026-11-11', '2026-11-10']);
  // A past day fetched after it was over is final; one fetched during it is fetched again.
  E.storeCalibrated(db, E.calibrate('2026-11-18', resp([row('08:55', 'Redbook')]), null), '2026-11-17T12:00:00Z'); // covers 11-17, fetched during it
  E.storeCalibrated(db, E.calibrate('2026-11-17', resp([row('11:30', '3-Month Bill Auction')]), null), '2026-11-20T12:00:00Z');
  const plan2 = E.planRequests('2026-11-20', E.knownDays(db), '2026-11-15');
  assert.deepEqual(plan2.backfill, ['2026-11-18', '2026-11-16', '2026-11-15']);
});

test('refreshEcon runs the forward window through an injected fetcher (no network)', async () => {
  await load();
  const { calendarDb } = await import('../src/calendar/schema');
  const seen: string[] = [];
  const fetcher = async (d: string) => {
    seen.push(d);
    const dw = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (dw === 0) return NO_RECORD; // Sunday request → Saturday: nothing
    if (dw === 4) return resp([row('07:00', 'MBA Mortgage Applications')]);
    if (dw === 3) return resp([row('08:55', 'Redbook'), row('08:30', 'CPI', 'United States', '0.3%', '0.2%')]);
    return resp([row('09:00', 'Some Speech', 'Euro Zone')]);
  };
  const r = await E.refreshEcon({ today: '2026-11-20', fetcher, gapMs: 0, forwardOnly: true, db: calendarDb() });
  assert.deepEqual(r, { fetched: 17, failed: 0 });
  assert.equal(seen.length, 17);
  // Wednesday 11-25's request carried Tuesday 11-24's CPI.
  const cpi = E.econEvents('2026-11-24', '2026-11-24', { usOnly: true, minImportance: 3 });
  assert.equal(cpi[0]?.event, 'CPI');
  assert.equal(E.econStatus().lastForwardDate, '2026-11-20');
});

// ── Release-day ranges ──

test('release-day ranges in ATR units: release days vs days with no major release', async () => {
  await load();
  // 60 sessions, range 10 every day except release days (range 30); ATR ≈ 10–14.
  const bars: { date: string; high: number; low: number; close: number }[] = [];
  const releaseDays = new Set<string>();
  let d = '2026-01-05';
  for (let i = 0; i < 60; i++) {
    while (!M.isBusinessDay(d)) d = M.addDays(d, 1);
    const isRel = i >= 20 && i % 10 === 0;
    if (isRel) releaseDays.add(d);
    bars.push({ date: d, high: 105 + (isRel ? 10 : 0), low: 95 - (isRel ? 10 : 0), close: 100 });
    d = M.addDays(d, 1);
  }
  const covered = new Set(bars.map((b) => b.date));
  const stats = E.releaseRangeStats(new Map([['NQ', bars]]), new Map([['CPI', releaseDays]]), covered);
  const nq = stats.releases.find((r) => r.release === 'CPI')!.families.find((f) => f.family === 'NQ')!;
  assert.equal(nq.nRelease, 4);
  assert.ok(nq.atrRelease! > 2 && nq.atrRelease! < 3.1, `release ${nq.atrRelease}`);
  assert.ok(nq.atrOther! > 0.7 && nq.atrOther! <= 1, `other ${nq.atrOther}`);
  assert.ok(nq.ratio! > 2.5);
  // $ on size: units × ATR now × |net point value| (3 MNQ short = −6 $/pt → 6).
  const table = { asOf: '', coverageFrom: null, coverageTo: null, ...stats };
  const usd = E.dollarsOnSize(table, 'CPI', 'NQ', -6)!;
  assert.ok(Math.abs(usd - nq.atrRelease! * stats.atrNow.NQ.atr! * 6) < 1e-9);
  assert.equal(E.dollarsOnSize(table, 'CPI', 'GC', 30), null); // no bars for GC here
  // Wilder ATR seeds with the SMA of the first 14 true ranges.
  const atr = E.atr14(bars.slice(0, 14));
  assert.equal(atr[13], 10);
  assert.equal(E.median([3, 1, 2, 10]), 2.5);
});

test('family sizes and the heat line text', async () => {
  await load();
  const { buildEconHeatLines } = await import('../src/calendar/heat-lines');
  const sizes = E.familySizes([pos({}), pos({ symbol: '/MNQZ26', quantity: -2, contractMultiplier: undefined }), pos({ symbol: 'NVDA', assetType: 'equity' })]);
  assert.equal(sizes.GC.pointValue, 30);
  assert.equal(sizes.NQ.pointValue, -4);
  assert.deepEqual(sizes.SI.contracts, []);
  const table = {
    asOf: '', coverageFrom: null, coverageTo: null, coveredSessions: 10,
    atrNow: { GC: { atr: 50, date: '2026-11-19', pointValue: 100 }, NQ: { atr: 400, date: '2026-11-19', pointValue: 20 }, ES: { atr: null, date: null, pointValue: 50 }, SI: { atr: null, date: null, pointValue: 5000 } },
    releases: [{ release: 'CPI', label: 'CPI', families: [
      { family: 'GC', nRelease: 30, nOther: 300, atrRelease: 1.2, atrOther: 0.9, ratio: 1.33 },
      { family: 'NQ', nRelease: 30, nOther: 300, atrRelease: 1.1, atrOther: 1.0, ratio: 1.1 },
    ] }],
  };
  const ev = { id: 1, date: '2026-11-21', time_et: '08:30', country: 'United States', event: 'Core CPI', actual: null, consensus: '0.3%', previous: '0.2%', importance: 3 as const, release: 'CPI', seq: 0 };
  const lines = buildEconHeatLines([ev], sizes, table, '2026-11-20');
  const gc = lines.find((l) => l.family === 'GC')!;
  assert.equal(gc.when, 'tomorrow');
  assert.equal(gc.typicalRange, 1.2 * 50 * 30); // $1,800
  assert.match(gc.text, /^major release tomorrow: CPI 8:30 AM — typical range \$1,800 on your GC size/);
  assert.equal(lines.find((l) => l.family === 'NQ')!.typicalRange, 1.1 * 400 * 4);
  const { econEventAlerts } = await import('../src/calendar/alerts');
  const alerts = econEventAlerts(lines, '2026-11-20');
  assert.equal(alerts.length, 1); // one per release per day
  assert.equal(alerts[0].relay, false); // in-app only
  assert.equal(alerts[0].kind, 'econ-event');
  assert.equal(alerts[0].dedupeKey, 'econ-event:CPI:2026-11-21:2026-11-20');
});

// ── Mechanics ──

test('OPEX, quad witching and VIX expiry dates for 2026–27', async () => {
  await load();
  const opex: [number, number, string][] = [
    [2026, 1, '2026-01-16'], [2026, 3, '2026-03-20'], [2026, 6, '2026-06-18'], // Juneteenth Friday → Thursday
    [2026, 9, '2026-09-18'], [2026, 11, '2026-11-20'], [2026, 12, '2026-12-18'],
    [2027, 3, '2027-03-19'], [2027, 6, '2027-06-17'], [2027, 12, '2027-12-17'],
  ];
  for (const [y, m, d] of opex) assert.equal(M.monthlyOpex(y, m), d, `OPEX ${y}-${m}`);
  const vix: [number, number, string][] = [
    [2026, 3, '2026-03-18'], [2026, 5, '2026-05-19'], // June 19 holiday → 30 days before Thu 06-18 = Tue
    [2026, 11, '2026-11-18'], [2026, 12, '2026-12-16'], [2027, 1, '2027-01-20'], [2027, 4, '2027-04-21'], [2027, 12, '2027-12-22'],
  ];
  for (const [y, m, d] of vix) assert.equal(M.vixExpiry(y, m), d, `VIX ${y}-${m}`);
  const ev = M.mechanicsEvents('2026-11-20', '2027-03-31');
  const quads = ev.filter((e) => e.kind === 'quad').map((e) => e.date);
  assert.deepEqual(quads, ['2026-12-18', '2027-03-19']);
  assert.ok(ev.some((e) => e.kind === 'rebalance' && e.date === '2026-12-18' && /Nasdaq-100 reconstitution/.test(e.label)));
  assert.ok(ev.some((e) => e.kind === 'holiday' && e.date === '2026-11-26'));
  assert.ok(ev.some((e) => e.kind === 'opex' && e.date === '2026-11-20'));
});

test('Russell reconstitution: June 4th Friday, and 2026-12-11 from the semi-annual schedule', async () => {
  await load();
  assert.deepEqual(M.russellRecon(2026), ['2026-06-26', '2026-12-11']);
  assert.deepEqual(M.russellRecon(2027), ['2027-06-25', '2027-12-10']);
  assert.deepEqual(M.russellRecon(2025), ['2025-06-27']);
});

test('rule holidays agree with market-hours for 2026–27', async () => {
  await load();
  const { isTradingDay } = await import('../src/util/market-hours');
  for (let d = '2026-01-01'; d <= '2027-12-31'; d = M.addDays(d, 1)) {
    const wd = M.dow(d);
    if (wd === 0 || wd === 6) continue;
    assert.equal(M.holidayName(d) == null, isTradingDay(d), d);
  }
  // New Year's Day on a Saturday isn't observed on the Friday before.
  assert.equal(M.holidayName('2027-12-31'), null);
  assert.equal(M.isBusinessDay('2027-12-31'), true);
});

test('first notice / last trade for held contracts (checked against CME / Barchart)', async () => {
  await load();
  const c = (s: string) => {
    const x = M.contractDates(s, 2026)!;
    return [x.fnd, x.ltd, x.roll];
  };
  assert.deepEqual(c('/GCZ26'), ['2026-11-30', '2026-12-29', null]);   // Barchart GCZ6: FND 11/30/26, exp 12/29/26
  assert.deepEqual(c('/MGCG27'), ['2027-01-29', '2027-02-24', null]);  // GCG27 exp 2027-02-24 (TradingView); FND by rule
  assert.deepEqual(c('/SIH27'), ['2027-02-26', '2027-03-29', null]);   // Barchart SIH27: FND 02/26/27, exp 03/29/27
  assert.deepEqual(c('/ZNZ26'), ['2026-11-30', '2026-12-21', null]);   // Barchart ZNZ26: FND 11/30/26, exp 12/21/26
  assert.deepEqual(c('/NQZ26'), [null, '2026-12-18', '2026-12-10']);   // 3rd Friday, roll Thursday 8 days earlier
  assert.deepEqual(c('/CLF27'), [null, '2026-12-21', null]);           // Barchart CLF27: exp 12/21/26
  assert.deepEqual(c('/CLF26'), [null, '2025-12-19', null]);           // 25th a holiday: counted from the 24th
  assert.deepEqual(c('TYZ26'), ['2026-11-30', '2026-12-21', null]);    // TradeStation root
  assert.equal(M.contractDates('/6EZ26', 2026), null);                 // no rule → null
  assert.equal(M.contractDates('NVDA', 2026), null);
  assert.deepEqual(M.parseContract('/MGCG7', 2026), { symbol: '/MGCG7', root: 'MGC', month: 2, year: 2027 });
});

test('futures-expiry alerts 5 sessions before first notice, once per contract per milestone', async () => {
  await load();
  const { futuresExpiryAlerts } = await import('../src/calendar/alerts');
  const held = [pos({}), pos({ id: 'b', accountTag: 'TS-T', quantity: 1 }), pos({ symbol: '/NQZ26', quantity: 1, contractMultiplier: 20 })];
  assert.deepEqual(futuresExpiryAlerts(held, '2027-01-21'), []);
  const due = futuresExpiryAlerts(held, '2027-01-22');
  assert.equal(due.length, 1);
  assert.equal(due[0].kind, 'futures-expiry');
  assert.equal(due[0].dedupeKey, 'futures-expiry:/MGCG27:fnd:2027-01-29');
  assert.match(due[0].title, /\/MGCG27 first notice in 5 sessions \(Fri 2027-01-29\)/);
  assert.match(due[0].body!, /Holding \+4 \(SC-M,TS-T\)/);
  assert.equal(futuresExpiryAlerts(held, '2027-01-28')[0].title.includes('1 session'), true);
  assert.deepEqual(futuresExpiryAlerts(held, '2027-01-29').map((a) => a.dedupeKey), []); // on the day: past the window
  // A cash-settled index contract alerts on its last trade day.
  const nq = futuresExpiryAlerts(held, '2026-12-11');
  assert.deepEqual(nq.map((a) => a.dedupeKey), ['futures-expiry:/NQZ26:ltd:2026-12-18']);
  assert.match(nq[0].body!, /Roll date 2026-12-10/);
});

test('holiday weeks: anchors follow the holiday instead of outvoting the others', async () => {
  await load();
  // date=2026-09-09 carried Tuesday 09-08 (after Labor Day): NFIB plus the 3-/6-month bill
  // auctions, moved from the holiday Monday. Counted as Monday the two auctions said −2.
  const labor = E.calibrate('2026-09-09', resp([
    row('06:00', 'NFIB Small Business Optimism'), row('11:30', '3-Month Bill Auction'), row('11:30', '6-Month Bill Auction'),
  ]), null);
  assert.deepEqual([labor.shift, labor.eventsDate], [-1, '2026-09-08']);
  // The auctions alone still find Tuesday.
  assert.equal(E.calibrate('2026-09-09', resp([row('11:30', '3-Month Bill Auction')]), null).shift, -1);
  // Columbus Day 2026-10-12 (bond market closed, stocks open): auctions on Tue 10-13.
  assert.equal(E.calibrate('2026-10-14', resp([row('11:30', '6-Month Bill Auction')]), null).eventsDate, '2026-10-13');
  // Veterans Day week: EIA crude moved to Thursday 11-12, next to the claims — they agree.
  const vet = E.calibrate('2026-11-13', resp([row('08:30', 'Initial Jobless Claims'), row('11:00', 'Crude Oil Inventories')]), null);
  assert.deepEqual([vet.shift, vet.source, vet.eventsDate], [-1, 'anchor2', '2026-11-12']);
  // Thanksgiving week: claims on Wednesday 11-25.
  assert.equal(E.calibrate('2026-11-26', resp([row('08:30', 'Initial Jobless Claims')]), null).eventsDate, '2026-11-25');
  // Nasdaq's rig-count name.
  assert.equal(E.calibrate('2026-11-21', resp([row('13:00', 'U.S. Baker Hughes Oil Rig Count')]), null).eventsDate, '2026-11-20');
  assert.equal(E.isFederalBusinessDay('2026-10-12'), false);
  assert.equal(E.isFederalBusinessDay('2026-11-11'), false);
  assert.equal(E.isFederalBusinessDay('2026-11-12'), true);
});

test('days stored under an older calibration are reset from their stored events and refetched', async () => {
  await load();
  const { calendarDb } = await import('../src/calendar/schema');
  const db = calendarDb();
  // What the first rule set stored for date=2026-09-09: NFIB + two bill auctions read as Monday → −2.
  const rows = resp([row('06:00', 'NFIB Small Business Optimism'), row('11:30', '3-Month Bill Auction'), row('11:30', '6-Month Bill Auction')]).data.rows;
  E.storeCalibrated(db, {
    requestDate: '2026-09-09', shift: -2, source: 'anchor', eventsDate: '2026-09-07',
    events: E.eventsOf(rows, '2026-09-07'), nRows: 3, nUs: 3, votes: { '-2': 2, '-1': 1 },
  }, '2026-11-20T16:02:09Z');
  // …and a neighbour that copied it, plus a correct day that must stay.
  E.storeCalibrated(db, { requestDate: '2026-09-08', shift: -2, source: 'neighbor', eventsDate: '2026-09-06', events: [], nRows: 1, nUs: 1, votes: {} }, '2026-11-20T16:02:39Z');
  E.storeCalibrated(db, E.calibrate('2026-09-10', resp([row('07:00', 'MBA Mortgage Applications')]), null), '2026-11-20T16:01:00Z');
  const reset = E.recalibrateStored(db);
  assert.deepEqual(reset.sort(), ['2026-09-08', '2026-09-09']);
  assert.equal(E.econEvents('2026-09-07', '2026-09-07').length, 0);
  assert.equal(E.econEvents('2026-09-09', '2026-09-09').length, 1); // the MBA day is untouched
  const plan = E.planRequests('2026-11-20', E.knownDays(db), '2026-09-08');
  assert.ok(plan.backfill.includes('2026-09-09') && plan.backfill.includes('2026-09-08'));
  assert.ok(!plan.backfill.includes('2026-09-10'));
  assert.deepEqual(E.recalibrateStored(db), []); // idempotent
});

// ── Calibration fixes (review of 2026-11-20) ──

test('holiday weeks II: one anchor no longer outvotes the rest; holiday rows and one-off closures', async () => {
  await load();
  // date=2025-01-03 carried Thursday 2025-01-02: MBA moved off the New Year Wednesday, beside the
  // claims and EIA crude. MBA used to count as Wednesday and outrank them (−2: claims on the holiday).
  const ny = E.calibrate('2025-01-03', resp([
    row('07:00', 'MBA Mortgage Applications'), row('08:30', 'Initial Jobless Claims', 'United States', '222K', '219K', '211K'),
    row('11:00', 'Crude Oil Inventories'), row('10:00', 'Construction Spending'),
  ]), null);
  assert.deepEqual([ny.shift, ny.source, ny.eventsDate], [-1, 'anchor2', '2025-01-02']);
  assert.equal(ny.events.find((e) => e.event === 'Initial Jobless Claims')!.date, '2025-01-02');
  // date=2025-01-02 carried only the holiday row.
  const nyd = E.calibrate('2025-01-02', resp([row('All Day', "United States - New Year's Day"), row('02:00', 'Manufacturing PMI', 'China')]), null);
  assert.deepEqual([nyd.shift, nyd.source, nyd.eventsDate], [-1, 'anchor', '2025-01-01']);
  // Christmas 2024 fell on a Wednesday: MBA and crude moved later in the week and the rig count's week
  // isn't clean, so they vote for nothing — the response waits for a neighbour instead of guessing.
  const xmas = E.inferShift('2024-12-28', [
    { country: 'United States', eventName: 'MBA Mortgage Applications' }, { country: 'United States', eventName: 'Crude Oil Inventories' },
    { country: 'United States', eventName: 'U.S. Baker Hughes Oil Rig Count' },
  ]);
  assert.equal(xmas.shift, null);
  // Redbook moves to Wednesday after a Monday holiday (MLK 2024-01-15), agreeing with MBA.
  const mlk = E.calibrate('2024-01-18', resp([row('07:00', 'MBA Mortgage Applications'), row('08:55', 'Redbook')]), null);
  assert.deepEqual([mlk.shift, mlk.eventsDate, mlk.votes], [-1, '2024-01-17', { '-1': 4 }]);
  // A primary anchor outweighs a stray secondary one (2025-11-19: post-shutdown claims on a Tuesday).
  assert.equal(E.calibrate('2025-11-19', resp([row('03:10', 'Initial Jobless Claims'), row('08:55', 'Redbook')]), null).shift, -1);
  // 2025-01-09 (President Carter's day of mourning) was a closure: claims moved to Wednesday 01-08.
  assert.equal(E.isFederalBusinessDay('2025-01-09'), false);
  assert.equal(M.isBusinessDay('2025-01-09'), false);
  assert.equal(E.calibrate('2025-01-09', resp([row('08:30', 'Initial Jobless Claims')]), null).eventsDate, '2025-01-08');
  assert.equal(E.calibrate('2025-01-10', resp([row('All Day', 'United States - National Day')]), null).eventsDate, '2025-01-09');
  // Nasdaq's offset is not always −1: 2025-09-02 carried that Tuesday's ISM and the bill auctions moved off Labor Day.
  assert.equal(E.calibrate('2025-09-02', resp([row('11:30', '3-Month Bill Auction'), row('10:00', 'ISM Manufacturing PMI')]), null).shift, 0);
});

test('neighbours: nearest first, the majority of the week when the nearest disagree; prior only forward', async () => {
  await load();
  const Database = (await import('better-sqlite3')).default;
  const { ensureCalendarTables } = await import('../src/calendar/schema');
  const db = ensureCalendarTables(new Database(':memory:'));
  const put = (date: string, shift: number, source: 'anchor' | 'anchor2' = 'anchor') =>
    E.storeCalibrated(db, { requestDate: date, shift, source, eventsDate: M.addDays(date, shift), events: [], nRows: 1, nUs: 1, votes: {} }, '2026-11-20T12:00:00Z');
  put('2026-11-10', -1);
  put('2026-11-12', 0);
  assert.equal(E.neighborShift(db, '2026-11-11'), null); // one each side, equally far: no guess
  put('2026-11-06', -1);
  assert.equal(E.neighborShift(db, '2026-11-11'), -1); // the majority of the week
  assert.equal(E.neighborShift(db, '2026-11-13'), 0); // nearest wins outright

  // Forward days with no anchor and nothing anchored within a week: the latest five anchored requests, if they agree.
  for (const d of ['2026-11-14', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19']) put(d, -1);
  assert.equal(E.priorShift(db, '2026-12-05'), -1);
  assert.equal(E.neighborShift(db, '2026-12-05'), null);
  const nfp = E.calibrate('2026-12-05', resp([row('08:30', 'Nonfarm Payrolls', 'United States', ' ', '165K'), row('08:30', 'Unemployment Rate')]), null, -1);
  assert.deepEqual([nfp.shift, nfp.source, nfp.eventsDate], [-1, 'prior', '2026-12-04']);
  assert.equal(nfp.events.find((e) => e.release === 'NFP')!.date, '2026-12-04');
  E.storeCalibrated(db, nfp, '2026-12-10T12:00:00Z');
  assert.equal(E.isFinal(E.knownDays(db).get('2026-12-05')!), false); // refetched until anchors say so
  put('2026-11-20', 0); // the latest five no longer agree
  assert.equal(E.priorShift(db, '2026-12-05'), null);
  // fetchAndStore uses 'prior' only for the forward window.
  const fetcher = async () => resp([row('08:30', 'Nonfarm Payrolls')]);
  for (const d of ['2026-11-21', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26']) put(d, -1);
  assert.equal((await E.fetchAndStore(db, '2026-12-07', fetcher, false)).source, null);
  assert.equal((await E.fetchAndStore(db, '2026-12-07', fetcher, true)).source, 'prior');
});

test('"No record found": final for a weekend request, retried three times on a weekday', async () => {
  await load();
  const Database = (await import('better-sqlite3')).default;
  const { ensureCalendarTables } = await import('../src/calendar/schema');
  const db = ensureCalendarTables(new Database(':memory:'));
  const empty = (d: string) => E.storeCalibrated(db, E.calibrate(d, NO_RECORD, null), '2026-11-20T15:56:55Z');
  empty('2026-11-15'); // Sunday request: Saturday's (empty) list
  empty('2026-11-16'); // Monday request: Sunday's
  empty('2026-11-17'); // Tuesday request: came back empty once, then held Monday's 61 rows
  const k = () => E.knownDays(db);
  assert.equal(E.isFinal(k().get('2026-11-15')!), true);
  assert.equal(E.isFinal(k().get('2026-11-16')!), true);
  assert.equal(E.isFinal(k().get('2026-11-17')!), false);
  assert.deepEqual(E.planRequests('2026-11-20', k(), '2026-11-15').backfill, ['2026-11-18', '2026-11-17']);
  empty('2026-11-17');
  assert.equal(E.isFinal(k().get('2026-11-17')!), false);
  empty('2026-11-17');
  assert.equal(k().get('2026-11-17')!.empty_tries, 3);
  assert.equal(E.isFinal(k().get('2026-11-17')!), true);
  // A response with rows resets the count.
  E.storeCalibrated(db, E.calibrate('2026-11-17', resp([row('11:30', '3-Month Bill Auction')]), null), '2026-11-20T16:00:00Z');
  assert.equal(k().get('2026-11-17')!.empty_tries, 0);
  assert.equal(k().get('2026-11-17')!.events_date, '2026-11-16');
  // …and a later empty answer never replaces it.
  assert.equal(E.storeCalibrated(db, E.calibrate('2026-11-17', NO_RECORD, null), '2026-11-21T16:00:00Z'), 'kept');
  assert.deepEqual([k().get('2026-11-17')!.shift_source, k().get('2026-11-17')!.n_events], ['anchor', 1]);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM econ_events WHERE source_date = ?').get('2026-11-17') as { n: number }).n, 1);
  // A Tuesday–Saturday request that comes back empty is asked once more before anything is stored.
  let calls = 0;
  const flaky = async () => (++calls === 1 ? NO_RECORD : resp([row('07:00', 'MBA Mortgage Applications')]));
  const day = await E.fetchAndStore(db, '2026-11-19', flaky, false, 0);
  assert.deepEqual([calls, day.source, day.eventsDate], [2, 'anchor', '2026-11-18']);
  calls = 0;
  await E.fetchAndStore(db, '2026-11-23', async () => { calls++; return NO_RECORD; }, false, 0); // Monday: Sunday's list
  assert.equal(calls, 1);
});

test('one day returned for two dates is stored once and never refetched; a weaker conflicting claim waits', async () => {
  await load();
  const Database = (await import('better-sqlite3')).default;
  const { ensureCalendarTables } = await import('../src/calendar/schema');
  const db = ensureCalendarTables(new Database(':memory:'));
  // Nasdaq answered date=2024-10-24 and date=2024-10-25 with the same Thursday 10-24 list.
  const thu = () => resp([
    row('08:30', 'Initial Jobless Claims'), row('08:30', 'Continuing Jobless Claims'), row('10:00', 'New Home Sales'),
    row('09:45', 'S&P Global Services PMI'), row('16:30', "Fed's Balance Sheet"),
  ]);
  const a = E.calibrate('2024-10-25', thu(), null);
  const b = E.calibrate('2024-10-24', thu(), null);
  assert.deepEqual([a.shift, a.eventsDate, b.shift, b.eventsDate], [-1, '2024-10-24', 0, '2024-10-24']);
  assert.equal(E.storeCalibrated(db, a, '2026-11-20T16:00:00Z'), 'stored'); // backfill runs newest first
  assert.equal(E.storeCalibrated(db, b, '2026-11-20T16:00:02Z'), 'duplicate');
  const n = (sql: string, arg: string) => (db.prepare(sql).get(arg) as { n: number }).n;
  assert.equal(n('SELECT COUNT(*) AS n FROM econ_events WHERE date = ?', '2024-10-24'), 5);
  assert.equal(n('SELECT n_events AS n FROM econ_days WHERE date = ?', '2024-10-25'), 0);
  // Nothing to refetch, on this run or the next (the old code reset both every run).
  assert.deepEqual(E.recalibrateStored(db), []);
  assert.deepEqual(E.recalibrateStored(db), []);
  assert.ok(E.isFinal(E.knownDays(db).get('2024-10-25')!));

  // A neighbour-calibrated response that lands on the same day with a different list loses to the anchored one.
  const other = E.calibrate('2024-10-26', resp([row('10:00', 'Michigan Consumer Sentiment'), row('08:30', 'Durable Goods Orders')]), -2);
  assert.equal(other.eventsDate, '2024-10-24');
  assert.equal(E.storeCalibrated(db, other, '2026-11-20T16:00:04Z'), 'conflict');
  assert.equal(n('SELECT COUNT(*) AS n FROM econ_events WHERE date = ?', '2024-10-24'), 5);
  const row26 = E.knownDays(db).get('2024-10-26')!;
  assert.deepEqual([row26.shift_applied, row26.shift_source, row26.n_events], [null, null, 0]);
  assert.equal(E.isFinal(row26), false);
});
