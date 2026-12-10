import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded in `before`. No test here
// touches the network: the candidates' sources go through setSuggestDeps /
// setSourceDeps, the nightly's outside calls through setNightlyDeps, and the
// checklist's readings and SIP columns through setChecklistReaders.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-candidates-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { SourceDeps } from '../src/checklist/sources';
import type { SuggestDeps } from '../src/checklist/suggest';
import type { SipSuggestion, SourceContext } from '../src/checklist/types';
import type { ScreenerRow } from '../src/jack/types';
import type { HitRow } from '../src/db/ideas';
import type { DailyFiveRecord } from '../src/daily-five/types';
import type { FlowLine } from '../src/jack/flow';
import type { NightlyDeps } from '../src/playbook/nightly';
import type { Candidate, CandidateList, CandidateOrigin } from '../src/playbook/run-types';

const D = '2026-11-23'; // the data session (Monday)
const F = '2026-11-24'; // the session the candidates are for

let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let etWallToUtcMs: typeof import('../src/util/et-wall').etWallToUtcMs;
let C: typeof import('../src/playbook/candidates');
let N: typeof import('../src/playbook/nightly');
let R: typeof import('../src/playbook/runs');
let G: typeof import('../src/checklist/suggest');
let SRC: typeof import('../src/checklist/sources');
let CS: typeof import('../src/checklist/sessions');
let pullbackId = 0;
let retiredId = 0;

const at = (ymd: string, hhmm: string): Date => new Date(etWallToUtcMs(ymd, hhmm));

// ── Fixtures ──

function row(o: Partial<ScreenerRow> & { symbol: string }): ScreenerRow {
  return {
    name: null, sector: null, industry: null, kind: 'stock', mcap: null, barDate: D, live: false, bars: 300, last: 100,
    chg1d: null, chg1w: null, chg1m: null, chg3m: null, chg6m: null, ytd: null, rsi14: null, atrPct: null, adrPct: null, rvol: null,
    avgVol: null, dollarVol: 50e6, distSma20: null, distSma50: null, distSma200: null, distHigh52: null, distLow52: null,
    rs1m: null, rs3m: null, rs6m: null, rsRank: null, rsRank1m: null, rsRank3m: null, atRegime: null, atLine: null, heat: 0, ai: null,
    screens: [], lists: [], setups: [], erDate: null, erTime: null, daysToEr: null, flow2d: 0, flowNet2d: 0, flow7d: 0, flowNet7d: 0,
    ...o,
  };
}
const UNIVERSE = [
  row({ symbol: 'NVDA', dollarVol: 9e9 }), row({ symbol: 'AMD', dollarVol: 5e9 }), row({ symbol: 'PLTR', dollarVol: 2e9 }), row({ symbol: 'WTCH' }),
  row({ symbol: 'BMO1', dollarVol: 90e6 }), row({ symbol: 'AMC1', dollarVol: 50e6 }), row({ symbol: 'MSFT', dollarVol: 8e9 }),
];

const plan = { entry: 150, stop: 140, target: 170, riskReward: 2 };
const pick = (rank: number, symbol: string) => ({
  rank, symbol, name: null, kind: 'setup', label: '10 EMA Tag (Daily) · Long', held: false, stats: {}, earnings: null,
  setup: { setupKey: 'ten-ema-tag-monthly', setupName: '10 EMA Tag (Monthly)', timeframe: 'monthly', direction: 'long', score: 99, planKind: 'band', plan, context: {}, hitId: rank },
});
const dailyFive = (symbols: string[], status = 'draft') => ({
  date: D, status, skipReason: status === 'skipped' ? 'only 2 names passed the filters' : null,
  facts: { date: D, forDate: F, market: [], spyVsSma50: null, spyVsSma200: null, skipped: [], picks: symbols.map((s, i) => pick(i + 1, s)) },
}) as unknown as DailyFiveRecord;
const hit = (ticker: string, setup_key: string, score: number, levels: unknown) =>
  ({ ticker, setup_key, setup_name: '10 EMA Tag (Daily)', score, stats_json: JSON.stringify({ stats: { direction: 'long' }, levels }) }) as HitRow;
