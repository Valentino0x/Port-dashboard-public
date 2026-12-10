import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-jack-er-flow-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { DailyBar } from '../src/ideas/types';

let E: typeof import('../src/jack/earnings');
let F: typeof import('../src/jack/flow');
let compileFormula: typeof import('../src/jack/formula').compileFormula;
let computeRow: typeof import('../src/jack/metrics').computeRow;
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  E = await import('../src/jack/earnings');
  F = await import('../src/jack/flow');
  ({ compileFormula } = await import('../src/jack/formula'));
  ({ computeRow } = await import('../src/jack/metrics'));
  ({ getDb } = await import('../src/db/schema'));
  getDb();
});

const bar = (date: string, open: number, close: number): DailyBar => ({ date, open, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1, close, volume: 1e6 });

// ── Parsing ──────────────────────────────────────────────────────────────────

test('earnings: Nasdaq calendar rows parse — times, EPS signs, class shares, duplicates', () => {
  assert.equal(E.parseReportTime('time-pre-market'), 'bmo');
  assert.equal(E.parseReportTime('time-after-hours'), 'amc');
  assert.equal(E.parseReportTime('time-not-supplied'), null);
  assert.equal(E.parseReportTime(undefined), null);
  assert.equal(E.parseEps('$4.85'), 4.85);
  assert.equal(E.parseEps('($0.12)'), -0.12);
  assert.equal(E.parseEps('$-0.12'), -0.12);
  assert.equal(E.parseEps(''), null);
  assert.equal(E.parseEps('N/A'), null);
  assert.equal(E.parseEps('$'), null);

  const rows = E.parseCalendarDay('2025-11-04', {
    data: {
      rows: [
        { symbol: 'AMD', time: 'time-not-supplied', eps: '$0.97', epsForecast: '$0.97', surprise: 'N/A', fiscalQuarterEnding: 'Sep/2025' },
        { symbol: 'ANET', time: 'time-after-hours', eps: '$0.67', epsForecast: '$0.65', surprise: '3.08', fiscalQuarterEnding: 'Sep/2025' },
        { symbol: 'BRK/B', time: 'time-pre-market', epsForecast: '' },
        { symbol: 'AMD', time: 'time-pre-market' },
      ],
    },
  });
  assert.deepEqual(rows.map((r) => r.symbol), ['AMD', 'ANET', 'BRK.B']);
  assert.deepEqual(rows[0], { symbol: 'AMD', date: '2025-11-04', time: null, fiscalQuarter: 'Sep/2025', epsForecast: 0.97, epsActual: 0.97, surprisePct: null });
  assert.equal(rows[1].surprisePct, 3.08);
  assert.equal(rows[2].epsForecast, null);
  assert.deepEqual(E.parseCalendarDay('2025-11-08', { data: { rows: null } }), [], 'a day with no reports');
  assert.deepEqual(E.parseCalendarDay('2025-11-08', null), []);
});

test('earnings: data/earnings.json overrides parse a date with an optional time', () => {
  const m = E.parseOverrides({ sei: '2026-11-02', abc: '2026-11-05 AMC', bad: 'soon', num: 5 });
  assert.deepEqual(m.get('SEI'), { date: '2026-11-02', time: null });
  assert.deepEqual(m.get('ABC'), { date: '2026-11-05', time: 'amc' });
  assert.equal(m.has('BAD'), false);
  assert.equal(m.has('NUM'), false);
  assert.equal(E.parseOverrides(['x']).size, 0);
});

// ── Sessions ─────────────────────────────────────────────────────────────────

