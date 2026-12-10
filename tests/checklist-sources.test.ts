import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay before any src/ import — static imports
// are hoisted, so every src/ module is loaded with await import(). No test
// here touches the network: every data call goes through the sources' and
// suggestions' seams (setSourceDeps / setSuggestDeps), faked below.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-checklist-sources-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { SourceDeps } from '../src/checklist/sources';
import type { SuggestDeps } from '../src/checklist/suggest';
import type { AutoReading, AutoValue, SourceContext } from '../src/checklist/types';
import type { ScreenerRow, LiveQuote } from '../src/jack/types';
import type { FuturesQuote } from '../src/jack/futures';
import type { DailyBar } from '../src/ideas/types';
import type { Bar } from '../src/playbook/bars';
import type { HeatData } from '../src/risk/heat';
import type { DashboardSnapshot } from '../src/brokers/types';
import type { HitRow } from '../src/db/ideas';
import type { DailyFiveRecord } from '../src/daily-five/types';
import type { FlowLine } from '../src/jack/flow';

type Sources = typeof import('../src/checklist/sources');
type Suggest = typeof import('../src/checklist/suggest');
type Readings = typeof import('../src/checklist/readings');
let S: Sources;
let G: Suggest;
let R: Readings;
let getDb: typeof import('../src/db/schema').getDb;
let closeDb: typeof import('../src/db/schema').closeDb;
let etWallToUtcMs: typeof import('../src/util/et-wall').etWallToUtcMs;

before(async () => {
  ({ getDb, closeDb } = await import('../src/db/schema'));
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  S = await import('../src/checklist/sources');
  G = await import('../src/checklist/suggest');
  R = await import('../src/checklist/readings');
  ({ etWallToUtcMs } = await import('../src/util/et-wall'));
});