const HITS = [
  hit('WTCH', 'ten-ema-watch', 99, { entry: 10, stop: null, target: null, riskReward: null }),
  hit('NVDA', 'ten-ema-tag', 90, { entry: 151, stop: 140, target: 170, riskReward: 2 }),
  hit('PLTR', 'ten-ema-tag', 80, { entry: 30, stop: 28, target: 34, riskReward: 2 }),
];
/** A flow line, posted 16:30 ET on the data session unless `postedAt`. */
const flow = (ticker: string, direction: 'bullish' | 'bearish', premium: number, postedAt = '2026-11-23T21:30:00.000Z') =>
  ({ ticker, direction, premium, hedge: false, handle: 'CTLNews', postedAt }) as FlowLine;
/** The lines posted at or after `since`, as recentFlowLines reads them. */
const since$ = (all: FlowLine[], since: string) => all.filter((l) => Date.parse(l.postedAt) >= Date.parse(since));

// What each fake saw.
const seen = { dailyFive: [] as string[], hitsBefore: [] as string[], flowSince: [] as string[], refreshQuotes: 0 };
function clearSeen(): void {
  Object.assign(seen, { dailyFive: [], hitsBefore: [], flowSince: [], refreshQuotes: 0 });
}

/** The suggestions' fakes: the Daily Five (NVDA, AMD), three hits (one a watch), two earnings names, two flow names. */
function useSources(s: Partial<SuggestDeps> & { list?: DailyFiveRecord | null } = {}): void {
  const { list = dailyFive(['NVDA', 'AMD']), ...rest } = s;
  const src: Partial<SourceDeps> = {
    tsAuthed: () => false, trackedSymbols: () => UNIVERSE.map((r) => r.symbol), buildRows: () => ({ rows: UNIVERSE, bars: new Map() }),
    getBars: () => [], watchlist: () => [],
  };
  SRC.setSourceDeps(src);
  G.setSuggestDeps({
    refreshQuotes: async () => { seen.refreshQuotes++; return 0; },
    getQuote: () => null,
    dailyFive: (date) => { seen.dailyFive.push(date); return date === D ? list : null; },
    hitsBefore: (session) => { seen.hitsBefore.push(session); return session === F ? HITS : []; },
    bookStats: () => [],
    earningsInto: (session, prev) => (session === F && prev === D ? [{ symbol: 'AMC1', date: D, time: 'amc' }, { symbol: 'BMO1', date: F, time: 'bmo' }] : []),
    flowLines: (since) => { seen.flowSince.push(since); return since$([flow('FLW1', 'bullish', 800_000), flow('FLW2', 'bearish', 500_000)], since); },
    ...rest,
  });
}