test('earnings: the last session before a report', () => {
  // 2026-11-03 is a Tuesday.
  assert.equal(E.lastSessionBefore('2026-11-03', 'amc'), '2026-11-03', 'after the close: the report day itself');
  assert.equal(E.lastSessionBefore('2026-11-03', 'bmo'), '2026-11-02', 'before the open: the day before');
  assert.equal(E.lastSessionBefore('2026-11-02', null), '2026-10-30', 'time not supplied: assume before the open (Monday → Friday)');
  assert.equal(E.lastSessionBefore('2026-11-07', 'amc'), '2026-11-06', 'a Saturday report: Friday');
  assert.equal(E.lastSessionBefore('2026-11-26', 'amc'), '2026-11-25', 'Thanksgiving: the Wednesday');
});

test('earnings: fetch plan — forward window first (earliest first), then past days newest first until final', () => {
  const today = '2026-11-03';
  const now = Date.parse('2026-11-03T15:00:00Z');
  const all = E.daysToFetch(today, new Map(), now);
  assert.equal(all.length, E.FORWARD_DAYS + 1 + E.BACKFILL_DAYS);
  assert.equal(all[0], today);
  assert.equal(all[E.FORWARD_DAYS], E.addDays(today, E.FORWARD_DAYS));
  assert.equal(all[E.FORWARD_DAYS + 1], '2026-11-02', 'then yesterday');
  assert.equal(all[all.length - 1], E.addDays(today, -E.BACKFILL_DAYS));

  const fetched = new Map<string, string>([
    ['2026-11-04', '2026-11-03T14:00:00Z'], // near, 1h old → fresh
    ['2026-11-05', '2026-11-03T07:00:00Z'], // near, 8h old → stale (6h)
    ['2026-11-20', '2026-11-03T07:00:00Z'], // far, 8h old → fresh (20h)
    ['2026-11-02', '2026-11-02T13:00:00Z'], // past, fetched the morning of → not final
    ['2026-10-30', '2026-11-01T02:00:00Z'], // past, fetched 2 days after → final
  ]);
  const plan = E.daysToFetch(today, fetched, now);
  assert.ok(!plan.includes('2026-11-04'));
  assert.ok(plan.includes('2026-11-05'));
  assert.ok(!plan.includes('2026-11-20'));
  assert.ok(plan.includes('2026-11-02'));
  assert.ok(!plan.includes('2026-10-30'));
});

// ── Reactions ────────────────────────────────────────────────────────────────