after(() => {
  S?.setSourceDeps(null);
  G?.setSuggestDeps(null);
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── Fakes ──

const nope = (what: string) => async () => { throw new Error(`no ${what} in tests`); };

/** Every network-touching call refuses; each test supplies what it reads. getBars stays the scratch idea_bars. */
const OFFLINE: Partial<SourceDeps> = {
  tsAuthed: () => false,
  snapshot: nope('dashboard snapshot'),
  workingOrdersReady: async () => true,
  heat: nope('heat'),
  missingAccounts: () => [],
  heldSymbols: () => [],
  trackedSymbols: () => [],
  buildRows: () => ({ rows: [], bars: new Map() }),
  futuresQuotes: nope('futures quotes'),
  sessionMinutes: async () => ({ bars: [], source: 'missing', wire: null, scale: 1, note: null }),
  quotesDetailed: nope('quotes'),
  macroStrip: nope('macro strip'),
  crashRisk: nope('crash risk'),
  fred: async () => [],
  fredKey: () => false,
  factorBaskets: () => ({ asOf: null, baskets: [] }),
  listThemes: () => [],
  symbolMeta: () => null,
  nextEarnings: () => null,
  reportingWithin: () => [],
  watchlist: () => [],
};
const OFFLINE_SUGGEST: Partial<SuggestDeps> = {
  refreshQuotes: async () => 0,
  getQuote: () => null,
  dailyFive: () => null,
  hitsBefore: () => [],
  bookStats: () => [],
  earningsInto: () => [],
  flowLines: () => [],
};
const useDeps = (o: Partial<SourceDeps> = {}, s: Partial<SuggestDeps> = {}) => {
  S.setSourceDeps({ ...OFFLINE, ...o });
  G.setSuggestDeps({ ...OFFLINE_SUGGEST, ...s });
};

const et = (ymd: string, hhmm: string) => new Date(etWallToUtcMs(ymd, hhmm));
const ctx = (o: Partial<SourceContext> = {}): SourceContext => ({ kind: 'daily', sessionDate: '2026-11-23', now: et('2026-11-23', '08:12'), reason: 'create', ...o });

async function read(key: string, c = ctx()): Promise<AutoReading> {
  return (await S.readSources([key], c)).get(key)!;
}
async function ok(key: string, c = ctx()): Promise<AutoValue> {
  const r = await read(key, c);
  assert.ok(!('error' in r), `${key}: ${JSON.stringify(r)}`);
  return r as AutoValue;
}
const lineOf = (v: AutoValue, label: string) => v.lines.find((l) => l.label === label);

function row(o: Partial<ScreenerRow> & { symbol: string }): ScreenerRow {
  return {
    name: null, sector: null, industry: null, kind: 'stock', mcap: null, barDate: '2026-11-20', live: false, bars: 300, last: 100,
    chg1d: null, chg1w: null, chg1m: null, chg3m: null, chg6m: null, ytd: null, rsi14: null, atrPct: null, adrPct: null, rvol: null,
    avgVol: null, dollarVol: 50e6, distSma20: null, distSma50: null, distSma200: null, distHigh52: null, distLow52: null,
    rs1m: null, rs3m: null, rs6m: null, rsRank: null, rsRank1m: null, rsRank3m: null, atRegime: null, atLine: null, heat: 0, ai: null,
    screens: [], lists: [], setups: [], erDate: null, erTime: null, daysToEr: null, flow2d: 0, flowNet2d: 0, flow7d: 0, flowNet7d: 0,
    ...o,
  };
}
const bar = (date: string, close: number, o: Partial<DailyBar> = {}): DailyBar => ({ date, open: close, high: close, low: close, close, volume: 1e6, ...o });
const fut = (o: Partial<FuturesQuote> & { symbol: string }): FuturesQuote => ({
  contract: null, description: null, last: null, open: null, high: null, low: null, prevClose: null, volume: null, pointValue: 50, tradeTime: null, error: null, ...o,
});
const live = (o: Partial<LiveQuote> & { symbol: string }): LiveQuote => ({
  last: 0, open: 0, high: 0, low: 0, prevClose: 0, volume: 0, tradeDate: null, tradeTime: null, fetchedAt: 0, ...o,
});
/** A 1-minute bar starting at ET wall time `hhmm` on `ymd`. */
const minute = (ymd: string, hhmm: string, h: number, l: number): Bar => ({ t: etWallToUtcMs(ymd, hhmm) / 1000, o: l, h, l, c: h, v: 10 });
const snapshot = { timestamp: new Date('2026-11-23T13:00:00Z'), accounts: [], positions: [] } as unknown as DashboardSnapshot;

function insertBars(symbol: string, bars: DailyBar[]): void {
  const ins = getDb().prepare('INSERT OR REPLACE INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const b of bars) ins.run(symbol, b.date, b.open, b.high, b.low, b.close, b.volume);
}
/** `n` daily bars ending on `last`, one calendar day apart, closes from `close(i)`. */
const series = (last: string, n: number, close: (i: number) => number): DailyBar[] =>
  Array.from({ length: n }, (_, i) => bar(new Date(Date.parse(`${last}T12:00:00Z`) - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10), close(i)));

// ── Pure helpers ──

test('sipGap / priorBarOf: a Friday quote at 07:30 Monday is no gap; the stored close is the base; the open from 09:30', () => {
  const prior = { date: '2026-11-20', close: 100 };
  const q = (o: Partial<LiveQuote>) => live({ symbol: 'X', ...o });
  let g = R.sipGap({ quote: q({ last: 103, prevClose: 99, tradeDate: '2026-11-20', tradeTime: '2026-11-20T21:00:00Z' }), priorBar: prior, sessionDate: '2026-11-23', now: et('2026-11-23', '07:30'), future: false });
  assert.equal(g.gap_pct, null);
  assert.match(g.note, /no trade yet today/);
  assert.match(g.note, /last 11-20 16:00 ET/);

  const monday = { last: 105, prevClose: 99, open: 0, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:12:00Z' };
  g = R.sipGap({ quote: q(monday), priorBar: prior, sessionDate: '2026-11-23', now: et('2026-11-23', '08:12'), future: false });
  assert.deepEqual(g, { gap_pct: 5, note: 'gap: pre-market last 08:12 ET vs the 11-20 close' }, 'the stored close, not TradeStation\'s prevClose');
  g = R.sipGap({ quote: q({ ...monday, open: 102 }), priorBar: prior, sessionDate: '2026-11-23', now: et('2026-11-23', '10:00'), future: false });
  assert.deepEqual(g, { gap_pct: 2, note: 'gap: open vs the 11-20 close' });
  g = R.sipGap({ quote: q(monday), priorBar: prior, sessionDate: '2026-11-23', now: et('2026-11-23', '09:31'), future: false });
  assert.deepEqual(g, { gap_pct: null, note: 'no opening print yet' });
  g = R.sipGap({ quote: q({ ...monday, last: 104.94 }), priorBar: null, sessionDate: '2026-11-23', now: et('2026-11-23', '08:12'), future: false });
  assert.equal(g.gap_pct, 6);
  assert.match(g.note, /TradeStation's previous close \(no stored bar\)/);
  assert.deepEqual(R.sipGap({ quote: null, priorBar: prior, sessionDate: '2026-11-23', now: et('2026-11-23', '08:12'), future: false }), { gap_pct: null, note: 'no quote' });

  // Thanksgiving: Friday's prior bar is Wednesday's.
  assert.equal(R.priorBarOf([bar('2026-11-24', 1), bar('2026-11-25', 2)], '2026-11-27')!.date, '2026-11-25');
  assert.equal(R.priorBarOf([bar('2026-11-20', 1)], '2026-11-23')!.date, '2026-11-20');
  assert.equal(R.priorBarOf([bar('2026-11-23', 1)], '2026-11-23'), null);

  // Futures: the settle is the base; freshness is the Globex session (Sunday 18:05 is Monday's).
  const es = fut({ symbol: '/ES', last: 7_060.25, prevClose: 6_935, tradeTime: '2026-11-22T23:05:00Z' });
  g = R.sipGap({ quote: es, priorBar: null, sessionDate: '2026-11-23', now: et('2026-11-23', '07:30'), future: true });
  assert.deepEqual(g, { gap_pct: 1.81, note: 'gap: last 18:05 ET vs the last settle' });
  g = R.sipGap({ quote: { ...es, tradeTime: '2026-11-20T21:59:00Z' }, priorBar: null, sessionDate: '2026-11-23', now: et('2026-11-23', '07:30'), future: true });
  assert.equal(g.gap_pct, null);
  assert.match(g.note, /no trade yet today/);
});

test('overnightRange: Monday takes Sunday 18:00 → Monday 09:29 (not 09:30); Tuesday Monday 18:00 → 09:29; none → null', () => {
  const bars = [
    minute('2026-11-20', '16:59', 9_999, 9_998),   // Friday's session
    minute('2026-11-22', '18:00', 7_050, 7_040),
    minute('2026-11-23', '03:00', 7_072.5, 6_990),
    minute('2026-11-23', '09:29', 7_060, 7_055),
    minute('2026-11-23', '09:30', 8_000, 6_000),   // the open: not overnight
  ];
  const mon = R.overnightRange(bars, '2026-11-23')!;
  assert.deepEqual([mon.high, mon.low, mon.n], [7_072.5, 6_990, 3]);
  assert.equal(mon.from, new Date(etWallToUtcMs('2026-11-22', '18:00')).toISOString());
  assert.equal(mon.to, new Date(etWallToUtcMs('2026-11-23', '09:29')).toISOString());
  const tue = R.overnightRange([
    minute('2026-11-23', '17:59', 9_000, 1),       // Monday's session
    minute('2026-11-23', '18:00', 7_100, 7_090),
    minute('2026-11-24', '09:29', 7_110, 7_080),
    minute('2026-11-24', '09:30', 9_000, 1),
  ], '2026-11-24')!;
  assert.deepEqual([tue.high, tue.low, tue.n], [7_110, 7_080, 2]);
  assert.equal(R.overnightRange([], '2026-11-23'), null);
});

test('credit: HYG / LQD against its 20-day and over 5 sessions; HY OAS change in bp', () => {
  const hyg = series('2026-11-20', 25, (i) => 80 - i * 0.1);
  const lqd = series('2026-11-20', 25, () => 100);
  const c = R.creditReading(hyg, lqd)!;
  assert.equal(c.date, '2026-11-20');
  assert.ok(Math.abs(c.ratio - 0.776) < 1e-12);
  // 20-day: the mean of 0.795 … 0.776.
  assert.ok(Math.abs(c.sma20! - 0.7855) < 1e-12);
  assert.ok(Math.abs(c.chg5! - (0.776 / 0.781 - 1) * 100) < 1e-9);
  assert.equal(R.creditReading(hyg.slice(0, 3), [])?.ratio, undefined, 'no shared dates');
  const o = R.oasChange([3.24, 3.25, 3.3, 3.31, 3.36, 3.38, 3.42].map((value, i) => ({ date: `2026-11-1${i}`, value })))!;
  assert.deepEqual([o.value, o.date], [3.42, '2026-11-16']);
  assert.equal(Math.round(o.chg5Bp!), 17);
  assert.equal(R.oasChange([]), null);
});

test('themes: each window\'s leader and laggard by its own return', () => {
  const up = series('2026-11-20', 25, (i) => 100 + i);          // steady riser
  const spike = series('2026-11-20', 25, (i) => (i === 24 ? 130 : 100));
  const fall = series('2026-11-20', 25, (i) => 200 - i * 2);
  const { leaders, laggards } = R.leadersOf([{ symbol: 'UP', bars: up }, { symbol: 'SPIKE', bars: spike }, { symbol: 'FALL', bars: fall }, { symbol: 'NEW', bars: up.slice(-2) }]);
  assert.deepEqual([leaders.d1!.symbol, laggards.d1!.symbol], ['SPIKE', 'FALL']);
  assert.deepEqual([leaders.w1!.symbol, laggards.w1!.symbol], ['SPIKE', 'FALL']);
  assert.equal(leaders.m1!.symbol, 'SPIKE');
  assert.ok(Math.abs(leaders.d1!.ret - 30) < 1e-9);
  assert.equal(leaders.m1!.symbol === 'NEW' || laggards.m1!.symbol === 'NEW', false, 'two bars have no 21-session return');
});

test('near stop: distance to the stop, no stop, the premium cap; exposure by theme counts a name in two themes', () => {
  const rows = R.nearStopRows([
    { accountTag: 'TS-M', symbol: 'PGNY', assetType: 'equity', quantity: 1_000, currentPrice: 20, stop: null, stopSource: null, target: null, riskIfStopped: null, exposure: 20_000, breaches: ['no-stop'] },
    { accountTag: 'TS-M', symbol: 'X', assetType: 'equity', quantity: 100, currentPrice: 35.15, stop: 34.65, stopSource: 'broker', target: null, riskIfStopped: 50, exposure: 3_515, breaches: [] },
    { accountTag: 'TS-R', symbol: 'MP 280121C50', assetType: 'option', quantity: 10, currentPrice: 6.03, stop: null, stopSource: 'premium', target: null, riskIfStopped: 6_030, exposure: 6_030, breaches: [] },
    { accountTag: 'TS-M', symbol: 'FAR', assetType: 'equity', quantity: 100, currentPrice: 50, stop: 40, stopSource: 'plan', target: 60, riskIfStopped: 1_000, exposure: 5_000, breaches: [] },
    { accountTag: 'TS-M', symbol: 'TGT', assetType: 'equity', quantity: 100, currentPrice: 59.5, stop: 40, stopSource: 'plan', target: 60, riskIfStopped: 1_950, exposure: 5_950, breaches: [] },
  ], 2);
  assert.deepEqual(rows.map((r) => [r.symbol, r.kind]), [['X', 'stop'], ['PGNY', 'no-stop'], ['MP 280121C50', 'premium'], ['TGT', 'target']]);
  assert.equal(rows[0].distStopPct!.toFixed(1), '1.4');
  assert.equal(R.positionLabel('TS-R', 'MP 280121C50', 'option', 10), 'TS-R MP 280121C50 ×10');
  assert.equal(R.positionLabel('TS-M', 'PGNY', 'equity', 1_000), 'TS-M PGNY 1,000');

  const groups = R.exposureGroups(
    [{ underlying: 'NVDA', exposure: 10_000, pct: 1.3 }, { underlying: 'PGNY', exposure: 35_000, pct: 4.7 }, { underlying: '/NQ', exposure: 500_000, pct: 67 }, { underlying: 'ZZZ', exposure: 100, pct: 0.01 }],
    [{ name: 'AI infra', symbols: ['NVDA', 'AVGO'] }, { name: 'Semis', symbols: ['nvda'] }],
    (u) => (u === 'PGNY' ? 'Health Care' : null),
    (u) => (u === '/NQ' ? 'Index' : null),
  );
  assert.deepEqual(groups.map((g) => [g.name, g.kind, g.names.join(',')]), [
    ['Index', 'futures', '/NQ'], ['Health Care', 'sector', 'PGNY'], ['AI infra', 'theme', 'NVDA'], ['Semis', 'theme', 'NVDA'], ['Other', 'other', 'ZZZ'],
  ]);
});

// ── The registry ──

test('registry: a throwing source, a hanging one, an unknown key; every key gets an entry', async () => {
  useDeps({ timeoutMs: 50, macroStrip: async () => { throw new Error('vol monitor down'); }, crashRisk: () => new Promise(() => {}) });
  const out = await S.readSources(['vol', 'crash_risk', 'nope', 'risk_limits'], ctx());
  assert.deepEqual([...out.keys()], ['vol', 'crash_risk', 'nope', 'risk_limits']);
  assert.equal((out.get('vol') as { error: string }).error, 'vol monitor down');
  assert.equal((out.get('crash_risk') as { error: string }).error, 'timed out after 50 ms');
  assert.equal((out.get('nope') as { error: string }).error, 'unknown source nope');
  assert.ok(!('error' in out.get('risk_limits')!));
  assert.equal(S.DEFAULT_SOURCE_DEPS.timeoutMs, 20_000);
});

test('registry: the snapshot, heat and positions are read once per call, shared by every source', async () => {
  let snaps = 0, heats = 0, positions = 0, orders = 0;
  const heat = { asOf: '2026-11-23T13:00:00.000Z', nav: 750_000, positions: [], singleName: [] } as unknown as HeatData;
  const seen: DashboardSnapshot[] = [];
  useDeps({
    snapshot: async () => { snaps++; return snapshot; },
    workingOrdersReady: async () => { orders++; return true; },
    heat: async () => { heats++; return heat; },
    // The held symbols come off the memo's own snapshot: no second snapshot (JACK's positionSymbols builds one).
    heldSymbols: (s) => { positions++; seen.push(s); return ['PGNY']; },
  });
  const out = await S.readSources(['positions_near_stop', 'exposure_by_theme', 'earnings', 'earnings_holdings'], ctx());
  for (const [k, v] of out) assert.ok(!('error' in v), `${k}: ${JSON.stringify(v)}`);
  assert.deepEqual([snaps, heats, positions, orders], [1, 1, 1, 1]);
  assert.equal(seen[0], snapshot);
  assert.equal(lineOf(out.get('positions_near_stop') as AutoValue, 'Positions')!.value, 'No open positions');
  // A failed snapshot leaves the holdings empty with a note, never a second snapshot.
  snaps = 0;
  useDeps({ snapshot: async () => { snaps++; throw new Error('brokers down'); }, heldSymbols: () => { throw new Error('never called'); }, watchlist: () => ['WWW'] });
  const v = (await S.readSources(['earnings', 'earnings_holdings'], ctx())).get('earnings') as AutoValue;
  assert.equal(snaps, 1);
  assert.ok(v.notes.includes('dashboard snapshot unavailable (brokers down): holdings may be missing'), v.notes.join(' | '));
  const { heldSymbolsOf } = await import('../src/jack/universe');
  assert.deepEqual(heldSymbolsOf({ positions: [
    { assetType: 'equity', symbol: 'pgny' }, { assetType: 'option', symbol: 'MP 280121C50', underlyingSymbol: 'MP' },
    { assetType: 'option', symbol: 'SPXW 261218P5000', underlyingSymbol: 'SPXW' }, { assetType: 'future', symbol: '/NQZ26' }, { assetType: 'equity', symbol: 'PGNY' },
  ] } as unknown as DashboardSnapshot), ['MP', 'PGNY']);
});

test('index_vs_dma: the ETF rows from buildRows, $SPX.X from its stored closes; a row a session behind is stale', async () => {
  insertBars('$SPX.X', series('2026-11-20', 260, (i) => i + 1));
  const rows = [
    row({ symbol: 'SPY', last: 690.63, distSma20: -3.1, distSma50: -5.4, distSma200: -9.04 }),
    row({ symbol: 'QQQ', last: 600, barDate: '2026-11-19', distSma20: 1, distSma50: 2, distSma200: 3 }),
  ];
  useDeps({ buildRows: (symbols) => ({ rows: rows.filter((r) => symbols.includes(r.symbol)), bars: new Map() }) });
  const v = await ok('index_vs_dma');
  assert.deepEqual(lineOf(v, 'SPY'), { label: 'SPY', value: '690.63 · 20d −3.1% · 50d −5.4% · 200d −9.0%', tone: 'down' });
  // A row without bars is a note, never a line (lines become the Playbook's Big Picture).
  assert.equal(lineOf(v, 'IWM'), undefined);
  assert.ok(v.notes.includes('IWM: no stored bars'));
  // Closes 1…260: SMA 20 = 250.5, 50 = 235.5, 200 = 160.5.
  assert.equal(lineOf(v, '$SPX.X')!.value, '260.00 · 20d +3.8% · 50d +10.4% · 200d +62.0%');
  assert.ok(v.notes.includes('NDX and RUT: no stored index bars; QQQ and IWM stand in'));
  assert.ok(v.notes.includes('QQQ bars end 11-19'));
  assert.equal(v.stale, true);
  assert.equal(v.basis, 'settled 2026-11-20 close');
  assert.equal(v.asOf, new Date(etWallToUtcMs('2026-11-20', '16:00')).toISOString());
  // No bars at all: an error, not four "no stored bars" lines.
  useDeps({ getBars: () => [] });
  assert.deepEqual(await read('index_vs_dma'), { asOf: ctx().now.toISOString(), error: 'SPY: no stored bars; QQQ: no stored bars; IWM: no stored bars; $SPX.X: no stored bars' });
});

test('es_nq_overnight and key_levels: the gap against the settle; the overnight range from the 1-minute bars', async () => {
  insertBars('SPY', series('2026-11-20', 210, (i) => 500 + i).map((b) => (b.date === '2026-11-20' ? { ...b, high: 718.29, low: 686.75, close: 690.63 } : b)));
  let minuteCalls = 0;
  useDeps({
    tsAuthed: () => true,
    futuresQuotes: async () => new Map([['/ES', fut({ symbol: '/ES', last: 7_060.25, prevClose: 6_935, high: 7_080, low: 6_980, tradeTime: '2026-11-23T13:10:00Z' })]]),
    sessionMinutes: async (symbol, session) => {
      minuteCalls++;
      assert.equal(session, '2026-11-23');
      return symbol === '/ES'
        ? { bars: [minute('2026-11-22', '18:00', 7_000, 6_990), minute('2026-11-23', '04:00', 7_072.5, 7_010)], source: 'live', wire: '@ES', scale: 1, note: 'continuous series: prices can differ from your fills by the roll adjustment' }
        : { bars: [], source: 'live', wire: '@NQ', scale: 1, note: null };
    },
  });
  const out = await S.readSources(['es_nq_overnight', 'key_levels'], ctx());
  const v = out.get('es_nq_overnight') as AutoValue;
  assert.deepEqual(lineOf(v, '/ES'), { label: '/ES', value: '7,060.25 · +125.25 (+1.81%) vs the 11-20 settle 6,935.00', tone: 'up' });
  assert.equal(lineOf(v, '/ES overnight')!.value, '7,072.50 / 6,990.00 since Sun 18:00 ET');
  assert.deepEqual(v.lines.map((l) => l.label), ['/ES', '/ES overnight'], '/NQ has no quote: a note, not a line');
  assert.ok(v.notes.includes('/NQ: no quote'));
  assert.ok(v.notes.includes('continuous series: prices can differ from your fills by the roll adjustment'));
  assert.equal(v.basis, 'since the 11-20 settle');
  assert.equal(v.stale, false);
  const k = out.get('key_levels') as AutoValue;
  assert.equal(lineOf(k, 'SPY 11-20')!.value, 'H 718.29 · L 686.75 · C 690.63');
  assert.equal(lineOf(k, '/ES')!.value, 'overnight 7,072.50 / 6,990.00 · the 11-20 settle 6,935.00');
  assert.equal(k.stale, false);
  assert.equal(k.basis, 'SPY: settled 2026-11-20 close · /ES: live 08:10 ET');
  assert.equal(minuteCalls, 2, 'one /ES read shared by both sources, one /NQ');
  // An hour-old print while Globex trades is stale.
  const late = await ok('es_nq_overnight', ctx({ now: et('2026-11-23', '09:15') }));
  assert.equal(late.stale, true);
});

test('es_nq_overnight and key_levels over a weekend: Friday\'s session range is never shown as the overnight one, the settle is dated, both stale', async () => {
  insertBars('SPY', series('2026-11-20', 210, (i) => 500 + i));
  let minuteCalls = 0;
  // Friday 16:59 ET: Friday's whole session high and low; prevClose is Thursday's settle.
  const friday = fut({ symbol: '/ES', last: 6_950, prevClose: 6_880, high: 6_990, low: 6_870, tradeTime: '2026-11-20T21:59:00Z' });
  useDeps({
    tsAuthed: () => true,
    futuresQuotes: async () => new Map([['/ES', friday]]),
    sessionMinutes: async () => { minuteCalls++; return { bars: [], source: 'live', wire: '@ES', scale: 1, note: null }; },
  });
  // Sunday 15:00: the week just ended's weekly, read again (Globex is shut, no session's bars to read).
  const sunday = ctx({ kind: 'weekly', sessionDate: '2026-11-16', now: et('2026-11-22', '15:00'), reason: 'refresh' });
  const out = await S.readSources(['es_nq_overnight', 'key_levels'], sunday);
  const v = out.get('es_nq_overnight') as AutoValue;
  assert.equal(lineOf(v, '/ES')!.value, '6,950.00 · +70.00 (+1.02%) vs the 11-19 settle 6,880.00 (no trade yet this session; last 11-20 16:59 ET)');
  assert.equal(lineOf(v, '/ES overnight'), undefined);
  assert.ok(v.notes.includes('/ES: no overnight bars or session range'));
  assert.equal(v.stale, true);
  assert.ok(!v.notes.some((n) => /session high\/low/.test(n)));
  const k = out.get('key_levels') as AutoValue;
  assert.equal(lineOf(k, '/ES')!.value, 'the 11-19 settle 6,880.00 (no trade yet this session; last 11-20 16:59 ET)');
  assert.ok(k.notes.includes('/ES: no overnight range'));
  assert.equal(k.stale, true);
  assert.match(k.basis, /^SPY: settled \S+ close · \/ES: last trade 11-20 16:59 ET$/, "Friday's quote is never 'live'");
  assert.equal(minuteCalls, 0);

  // Monday's session, bars failing: a fresh quote's own high and low stand in, and say so.
  useDeps({
    tsAuthed: () => true,
    futuresQuotes: async () => new Map([['/ES', fut({ symbol: '/ES', last: 7_060.25, prevClose: 6_935, high: 7_072.5, low: 6_990, tradeTime: '2026-11-23T13:10:00Z' })]]),
    sessionMinutes: async () => { throw new Error('bars refused'); },
  });
  const mon = await S.readSources(['es_nq_overnight', 'key_levels'], ctx());
  const m = mon.get('es_nq_overnight') as AutoValue;
  assert.equal(lineOf(m, '/ES overnight')!.value, '7,072.50 / 6,990.00 (session high / low)');
  assert.equal(m.stale, false);
  assert.equal(lineOf(mon.get('key_levels') as AutoValue, '/ES')!.value, 'session high / low 7,072.50 / 6,990.00 · the 11-20 settle 6,935.00');
});

test('es_nq_overnight and key_levels signed out or without quotes: an error when nothing is there, never a "not signed in" line', async () => {
  insertBars('SPY', series('2026-11-20', 210, (i) => 500 + i));
  // Signed out (the window test's M1): the overnight source is an error; key_levels keeps SPY's stored levels and
  // says what is missing in a note.
  useDeps({ tsAuthed: () => false });
  let out = await S.readSources(['es_nq_overnight', 'key_levels'], ctx());
  assert.deepEqual(out.get('es_nq_overnight'), { asOf: ctx().now.toISOString(), error: 'TradeStation not signed in' });
  const k = out.get('key_levels') as AutoValue;
  assert.deepEqual(k.lines.map((l) => l.label), ['SPY 11-20', 'SPY 50d / 200d']);
  assert.deepEqual(k.notes, ['/ES: TradeStation not signed in']);
  assert.equal(k.basis, 'SPY: settled 2026-11-20 close');
  assert.deepEqual(k.data.es, null);
  assert.equal(k.stale, true, 'the /ES part is missing: never passes for the whole reading');
  // No SPY bar before the session either: nothing at all, an error naming both parts.
  const early = ctx({ sessionDate: '2025-01-02', now: et('2025-01-02', '08:12') });
  assert.deepEqual((await S.readSources(['key_levels'], early)).get('key_levels'),
    { asOf: early.now.toISOString(), error: 'SPY: no stored bars; /ES: TradeStation not signed in' });

  // Signed in, the futures quotes failing: one reason for both roots; key_levels still has SPY.
  useDeps({ tsAuthed: () => true, futuresQuotes: async () => { throw new Error('502 from TradeStation'); } });
  out = await S.readSources(['es_nq_overnight', 'key_levels'], ctx());
  assert.deepEqual(out.get('es_nq_overnight'), { asOf: ctx().now.toISOString(), error: '/ES and /NQ: futures quotes failed: 502 from TradeStation' });
  assert.deepEqual((out.get('key_levels') as AutoValue).notes, ['/ES: futures quotes failed: 502 from TradeStation']);
  // Quotes without a last or a settle, for different reasons: each root's.
  useDeps({ tsAuthed: () => true, futuresQuotes: async () => new Map([['/ES', fut({ symbol: '/ES', last: null, prevClose: 6_935, error: 'NotEntitled' })]]) });
  out = await S.readSources(['es_nq_overnight', 'key_levels'], ctx());
  assert.deepEqual(out.get('es_nq_overnight'), { asOf: ctx().now.toISOString(), error: '/ES: NotEntitled; /NQ: no quote' });
  // A refused quote that still carries a settle is no /ES reading: no line, no '/ES' in the basis, stale.
  const refused = out.get('key_levels') as AutoValue;
  assert.deepEqual([refused.lines.map((l) => l.label), refused.notes, refused.basis, refused.stale, refused.data.es],
    [['SPY 11-20', 'SPY 50d / 200d'], ['/ES: NotEntitled'], 'SPY: settled 2026-11-20 close', true, null]);
  // /NQ alone: its settle names the basis.
  useDeps({ tsAuthed: () => true, futuresQuotes: async () => new Map([['/NQ', fut({ symbol: '/NQ', last: 25_100, prevClose: 25_000, tradeTime: '2026-11-23T13:10:00Z' })]]) });
  const nq = await ok('es_nq_overnight');
  assert.deepEqual([nq.lines.map((l) => l.label), nq.basis, nq.notes.includes('/ES: no quote')], [['/NQ'], 'since the 11-20 settle', true]);
});

test('cross_asset: a Sunday 18:05 /GC print is fresh for the weekly at 18:20; Friday\'s $TNX.X print says so', async () => {
  const sun = et('2026-11-22', '18:20');
  useDeps({
    tsAuthed: () => true,
    futuresQuotes: async () => new Map([
      ['/GC', fut({ symbol: '/GC', last: 3_580.3, prevClose: 3_515.3, tradeTime: '2026-11-22T23:05:00Z' })],
      ['/ZN', fut({ symbol: '/ZN', last: 112.5, prevClose: 112.15, tradeTime: '2026-11-22T23:05:00Z' })],
    ]),
    quotesDetailed: async () => ({
      quotes: [
        { Symbol: '$TNX.X', Last: 49.1, PreviousClose: 50.5, Close: 49.1, TradeTime: '2026-11-20T21:59:00Z' },
        { Symbol: 'UUP', Last: 29.62, PreviousClose: 29.63, Close: 29.62, TradeTime: '2026-11-20T21:00:00Z' },
        { Symbol: '@BTC', Last: 60_405, PreviousClose: 58_300, Close: 60_405, TradeTime: '2026-11-22T23:10:00Z' },
      ] as never,
      errors: [],
    }),
  });
  const v = await ok('cross_asset', ctx({ kind: 'weekly', sessionDate: '2026-11-23', now: sun }));
  assert.equal(lineOf(v, 'Gold /GC')!.value, '3,580.30 · +1.85%');
  assert.equal(lineOf(v, '10Y yield')!.value, '4.91% · −14 bp (cash) (no trade yet this session; last 11-20 16:59 ET)');
  assert.equal(lineOf(v, '/ZN')!.value, '+0.31% since the 11-20 settle (yields lower)');
  assert.equal(lineOf(v, 'Crude (USO)'), undefined);
  assert.equal(lineOf(v, 'Bitcoin (CME @BTC)')!.value, '60,405 · +3.61%');
  assert.equal(v.stale, false);
  assert.ok(v.notes[0].startsWith("DXY and WTI aren't on this TradeStation account"));
  assert.ok(v.notes.includes('Crude (USO): no quote'));
  // Not signed in: an error, never a number.
  useDeps({ tsAuthed: () => false });
  assert.deepEqual(await read('cross_asset'), { asOf: ctx().now.toISOString(), error: 'TradeStation not signed in' });
  // Signed in, no quote anywhere: an error too, never six "no quote" lines.
  useDeps({ tsAuthed: () => true, futuresQuotes: async () => new Map(), quotesDetailed: async () => ({ quotes: [], errors: [] }) });
  assert.deepEqual(await read('cross_asset'), {
    asOf: ctx().now.toISOString(),
    error: '10Y yield: no quote; /ZN: no quote; Dollar (UUP): no quote; Crude (USO): no quote; Gold /GC: no quote; Bitcoin (CME @BTC): no quote',
  });
});

test('positions_near_stop: a missing account is named and "No open positions" is never claimed', async () => {
  const heat = {
    asOf: '2026-11-23T13:00:00.000Z', nav: 750_000, singleName: [], workingOrdersAsOf: '2026-11-23T12:59:40.000Z',
    positions: [{ accountTag: 'TS-M', symbol: 'PGNY', assetType: 'equity', quantity: 1_000, currentPrice: 20, stop: null, stopSource: null, target: null, riskIfStopped: null, exposure: 20_000, breaches: ['no-stop'] }],
  } as unknown as HeatData;
  useDeps({ snapshot: async () => snapshot, heat: async () => heat, missingAccounts: () => ['SC-M'] });
  let v = await ok('positions_near_stop');
  assert.deepEqual(v.lines, [{ label: 'TS-M PGNY 1,000', value: 'no stop', tone: 'warn' }]);
  assert.deepEqual(v.notes, ['SC-M not reporting: its positions are missing here']);
  assert.equal(v.stale, false);
  // The brokers' resting orders never loaded (a cold start, a slow broker): heat is read only after waiting for them,
  // and a "no stop" then can't be trusted, so the reading says so and is stale.
  let order: string[] = [];
  useDeps({
    snapshot: async () => { order.push('snapshot'); return snapshot; },
    workingOrdersReady: async (ms) => { order.push(`orders ${ms}`); await new Promise((r) => setTimeout(r, 20)); order.push('orders done'); return false; },
    heat: async () => { order.push('heat'); return { ...heat, workingOrdersAsOf: null }; },
  });
  v = await ok('positions_near_stop');
  assert.deepEqual(order, ['snapshot', 'orders 8000', 'orders done', 'heat']);
  assert.deepEqual(v.lines, [{ label: 'TS-M PGNY 1,000', value: 'no stop seen (broker orders not loaded)', tone: 'warn' }]);
  assert.deepEqual(v.notes, ['broker orders not loaded yet: a position may show no stop although one rests at the broker']);
  assert.equal(v.stale, true);
  // Not loaded when heat started, though the fetch landed before heat stamped workingOrdersAsOf (computeHeat read an
  // empty list after its 3 s grace): still not trusted, never a silent "no stop".
  useDeps({ snapshot: async () => snapshot, workingOrdersReady: async () => false, heat: async () => heat });
  v = await ok('positions_near_stop');
  assert.deepEqual(v.lines, [{ label: 'TS-M PGNY 1,000', value: 'no stop seen (broker orders not loaded)', tone: 'warn' }]);
  assert.deepEqual([v.notes, v.stale], [['broker orders not loaded yet: a position may show no stop although one rests at the broker'], true]);
  // Loaded, and the stop simply isn't there (placed later): "no stop", no note.
  useDeps({ snapshot: async () => snapshot, workingOrdersReady: async () => true, heat: async () => heat });
  v = await ok('positions_near_stop');
  assert.deepEqual([v.lines.map((l) => l.value), v.notes, v.stale], [['no stop'], [], false]);
  // With no positions there is nothing to doubt.
  order = [];
  useDeps({ snapshot: async () => snapshot, workingOrdersReady: async () => false, heat: async () => ({ ...heat, positions: [], workingOrdersAsOf: null }) });
  v = await ok('positions_near_stop');
  assert.deepEqual([v.notes, v.stale], [[], false]);
  useDeps({ snapshot: async () => snapshot, heat: async () => ({ ...heat, positions: [] }), missingAccounts: () => ['SC-M'] });
  v = await ok('positions_near_stop');
  assert.deepEqual(v.lines.map((l) => l.value), ['No open positions in the reporting accounts (SC-M not reporting)']);
  assert.ok(!v.lines.some((l) => l.value === 'No open positions'));
  const e = await ok('exposure_by_theme');
  assert.equal(e.lines[0].value, 'No open positions in the reporting accounts (SC-M not reporting)');
  // The snapshot failing is an error, never an empty book.
  useDeps({});
  assert.match((await read('positions_near_stop') as { error: string }).error, /no dashboard snapshot in tests/);
});

test('credit and breadth through the registry: FRED a day behind, NYSE A−D from stretch_bars', async () => {
  insertBars('HYG', series('2026-11-20', 30, (i) => 80 - i * 0.1));
  insertBars('LQD', series('2026-11-20', 30, () => 100));
  useDeps({ fredKey: () => true, fred: async () => [3.24, 3.25, 3.3, 3.31, 3.36, 3.38, 3.42].map((value, i) => ({ date: `2026-11-1${i + 3}`, value })) });
  let v = await ok('credit');
  assert.deepEqual(lineOf(v, 'HYG / LQD'), { label: 'HYG / LQD', value: '0.7710 · −0.6% in 5 sessions · below its 20-day', tone: 'down' });
  assert.deepEqual(lineOf(v, 'HY OAS'), { label: 'HY OAS', value: '3.42% (11-19) · +17 bp in 5 obs', tone: 'down' });
  assert.ok(v.notes.includes('FRED is a day behind'));
  useDeps({});
  v = await ok('credit');
  assert.ok(v.notes.includes('HY OAS: not configured'));
  assert.equal(lineOf(v, 'HY OAS'), undefined);
  // HYG / LQD not stored: the OAS alone, the bars a note; neither: an error.
  const asOf = ctx().now.toISOString();
  useDeps({ getBars: () => [], fredKey: () => true, fred: async () => [3.24, 3.25, 3.3, 3.31, 3.36, 3.38, 3.42].map((value, i) => ({ date: `2026-11-1${i + 3}`, value })) });
  v = await ok('credit');
  assert.deepEqual([v.lines.map((l) => l.label), v.basis], [['HY OAS'], 'OAS 2026-11-19']);
  assert.ok(v.notes.includes('HYG / LQD: no stored bars'));
  useDeps({ getBars: () => [] });
  assert.deepEqual(await read('credit'), { asOf, error: 'HYG / LQD: no stored bars; HY OAS: not configured' });

  // Breadth with neither the tracked universe nor NYSE's counts: an error, not two "not stored" lines.
  useDeps({});
  assert.deepEqual(await read('breadth'), { asOf, error: 'tracked universe: no stocks with bars; NYSE advance/decline not stored' });
  const universe = () => ({ rows: [row({ symbol: 'AAA', distSma50: 2, chg1d: 1 }), row({ symbol: 'BBB', distSma50: -1, chg1d: -2 })], bars: new Map() });
  useDeps({ trackedSymbols: () => ['AAA', 'BBB'], buildRows: universe });
  v = await ok('breadth');
  assert.deepEqual([v.lines.map((l) => l.label), v.notes], [['Tracked universe (2 names)', 'Up / down'], ['tracked universe, not the S&P 500', 'NYSE advance/decline not stored']]);

  const ins = getDb().prepare('INSERT INTO stretch_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, 0, 0, 0, ?, 0)');
  ins.run('$ADV', '2026-11-20', 1_050); ins.run('$DECL', '2026-11-20', 2_700); ins.run('$ADV', '2026-11-19', 2_000);
  v = await ok('breadth');
  assert.equal(lineOf(v, 'Tracked universe (2 names)')!.value, '— > 20d · 50.0% > 50d · — > 200d');
  assert.equal(lineOf(v, 'Up / down')!.value, '1 / 1');
  assert.deepEqual(lineOf(v, 'NYSE 11-20'), { label: 'NYSE 11-20', value: 'adv 1,050 · dec 2,700 · A−D −1,650', tone: 'down' });
  assert.deepEqual(v.notes, ['tracked universe, not the S&P 500']);
  assert.equal(v.basis, 'universe at the 2026-11-20 close · NYSE 2026-11-20');
  assert.equal(v.stale, false);
  // NYSE alone: its line, and the missing universe as a note.
  useDeps({});
  v = await ok('breadth');
  assert.deepEqual([v.lines.map((l) => l.label), v.notes, v.basis], [['NYSE 11-20'], ['tracked universe: no stocks with bars'], 'NYSE 2026-11-20']);
});

test('themes: spread vs SPY by window, the 5-day leader and laggard; stale when the baskets end before the settled session', async () => {
  insertBars('NBIS', series('2026-11-20', 25, (i) => 100 + i));
  insertBars('CRWV', series('2026-11-20', 25, (i) => 200 - 3 * i));
  useDeps({
    factorBaskets: () => ({
      asOf: '2026-11-19',
      baskets: [{
        key: 'theme:1', kind: 'theme', themeId: 1, label: 'AI infra / neocloud', description: '', rebalance: '', formedOn: null,
        long: { label: 'AI infra / neocloud', count: 2, listId: 'theme:1', returns: {} as never, today: null, members: [{ symbol: 'NBIS', today: null, m1: null }, { symbol: 'CRWV', today: null, m1: null }] },
        short: { label: 'SPY', count: 1, listId: null, returns: {} as never, today: null, members: [] },
        spread: { returns: { d1: -0.031, w1: -0.06, m1: -0.082, m3: null, y1: null }, today: null },
        series: { dates: [], long: [], short: [], spread: [] },
      }] as never,
    }),
  });
  const v = await ok('themes');
  assert.deepEqual(v.lines, [{
    label: 'AI infra / neocloud', tone: 'down',
    value: `vs SPY, pts: 1D −3.1 · 5D −6.0 · 21D −8.2 · 5D leader NBIS ${R.pct((124 / 119 - 1) * 100)} · laggard CRWV ${R.pct((128 / 143 - 1) * 100)}`,
  }]);
  assert.deepEqual(v.notes, ["21D is JACK's 21-session window"]);
  assert.equal(v.stale, true, '11-19 baskets on Monday 11-23');
});

test('econ: majors marked, uncovered days noted and stale; Fed speakers; mechanics in sessions', async () => {
  const { calendarDb } = await import('../src/calendar/schema');
  const db = calendarDb();
  const ins = db.prepare(`INSERT INTO econ_events (date, time_et, country, event, actual, consensus, previous, importance, release, source_date, src_day, seq)
    VALUES (?, ?, 'United States', ?, NULL, ?, ?, ?, ?, ?, ?, ?)`);
  ins.run('2026-11-23', '09:45', 'S&P Global Manufacturing PMI', '52.0', '52.5', 2, null, '2026-11-24', '2026-11-23', 1);
  ins.run('2026-11-23', '16:00', 'FOMC Member Williams Speaks', null, null, 2, null, '2026-11-24', '2026-11-23', 2);
  ins.run('2026-11-23', '08:30', 'Initial Jobless Claims', '220K', '215K', 3, 'claims', '2026-11-24', '2026-11-23', 0);
  ins.run('2026-11-23', '10:30', 'Some minor thing', null, null, 1, null, '2026-11-24', '2026-11-23', 3);
  db.prepare(`INSERT INTO econ_days (date, events_date, fetched_at, shift_applied, shift_source, n_events, n_us) VALUES ('2026-11-24', '2026-11-23', '2026-11-23T13:00:00Z', -1, 'anchor', 4, 4)`).run();
  useDeps({});
  let v = await ok('econ_today');
  assert.deepEqual(v.lines, [
    { label: '08:30 ET', value: 'Initial Jobless Claims · cons 220K · prev 215K · major', tone: 'warn' },
    { label: '09:45 ET', value: 'S&P Global Manufacturing PMI · cons 52.0 · prev 52.5' },
    { label: '16:00 ET', value: 'FOMC Member Williams Speaks' },
  ]);
  assert.deepEqual([v.stale, v.notes], [false, []]);
  // A day not stored is no calendar at all: an error, never a "not stored yet" line (nor "no releases").
  const tue = ctx({ sessionDate: '2026-11-24', now: et('2026-11-24', '07:30') });
  const notStored = { asOf: tue.now.toISOString(), error: "Nasdaq's calendar for 2026-11-24 isn't stored yet (it's fetched from 8 AM ET)" };
  assert.deepEqual(await read('econ_today', tue), notStored);
  assert.deepEqual(await read('fed_speakers', tue), notStored);
  // A week with one stored day and nothing on it says "on the stored days" and notes the rest; one with none is an error.
  db.prepare(`INSERT INTO econ_days (date, events_date, fetched_at, shift_applied, shift_source, n_events, n_us) VALUES ('2026-12-16', '2026-12-15', '2026-12-14T13:00:00Z', -1, 'anchor', 0, 0)`).run();
  const dec14 = ctx({ kind: 'weekly', sessionDate: '2026-12-14', now: et('2026-12-13', '18:00') });
  const ew = await ok('econ_week', dec14);
  assert.deepEqual(ew.lines, [{ label: 'Releases', value: 'No notable US releases on the stored days' }]);
  assert.deepEqual([ew.notes, ew.stale], [["Nasdaq's calendar isn't stored yet for 12-14, 12-16, 12-17, 12-18 (it's fetched from 8 AM ET)"], true]);
  assert.deepEqual((await ok('fed_speakers', dec14)).lines, [{ label: 'Fed', value: 'No Fed speakers listed on the stored days' }]);
  const dec21 = ctx({ kind: 'weekly', sessionDate: '2026-12-21', now: et('2026-12-20', '18:00') });
  assert.match((await read('econ_week', dec21) as { error: string }).error, /^Nasdaq's calendar isn't stored yet for 12-21, 12-22, 12-23, 12-24 /);
  const f = await ok('fed_speakers');
  assert.deepEqual(f.lines, [{ label: '16:00 ET', value: 'FOMC Member Williams Speaks' }]);
  // The week in time order, majors marked where they fall (never listed first); one release's two spellings read as
  // one name, and a name Nasdaq lists twice at one time with no period is explained, never guessed.
  ins.run('2026-11-25', '08:30', 'Core PCE Price Index', '3.2%', '3.1%', 3, 'PCE', '2026-11-26', '2026-11-25', 0);
  ins.run('2026-11-25', '08:30', 'Core PCE Price Index', '0.3%', '0.3%', 3, 'PCE', '2026-11-26', '2026-11-25', 1);
  ins.run('2026-11-25', '08:30', 'PCE Price index', null, '3.6%', 3, 'PCE', '2026-11-26', '2026-11-25', 2);
  ins.run('2026-11-25', '08:30', 'PCE price index', '0.3%', '0.5%', 3, 'PCE', '2026-11-26', '2026-11-25', 3);
  ins.run('2026-11-24', '10:00', 'CB Consumer Confidence', '92.1', '91.7', 2, null, '2026-11-25', '2026-11-24', 0);
  ins.run('2026-11-24', '08:30', 'PPI m/m', '0.2%', '0.1%', 2, null, '2026-11-25', '2026-11-24', 1);
  const w = await ok('econ_week', ctx({ kind: 'weekly', now: et('2026-11-22', '18:00') }));
  assert.deepEqual(w.lines.map((l) => `${l.label} · ${l.value}${l.tone ? ` [${l.tone}]` : ''}`), [
    'Mon 11-23 08:30 ET · Initial Jobless Claims · cons 220K · prev 215K · major [warn]',
    'Mon 11-23 09:45 ET · S&P Global Manufacturing PMI · cons 52.0 · prev 52.5',
    'Mon 11-23 16:00 ET · FOMC Member Williams Speaks',
    'Tue 11-24 08:30 ET · PPI (MoM) · cons 0.2% · prev 0.1%',
    'Tue 11-24 10:00 ET · CB Consumer Confidence · cons 92.1 · prev 91.7',
    'Wed 11-25 08:30 ET · Core PCE Price Index · cons 3.2% · prev 3.1% · major [warn]',
    'Wed 11-25 08:30 ET · Core PCE Price Index · cons 0.3% · prev 0.3% · major [warn]',
    'Wed 11-25 08:30 ET · PCE Price Index · prev 3.6% · major [warn]',
    'Wed 11-25 08:30 ET · PCE Price Index · cons 0.3% · prev 0.5% · major [warn]',
  ]);
  assert.ok(w.notes.includes('Core PCE Price Index, PCE Price Index: Nasdaq lists each more than once at the same time without saying which is MoM, YoY or the level'), w.notes.join(' | '));
  assert.equal(w.stale, true, 'Tuesday to Friday are not stored');
  const mech = await ok('mechanics');
  assert.deepEqual(lineOf(mech, 'Thu 11-26'), { label: 'Thu 11-26', value: 'Market closed: Thanksgiving Day · in 2 sessions', tone: 'warn' });
  assert.equal(mech.stale, false);
});

test('mechanics: the stored calendar\'s US early closes join the rule-based dates; days it doesn\'t cover yet are noted', async () => {
  const { calendarDb } = await import('../src/calendar/schema');
  const db = calendarDb();
  const ins = db.prepare(`INSERT INTO econ_events (date, time_et, country, event, actual, consensus, previous, importance, release, source_date, src_day, seq)
    VALUES (?, NULL, ?, ?, NULL, NULL, NULL, 1, NULL, ?, ?, ?)`);
  ins.run('2026-11-26', 'United States', 'United States - Thanksgiving Day', '2026-11-27', '2026-11-26', 0);
  ins.run('2026-11-27', 'United States', 'United States - Thanksgiving Day - Early close at 13:00', '2026-11-28', '2026-11-27', 0);
  ins.run('2026-11-27', 'United Kingdom', 'United Kingdom - Some Day - Early close at 12:30', '2026-11-28', '2026-11-27', 1);
  const day = db.prepare(`INSERT OR REPLACE INTO econ_days (date, events_date, fetched_at, shift_applied, shift_source, n_events, n_us) VALUES (?, ?, '2026-11-23T13:00:00Z', -1, 'anchor', 1, 1)`);
  day.run('2026-11-27', '2026-11-26');
  day.run('2026-11-28', '2026-11-27');
  useDeps({});
  const v = await ok('mechanics');
  assert.deepEqual(v.lines.slice(0, 2), [
    { label: 'Thu 11-26', value: 'Market closed: Thanksgiving Day · in 2 sessions', tone: 'warn' },
    { label: 'Fri 11-27', value: 'Early close 13:00 ET: Thanksgiving Day · in 3 sessions', tone: 'warn' },
  ]);
  assert.equal(v.lines.filter((l) => /Early close/.test(l.value)).length, 1, 'US rows only');
  assert.equal(v.basis, 'rule-based calendar · early closes from the stored Nasdaq calendar');
  // 11-23 and 11-27 are stored; the window's other sessions aren't.
  assert.deepEqual(v.notes, ['Early-close dates not loaded yet for 11-24, 11-25, 11-30 and 5 more']);
  assert.equal(v.stale, false);
  // The window's first sessions stored and only its last ones not: 'after' the last one loaded.
  for (const d of ['2026-11-24', '2026-11-25', '2026-11-26', '2026-12-01', '2026-12-02']) day.run(d, R.addDays(d, -1));
  assert.deepEqual((await ok('mechanics')).notes, ['Early-close dates after 12-01 not loaded yet']);
  // A label with its own parentheses keeps one set: 'Russell reconstitution (after the close) · in N sessions'.
  const june = await ok('mechanics', ctx({ kind: 'weekly', sessionDate: '2027-06-14', now: et('2027-06-13', '18:00') }));
  const russell = june.lines.find((l) => /Russell/.test(l.value));
  assert.ok(russell, june.lines.map((l) => l.value).join(' | '));
  assert.match(russell!.value, /^Russell reconstitution[^()]*(\([^()]*\))? · in \d+ sessions?$/);
  assert.ok((v.data.events as { kind: string }[]).some((e) => e.kind === 'early_close'));
});

test('earnings: today bmo / amc / untimed, tomorrow before the open, last night\'s amc; the empty watchlist noted', async () => {
  getDb().prepare(`INSERT INTO jack_earnings (symbol, date, time) VALUES ('ZZZ', '2026-11-20', 'amc'), ('OUT', '2026-11-20', 'amc')`).run();
  const next: Record<string, { date: string; time: 'bmo' | 'amc' | null; days: number; lastSession: string }> = {
    PGNY: { date: '2026-11-23', time: 'amc', days: 0, lastSession: '2026-11-23' },
    WWW: { date: '2026-11-23', time: 'bmo', days: 0, lastSession: '2026-11-20' },
    AAA: { date: '2026-11-23', time: null, days: 0, lastSession: '2026-11-20' },
    BBB: { date: '2026-11-24', time: 'bmo', days: 1, lastSession: '2026-11-23' },
    CCC: { date: '2026-11-25', time: 'amc', days: 2, lastSession: '2026-11-25' },
  };
  const nextEarnings = (s: string) => (next[s] ? { ...next[s], fiscalQuarter: null, epsForecast: null, source: 'nasdaq' as const } : null);
  useDeps({ snapshot: async () => snapshot, heldSymbols: () => ['PGNY', 'AAA', 'BBB', 'CCC', 'ZZZ'], watchlist: () => ['WWW'], nextEarnings });
  let v = await ok('earnings');
  assert.deepEqual(v.lines.map((l) => `${l.label} · ${l.value}`), [
    'ZZZ (held) · reported 11-20 after the close',
    'WWW (watchlist) · today before the open: reacting now',
    'AAA (held) · today, time not supplied',
    'PGNY (held) · today after the close',
    'BBB (held) · Tue 11-24 before the open',
  ]);
  assert.ok(v.notes.includes('1 report time not supplied by Nasdaq'));
  useDeps({ snapshot: async () => snapshot, heldSymbols: () => ['CCC'], nextEarnings });
  v = await ok('earnings');
  assert.deepEqual(v.lines.map((l) => l.value), ['None of your holdings or watchlist report today']);
  assert.ok(v.notes.includes('watchlist empty: holdings only'));
  useDeps({
    snapshot: async () => snapshot, heldSymbols: () => ['PGNY', 'CCC'], nextEarnings,
    reportingWithin: (among, days) => among.filter((s) => next[s] && next[s].days <= days),
  });
  v = await ok('earnings_holdings');
  assert.deepEqual(v.lines.map((l) => `${l.label} · ${l.value}`), ['PGNY · Mon 11-23 after the close (today)', 'CCC · Wed 11-25 after the close (2 days)']);
  // Nothing to report: the daily counts its 5 days, the weekly says "this week" (its item is 'Holdings reporting this week').
  useDeps({ snapshot: async () => snapshot, heldSymbols: () => ['ZZZ'], nextEarnings, reportingWithin: () => [] });
  assert.deepEqual((await ok('earnings_holdings')).lines, [{ label: 'Holdings', value: 'No holdings report in the next 5 days' }]);
  assert.deepEqual((await ok('earnings_holdings', ctx({ kind: 'weekly', now: et('2026-11-22', '18:00') }))).lines,
    [{ label: 'Holdings', value: 'No holdings report this week' }]);
});

test('crash_risk: each component score beside the level it scores, never a bare "VIX 21.8"', async () => {
  // The owner's reference reading (src/crash-risk/math.ts FIXED_ANCHORS): VIX 34.70, VVIX 136.13, COR1M 38.44, SPY 8.53% under.
  const components = [{ key: 'vix', score: 21.8, pct: 0.87 }, { key: 'vvix', score: 15.7, pct: 0.63 }, { key: 'corr', score: 13.1, pct: 0.52 }, { key: 'momentum', score: 21.3, pct: 0.85 }];
  const settled = {
    date: '2026-11-20', live: false, at: null, closed: false, times: null,
    score: { total: 71.9, band: 'high', components }, pct: {},
    values: { spy: 640, sma100: 699.7, belowMa: 0.0853, rv20: 0.3, vix: 34.7, vixRoc5: 0.78, vvix: 136.13, cor1m: 38.44, cor1mChg5: 5 },
    prev: null, triggers: { spyBelowMa: true, rvAbove: true, corrAbove: false },
  };
  const snap = { asOf: '2026-11-20', settled, live: null, alternatives: { percentile: { settled: { total: 94.7, band: 'critical', components: [] }, live: null } }, problems: [] };
  useDeps({ crashRisk: async () => snap as never });
  const v = await ok('crash_risk', ctx({ now: et('2026-11-21', '10:00'), sessionDate: '2026-11-23' }));
  assert.deepEqual(lineOf(v, 'Components'), { label: 'Components', value: 'VIX 34.70 → 21.8/25 · VVIX 136.1 → 15.7/25 · COR1M 38.4 → 13.1/25 · SPY 8.5% under 100d → 21.3/25' });
  assert.deepEqual(lineOf(v, 'Index'), { label: 'Index', value: '72 · High', tone: 'warn' });
  assert.equal(v.basis, 'settled 2026-11-20 close');
  // Without the inputs, the scale stays on each score.
  useDeps({ crashRisk: async () => ({ ...snap, settled: { ...settled, values: undefined } }) as never });
  const bare = await ok('crash_risk', ctx({ now: et('2026-11-21', '10:00') }));
  assert.equal(lineOf(bare, 'Components')!.value, 'VIX 21.8/25 · VVIX 15.7/25 · COR1M 13.1/25 · momentum 21.3/25');
  // SPY over its 100-day.
  assert.equal(R.crashComponentsText([{ key: 'momentum', score: 0 }], { belowMa: -0.021 }), 'SPY 2.1% over 100d → 0.0/25');
});

test('risk_limits: the daily stop in $ and R, max trades, the giveback rule', async () => {
  const { setSetting } = await import('../src/db/settings');
  setSetting('dailyLossCap', 15_000);
  useDeps({});
  let v = await ok('risk_limits');
  assert.equal(lineOf(v, 'Daily stop')!.value, '$15,000 realized loss · R — (set one R in dollars)');
  assert.equal(lineOf(v, 'Max trades')!.value, 'not set');
  assert.equal(lineOf(v, 'Giveback')!.value, "stop after giving back 30% of the day's realized peak (closed trades), once it reaches $2,000");
  setSetting('riskUnitUsd', 2_000);
  setSetting('maxTradesPerDay', 4);
  v = await ok('risk_limits');
  assert.equal(lineOf(v, 'Daily stop')!.value, '$15,000 realized loss = 7.5R at $2,000');
  assert.equal(lineOf(v, 'Max trades')!.value, '4 a day');
});

// ── Stocks in Play ──

test('sipAuto: gap against the stored close, RVOL by where the ticker is, levels from the prior bar and pre-market bars', async () => {
  insertBars('NVDA', [bar('2026-11-19', 140), bar('2026-11-20', 142, { high: 145, low: 139 })]);
  let refreshed: string[] = [];
  useDeps({
    tsAuthed: () => true,
    trackedSymbols: () => ['NVDA'],
    buildRows: (symbols) => ({ rows: symbols.includes('NVDA') ? [row({ symbol: 'NVDA', rvol: 1.8 })] : [], bars: new Map() }),
    sessionMinutes: async (symbol) => ({
      bars: symbol === 'NVDA' ? [minute('2026-11-23', '04:00', 146, 144), minute('2026-11-23', '08:00', 147.5, 145)] : [],
      source: 'live', wire: symbol, scale: 1, note: null,
    }),
  }, {
    refreshQuotes: async (s) => { refreshed = s; return s.length; },
    getQuote: (s) => (s === 'NVDA' ? live({ symbol: 'NVDA', last: 149.1, prevClose: 141, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:12:00Z' }) : s === 'OTC' ? live({ symbol: 'OTC', last: 5, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:00:00Z' }) : null),
  });
  const out = await G.sipAuto([{ ticker: 'nvda', levels: true }, { ticker: 'OTC', levels: false }, { ticker: 'GONE', levels: false }], ctx());
  assert.deepEqual(refreshed, ['NVDA', 'OTC', 'GONE']);
  const n = out.get('NVDA')!;
  assert.deepEqual([n.last, n.gap_pct, n.rvol], [149.1, 5, 1.8]);
  assert.equal(n.note, 'gap: pre-market last 08:12 ET vs the 11-20 close · RVOL: prior session');
  assert.deepEqual([n.levels!.pdh, n.levels!.pdl, n.levels!.pdc, n.levels!.pmh, n.levels!.pml], [145, 139, 142, 147.5, 144]);
  assert.equal(out.get('OTC')!.rvol, null);
  assert.match(out.get('OTC')!.note!, /TradeStation's previous close|no prior close/);
  assert.match(out.get('OTC')!.note!, /RVOL: not in the tracked universe/);
  assert.equal(out.has('GONE'), false, 'nothing read for it: its columns stay as they were');
});

test('suggestions: priority and dedupe, Daily Five only for its session, idea-hit rules, gaps on idea_bars\' close, flow without hedges', async () => {
  const pick = (rank: number, symbol: string, setup?: Record<string, unknown>) => ({ rank, symbol, name: null, kind: setup ? 'setup' : 'mover', label: setup ? '10 EMA Tag (Monthly) · Long' : 'On the move', held: false, stats: {}, setup, earnings: null });
  const dailyFive = (forDate: string) => ({
    date: '2026-11-20', status: 'draft',
    facts: { date: '2026-11-20', forDate, market: [], spyVsSma50: null, spyVsSma200: null, skipped: [], picks: [
      pick(1, 'NVDA', { setupKey: 'ten-ema-tag-monthly', setupName: '10 EMA Tag (Monthly)', timeframe: 'monthly', direction: 'long', score: 99, planKind: 'band', plan: { entry: 67.16, stop: 60, target: 80, riskReward: 1.8 }, context: {}, hitId: 1 }),
      pick(2, 'MOVR'),
    ] },
  }) as unknown as DailyFiveRecord;
  const hit = (ticker: string, setup_key: string, score: number, stats: Record<string, unknown>, levels: unknown, levelsConfirm: unknown = null) =>
    ({ ticker, setup_key, setup_name: setup_key.includes('monthly') ? '10 EMA Tag (Monthly)' : setup_key.includes('weekly') ? '10 EMA Tag (Weekly)' : '10 EMA Tag (Daily)', score, stats_json: JSON.stringify({ stats, levels, levelsConfirm }) }) as HitRow;
  const none = { entry: null, stop: null, target: null, riskReward: null };
  const hits = [
    hit('NVDA', 'ten-ema-tag-monthly', 99, { direction: 'long' }, { entry: 67.16, stop: 60, target: 80, riskReward: 1.8 }),
    hit('AMBG', 'ten-ema-tag', 98, { direction: 'long', 'direction ambiguous': 'crossed on a gap' }, { entry: 10, stop: 9, target: 12, riskReward: 2 }),
    hit('WTCH', 'ten-ema-watch', 97, { direction: 'long' }, { entry: 10, stop: null, target: null, riskReward: null }),
    hit('PLNT', 'ten-ema-tag', 80, { direction: 'long' }, { entry: 101, stop: 97, target: 109, riskReward: 2 }),
    hit('PLNT', 'ten-ema-tag-monthly', 70, { direction: 'short' }, none),
    hit('CONF', 'ten-ema-tag-weekly', 60, { direction: 'long' }, none, { entry: 50, stop: 47, target: 56, riskReward: 2 }),
    hit('THIN', 'ten-ema-tag', 55, { direction: 'long' }, { entry: 10, stop: 9, target: 12, riskReward: 2 }),
  ];
  // GAPR: idea_bars' close 100, TradeStation's prevClose 102, last 104 → +4.0%, suggested.
  // GAPX: idea_bars' close 102, TradeStation's prevClose 100 → +1.96%, not.
  const universe = [
    row({ symbol: 'NVDA', dollarVol: 9e9 }), row({ symbol: 'PLNT', dollarVol: 90e6 }), row({ symbol: 'CONF', dollarVol: 40e6 }),
    row({ symbol: 'AMBG' }), row({ symbol: 'WTCH' }), row({ symbol: 'THIN', dollarVol: 1e6 }), row({ symbol: 'GAPR' }), row({ symbol: 'GAPX' }),
    row({ symbol: 'SPY', kind: 'etf', dollarVol: 9e10 }), row({ symbol: 'ERN', dollarVol: 70e6 }),
  ];
  const bars = new Map<string, DailyBar[]>([['GAPR', [bar('2026-11-20', 100)]], ['GAPX', [bar('2026-11-20', 102)]], ['SPY', [bar('2026-11-20', 100)]], ['ERN', [bar('2026-11-20', 50)]]]);
  const quotes: Record<string, LiveQuote> = {
    GAPR: live({ symbol: 'GAPR', last: 104, prevClose: 102, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
    GAPX: live({ symbol: 'GAPX', last: 104, prevClose: 100, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
    SPY: live({ symbol: 'SPY', last: 110, prevClose: 100, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
    ERN: live({ symbol: 'ERN', last: 55, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
  };
  const flow = (ticker: string, direction: 'bullish' | 'bearish', premium: number, hedge = false) => ({ ticker, direction, premium, hedge, handle: 'CTLNews' }) as FlowLine;
  let universeRefreshes = 0;
  const deps = (forDate: string) => useDeps({
    tsAuthed: () => true,
    trackedSymbols: () => universe.map((r) => r.symbol),
    buildRows: () => ({ rows: universe, bars }),
  }, {
    refreshQuotes: async (s) => { if (s.length > 5) universeRefreshes++; return s.length; },
    getQuote: (s) => quotes[s] ?? null,
    dailyFive: (date) => (date === '2026-11-20' ? dailyFive(forDate) : null),
    hitsBefore: (session) => (session === '2026-11-23' ? hits : []),
    bookStats: () => [{ setup_key: 'ten-ema-tag-monthly', trades: 34, wins: 10, losses: 24, win_rate: 0.29, avg_r: -0.21, total_r: -7.1, total_pnl: -900, quote_resolved: 0 }],
    earningsInto: () => [{ symbol: 'ERN', date: '2026-11-20', time: 'amc' }, { symbol: 'THIN', date: '2026-11-23', time: 'bmo' }],
    flowLines: () => [flow('FLW', 'bullish', 800_000), flow('FLW', 'bullish', 300_000), flow('FLW', 'bearish', -0 + 100_000), flow('SPY', 'bearish', 5_000_000, true)],
  });

  deps('2026-11-23');
  let s = await G.suggestRows(ctx(), ['plnt']);
  const by = new Map(s.map((x) => [x.ticker, x]));
  assert.deepEqual(s.map((x) => [x.ticker, x.source]), [
    ['NVDA', 'daily_five'], ['MOVR', 'daily_five'], ['CONF', 'idea'], ['ERN', 'earnings'], ['FLW', 'flow'], ['GAPR', 'gap'],
  ]);
  const nv = by.get('NVDA')!;
  assert.equal(nv.reason, 'Daily Five #1: 10 EMA Tag (Monthly) · Long; 10 EMA Tag (Monthly), score 99.0 · Shadow Book avg R −0.21 over 34 trades');
  assert.deepEqual([nv.direction, nv.entry_plan, nv.stop, nv.targets], ['long', 'Buy limit 67.16', 60, [80]]);
  assert.deepEqual([by.get('MOVR')!.entry_plan, by.get('MOVR')!.stop, by.get('MOVR')!.targets], [null, null, []], 'a mover has no plan');
  const conf = by.get('CONF')!;
  assert.deepEqual([conf.entry_plan, conf.stop, conf.targets], ['Buy stop 50.00', 47, [56]], 'null levels: the confirm plan');
  assert.equal(by.get('ERN')!.catalyst, 'Earnings: 11-20 after the close');
  assert.equal(by.get('ERN')!.reason, 'Earnings: 11-20 after the close · gap +10.0% pre-market; Gap +10.0% pre-market', 'the gap source adds to the earnings row');
  assert.deepEqual([by.get('FLW')!.catalyst, by.get('FLW')!.direction], ['Flow: 3 lines, net +$1.0M bullish (@CTLNews)', 'long']);
  assert.equal(by.get('GAPR')!.reason, 'Gap +4.0% pre-market');
  assert.equal(universeRefreshes, 1, 'pre-market: the universe quotes refreshed once');
  for (const t of ['AMBG', 'WTCH', 'THIN', 'GAPX', 'SPY', 'PLNT']) assert.ok(!by.has(t), `${t} not suggested`);

  // PLNT once, with its higher-scoring hit's direction; the second read within 10 minutes doesn't refresh the universe again.
  s = await G.suggestRows(ctx(), []);
  const plnt = s.find((x) => x.ticker === 'PLNT')!;
  assert.deepEqual([plnt.direction, plnt.entry_plan], ['long', 'Buy stop 101.00']);
  assert.equal(s.filter((x) => x.ticker === 'PLNT').length, 1);
  assert.equal(universeRefreshes, 1);

  // A list built for another session is not this morning's.
  deps('2026-11-24');
  s = await G.suggestRows(ctx(), []);
  assert.ok(!s.some((x) => x.source === 'daily_five'));
  assert.equal(s.find((x) => x.ticker === 'NVDA')!.source, 'idea');

  assert.deepEqual(await G.suggestRows(ctx({ kind: 'weekly', now: et('2026-11-22', '18:00') }), []), []);
});

test('suggestions: the watchlist (empty: none), at most 25 in all; a failing source is skipped', async () => {
  const names = Array.from({ length: 30 }, (_, i) => `W${String(i).padStart(2, '0')}`);
  const priced = (t: string) => live({ symbol: t, last: 102, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' });
  useDeps({ getBars: () => [bar('2026-11-20', 100)] }, { getQuote: () => null });
  assert.deepEqual(await G.suggestRows(ctx(), []), [], 'an empty watchlist suggests nothing');
  useDeps({ watchlist: () => names, getBars: () => [bar('2026-11-20', 100)] }, {
    getQuote: priced,
    hitsBefore: () => { throw new Error('idea_hits unreadable'); },
  });
  const s = await G.suggestRows(ctx(), ['W00']);
  assert.equal(s.length, 25);
  assert.equal(s[0].ticker, 'W01');
  assert.deepEqual([s[0].source, s[0].catalyst, s[0].catalyst_kind], ['watchlist', 'Watchlist: gap +2.0% pre-market', 'volume']);
});

test('suggestions: the caps count the session\'s untriaged rows from earlier reads; a full source leaves a ticker to a later source with room', async () => {
  // Twelve gap movers G00..G11, +3% .. +14% on idea_bars' 100 close; G10 is also on the watchlist, as is W1 (+2%).
  const gappers = Array.from({ length: 12 }, (_, i) => `G${String(i).padStart(2, '0')}`);
  const universe = gappers.map((symbol) => row({ symbol }));
  const bars = new Map<string, DailyBar[]>(gappers.map((t) => [t, [bar('2026-11-20', 100)]]));
  const quote = (t: string): LiveQuote | null => {
    const last = t === 'W1' ? 102 : t.startsWith('G') ? 103 + Number(t.slice(1)) : null;
    return last == null ? null : live({ symbol: t, last, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' });
  };
  useDeps({
    trackedSymbols: () => gappers, buildRows: () => ({ rows: universe, bars }),
    watchlist: () => ['G10', 'W1'], getBars: () => [bar('2026-11-20', 100)],
  }, { getQuote: quote });
  const read = async (existing: string[], pending?: Record<string, number>) =>
    (await G.suggestRows(ctx(), existing, pending)).map((x) => [x.ticker, x.source]);
  const old = (n: number) => Array.from({ length: n }, (_, i) => `OLD${i}`);

  // First read: the top 8 gaps (G10 among them, the watchlist adding to its reason), then W1.
  assert.deepEqual(await read([]), [
    ['G11', 'gap'], ['G10', 'gap'], ['G09', 'gap'], ['G08', 'gap'], ['G07', 'gap'], ['G06', 'gap'], ['G05', 'gap'], ['G04', 'gap'], ['W1', 'watchlist']]);
  // A refresh while 8 gap rows from 07:30 are still untriaged: no new gap row (they were 7 more on 11-23); G10 comes in from the watchlist.
  assert.deepEqual(await read(old(8), { gap: 8 }), [['G10', 'watchlist'], ['W1', 'watchlist']]);
  // 6 untriaged gap rows: room for 2 more.
  assert.deepEqual(await read(old(6), { gap: 6 }), [['G11', 'gap'], ['G10', 'gap'], ['W1', 'watchlist']]);
  // Accepted or dismissed rows aren't counted (the session passes only 'suggested' ones): with none untriaged, 8 again.
  assert.equal((await read(old(8), {})).filter(([, src]) => src === 'gap').length, 8);
  // The 25 in all: 18 candidates and 5 Daily Five picks untriaged leave 2, in priority order.
  assert.deepEqual(await read(old(23), { candidate: 18, daily_five: 5 }), [['G11', 'gap'], ['G10', 'gap']]);
  // The watchlist has no cap of its own, only the 25: 20 of its rows untriaged leave 5.
  assert.deepEqual(await read(old(20), { watchlist: 20 }), [['G11', 'gap'], ['G10', 'gap'], ['G09', 'gap'], ['G08', 'gap'], ['G07', 'gap']]);
  // 25 untriaged: nothing read, and the read's record says why.
  let asked = 0;
  useDeps({ watchlist: () => { asked++; return ['W1']; } }, { getQuote: quote });
  const c = ctx();
  assert.deepEqual(await G.suggestRows(c, old(25), { gap: 8, watchlist: 17 }), []);
  assert.equal(asked, 0, 'no source is read');
  assert.deepEqual(G.suggestNotes(c), ['25 suggestions still untriaged: none added until some are accepted or dismissed']);
});

test('suggestions: an Idea Engine plan price already went through is replaced by the confirm entry, or skipped (the Daily Five\'s rule)', async () => {
  const hit = (ticker: string, setup_key: string, score: number, stats: Record<string, unknown>, levels: unknown, levelsConfirm: unknown = null) =>
    ({ ticker, setup_key, setup_name: '10 EMA Tag (Monthly)', score, stats_json: JSON.stringify({ stats, levels, levelsConfirm }) }) as HitRow;
  const none = { entry: null, stop: null, target: null, riskReward: null };
  const hits = [
    // scan_date 2026-11-20: the monthly band limit sat above a 46.98 close; the confirm stop entry is still workable.
    hit('TVTX', 'ten-ema-tag-monthly', 97.7, { direction: 'long', close: 46.98, 'ADR %': 5.21 },
      { entry: 48.46, stop: 45.53, target: 53.3, riskReward: 1.7 }, { entry: 49.4, stop: 44.46, target: 61.75, riskReward: 2.5 }),
    // 11-17: a buy limit 7% above a close that had fallen through the band, and no confirm plan.
    hit('MU', 'ten-ema-tag-monthly', 96, { direction: 'long', close: 712.42, 'ADR %': 4 }, { entry: 764.39, stop: 712.25, target: 850, riskReward: 1.6 }),
    // No plan stored at all: still suggested, without one.
    hit('NOPL', 'ten-ema-tag-monthly', 95, { direction: 'long', close: 20 }, none),
    // A short whose sell limit is still above the close: kept as it is.
    hit('SHRT', 'ten-ema-tag-weekly', 94, { direction: 'short', close: 50, 'ADR %': 3 }, { entry: 51, stop: 54, target: 44, riskReward: 2.3 }),
  ];
  const universe = ['TVTX', 'MU', 'NOPL', 'SHRT'].map((symbol) => row({ symbol, dollarVol: 90e6 }));
  // The stored close before the session is the one the plan is worked from (TVTX's here, the scan's for the rest).
  const bars = new Map<string, DailyBar[]>([['TVTX', [bar('2026-11-20', 46.98)]]]);
  useDeps({ trackedSymbols: () => universe.map((r) => r.symbol), buildRows: () => ({ rows: universe, bars }) }, { hitsBefore: () => hits });
  const s = await G.suggestRows(ctx(), []);
  const by = new Map(s.map((x) => [x.ticker, x]));
  assert.deepEqual([...by.keys()], ['TVTX', 'NOPL', 'SHRT']);
  assert.deepEqual([by.get('TVTX')!.entry_plan, by.get('TVTX')!.stop, by.get('TVTX')!.targets], ['Buy stop 49.40', 44.46, [61.75]]);
  assert.deepEqual([by.get('NOPL')!.entry_plan, by.get('NOPL')!.stop, by.get('NOPL')!.targets], [null, null, []]);
  assert.deepEqual([by.get('SHRT')!.entry_plan, by.get('SHRT')!.stop, by.get('SHRT')!.targets], ['Sell limit 51.00', 54, [44]]);
});

test('suggestions: a slow universe quote refresh is waited for only so long, and a source past the budget costs only the sources after it', async () => {
  const dailyFive = {
    date: '2026-11-20', status: 'draft',
    facts: { date: '2026-11-20', forDate: '2026-11-23', market: [], spyVsSma50: null, spyVsSma200: null, skipped: [], picks: [
      { rank: 1, symbol: 'NVDA', name: null, kind: 'setup', label: '10 EMA Tag (Daily) · Long', held: false, stats: {}, earnings: null,
        setup: { setupKey: 'ten-ema-tag', setupName: '10 EMA Tag (Daily)', timeframe: 'daily', direction: 'long', score: 90, planKind: 'stop-entry', plan: { entry: 190.5, stop: 182.25, target: 205, riskReward: 1.8 }, context: {}, hitId: 1 } },
    ] },
  } as unknown as DailyFiveRecord;
  const universe = [row({ symbol: 'GAPR' }), row({ symbol: 'ERN', dollarVol: 70e6 })];
  const bars = new Map<string, DailyBar[]>([['GAPR', [bar('2026-11-20', 100)]], ['ERN', [bar('2026-11-20', 50)]]]);
  const quotes: Record<string, LiveQuote> = {
    GAPR: live({ symbol: 'GAPR', last: 104, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
    ERN: live({ symbol: 'ERN', last: 55, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z' }),
  };
  let refreshes = 0;
  useDeps({
    tsAuthed: () => true, watchlist: () => ['WWW'], trackedSymbols: () => universe.map((r) => r.symbol), buildRows: () => ({ rows: universe, bars }),
  }, {
    universeReserveMs: 260, budgetMs: 300,
    // Every quote request hangs: the universe refresh (pre-market) and the watchlist's.
    refreshQuotes: () => { refreshes++; return new Promise<number>(() => {}); },
    getQuote: (sym) => quotes[sym] ?? null,
    dailyFive: () => dailyFive,
    earningsInto: () => [{ symbol: 'ERN', date: '2026-11-20', time: 'amc' }],
  });
  const t0 = Date.now();
  const read = ctx();
  const s = await G.suggestRows(read, []);
  const ms = Date.now() - t0;
  assert.deepEqual(s.map((x) => [x.ticker, x.source]), [['NVDA', 'daily_five'], ['ERN', 'earnings'], ['GAPR', 'gap']]);
  assert.equal(s.find((x) => x.ticker === 'GAPR')!.reason, 'Gap +4.0% pre-market');
  assert.equal(refreshes, 2, 'the universe refresh, then the watchlist\'s');
  assert.ok(ms >= 280 && ms < 2_000, `returned at the budget, not at the read's cap (${ms} ms)`);
  // The read's record says what was cut short.
  const notes = G.suggestNotes(read);
  assert.equal(notes.length, 2, notes.join(' | '));
  assert.match(notes[0], /^universe quotes still loading after 0(\.\d)? s: the gap and earnings suggestions read 0 of 2 names \(the rest finish in the background\)$/);
  assert.equal(notes[1], 'suggestions out of time after 0.3 s: watchlist not read');
  assert.deepEqual(G.suggestNotes(ctx()), [], 'notes are per read');
  assert.equal(G.DEFAULT_SUGGEST_DEPS.universeReserveMs, 3_000);
  assert.equal(G.DEFAULT_SUGGEST_DEPS.budgetMs, 20_000);
});

test('suggestions: the universe refresh starts with the read, reporting names and big dollar volume first, and is waited for until the budget less the reserve', async () => {
  const rows = [
    row({ symbol: 'AAA', dollarVol: 30e6 }), row({ symbol: 'ERN', dollarVol: 25e6 }), row({ symbol: 'MMM', dollarVol: 100e6 }),
    row({ symbol: 'SPY', kind: 'etf', dollarVol: 9e10 }), row({ symbol: 'TINY', dollarVol: 1e6 }), row({ symbol: 'ZZZ', dollarVol: 900e6 }),
  ];
  // Pure: reporting names first, then by dollar volume; benchmarks, ETFs and names under $20M a day left out.
  assert.deepEqual(G.universeQuoteOrder(rows, new Set(['ERN'])), ['ERN', 'ZZZ', 'MMM', 'AAA']);
  assert.deepEqual(G.universeQuoteOrder(rows, new Set(['TINY'])), ['ZZZ', 'MMM', 'AAA', 'ERN'], 'a reporting name under $20M a day is no use either');

  const bars = new Map<string, DailyBar[]>(rows.map((r) => [r.symbol, [bar('2026-11-20', 100)]]));
  const quotes: Record<string, LiveQuote> = {};
  const log: string[] = [];
  let asked: string[][] = [];
  /** Answers after `ms`; ZZZ, last in the alphabet, gaps +9%, the rest +3.5%. */
  const deps = (ms: number, budgetMs: number, universeReserveMs: number) => useDeps({
    tsAuthed: () => true, trackedSymbols: () => rows.map((r) => r.symbol), buildRows: () => ({ rows, bars }),
  }, {
    budgetMs, universeReserveMs,
    earningsInto: () => [{ symbol: 'ERN', date: '2026-11-23', time: 'bmo' }],
    refreshQuotes: async (sym) => {
      log.push('refresh');
      asked.push(sym);
      await new Promise((r) => setTimeout(r, ms));
      for (const t of sym) quotes[t] = live({ symbol: t, last: t === 'ZZZ' ? 109 : 103.5, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:10:00Z', fetchedAt: Date.now() });
      log.push('refreshed');
      return sym.length;
    },
    getQuote: (sym) => quotes[sym] ?? null,
  });

  // A refresh taking 250 ms of a 600 ms budget with 100 ms kept back: waited for, ZZZ suggested first.
  deps(250, 600, 100);
  const read = ctx();
  const t0 = Date.now();
  let s = await G.suggestRows(read, []);
  assert.ok(Date.now() - t0 < 450, 'returned once the refresh was in, not at the wait\'s end');
  assert.deepEqual(asked, [['ERN', 'ZZZ', 'MMM', 'AAA']]);
  assert.deepEqual(s.filter((x) => x.source === 'gap').map((x) => [x.ticker, x.reason]),
    [['ZZZ', 'Gap +9.0% pre-market'], ['AAA', 'Gap +3.5% pre-market'], ['MMM', 'Gap +3.5% pre-market']]);
  assert.equal(s.find((x) => x.ticker === 'ERN')!.reason, 'Earnings: 11-23 before the open · gap +3.5% pre-market; Gap +3.5% pre-market');
  assert.deepEqual(G.suggestNotes(read), [], 'a refresh that finished leaves no note');

  // A second read within 10 minutes joins it: no second refresh.
  asked = [];
  s = await G.suggestRows(ctx(), []);
  assert.deepEqual(asked, []);
  assert.ok(s.some((x) => x.ticker === 'ZZZ'));

  // Two reads at once share one refresh; one past the budget less the reserve reads what has landed, and says so.
  for (const k of Object.keys(quotes)) delete quotes[k];
  log.length = 0;
  deps(400, 300, 100);
  const [a, b] = [ctx(), ctx()];
  const [sa] = await Promise.all([G.suggestRows(a, []), G.suggestRows(b, [])]);
  assert.equal(asked.length, 1, 'one refresh for both reads');
  assert.ok(!sa.some((x) => x.source === 'gap'), 'no quotes had landed by the wait\'s end');
  assert.match(G.suggestNotes(a)[0], /^universe quotes still loading after 0\.[23] s: the gap and earnings suggestions read 0 of 4 names/);
  assert.match(G.suggestNotes(b)[0], /^universe quotes still loading/);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(log.includes('refreshed'), 'the refresh finished in the background');
});

test('suggestions and sipAuto in one read: the row\'s gap is the reason\'s, from the same quote, and fresh quotes aren\'t fetched again', async () => {
  insertBars('GAPR', [bar('2026-11-20', 100)]);
  insertBars('OLDQ', [bar('2026-11-20', 10)]);
  insertBars('ACTV', [bar('2026-11-20', 50)]);
  // ACTV trades under $20M a day: no gap suggestion can name it, so the universe refresh doesn't ask for it.
  const universe = [row({ symbol: 'GAPR' }), row({ symbol: 'ACTV', dollarVol: 5e6 })];
  const bars = new Map<string, DailyBar[]>([['GAPR', [bar('2026-11-20', 100)]], ['ACTV', [bar('2026-11-20', 50)]]]);
  const quotes: Record<string, LiveQuote> = {
    GAPR: live({ symbol: 'GAPR', last: 104.23, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:12:00Z', fetchedAt: Date.now() }),
    OLDQ: live({ symbol: 'OLDQ', last: 10.5, tradeDate: '2026-11-23', tradeTime: '2026-11-23T13:00:00Z', fetchedAt: 0 }),
    // An active row's ticker, gapping on a quote from an hour ago: not cited by a suggestion, so fetched fresh.
    ACTV: live({ symbol: 'ACTV', last: 53, tradeDate: '2026-11-23', tradeTime: '2026-11-23T12:10:00Z', fetchedAt: 0 }),
  };
  let fetched: string[][] = [];
  useDeps({ tsAuthed: () => true, trackedSymbols: () => ['GAPR', 'OLDQ', 'ACTV'], buildRows: (symbols) => ({ rows: universe.filter((r) => symbols.includes(r.symbol)), bars }) }, {
    refreshQuotes: async (sym) => {
      fetched.push(sym);
      if (sym.includes('ACTV') && sym.length < 3) quotes.ACTV = { ...quotes.ACTV, last: 52, tradeTime: '2026-11-23T13:12:00Z', fetchedAt: Date.now() };
      return sym.length;
    },
    getQuote: (sym) => quotes[sym] ?? null,
  });
  const read = ctx({ now: et('2026-11-23', '08:12') });
  const s = await G.suggestRows(read, ['ACTV']);
  assert.deepEqual(s.map((x) => [x.ticker, x.reason]), [['GAPR', 'Gap +4.2% pre-market']]);
  // A later fetch moves the quote before the row's columns are read.
  quotes.GAPR = { ...quotes.GAPR, last: 102.9, tradeTime: '2026-11-23T13:13:00Z', fetchedAt: Date.now() };
  fetched = [];
  const auto = await G.sipAuto([{ ticker: 'ACTV', levels: false }, { ticker: 'GAPR', levels: false }, { ticker: 'OLDQ', levels: false }], read);
  assert.deepEqual([auto.get('GAPR')!.gap_pct, auto.get('GAPR')!.last], [4.23, 104.23], 'the quote the reason was read from');
  assert.deepEqual(fetched, [['ACTV', 'OLDQ']], 'the stale quotes are fetched again, the cited one is not');
  assert.equal(auto.get('ACTV')!.gap_pct, 4, 'the active row from its fresh quote');
  // Another read (an activation read) has no pins: the newest quote, still not refetched while it is fresh.
  fetched = [];
  const later = await G.sipAuto([{ ticker: 'GAPR', levels: false }], ctx({ now: et('2026-11-23', '08:14') }));
  assert.equal(later.get('GAPR')!.gap_pct, 2.9);
  assert.deepEqual(fetched, []);
});

test('seedDefaultThemes: three, then none; an existing name (any case) is skipped', async () => {
  const { seedDefaultThemes } = await import('../src/checklist/themes');
  const { listThemes } = await import('../src/jack/factors');
  assert.deepEqual(seedDefaultThemes(), ['AI infra / neocloud', 'Power semis', 'Critical minerals']);
  assert.deepEqual(seedDefaultThemes(), []);
  assert.deepEqual(listThemes().find((t) => t.name === 'Power semis')!.symbols, ['ON', 'STM', 'WOLF']);
  getDb().prepare('DELETE FROM jack_themes').run();
  getDb().prepare(`INSERT INTO jack_themes (name, symbols) VALUES ('power SEMIS', 'ON')`).run();
  assert.deepEqual(seedDefaultThemes(), ['AI infra / neocloud', 'Critical minerals']);
});