function useNightly(o: Partial<NightlyDeps> = {}): void {
  N.setNightlyDeps({
    sync: async () => 0,
    captureInFlight: () => null,
    capture: async (session) => ({ session, started_at: '2026-11-24T01:15:00.000Z', finished_at: '2026-11-24T01:15:01.000Z', targets: 0, fetched: 0, cached: 0, failed: [], skipped: null }),
    marks: async () => null,
    tsAuthed: () => true,
    schwabAuthed: () => true,
    readySession: () => D,
    dailyFiveBuilding: () => false,
    phoneRelay: () => 'tests: no relay',
    sleep: async () => {},
    waits: { captureMs: 10, dailyFiveMs: 50, pollMs: 5 },
    ...o,
  });
}

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  ({ etWallToUtcMs } = await import('../src/util/et-wall'));
  const { setMarksLoader } = await import('../src/playbook/trades-data');
  setMarksLoader(async () => null);
  C = await import('../src/playbook/candidates');
  N = await import('../src/playbook/nightly');
  R = await import('../src/playbook/runs');
  G = await import('../src/checklist/suggest');
  SRC = await import('../src/checklist/sources');
  CS = await import('../src/checklist/sessions');
  // The checklist's readings and SIP columns are faked; its suggestions are the real suggestRows.
  CS.setChecklistReaders({
    sources: async (keys, ctx) => new Map(keys.map((k) => [k, { asOf: ctx.now.toISOString(), error: 'offline in tests' }])),
    sipAuto: async () => new Map(),
  });
  useNightly();
  useSources();

  const db = getDb();
  const T = '2026-11-22T12:00:00.000Z';
  db.prepare(`INSERT INTO jack_screens (name, formula, builtin) VALUES ('pullback_leaders', 'close > sma50', 1)`).run();
  pullbackId = Number(db.prepare(`INSERT INTO rc_setups (name, active, origin, created_at, updated_at, jack_screen) VALUES ('Pullback', 1, 'user', ?, ?, 'pullback_leaders')`).run(T, T).lastInsertRowid);
  retiredId = Number(db.prepare(`INSERT INTO rc_setups (name, active, origin, created_at, updated_at, jack_screen) VALUES ('Old breakout', 0, 'user', ?, ?, 'pullback_leaders')`).run(T, T).lastInsertRowid);
  const member = db.prepare('INSERT INTO jack_screen_members (screen, date, symbol, rank, universe_size) VALUES (?, ?, ?, ?, 2000)');
  member.run('pullback_leaders', D, 'SM2', 2);
  member.run('pullback_leaders', D, 'SM3', null);
  member.run('pullback_leaders', D, 'SM1', 1);
  member.run('pullback_leaders', '2026-11-20', 'OLDM', 1);
});