test('earnings: the reaction session — bmo same day, amc next session, unknown = the bigger gap, weekend = next session', () => {
  const bars = [
    bar('2026-10-26', 100, 100), // Mon
    bar('2026-10-27', 100, 101), // Tue
    bar('2026-10-28', 109, 112), // Wed: +7.9% gap
    bar('2026-10-29', 112, 111), // Thu
    bar('2026-10-30', 111, 111), // Fri
    bar('2026-11-02', 104, 103), // Mon: gap down
  ];
  assert.deepEqual(E.reactionIndex(bars, '2026-10-28', 'bmo'), { i: 2, inferred: false });
  assert.deepEqual(E.reactionIndex(bars, '2026-10-27', 'amc'), { i: 2, inferred: false });
  assert.deepEqual(E.reactionIndex(bars, '2026-10-27', null), { i: 2, inferred: true }, 'Wed gapped more than Tue');
  assert.deepEqual(E.reactionIndex(bars, '2026-10-31', null), { i: 5, inferred: false }, 'a Saturday report reacts Monday');
  assert.equal(E.reactionIndex(bars, '2026-10-26', 'bmo'), null, 'no prior close');
  assert.equal(E.reactionIndex(bars, '2026-11-02', 'amc'), null, 'reaction not printed yet');
  assert.equal(E.reactionIndex(bars, '2026-10-01', 'bmo'), null, 'a hole in the bars is not a reaction');

  const rs = E.earningsReactions(bars, [
    { symbol: 'X', date: '2026-10-27', time: 'amc', fiscalQuarter: 'Sep/2026', epsForecast: 1, epsActual: 1.2, surprisePct: 20 },
  ]);
  assert.equal(rs.length, 1);
  assert.equal(rs[0].session, '2026-10-28');
  assert.ok(Math.abs(rs[0].gapPct - (109 / 101 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(rs[0].movePct - (112 / 101 - 1) * 100) < 1e-9);
  const avg = E.avgAbsMove([{ ...rs[0], movePct: 4 }, { ...rs[0], movePct: -6 }]);
  assert.deepEqual(avg, { mean: 5, n: 2 });
});

test('earnings: storing a day replaces it — a company that moved off the day drops out — and nextEarnings finds the soonest', () => {
  const row = (symbol: string, date: string, time: 'bmo' | 'amc' | null) => ({ symbol, date, time, fiscalQuarter: 'Sep/2026', epsForecast: 0.5, epsActual: null, surprisePct: null });
  E.storeDay('2026-11-05', [row('AAA', '2026-11-05', 'amc'), row('BBB', '2026-11-05', 'bmo')]);
  E.storeDay('2026-11-12', [row('AAA', '2026-11-12', 'amc')]);
  let n = E.nextEarnings('AAA', '2026-11-03');
  assert.equal(n?.date, '2026-11-05');
  assert.equal(n?.days, 2);
  assert.equal(n?.lastSession, '2026-11-05');
  assert.equal(n?.source, 'nasdaq');
  // AAA confirmed for the 12th: the 5th's refetch no longer lists it.
  E.storeDay('2026-11-05', [row('BBB', '2026-11-05', 'bmo')]);
  n = E.nextEarnings('AAA', '2026-11-03');
  assert.equal(n?.date, '2026-11-12');
  assert.equal(E.nextEarnings('ZZZ', '2026-11-03'), null);
  assert.deepEqual(E.reportingWithin(['AAA', 'BBB', 'ZZZ'], 7, '2026-11-03'), ['BBB']);
  assert.deepEqual(E.reportingWithin(['AAA', 'BBB', 'ZZZ'], 10, '2026-11-03'), ['BBB', 'AAA'], 'soonest first');
});

test('earnings: a refetch that drops the report time (Nasdaq does, for past days) keeps the time already known', () => {
  const row = (symbol: string, time: 'bmo' | 'amc' | null, epsActual: number | null) => ({ symbol, date: '2026-11-20', time, fiscalQuarter: null, epsForecast: 1, epsActual, surprisePct: null });
  E.storeDay('2026-11-20', [row('KEEP', 'amc', null), row('FLIP', 'bmo', null)]);
  E.storeDay('2026-11-20', [row('KEEP', null, 1.2), row('FLIP', 'amc', 0.9), row('NEW', null, 0.5)]);
  const got = new Map(E.pastReports('KEEP', '2026-11-21').concat(E.pastReports('FLIP', '2026-11-21'), E.pastReports('NEW', '2026-11-21')).map((r) => [r.symbol, r]));
  assert.equal(got.get('KEEP')?.time, 'amc');
  assert.equal(got.get('KEEP')?.epsActual, 1.2, 'the rest of the row is the new fetch');
  assert.equal(got.get('FLIP')?.time, 'amc', 'a time the refetch does supply wins');
  assert.equal(got.get('NEW')?.time, null);
});

test('earnings: the held-name alert fires the morning of the last session before the report, once per report', () => {
  const row = (symbol: string, date: string, time: 'bmo' | 'amc' | null) => ({ symbol, date, time, fiscalQuarter: null, epsForecast: 1.1, epsActual: null, surprisePct: null });
  E.storeDay('2026-11-10', [row('HELD', '2026-11-10', 'bmo'), row('OTHER', '2026-11-10', 'bmo')]);
  const seen = new Set<string>();
  const sent: { title: string; dedupeKey?: string }[] = [];
  const emit = (a: { title: string; dedupeKey?: string }) => {
    if (a.dedupeKey && seen.has(a.dedupeKey)) return null;
    if (a.dedupeKey) seen.add(a.dedupeKey);
    sent.push(a);
    return a;
  };
  // Monday 2026-11-09 is the last session before a Tuesday pre-market report.
  assert.deepEqual(E.checkHeldEarnings(['HELD'], emit, new Date('2026-11-09T12:30:00Z')), [], '7:30 AM ET: too early');
  assert.deepEqual(E.checkHeldEarnings(['HELD'], emit, new Date('2026-11-06T15:00:00Z')), [], 'Friday: not the last session');
  assert.deepEqual(E.checkHeldEarnings(['held', 'HELD'], emit, new Date('2026-11-09T14:00:00Z')), ['HELD']);
  assert.deepEqual(E.checkHeldEarnings(['HELD'], emit, new Date('2026-11-09T18:00:00Z')), [], 'once');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'HELD reports tomorrow before the open');
  assert.equal(sent[0].dedupeKey, 'earnings-soon:HELD:2026-11-10');
  assert.equal(E.whenText('2026-11-10', 'amc', '2026-11-10'), 'today after the close');
  assert.equal(E.whenText('2026-11-16', null, '2026-11-10'), 'Mon 11/16 time not supplied');
});

// ── Flow ─────────────────────────────────────────────────────────────────────

test('flow: windows and per-ticker aggregates leave hedges out; net = bullish − bearish premium', () => {
  const now = Date.parse('2026-11-03T20:00:00Z');
  const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
  const lines = [
    { ticker: 'MU', postedAt: at(1), direction: 'bullish' as const, premium: 500_000, hedge: false },
    { ticker: 'MU', postedAt: at(30), direction: 'bearish' as const, premium: 200_000, hedge: false },
    { ticker: 'MU', postedAt: at(60), direction: 'bullish' as const, premium: 1_000_000, hedge: false },
    { ticker: 'SPY', postedAt: at(2), direction: 'bearish' as const, premium: 9_000_000, hedge: true },
    { ticker: 'AMD', postedAt: at(24 * 9), direction: 'bullish' as const, premium: 100_000, hedge: false },
  ];
  const m = F.aggregateFlows(lines, now);
  assert.deepEqual(m.get('MU'), { n2d: 2, net2d: 300_000, n7d: 3, net7d: 1_300_000 });
  assert.equal(m.has('SPY'), false, 'hedges only → no entry');
  assert.equal(m.has('AMD'), false, 'older than 7 days');
  assert.deepEqual(F.windowOf(lines, now - 2 * 86_400_000), { n: 2, bullish: 1, bearish: 1, net: 300_000 });
});

test('flow: track record — share beating SPY over 5 sessions and mean option return, hedges excluded', () => {
  const h = (ex5: number | null, opt5: number | null, hedge = false) => ({ hedge, excess: { '1d': null, '5d': ex5, '20d': null }, opt: { '1d': null, '5d': opt5, '20d': null } });
  const r = F.recordOf([h(2, 40), h(-1, -50), h(3, null), h(null, 10), h(9, 90, true)]);
  assert.equal(r.n, 3);
  assert.ok(Math.abs((r.beatRate ?? 0) - 2 / 3) < 1e-9);
  assert.ok(Math.abs((r.meanExcess5d ?? 0) - 4 / 3) < 1e-9);
  assert.equal(r.nOpt, 3);
  assert.equal(r.meanOpt5d, 0);
  assert.deepEqual(F.recordOf([]), { n: 0, beatRate: null, meanExcess5d: null, nOpt: 0, meanOpt5d: null });
});

test('flow: a joined row becomes a FlowLine — percent returns, the stored hedge flag, or a live hedge check before the nightly job', () => {
  const cfg = { indexTickers: new Set(['SPY']), premiumUsd: 5_000_000 };
  const base = {
    id: 7, tweet_id: '1', url: 'https://x.com/a/status/1', handle: 'CTLNews', ticker: 'MU', posted_at: '2026-10-22T18:00:00Z',
    qty: 100, strike: 200, right: 'C' as const, expiry_date: '2026-11-20', expiry_text: 'November', side: 'buyer' as const,
    direction: 'bullish' as const, price: 5, premium_usd: 50_000, note: null,
  };
  const withOutcome = F.toFlowLine({
    ...base, flow_alert_id: 7, hedge_flag: 0,
    entry_px: 100, entry_px_next_open: 101, px_1d: 103, px_5d: 110, px_20d: null, px_expiry: null,
    spy_entry_px: 500, spy_entry_px_next_open: 500, spy_px_1d: 505, spy_px_5d: 500, spy_px_20d: null, spy_px_expiry: null,
    opt_bars: 1, opt_entry_mark: 5, opt_entry_mark_next_open: 5.2, opt_mark_1d: 6, opt_mark_5d: 10, opt_mark_20d: null, opt_mark_expiry: null,
  }, cfg);
  assert.ok(Math.abs((withOutcome.ret['1d'] ?? 0) - 3) < 1e-9);
  assert.ok(Math.abs((withOutcome.excess['1d'] ?? 0) - 2) < 1e-9, '3% minus SPY 1%');
  assert.ok(Math.abs((withOutcome.excess['5d'] ?? 0) - 10) < 1e-9);
  assert.ok(Math.abs((withOutcome.opt['5d'] ?? 0) - 100) < 1e-9);
  assert.equal(withOutcome.ret['20d'], null);
  assert.equal(withOutcome.hedge, false);
  assert.equal(withOutcome.entryPx, 100);

  const fresh = F.toFlowLine({ ...base, ticker: 'SPY', right: 'P', direction: 'bearish', flow_alert_id: null, hedge_flag: null }, cfg);
  assert.equal(fresh.hedge, true, 'a SPY put buy is a hedge even before the outcome job flags it');
  assert.equal(fresh.excess['5d'], null);
  assert.equal(F.contractText({ qty: 1202, strike: 197.5, right: 'C', expiry: `${new Date().getUTCFullYear()}-11-20`, expiryText: 'November', premium: 1_330_000 }), '1,202× 197.5C 11/20 $1.3M');
  assert.equal(F.contractText({ qty: 5, strike: 300, right: 'P', expiry: null, expiryText: 'April 2027', premium: 133_000 }), '5× 300P April 2027 $133K');
});

// ── Rows & formulas ──────────────────────────────────────────────────────────

test('rows & formulas: days_to_er and flow_* — unknown earnings never pass, no flow is zero', () => {
  const bars = Array.from({ length: 60 }, (_, i) => bar(E.addDays('2026-08-01', i), 100 + i, 100 + i));
  const withEr = computeRow({ symbol: 'A', bars, live: false, meta: null, bench: null, earnings: { date: '2026-11-06', time: 'amc', days: 3 }, flow: { n2d: 2, net2d: 4e5, n7d: 5, net7d: 1.2e6 } });
  assert.equal(withEr.erDate, '2026-11-06');
  assert.equal(withEr.erTime, 'amc');
  assert.equal(withEr.daysToEr, 3);
  assert.equal(withEr.flowNet7d, 1.2e6);
  const without = computeRow({ symbol: 'B', bars, live: false, meta: null, bench: null });
  assert.equal(without.daysToEr, null);
  assert.equal(without.flow7d, 0);

  const test = (src: string, row: typeof withEr) => {
    const c = compileFormula(src);
    assert.ok(c.ok, src);
    return c.ok && c.formula.test({ bars, row });
  };
  assert.equal(test('days_to_er <= 7', withEr), true);
  assert.equal(test('days_to_er <= 7', without), false);
  assert.equal(test('days_to_er > 7', without), false, 'unknown is not "far away"');
  assert.equal(test('not (days_to_er <= 7)', without), false, 'unknown stays unknown under not');
  assert.equal(test('flow_7d >= 5 and flow_net_7d > 1m and flow_2d > 0 and flow_net_2d > 0', withEr), true);
  assert.equal(test('flow_7d == 0', without), true);
});