after(async () => {
  await N?.nightlySettled();
  await CS?.checklistSettled();
  G?.setSuggestDeps(null);
  SRC?.setSourceDeps(null);
  N?.setNightlyDeps(null);
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

const byTicker = (list: CandidateList) => new Map(list.candidates.map((c) => [c.ticker, c]));

test('the list: setup screens first, then the Daily Five with plans, ideas, earnings and flow; one name once, with every origin', async () => {
  clearSeen();
  useSources();
  const list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.deepEqual([list.for_date, list.data_session, list.computed_at], [F, D, at(D, '20:15').toISOString()]);
  assert.deepEqual(list.candidates.map((c) => [c.ticker, c.origin]), [
    ['SM1', 'setup_screen'], ['SM2', 'setup_screen'], ['SM3', 'setup_screen'],
    ['NVDA', 'daily_five'], ['AMD', 'daily_five'], ['PLTR', 'idea'], ['BMO1', 'earnings'], ['AMC1', 'earnings'], ['FLW1', 'flow'], ['FLW2', 'flow'],
  ]);
  const c = byTicker(list);
  assert.deepEqual([c.get('SM1')!.reason, c.get('SM3')!.reason], ['Setup "Pullback": #1 in pullback_leaders', 'Setup "Pullback": in pullback_leaders']);
  for (const t of ['SM1', 'SM2', 'SM3']) {
    const s = c.get(t)!;
    assert.deepEqual([s.setup_id, s.catalyst_kind, s.direction, s.entry_plan], [pullbackId, 'technical', null, null], t);
  }
  const nvda = c.get('NVDA')!;
  assert.deepEqual(nvda.origins, ['daily_five', 'idea']);
  assert.equal(nvda.reason, 'Daily Five #1: 10 EMA Tag (Daily) · Long; 10 EMA Tag (Daily), score 90.0');
  assert.deepEqual([nvda.direction, nvda.entry_plan, nvda.stop, nvda.targets, nvda.setup_id], ['long', 'Buy limit 150.00', 140, [170], null], "the Daily Five's plan stands");
  assert.deepEqual([c.get('PLTR')!.entry_plan, c.get('PLTR')!.stop], ['Buy stop 30.00', 28]);
  assert.ok(!c.has('WTCH'), 'a watch is no setup');
  assert.equal(c.get('BMO1')!.catalyst, 'Earnings: 11-24 before the open');
  assert.equal(c.get('AMC1')!.catalyst, 'Earnings: 11-23 after the close');
  assert.deepEqual([c.get('FLW1')!.direction, c.get('FLW2')!.direction], ['long', 'short']);
  assert.deepEqual(list.counts, { setup_screen: 3, daily_five: 2, idea: 1, earnings: 2, flow: 2 });
  assert.deepEqual(seen.flowSince, [new Date(etWallToUtcMs(D, '16:00')).toISOString()], 'flow since 16:00 ET on the data session');
  assert.deepEqual(seen.hitsBefore, [F], "the scan before the candidates' session");
  assert.ok(seen.dailyFive.every((d) => d === D));
  assert.equal(seen.refreshQuotes, 0, 'no TradeStation request');
});

test('notes: no linked setup, a screen gone, a screen without members, an empty source', async () => {
  const db = getDb();
  db.prepare('UPDATE rc_setups SET jack_screen = NULL WHERE id = ?').run(pullbackId);
  useSources({ list: null, flowLines: () => [] });
  let list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.ok(list.notes.includes('no setup links a JACK screen yet'), list.notes.join(' | '));
  assert.ok(list.notes.includes(`no Daily Five for ${D}`));
  assert.ok(list.notes.includes('flow since 16:00 ET: none'));
  db.prepare("UPDATE rc_setups SET jack_screen = 'gone_screen' WHERE id = ?").run(pullbackId);
  list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.ok(list.notes.includes('setup "Pullback" links gone_screen, which no longer exists'), list.notes.join(' | '));
  db.prepare("UPDATE rc_setups SET jack_screen = 'pullback_leaders' WHERE id = ?").run(pullbackId);
  list = await C.computeCandidates('2026-11-19', { now: at('2026-11-19', '20:15') });
  assert.ok(list.notes.includes('pullback_leaders recorded no members for 2026-11-19'), list.notes.join(' | '));
  useSources({ list: dailyFive(['NVDA', 'AMD'], 'skipped') });
  list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.ok(list.notes.includes(`the ${D} Daily Five was skipped (only 2 names passed the filters)`), list.notes.join(' | '));
  useSources();
});

test('the Daily Five wait: polled while it builds, read once built; past the limit, read as it stood and noted', async () => {
  let polls = 0;
  let building = true;
  const sleeps: number[] = [];
  useNightly({ dailyFiveBuilding: () => { polls++; building = polls <= 2; return building; }, sleep: async (ms) => { sleeps.push(ms); } });
  useSources({ dailyFive: (date) => (building || date !== D ? null : dailyFive(['NVDA', 'AMD'])) });
  let list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.deepEqual(sleeps, [5, 5], 'two polls');
  assert.deepEqual(list.candidates.filter((c) => c.origins.includes('daily_five')).map((c) => c.ticker), ['NVDA', 'AMD']);
  assert.ok(!list.notes.some((n) => n.includes('still building')));

  useNightly({ dailyFiveBuilding: () => true });
  useSources({ dailyFive: () => null });
  list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.ok(list.notes.includes('the Daily Five was still building after 0.05 s: read as it stood'), list.notes.join(' | '));
  assert.equal(list.counts.daily_five, 0);
  useNightly();
  useSources();
});

test('caps: at most 8 new names per origin and 18 in all; a name already in merges whatever the caps', async () => {
  const names = (p: string) => Array.from({ length: 30 }, (_, i) => `${p}${String(i).padStart(2, '0')}`);
  const cand = (ticker: string, origin: CandidateOrigin): Candidate => ({
    ticker, origin, origins: [origin], reason: `${origin} ${ticker}`, direction: null, catalyst: null, catalyst_kind: null,
    entry_plan: origin === 'idea' ? 'Buy stop 1.00' : null, stop: null, targets: [], setup_id: origin === 'setup_screen' ? 1 : null,
  });
  const by = {
    setup_screen: names('A').map((t) => cand(t, 'setup_screen')),
    daily_five: names('B').map((t) => cand(t, 'daily_five')),
    idea: [...names('C').map((t) => cand(t, 'idea')), cand('A00', 'idea')],
    earnings: names('D').map((t) => cand(t, 'earnings')),
    flow: names('E').map((t) => cand(t, 'flow')),
  };
  const out = C.mergeCandidates(by);
  assert.equal(out.length, 18);
  const count = (o: CandidateOrigin) => out.filter((c) => c.origin === o).length;
  assert.deepEqual(CANDIDATE_COUNTS(count), [8, 8, 2, 0, 0]);
  const a00 = out.find((c) => c.ticker === 'A00')!;
  assert.deepEqual(a00.origins, ['setup_screen', 'idea']);
  assert.equal(a00.reason, 'setup_screen A00; idea A00');
  assert.equal(a00.entry_plan, 'Buy stop 1.00', 'a later origin fills an empty plan field');
  assert.equal(a00.setup_id, 1);
  assert.deepEqual(by.setup_screen[0].origins, ['setup_screen'], 'the inputs are untouched');

  // Through the store: one setup's screen gives at most 8.
  const db = getDb();
  const member = db.prepare("INSERT INTO jack_screen_members (screen, date, symbol, rank, universe_size) VALUES ('pullback_leaders', '2026-11-20', ?, ?, 2000)");
  for (let i = 0; i < 30; i++) member.run(`Z${String(i).padStart(2, '0')}`, i + 2);
  useSources({ list: null });
  const list = await C.computeCandidates('2026-11-20', { now: at('2026-11-20', '20:15') });
  assert.equal(list.counts.setup_screen, 8);
  assert.ok(list.candidates.length <= 18);
  useSources();
});
const CANDIDATE_COUNTS = (count: (o: CandidateOrigin) => number) => (['setup_screen', 'daily_five', 'idea', 'earnings', 'flow'] as const).map(count);

test('the morning reads last night\'s list (C16): candidate rows, the idea hits not re-read, its flow lines not counted again', async () => {
  clearSeen();
  useNightly();
  useSources();
  const run = await N.runEvening(D, { trigger: 'pipeline', now: at(D, '20:15') });
  assert.deepEqual(run.steps.map((s) => [s.step, s.status]), [['bars', 'ok'], ['post-close', 'skipped'], ['candidates', 'ok']]);
  const list = R.candidatesFor(F)!;
  assert.ok(list, 'stored for the next session');
  assert.deepEqual(list, run.steps[2].summary);
  assert.equal(list.candidates.length, 10);
  assert.equal(seen.refreshQuotes, 0);

  clearSeen();
  const { view } = await CS.createSession('daily', F, { createdBy: 'cron', now: at(F, '07:30'), wait: true });
  const rows = getDb().prepare('SELECT ticker, source, source_detail_json, setup_id FROM stocks_in_play WHERE session_id = ? ORDER BY sort_order')
    .all(view.id) as { ticker: string; source: string; source_detail_json: string; setup_id: number | null }[];
  assert.deepEqual(rows.map((r) => r.ticker), list.candidates.map((c) => c.ticker), 'in list order');
  for (const r of rows) {
    assert.equal(r.source, 'candidate', r.ticker);
    const reason = (JSON.parse(r.source_detail_json) as { reason: string }[])[0].reason;
    assert.ok(reason.startsWith('Last night: '), reason);
    assert.equal(r.setup_id, r.ticker.startsWith('SM') ? pullbackId : null, r.ticker);
  }
  assert.ok(!rows.some((r) => r.source === 'daily_five' || r.source === 'idea'));
  assert.deepEqual(seen.hitsBefore, [], 'the idea hits come from the list');
  assert.ok(seen.dailyFive.length > 0, 'the Daily Five checked as it stands');
  assert.deepEqual(seen.flowSince, [new Date(etWallToUtcMs(D, '16:00')).toISOString()], "Phase 3's window, less the lines the list counted");
  const flw1 = (JSON.parse((rows.find((r) => r.ticker === 'FLW1')!).source_detail_json) as { reason: string }[]).map((x) => x.reason);
  assert.deepEqual(flw1, ['Last night: Flow: 1 line, net +$800K bullish (@CTLNews)'], 'its line is not counted again');
  // A candidate's row shows its reason and setup in the session view.
  const sm1 = CS.getSessionView(view.id)!.sip.find((s) => s.ticker === 'SM1')!;
  assert.deepEqual([sm1.source, sm1.setup_name], ['candidate', 'Pullback']);
  assert.equal(sm1.sources[0].reason, 'Last night: Setup "Pullback": #1 in pullback_leaders');
});

const mctx = (): SourceContext => ({ kind: 'daily', sessionDate: F, now: at(F, '07:30'), reason: 'create' });
const lines = (s: SipSuggestion[], ticker: string) => s.find((x) => x.ticker === ticker);

test('flow: the evening reads up to the list\'s own time, the morning from there on its names, so each line counts once', async () => {
  // FLW1 and FLW2 before the list (20:15 ET); LATE at 20:16, posted while the Daily Five built; FLW1 again overnight.
  const all = [
    flow('FLW1', 'bullish', 800_000), flow('FLW2', 'bearish', 500_000, '2026-11-23T22:00:00.000Z'),
    flow('LATE', 'bullish', 300_000, '2026-11-24T01:16:00.000Z'), flow('FLW1', 'bullish', 100_000, '2026-11-24T03:30:00.000Z'),
  ];
  useSources({ flowLines: (since) => since$(all, since) });
  const list = await C.computeCandidates(D, { now: at(D, '20:15') });
  const c = byTicker(list);
  assert.equal(list.computed_at, '2026-11-24T01:15:00.000Z');
  assert.ok(!c.has('LATE'), 'after the list: the morning\'s');
  assert.equal(c.get('FLW1')!.reason, 'Flow: 1 line, net +$800K bullish (@CTLNews)', 'the overnight line is the morning\'s too');

  useSources({ flowLines: (since) => since$(all, since), candidates: () => list });
  const s = await G.suggestRows(mctx(), []);
  assert.equal(lines(s, 'FLW1')!.reason, 'Last night: Flow: 1 line, net +$800K bullish (@CTLNews); Flow: 1 line, net +$100K bullish (@CTLNews)',
    'only the line since the list is added');
  assert.equal(lines(s, 'FLW2')!.reason, 'Last night: Flow: 1 line, net −$500K bearish (@CTLNews)', 'nothing new on it');
  assert.deepEqual([lines(s, 'LATE')!.source, lines(s, 'LATE')!.reason], ['flow', 'Flow: 1 line, net +$300K bullish (@CTLNews)']);
  useSources();
});

test('caps: the names they leave out are noted, and a flow name left out still comes in the morning', async () => {
  // 3 setup-screen names, 5 Daily Five picks, 1 more idea, 2 earnings: 11, so 7 of the 8 flow names fit.
  const flows = Array.from({ length: 9 }, (_, i) => flow(`F${i + 1}`, 'bullish', 900_000 - i * 50_000));
  useSources({ list: dailyFive(['NVDA', 'AMD', 'DF3', 'DF4', 'DF5']), flowLines: (since) => since$(flows, since) });
  const list = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.equal(list.candidates.length, 18);
  assert.deepEqual(list.counts, { setup_screen: 3, daily_five: 5, idea: 1, earnings: 2, flow: 7 });
  assert.ok(list.notes.includes('cap (8 a source, 18 in all): 1 flow name left out (F8): the morning reads it again'), list.notes.join(' | '));

  useSources({ list: dailyFive(['NVDA', 'AMD', 'DF3', 'DF4', 'DF5']), flowLines: (since) => since$(flows, since), candidates: () => list });
  const s = await G.suggestRows(mctx(), []);
  assert.deepEqual([lines(s, 'F8')!.source, lines(s, 'F8')!.reason], ['flow', 'Flow: 1 line, net +$550K bullish (@CTLNews)'], 'Phase 3 would have had it');
  assert.ok(!lines(s, 'F9'), 'ninth by premium: not one of the morning\'s 8, as in Phase 3');
  for (const t of ['F1', 'F7']) assert.equal(lines(s, t)!.source, 'candidate', t);
  useSources();
});

test('the Daily Five as it stands in the morning: a pick the list lacks comes in, a skipped or rebuilt one drops its own names', async () => {
  const ctx = (): SourceContext => ({ kind: 'daily', sessionDate: F, now: at(F, '07:30'), reason: 'create' });
  const morning = async (list: CandidateList, df: DailyFiveRecord | null): Promise<SipSuggestion[]> => {
    useSources({ list: df, candidates: () => list });
    return G.suggestRows(ctx(), []);
  };
  const src = (s: SipSuggestion[]) => Object.fromEntries(s.map((x) => [x.ticker, x.source]));

  // The evening's wait ran out: no Daily Five in the list. By morning it was built.
  useSources({ list: null });
  const withoutFive = await C.computeCandidates(D, { now: at(D, '20:15') });
  let s = await morning(withoutFive, dailyFive(['NVDA', 'AMD']));
  assert.equal(src(s).NVDA, 'candidate', 'an idea hit too: the pick merges into its row');
  assert.equal(src(s).AMD, 'daily_five');
  assert.equal(s.find((x) => x.ticker === 'AMD')!.entry_plan, 'Buy limit 150.00', "the pick's plan");

  useSources();
  const full = await C.computeCandidates(D, { now: at(D, '20:15') });
  assert.deepEqual(byTicker(full).get('AMD')!.origins, ['daily_five']);
  // Skipped by morning: AMD (named only by the Daily Five) is left out; NVDA (also an idea hit) stays.
  s = await morning(full, dailyFive(['NVDA', 'AMD'], 'skipped'));
  assert.ok(!('AMD' in src(s)));
  assert.equal(src(s).NVDA, 'candidate');
  // Rebuilt with another second pick: AMD left out, MSFT in as the Daily Five's.
  s = await morning(full, dailyFive(['NVDA', 'MSFT']));
  assert.ok(!('AMD' in src(s)));
  assert.equal(src(s).MSFT, 'daily_five');
  assert.equal(src(s).NVDA, 'candidate');
  // Unchanged: nothing doubles, no 'daily_five' row.
  s = await morning(full, dailyFive(['NVDA', 'AMD']));
  assert.ok(!s.some((x) => x.source === 'daily_five'));
  const nv = s.find((x) => x.ticker === 'NVDA')!;
  assert.equal(nv.reason, 'Last night: Daily Five #1: 10 EMA Tag (Daily) · Long; 10 EMA Tag (Daily), score 90.0');
  useSources();
});

test('fallback: with no list for the session, the morning reads the Daily Five and the idea hits as Phase 3 did', async () => {
  clearSeen();
  useSources({ candidates: () => null });
  const s = await G.suggestRows({ kind: 'daily', sessionDate: F, now: at(F, '07:30'), reason: 'create' }, []);
  const src = Object.fromEntries(s.map((x) => [x.ticker, x.source]));
  assert.deepEqual([src.NVDA, src.AMD, src.PLTR], ['daily_five', 'daily_five', 'idea']);
  assert.ok(!s.some((x) => x.source === 'candidate'));
  assert.deepEqual(seen.hitsBefore, [F]);
  assert.deepEqual(seen.flowSince, [new Date(etWallToUtcMs(D, '16:00')).toISOString()], "Phase 3's window");
  useSources();
});

test('a suggestion naming a retired or unknown setup is inserted with setup_id null', async () => {
  const sug = (ticker: string, setup_id: number): SipSuggestion => ({
    ticker, source: 'candidate', reason: `Last night: ${ticker}`, direction: null, catalyst: null, catalyst_kind: null, entry_plan: null, stop: null, targets: [], setup_id,
  });
  CS.setChecklistReaders({ suggest: async () => [sug('AAA', pullbackId), sug('BBB', retiredId), sug('CCC', 9999)] });
  try {
    const { view } = await CS.createSession('daily', '2026-11-25', { createdBy: 'manual', now: at('2026-11-25', '07:30'), wait: true });
    const rows = getDb().prepare('SELECT ticker, setup_id FROM stocks_in_play WHERE session_id = ? ORDER BY ticker').all(view.id);
    assert.deepEqual(rows, [{ ticker: 'AAA', setup_id: pullbackId }, { ticker: 'BBB', setup_id: null }, { ticker: 'CCC', setup_id: null }]);
  } finally {
    CS.setChecklistReaders({ suggest: G.suggestRows });
  }
});
