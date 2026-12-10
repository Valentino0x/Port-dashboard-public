import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; every src/ module is loaded in
// `before` with await import() (a hoisted static import once ran a test
// against the live DB). No network: TradeStation is a fake fetcher over a
// made-up world, the clock is fake, and the router is called in-process.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-research-fetch-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let J: typeof import('../src/research/fetch');
let T: typeof import('../src/research/fetch/tiers');
let TD: typeof import('../src/research/fetch/tiers-data');
let W: typeof import('../src/research/fetch/windows');
let TS: typeof import('../src/research/fetch/tradestation');
let S: typeof import('../src/research/store/store');
let DB: typeof import('../src/research/store/db');
let R: typeof import('../src/research/store/resample');
let EW: typeof import('../src/util/et-wall');
let ROUTER: typeof import('../src/server/research');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  J = await import('../src/research/fetch');
  T = await import('../src/research/fetch/tiers');
  TD = await import('../src/research/fetch/tiers-data');
  W = await import('../src/research/fetch/windows');
  TS = await import('../src/research/fetch/tradestation');
  S = await import('../src/research/store/store');
  DB = await import('../src/research/store/db');
  R = await import('../src/research/store/resample');
  EW = await import('../src/util/et-wall');
  ROUTER = await import('../src/server/research');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
  assert.ok(path.resolve(DB.getResearchDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live research store');
});

type RawBar = import('../src/research/fetch/tradestation').RawBar;
type Planned = import('../src/research/fetch/tiers').PlannedSymbol;
type Daily = import('../src/research/store/pack').DailyLike;

const M15 = 15 * 60_000;
const et = (ymd: string, hhmm: string) => EW.etWallToUtcMs(ymd, hhmm);
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ── A fake clock: sleeps register timers, fired in order on setImmediate ──

const clock = { t: 0 };
let timers: { at: number; resolve: () => void }[] = [];
let draining = false;
function schedule(): void {
  if (draining) return;
  draining = true;
  setImmediate(() => {
    draining = false;
    if (!timers.length) return;
    timers.sort((a, b) => a.at - b.at);
    const next = timers.shift()!;
    clock.t = Math.max(clock.t, next.at);
    next.resolve();
    if (timers.length) schedule();
  });
}
const fakeSleep = (ms: number) => new Promise<void>((resolve) => {
  timers.push({ at: clock.t + ms, resolve });
  schedule();
});

/** Tuesday 2026-11-24, 18:00 ET: outside every pause window, after the stock and futures settles. */
const NOW = Date.parse('2026-11-24T23:00:00Z');

// ── A fake TradeStation ──

interface Call { wire: string; params: Record<string, string>; at: number }
const world = {
  daily: new Map<string, Daily[]>(),
  m15: new Map<string, RawBar[]>(),
  native: new Map<string, RawBar[]>(),
  m1: new Map<string, RawBar[]>(),
  refuse: new Set<string>(),
  pageCap: new Map<string, number>(),
  /** Extended-hours bars a stock's request without a sessiontemplate also gets. */
  ext: new Map<string, RawBar[]>(),
  /** Read lastdate exclusively (bars ending strictly before it), the other reading of TradeStation's docs. */
  exclusive: false,
  /** Move every lastdate asked for by this much (a TradeStation that cuts pages short of what was asked). */
  lastdateShiftMs: 0,
};
let calls: Call[] = [];
let hook: ((c: Call, n: number) => Promise<void> | void) | null = null;
let inFlight = 0;
let maxInFlight = 0;

const raw = (endMs: number, o: number, h: number, l: number, c: number, v: number): RawBar =>
  ({ TimeStamp: iso(endMs), Open: String(o), High: String(h), Low: String(l), Close: String(c), TotalVolume: String(v), BarStatus: 'Closed' });
const err429 = () => Object.assign(new Error('429'), { response: { status: 429, headers: {} } });

const fake: import('../src/research/fetch/tradestation').BarFetcher = async (wire, params) => {
  const c: Call = { wire, params: { ...params }, at: clock.t };
  calls.push(c);
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  try {
    if (hook) await hook(c, calls.length);
    await new Promise((r) => setImmediate(r));
    if (world.refuse.has(wire)) throw Object.assign(new Error('refused'), { response: { status: 404, data: { Error: 'INVALID SYMBOL' }, headers: {} } });
    const n = Number(params.barsback ?? 57_600);
    if (params.unit === 'Daily') {
      return (world.daily.get(wire) ?? []).slice(-n).map((b) => raw(Date.parse(`${b.date}T21:00:00Z`), b.open, b.high, b.low, b.close, b.volume));
    }
    const iv = Number(params.interval);
    let series = iv === 15 ? world.m15.get(wire) : iv === 1 ? world.m1.get(wire) : world.native.get(`${wire}|${iv}`);
    if (iv === 15 && !params.sessiontemplate && world.ext.has(wire)) {
      series = [...(series ?? []), ...world.ext.get(wire)!].sort((a, b) => Date.parse(a.TimeStamp) - Date.parse(b.TimeStamp));
    }
    const last = params.lastdate ? Date.parse(params.lastdate) + world.lastdateShiftMs : clock.t;
    const first = params.firstdate ? Date.parse(params.firstdate) : -Infinity;
    const hit = (series ?? []).filter((b) => {
      const e = Date.parse(b.TimeStamp);
      return (world.exclusive ? e < last : e <= last) && e >= first && e <= clock.t;
    });
    return hit.slice(-Math.min(n, world.pageCap.get(wire) ?? Infinity));
  } finally {
    inFlight--;
  }
};

function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = Date.parse(`${from}T12:00:00Z`); d <= Date.parse(`${to}T12:00:00Z`); d += 86_400_000) {
    const day = new Date(d).getUTCDay();
    if (day !== 0 && day !== 6) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
}
const dailyOf = (dates: string[], base = 100): Daily[] => dates.map((date, i) => ({ date, open: base + i, high: base + 1 + i, low: base - 1 + i, close: base + 0.5 + i, volume: 1000 * (i + 1) }));

/** A stock's regular-session 15-minute bars over `sessions`, END-stamped like TradeStation's. */
function stock15(sessions: string[], base = 50): RawBar[] {
  const out: RawBar[] = [];
  let i = 0;
  for (const s of sessions) {
    for (let k = 0; k < 26; k++, i++) {
      const start = et(s, '09:30') + k * M15;
      const o = base + Math.sin(i / 7) * 3 + i * 0.001;
      const c = o + Math.cos(i / 4) * 0.4;
      out.push(raw(start + M15, o, Math.max(o, c) + 0.1, Math.min(o, c) - 0.1, c, 500 + (i % 50)));
    }
  }
  return out;
}

/** A future's Globex 15-minute bars for each session (opened 18:00 ET the calendar day before), END-stamped. */
function future15(sessions: string[], base = 20_000): RawBar[] {
  const out: RawBar[] = [];
  let i = 0;
  for (const s of sessions) {
    const openDate = new Date(Date.parse(`${s}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const open = et(openDate, '18:00');
    for (let k = 0; k < 92; k++, i++) {
      const start = open + k * M15;
      const o = base + Math.sin(i / 9) * 40;
      const c = o + Math.cos(i / 5) * 6;
      out.push(raw(start + M15, o, Math.max(o, c) + 2, Math.min(o, c) - 2, c, 100 + (i % 30)));
    }
  }
  return out;
}

/** The same bars with every price moved: × k (a split) or + d (a back-adjusted roll). */
const reprice = (bars: RawBar[], f: (x: number) => number): RawBar[] =>
  bars.map((b) => ({ ...b, Open: String(f(Number(b.Open))), High: String(f(Number(b.High))), Low: String(f(Number(b.Low))), Close: String(f(Number(b.Close))) }));

/** TradeStation-style native bars of `iv` minutes, built from END-stamped 15-minute bars by the session anchoring. */
function nativeFrom(m15: RawBar[], iv: number, kind: 'stock' | 'future'): RawBar[] {
  const bars = TS.parseIntraday(m15, 15, Infinity);
  return R.resampleIntraday(bars, iv, kind).map((b) => raw(b.end, b.o, b.h, b.l, b.c, b.v));
}

const shared: number[] = [];
function useDeps(over: Partial<import('../src/research/fetch').ResearchDeps> = {}): void {
  J.setResearchDeps({
    fetcher: fake, now: () => clock.t, sleep: fakeSleep, gapMs: 300, backoff: [5, 5, 5], pollMs: 10_000, busy: () => null,
    sharePause: (ms) => { shared.push(ms); }, jobBackoffMs: 300_000, fixtureDir: path.join(dir, 'fixtures'), ...over,
  });
}

const planned = (symbol: string, kind: Planned['kind'], tier: Planned['tier'], wire = symbol, note: string | null = null): Planned =>
  ({ symbol, wire, kind, tier, reasons: ['test'], note });

function resetStore(): void {
  const db = DB.getResearchDb();
  for (const t of ['rb_symbols', 'rb_daily', 'rb_m15', 'rb_meta', 'rb_fetch_log', 'rb_heal_log']) db.prepare(`DELETE FROM ${t}`).run();
}

function setProbe(found = true, value: string | null = null): void {
  DB.setMeta('probe', { v: 1, sessionTemplate: { found, value, noParam: null, explicit: { value: 'Default', count: 0, from: null, to: null, regularOnly: null } }, m15: {}, native: {}, m1: null, depth: {}, lastdate: { reading: 'unknown', observations: [] }, errors: [], startedAt: iso(NOW), requests: 0, throttled: 0, fixtures: null });
}

beforeEach(() => {
  clock.t = NOW;
  timers = [];
  calls = [];
  hook = null;
  maxInFlight = 0;
  shared.length = 0;
  for (const m of [world.daily, world.m15, world.native, world.m1, world.pageCap, world.ext]) m.clear();
  world.refuse.clear();
  world.exclusive = false;
  world.lastdateShiftMs = 0;
  resetStore();
  useDeps();
});

// ── The router, called in-process ──

interface Reply { status: number; body: any }
function call(method: 'GET' | 'POST', url: string, body?: unknown, query: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let status = 200;
    const req = { method, url, originalUrl: url, body, headers: {}, query } as never;
    const res = {
      statusCode: 200,
      status(c: number) { status = c; this.statusCode = c; return this; },
      json(b: unknown) { resolve({ status, body: b }); return this; },
      setHeader() { return this; },
      getHeader() { return undefined; },
    } as never;
    (ROUTER.researchRouter as unknown as (q: unknown, s: unknown, n: (e?: unknown) => void) => void)(req, res, (e?: unknown) =>
      reject(e ?? new Error(`no route for ${method} ${url}`)));
  });
}

const dailyCalls = () => calls.filter((c) => c.params.unit === 'Daily');
const m15Calls = () => calls.filter((c) => c.params.unit === 'Minute' && c.params.interval === '15');
const truthOf = (bars: RawBar[]) => TS.parseIntraday(bars, 15, Infinity);

// ── Pause windows (pure) ──

test('windows: the table — 07:20-07:40 and 09:15-16:15 on trading days, 16:25-17:35 and 19:45-21:45 every day', () => {
  assert.deepEqual(W.PAUSE_WINDOWS.map((w) => [w.from, w.to, w.tradingDaysOnly]), [
    [7 * 60 + 20, 7 * 60 + 40, true], [9 * 60 + 15, 16 * 60 + 15, true], [16 * 60 + 25, 17 * 60 + 35, false], [19 * 60 + 45, 21 * 60 + 45, false],
  ]);
  const at = (ymd: string, hhmm: string) => W.pauseAt(new Date(et(ymd, hhmm)));
  const until = (ymd: string, hhmm: string) => EW.etWallOf(at(ymd, hhmm)!.until.getTime());
  assert.equal(at('2026-11-24', '07:19'), null);
  assert.equal(until('2026-11-24', '07:20'), '2026-11-24T07:40');
  assert.equal(at('2026-11-24', '07:40'), null);
  assert.equal(at('2026-11-28', '07:30'), null, 'no checklist read on a Saturday');
  assert.equal(at('2026-11-24', '09:14'), null);
  assert.equal(until('2026-11-24', '09:15'), '2026-11-24T16:15', 'the morning run ends at 09:15');
  assert.equal(until('2026-11-24', '16:14'), '2026-11-24T16:15');
  assert.equal(at('2026-11-24', '16:15'), null);
  assert.equal(at('2026-11-24', '16:24'), null);
  assert.equal(until('2026-11-24', '16:25'), '2026-11-24T17:35');
  assert.equal(until('2026-11-28', '17:00'), '2026-11-28T17:35', 'the post-close window holds every day');
  assert.equal(at('2026-11-24', '17:35'), null);
  assert.equal(at('2026-11-28', '10:00'), null, 'a Saturday morning is free');
  assert.equal(at('2026-11-26', '10:00'), null, 'Thanksgiving is not a trading day');
  assert.equal(until('2026-11-28', '19:45'), '2026-11-28T21:45', 'the evening window holds every day');
  assert.equal(at('2026-11-24', '21:45'), null);
  assert.equal(until('2026-07-15', '10:00'), '2026-07-15T16:15', 'in summer time too');
});

// ── Tiers ──

test('tiers: themes, traded names and benchmarks are T1, liquid names T2, leveraged ETFs nowhere, grains daily only', () => {
  const info = new Map<string, import('../src/research/fetch/tiers').SymbolInfo>([
    ['NVDA', { kind: 'stock', name: 'NVIDIA Corporation' }],
    ['UCTT', { kind: 'stock', name: 'Ultra Clean Holdings, Inc.' }],
    ['SOXL', { kind: 'etf', name: 'Direxion Daily Semiconductor Bull 3X ETF' }],
    ['XYZL', { kind: 'etf', name: 'Some Daily 2X Long XYZ ETF' }],
    ['SMH', { kind: 'etf', name: 'VanEck Semiconductor ETF' }],
    ['EWZ', { kind: 'etf', name: 'iShares MSCI Brazil ETF' }],
    ['ZZZ', { kind: 'stock', name: 'Sleepy Co' }],
    ['LIQ', { kind: 'stock', name: 'Liquid Inc' }],
  ]);
  const plan = T.planTiers({
    universe: ['NVDA', 'UCTT', 'SOXL', 'XYZL', 'SMH', 'EWZ', 'ZZZ', 'LIQ'],
    info,
    factorMembers: ['NVDA', 'SMH'],
    themeMembers: ['CRWV'],
    traded: ['MU', 'SPXW', 'BRKB', 'TQQQ', '/LOX26_P95'],
    dollarVolume: new Map([['LIQ', 25e6], ['ZZZ', 5e6], ['EWZ', 300e6], ['UCTT', 40e6]]),
  }, TD.defaultTierConfig());
  const by = new Map(plan.symbols.map((s) => [s.symbol, s]));
  assert.equal(by.get('NVDA')!.tier, 't1');
  assert.equal(by.get('SMH')!.tier, 't1');
  assert.equal(by.get('CRWV')!.tier, 't1', 'a theme member outside the universe');
  assert.equal(by.get('MU')!.tier, 't1', 'traded');
  assert.equal(by.get('BRK.B')!.tier, 't1', 'the BRKB option root is BRK.B');
  assert.ok(!by.has('SPXW') && !by.has('BRKB'), 'index option roots are not stocks');
  assert.ok(![...by.keys()].some((k) => k.startsWith('/LOX')), 'futures options are not stocks');
  for (const s of ['SPY', 'QQQ', 'IWM', 'XLK', 'XLC']) assert.equal(by.get(s)!.tier, 't1', s);
  assert.equal(by.get('DIA')!.tier, null, 'DIA is daily only');
  assert.equal(by.get('LIQ')!.tier, 't2');
  assert.ok(by.get('LIQ')!.reasons.includes('dollar-volume'));
  assert.equal(by.get('EWZ')!.tier, 't2', 'a liquid plain ETF');
  assert.equal(by.get('UCTT')!.tier, 't2', '"Ultra" in a stock\'s name is not a leveraged fund');
  assert.equal(by.get('ZZZ')!.tier, null, 'illiquid: daily only');
  for (const s of ['SOXL', 'XYZL', 'TQQQ']) {
    assert.ok(!by.has(s), `${s} is left out`);
    assert.ok(plan.excluded.some((e) => e.symbol === s), `${s} is listed as excluded`);
  }
  const futures = plan.symbols.filter((s) => s.kind === 'future');
  assert.equal(futures.length, 13);
  assert.deepEqual(futures.filter((f) => f.tier === null).map((f) => f.symbol).sort(), ['/ZC', '/ZS', '/ZW'], 'grains are daily only');
  assert.match(by.get('/ZC')!.note ?? '', /grains trade 20:00-08:45 and 09:30-14:20 ET/);
  assert.equal(futures.filter((f) => f.tier === 't1').length, 10);
  assert.equal(by.get('/ZW')!.wire, '@W');
  assert.equal(by.get('/6J')!.wire, '@JY');
  assert.equal(by.get('/NQ')!.wire, '@NQ');
  assert.ok(!by.has('/MNQ') && !by.has('/SIL'), 'micros read their full-size root');
  assert.equal(by.get('$SPX.X')!.kind, 'index');
  assert.equal(by.get('$SPX.X')!.tier, null);
  assert.equal(T.m15Excluded('/ZCZ26', 'future') !== null, true, 'a grain contract too');
  assert.equal(T.m15Excluded('/ES', 'future'), null);
});

test('tiers: the inputs are read from the main database and config/factors.json', () => {
  const db = getDb();
  db.prepare('INSERT INTO idea_universe (ticker) VALUES (?), (?), (?)').run('AAA', 'BBB', 'SOXS');
  db.prepare("INSERT INTO jack_symbols (symbol, name, kind, updated_at) VALUES ('SOXS', 'Direxion Daily Semiconductor Bear 3X ETF', 'etf', 'x'), ('AAA', 'Aaa Inc', 'stock', 'x')").run();
  db.prepare("INSERT INTO jack_themes (name, symbols) VALUES ('T', 'CCC DDD')").run();
  db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier, time, et_date)
    VALUES ('f1', 'ts', '1', 'TS-R', 'EEE 261218C100', 'option', 'open', 'buy', 1, 1, 100, '2026-03-02T15:00:00Z', '2026-03-02'),
           ('f2', 'ts', '1', 'TS-R', '/NQZ26', 'future', 'open', 'buy', 1, 1, 20, '2026-03-02T15:00:00Z', '2026-03-02'),
           ('f3', 'ts', '1', 'TS-R', 'OLD', 'equity', 'open', 'buy', 1, 1, 1, '2024-03-02T15:00:00Z', '2024-03-02')`).run();
  const spyDates = weekdays('2026-10-01', '2026-11-20');
  const ins = db.prepare('INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const d of spyDates) {
    ins.run('SPY', d, 600, 601, 599, 600, 50_000_000);
    ins.run('BBB', d, 50, 51, 49, 50, 1_000_000); // $50M a day
    ins.run('AAA', d, 5, 5, 5, 5, 1_000);
  }
  const factors = path.join(dir, 'factors.json');
  fs.writeFileSync(factors, JSON.stringify([{ name: 'F', category: 'c', tickers: ['FFF'] }]));
  const inputs = TD.loadTierInputs({ factorsPath: factors });
  assert.deepEqual(inputs.universe.sort(), ['AAA', 'BBB', 'SOXS']);
  assert.deepEqual(inputs.themeMembers, ['CCC', 'DDD']);
  assert.deepEqual(inputs.factorMembers, ['FFF']);
  assert.ok(inputs.traded.includes('EEE'), 'an option underlying');
  assert.ok(!inputs.traded.includes('OLD'), 'before 2025');
  assert.ok(!inputs.traded.some((s) => s.includes('NQ')), 'futures come from the roots list');
  assert.equal(inputs.dollarVolume.get('BBB'), 50_000_000);
  const plan = TD.currentTierPlan({ factorsPath: factors });
  const by = new Map(plan.symbols.map((s) => [s.symbol, s]));
  assert.equal(by.get('BBB')!.tier, 't2');
  assert.equal(by.get('AAA')!.tier, null);
  assert.equal(by.get('FFF')!.tier, 't1');
  assert.equal(by.get('EEE')!.tier, 't1');
  assert.ok(!by.has('SOXS'));
});

// ── Daily fetch: pacing, guards, statuses ──

test('fetch: daily pacing is concurrency 2 with request starts at least 300 ms apart; SPY (the gap calendar) first', async () => {
  const syms = ['AA', 'BB', 'CC', 'SPY', 'DD', 'EE', 'FF', 'GG'];
  for (const s of syms) world.daily.set(s, dailyOf(weekdays('2026-01-02', '2026-11-24')));
  hook = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
  useDeps({ plan: () => syms.map((s) => planned(s, s === 'SPY' ? 'etf' : 'stock', null)) });
  const r = await call('POST', '/api/research/bars/fetch', { tier: 'daily' });
  assert.equal(r.status, 202);
  await J.researchIdle();
  const st = J.researchStatus();
  assert.equal(st.last?.state, 'done');
  assert.equal(dailyCalls().length, syms.length);
  assert.equal(dailyCalls()[0].wire, 'SPY', 'the calendar symbol goes first');
  assert.ok(dailyCalls().every((c) => c.params.barsback === '57600'));
  const at = calls.map((c) => c.at).sort((a, b) => a - b);
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 300, `starts ${at[i - 1]} and ${at[i]} are ${at[i] - at[i - 1]} ms apart`);
  assert.equal(maxInFlight, 2, 'two requests in flight, never more');
  assert.ok(st.last!.maxInFlight <= 2);
  for (const s of syms) {
    const row = S.getSymbol(s)!;
    assert.equal(row.status, 'ok');
    assert.equal(row.daily_status, 'ok');
    assert.equal(row.daily_count, world.daily.get(s)!.length);
    assert.equal(row.daily_last, '2026-11-24');
    assert.equal(JSON.parse(row.daily_gaps!).missing, 0, `${s}: its gap summary was saved when written`);
  }
  assert.equal(st.counts.daily.symbols, syms.length);
  const log = DB.getResearchDb().prepare('SELECT COUNT(*) AS n FROM rb_fetch_log WHERE status = ?').get('ok') as { n: number };
  assert.equal(log.n, syms.length, 'every request is logged');
  // The all-symbols coverage reads those summaries.
  const cov = await call('GET', '/api/research/bars/coverage');
  assert.equal(cov.body.symbols.length, syms.length);
});

test('fetch: refused, empty and unsettled bars', async () => {
  world.daily.set('OKS', [...dailyOf(weekdays('2026-11-02', '2026-11-24')), { date: '2026-11-25', open: 1, high: 1, low: 1, close: 1, volume: 1 }]);
  world.refuse.add('NOPE');
  world.daily.set('NADA', []);
  useDeps({ plan: () => [planned('OKS', 'stock', null), planned('NOPE', 'stock', null), planned('NADA', 'stock', null)] });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(S.getSymbol('OKS')!.daily_last, '2026-11-24', 'a bar past the settled session is not stored');
  assert.equal(S.getSymbol('NOPE')!.status, 'refused');
  assert.equal(S.getSymbol('NOPE')!.daily_status, 'refused');
  assert.match(S.getSymbol('NOPE')!.daily_error!, /404/);
  assert.equal(S.getSymbol('NADA')!.status, 'empty');
  // A second run right away asks for nothing: all three were answered since the last settle.
  calls = [];
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(calls.length, 0);
  // force asks again.
  J.startFetch({ tier: 'daily', force: true });
  await J.researchIdle();
  assert.equal(dailyCalls().length, 3);
});

// ── 429s ──

test('fetch: a 429 is retried by the runner, shares a bounded pause and is logged', async () => {
  world.daily.set('THR', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  let first = true;
  hook = (c) => {
    if (c.wire === 'THR' && first) { first = false; throw err429(); }
  };
  useDeps({ plan: () => [planned('THR', 'stock', null)], backoff: [7, 7, 7] });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  const rows = DB.getResearchDb().prepare('SELECT status, http FROM rb_fetch_log WHERE symbol = ? ORDER BY id').all('THR') as { status: string; http: number }[];
  assert.deepEqual(rows.map((r) => r.status), ['429', 'ok']);
  assert.equal(S.getSymbol('THR')!.status, 'ok');
  assert.equal(J.researchStatus().last!.throttled, 1);
  assert.equal(J.researchStatus().lastErrors[0].status, '429');
  assert.deepEqual(shared, [7], 'the other withTsBackoff callers wait the same step, no longer');
});

test('fetch: a 429 just before 09:15 retries only after the market-hours window', async () => {
  clock.t = et('2026-11-24', '09:14') + 59_998;
  world.daily.set('WIN', dailyOf(weekdays('2026-11-02', '2026-11-23')));
  let first = true;
  hook = () => { if (first) { first = false; throw err429(); } };
  useDeps({ plan: () => [planned('WIN', 'stock', null)], backoff: [2_000] });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(calls.length, 2);
  assert.ok(calls[0].at < et('2026-11-24', '09:15'));
  assert.ok(calls[1].at >= et('2026-11-24', '16:15'), `the retry waited out market hours (it ran at ${EW.etWallOf(calls[1].at)} ET)`);
  assert.equal(W.pauseAt(new Date(calls[1].at)), null);
  assert.equal(S.getSymbol('WIN')!.daily_status, 'ok');
});

test('fetch: a stop during a 429 wait ends the job without retrying', async () => {
  world.daily.set('STP', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  hook = () => { throw err429(); };
  useDeps({
    plan: () => [planned('STP', 'stock', null)],
    backoff: [60_000],
    // The retry wait never ends by itself: only the stop can end it.
    sleep: (ms) => (ms === 60_000 ? (J.stopResearch(), new Promise<void>(() => {})) : fakeSleep(ms)),
  });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(calls.length, 1, 'no retry after the stop');
  assert.equal(J.researchStatus().last!.state, 'stopped');
  assert.equal(S.getSymbol('STP')!.daily_status, 'pending', 'a stopped symbol is not a failed one');
});

test('fetch: three 429s fail the request, back the whole job off and widen the spacing', async () => {
  world.daily.set('TA', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  world.daily.set('TB', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  hook = (c) => { if (c.wire === 'TA') throw err429(); };
  useDeps({ plan: () => [planned('TA', 'stock', null), planned('TB', 'stock', null)], backoff: [5, 5, 5], jobBackoffMs: 300_000 });
  J.startFetch({ tier: 'daily', concurrency: 1 });
  await J.researchIdle();
  const ta = calls.filter((c) => c.wire === 'TA');
  const tb = calls.filter((c) => c.wire === 'TB');
  assert.equal(ta.length, 3);
  assert.equal(ta[1].at - ta[0].at, 300, 'spacing 300 ms before the first 429');
  assert.equal(ta[2].at - ta[1].at, 600, 'then doubled');
  assert.equal(S.getSymbol('TA')!.daily_status, 'failed');
  assert.match(S.getSymbol('TA')!.daily_error!, /429 3 times/);
  assert.equal(tb.length, 1);
  assert.ok(tb[0].at >= ta[2].at + 300_000, 'the job backed off five minutes before its next request');
  assert.equal(S.getSymbol('TB')!.daily_status, 'ok');
  assert.equal(J.researchStatus().last!.throttled, 3);
  assert.ok(shared.every((ms) => ms <= 60_000), 'each share of the process-wide pause is bounded');
});

// ── Pause windows and busy jobs in the job ──

test('fetch: started inside market hours, the job waits until 16:15 ET and never requests inside a window', async () => {
  clock.t = et('2026-11-24', '10:00');
  for (const s of ['P1', 'P2', 'P3']) world.daily.set(s, dailyOf(weekdays('2026-11-02', '2026-11-23')));
  const pausedSeen: string[] = [];
  useDeps({
    plan: () => ['P1', 'P2', 'P3'].map((s) => planned(s, 'stock', null)),
    sleep: (ms) => {
      const p = J.researchStatus().running?.paused;
      if (p) pausedSeen.push(p.reason);
      return fakeSleep(ms);
    },
  });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.ok(pausedSeen.some((r) => /market hours/.test(r)), 'it reported the pause');
  assert.equal(dailyCalls().length, 3);
  for (const c of calls) {
    assert.equal(W.pauseAt(new Date(c.at)), null, `request at ${EW.etWallOf(c.at)} ET is outside the windows`);
    assert.ok(c.at >= et('2026-11-24', '16:15'));
  }
  assert.equal(J.researchStatus().last!.state, 'done');
});

test('fetch: the evening window pauses a running job and it resumes at 21:45 ET by itself', async () => {
  clock.t = et('2026-11-24', '19:44') + 59_000; // 19:44:59: a few requests start before 19:45
  const syms = Array.from({ length: 8 }, (_, i) => `EV${i}`);
  for (const s of syms) world.daily.set(s, dailyOf(weekdays('2026-11-02', '2026-11-23')));
  useDeps({ plan: () => syms.map((s) => planned(s, 'stock', null)) });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  const ats = calls.map((c) => c.at);
  assert.ok(ats.some((t) => t < et('2026-11-24', '19:45')), 'some before the window');
  assert.ok(ats.some((t) => t >= et('2026-11-24', '21:45')), 'the rest after it');
  assert.ok(ats.every((t) => W.pauseAt(new Date(t)) === null));
  assert.equal(syms.filter((s) => S.getSymbol(s)!.daily_count > 0).length, syms.length);
});

test('fetch: the job waits while another barcharts job of the backend runs', async () => {
  world.daily.set('BZ', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  const until = NOW + 5 * 60_000;
  const pausedSeen: string[] = [];
  useDeps({
    plan: () => [planned('BZ', 'stock', null)],
    busy: () => (clock.t < until ? 'the Idea Engine scan is running' : null),
    sleep: (ms) => {
      const p = J.researchStatus().running?.paused;
      if (p) pausedSeen.push(p.reason);
      return fakeSleep(ms);
    },
  });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].at >= until, 'not before the scan finished');
  assert.ok(pausedSeen.includes('the Idea Engine scan is running'));
});

// ── Stop and resume ──

test('fetch: stop, then a new fetch resumes where the first one stopped', async () => {
  const syms = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
  for (const s of syms) world.daily.set(s, dailyOf(weekdays('2026-11-02', '2026-11-24')));
  hook = (_c, n) => { if (n === 3) J.stopResearch(); };
  useDeps({ plan: () => syms.map((s) => planned(s, 'stock', null)) });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'stopped');
  const firstRun = new Set(calls.map((c) => c.wire));
  const stored = syms.filter((s) => S.getSymbol(s)!.daily_count > 0);
  assert.ok(stored.length >= 3 && stored.length < syms.length, `stored ${stored.join(',')}`);
  hook = null;
  calls = [];
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'done');
  for (const c of calls) assert.ok(!stored.includes(c.wire), `${c.wire} was already stored`);
  assert.equal(syms.filter((s) => S.getSymbol(s)!.daily_count > 0).length, syms.length);
  assert.ok(firstRun.size + calls.length >= syms.length);
});

test('fetch: a worker whose store write fails stops the job, and no second job starts until both workers end', async () => {
  for (const s of ['WA', 'WB', 'WC']) world.daily.set(s, dailyOf(weekdays('2026-11-02', '2026-11-24')));
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let reachedB!: () => void;
  const bInFlight = new Promise<void>((r) => { reachedB = r; });
  hook = async (c) => {
    if (c.wire === 'WB') { reachedB(); await held; }
  };
  useDeps({ plan: () => [planned('WA', 'stock', null), planned('WB', 'stock', null), planned('WC', 'stock', null)] });
  J.startFetch({ tier: 'daily' });
  await bInFlight; // worker 2's WB request is in flight, and held
  // The store breaks: worker 1's symbol fails on a write no item handles, and so does its bookkeeping.
  DB.getResearchDb().exec('DROP TABLE rb_symbols');
  try {
    for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
    assert.ok(calls.filter((c) => c.wire === 'WA' || c.wire === 'WC').length >= 1, 'worker 1 ran into the broken store');
    assert.throws(() => J.startFetch({ tier: 'daily' }), J.ResearchBusyError, 'worker 1 failed, but worker 2 is still in flight: the job is still running');
  } finally {
    release();
  }
  await J.researchIdle();
  assert.ok(!calls.some((c) => c.wire === 'WC'), 'the job stopped: the queued symbol was never asked for');
  // Bring the table back before anything reads the status.
  DB.closeResearchDb();
  DB.getResearchDb();
  const st = J.researchStatus();
  assert.equal(st.last!.state, 'failed');
  assert.match(st.last!.error ?? '', /no such table/);
  // Now a new job may start.
  useDeps({ plan: () => [] });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'done');
});

test('fetch: ten failures in a row stop the job', async () => {
  const syms = Array.from({ length: 14 }, (_, i) => `FL${i}`);
  hook = () => { throw Object.assign(new Error('boom'), { response: { status: 500, headers: {} } }); };
  useDeps({ plan: () => syms.map((s) => planned(s, 'stock', null)) });
  J.startFetch({ tier: 'daily' });
  await J.researchIdle();
  const last = J.researchStatus().last!;
  assert.equal(last.state, 'failed');
  assert.match(last.error!, /10 symbols in a row failed/);
  assert.ok(calls.length >= 10 && calls.length < syms.length);
  assert.equal(S.getSymbol('FL0')!.status, 'failed');
  assert.equal(S.getSymbol('FL0')!.daily_fetched_at, null, 'a failure is retried by the next run');
});

// ── 15-minute paging ──

test('fetch: a history TradeStation serves in small pages (a slow night) still ends done in one run', async () => {
  const JOB = await import('../src/research/fetch/job');
  setProbe(true, null);
  const sessions = weekdays('2026-09-01', '2026-11-24');
  world.daily.set('SMALL', dailyOf(sessions));
  world.m15.set('SMALL', stock15(sessions));
  // 20 bars a page: well over the 40 pages the guard once allowed.
  world.pageCap.set('SMALL', 20);
  useDeps({ plan: () => [planned('SMALL', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const pages = m15Calls().length;
  assert.ok(pages > 40 && pages < JOB.MAX_PAGES, `${pages} pages`);
  const row = S.getSymbol('SMALL')!;
  assert.equal(row.m15_done, 1);
  assert.equal(row.m15_count, truthOf(world.m15.get('SMALL')!).length, 'every bar, one run');
});

test('fetch: 15m pages backwards with lastdate = the oldest stored bar + 30 min, resumes after a stop, and ends done', async () => {
  setProbe(true, null);
  const sessions = weekdays('2026-10-01', '2026-11-24');
  world.daily.set('PG', dailyOf(sessions));
  world.m15.set('PG', stock15(sessions));
  world.pageCap.set('PG', 200);
  // Stop while the second 15-minute page is in flight.
  hook = (c) => { if (c.params.unit === 'Minute' && m15Calls().length === 2) J.stopResearch(); };
  useDeps({ plan: () => [planned('PG', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'stopped');
  let row = S.getSymbol('PG')!;
  assert.equal(row.m15_done, 0);
  const truth = truthOf(world.m15.get('PG')!);
  const firstRun = m15Calls();
  assert.equal(firstRun.length, 2);
  assert.equal(firstRun[0].params.barsback, '33333', "a 15-minute page stays under TradeStation's 500,000-minute intraday cap");
  const page1Oldest = truth.slice(-200)[0].t;
  assert.equal(firstRun[1].params.lastdate, iso(page1Oldest + 30 * 60_000), 'the stored edge + 30 minutes: an overlap under either reading');
  assert.ok(!('sessiontemplate' in firstRun[0].params), 'the probe found the default is the regular session');
  assert.equal(row.m15_count, 200 + 198, 'two pages, two bars overlapping');

  hook = null;
  calls = [];
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'done');
  const second = m15Calls();
  assert.equal(second[0].params.lastdate, iso(row.m15_first! + 30 * 60_000), 'resumes from the oldest stored bar (no top-up: fetched since the settle)');
  for (let i = 1; i < second.length; i++) assert.ok(Date.parse(second[i].params.lastdate) < Date.parse(second[i - 1].params.lastdate), 'lastdate moves back each page');
  row = S.getSymbol('PG')!;
  assert.equal(row.m15_done, 1);
  assert.equal(row.m15_status, 'ok');
  assert.equal(row.m15_count, truth.length);
  assert.deepEqual(S.readM15('PG'), truth, 'every bar stored exactly once, by start');
  assert.equal(dailyCalls().length, 0, 'the daily was already fetched by the first run');
  const cov = JSON.parse(row.coverage!);
  assert.equal(cov.m15.sessions, sessions.length);
  assert.equal(cov.m15.barCountMismatches, 0);
  // Nothing new: a third run makes no request.
  calls = [];
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(calls.length, 0);
});

test('fetch: with lastdate read exclusively, paging across boundaries inside sessions loses no bar', async () => {
  setProbe(true, null);
  world.exclusive = true;
  const sessions = weekdays('2026-10-01', '2026-11-24');
  world.m15.set('EXC', stock15(sessions));
  world.pageCap.set('EXC', 173); // never a whole number of 26-bar sessions: every page edge falls inside one
  useDeps({ plan: () => [planned('EXC', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const truth = truthOf(world.m15.get('EXC')!);
  assert.ok(m15Calls().length > 5);
  assert.deepEqual(S.readM15('EXC'), truth, 'no bar lost at any page edge');
  assert.equal(S.getSymbol('EXC')!.m15_done, 1);
  assert.equal(JSON.parse(S.getSymbol('EXC')!.coverage!).m15.barCountMismatches, 0);
});

test('fetch: after the next settle a finished symbol is topped up from now back to its newest bar', async () => {
  setProbe(true, 'Default');
  const sessions = weekdays('2026-11-02', '2026-11-24');
  world.m15.set('TOP', stock15(sessions));
  useDeps({ plan: () => [planned('TOP', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(S.getSymbol('TOP')!.m15_done, 1);
  assert.ok(m15Calls().every((c) => c.params.sessiontemplate === 'Default'), 'the probe\'s template is sent for stocks');
  // A day later, one more session exists.
  const more = weekdays('2026-11-02', '2026-11-25');
  world.m15.set('TOP', stock15(more));
  clock.t = Date.parse('2026-11-25T23:00:00Z');
  calls = [];
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const c = m15Calls();
  assert.equal(c.length, 1, 'one top-up page, no backfill');
  assert.ok(Number(c[0].params.barsback) < 57_600, 'sized to the gap');
  assert.equal(S.getSymbol('TOP')!.m15_count, more.length * 26);
  assert.equal(S.getSymbol('TOP')!.m15_resets, 0, 'the overlap agreed: nothing refetched');
});

test('fetch: a top-up stopped part way merges nothing, and the next one leaves no hole', async () => {
  setProbe(true, null);
  clock.t = Date.parse('2026-11-10T23:00:00Z');
  world.m15.set('BUF', stock15(weekdays('2026-11-02', '2026-11-10')));
  useDeps({ plan: () => [planned('BUF', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const before = S.getSymbol('BUF')!;
  assert.equal(before.m15_count, 7 * 26);
  // Two weeks later: 10 more sessions, three pages of 100 bars to reach the stored ones. Stop during the second.
  clock.t = NOW;
  world.m15.set('BUF', stock15(weekdays('2026-11-02', '2026-11-24')));
  world.pageCap.set('BUF', 100);
  calls = [];
  hook = () => { if (m15Calls().length === 2) J.stopResearch(); };
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'stopped');
  const mid = S.getSymbol('BUF')!;
  assert.equal(mid.m15_count, before.m15_count, 'nothing merged from an unfinished top-up');
  assert.equal(mid.m15_last, before.m15_last);
  hook = null;
  calls = [];
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(m15Calls().length, 3);
  assert.deepEqual(S.readM15('BUF'), truthOf(world.m15.get('BUF')!), 'the whole gap is filled');
});

test('fetch: a store too stale to top up in four pages is dropped and refetched', async () => {
  setProbe(true, null);
  clock.t = Date.parse('2026-10-06T23:00:00Z');
  world.m15.set('OLDS', stock15(weekdays('2026-10-01', '2026-10-06')));
  useDeps({ plan: () => [planned('OLDS', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  clock.t = NOW;
  world.m15.set('OLDS', stock15(weekdays('2026-10-01', '2026-11-24')));
  world.pageCap.set('OLDS', 100);
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const log = DB.getResearchDb().prepare('SELECT reason FROM rb_heal_log WHERE symbol = ?').all('OLDS') as { reason: string }[];
  assert.deepEqual(log.map((r) => r.reason), ['stale']);
  assert.deepEqual(S.readM15('OLDS'), truthOf(world.m15.get('OLDS')!));
});

test('fetch: a split in the 15-minute history is caught at the overlap, and the series is dropped and refetched', async () => {
  setProbe(true, null);
  world.m15.set('SPL', stock15(weekdays('2026-11-02', '2026-11-24'), 100));
  useDeps({ plan: () => [planned('SPL', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(S.getSymbol('SPL')!.m15_done, 1);
  // Overnight a 2:1 split: TradeStation's whole history is halved, and a new session arrives.
  clock.t = Date.parse('2026-11-25T23:00:00Z');
  world.m15.set('SPL', reprice(stock15(weekdays('2026-11-02', '2026-11-25'), 100), (x) => x / 2));
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.deepEqual(S.readM15('SPL'), truthOf(world.m15.get('SPL')!), 'every bar in the new frame');
  const log = DB.getResearchDb().prepare('SELECT reason, detail FROM rb_heal_log WHERE symbol = ?').all('SPL') as { reason: string; detail: string }[];
  assert.equal(log.length, 1);
  assert.equal(log[0].reason, 'reshift');
  assert.match(log[0].detail, /stored at .* TradeStation now has/);
  assert.equal(S.getSymbol('SPL')!.m15_resets, 1);
  assert.equal(J.researchStatus().last!.progress!.heals, 1);
  assert.equal(J.researchStatus().counts.heals, 1);
});

test('fetch: a futures roll (back-adjusted continuous series) is caught on the next older page and refetched', async () => {
  setProbe(true, null);
  const sessions = weekdays('2026-10-01', '2026-11-24');
  world.m15.set('@ES', future15(sessions, 6000));
  world.pageCap.set('@ES', 500);
  hook = () => { if (m15Calls().length === 1) J.stopResearch(); };
  useDeps({ plan: () => [planned('/ES', 'future', 't1', '@ES')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(S.getSymbol('/ES')!.m15_count, 500);
  // The roll: TradeStation shifts every bar of the continuous series by the roll gap.
  world.m15.set('@ES', reprice(future15(sessions, 6000), (x) => x + 50));
  hook = null;
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.deepEqual(S.readM15('/ES'), truthOf(world.m15.get('@ES')!), 'all in the new frame, nothing mixed');
  const log = DB.getResearchDb().prepare('SELECT reason FROM rb_heal_log WHERE symbol = ?').all('/ES') as { reason: string }[];
  assert.deepEqual(log.map((r) => r.reason), ['reshift']);
  assert.equal(S.getSymbol('/ES')!.m15_done, 1);
});

test('fetch: T2 asks for its years only and keeps nothing older than its floor', async () => {
  setProbe(true, null);
  const sessions = weekdays('2024-06-03', '2026-11-24');
  world.m15.set('T2X', stock15(sessions));
  useDeps({ plan: () => [planned('T2X', 'stock', 't2')] });
  J.startFetch({ tier: 't2', t2Years: 1 });
  await J.researchIdle();
  const row = S.getSymbol('T2X')!;
  const floor = Date.UTC(2025, 10, 24);
  assert.equal(row.m15_floor, floor);
  assert.equal(row.m15_done, 1);
  const c = m15Calls();
  assert.equal(c.length, 1, 'one page reaches the floor');
  assert.ok(Number(c[0].params.barsback) < 57_600);
  const stored = S.readM15('T2X');
  assert.ok(stored.every((b) => b.t >= floor));
  assert.equal(stored.length, truthOf(world.m15.get('T2X')!).filter((b) => b.t >= floor).length);
});

test('fetch: futures 15m use no session template and keep the whole Globex session', async () => {
  setProbe(true, 'Default');
  const sessions = weekdays('2026-11-16', '2026-11-24');
  world.m15.set('@NQ', future15(sessions));
  useDeps({ plan: () => [planned('/NQ', 'future', 't1', '@NQ')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.ok(m15Calls().every((c) => c.wire === '@NQ' && !('sessiontemplate' in c.params)));
  const row = S.getSymbol('/NQ')!;
  assert.equal(row.m15_count, sessions.length * 92);
  assert.equal(R.sessionOfBar(row.m15_first!, 'future'), '2026-11-16', 'Sunday evening is Monday\'s session');
});

test('fetch: grains are daily only — no 15-minute request, the reason on the symbol', async () => {
  setProbe(true, null);
  world.daily.set('@C', dailyOf(weekdays('2026-11-02', '2026-11-24'), 400));
  const note = T.m15Excluded('/ZC', 'future');
  useDeps({ plan: () => [planned('/ZC', 'future', null, '@C', note)] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  assert.equal(calls.length, 0, 'not a T1 member: nothing asked');
  // Asked for by name at T1 depth: the daily is fetched, the 15-minute isn't.
  J.startFetch({ tier: 't1', symbols: ['/ZC'] });
  await J.researchIdle();
  assert.equal(m15Calls().length, 0);
  assert.equal(dailyCalls().length, 1);
  const row = S.getSymbol('/ZC')!;
  assert.equal(row.tier, null);
  assert.equal(row.m15_status, 'daily-only');
  assert.match(row.note ?? '', /grains/);
  assert.equal(row.status, 'ok', 'its daily data is fine for the study');
});

// ── Router and status ──

test('router: a second fetch (or a probe) while one runs answers 409; stop ends it', async () => {
  world.daily.set('BL', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  world.daily.set('BL2', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  hook = async () => { await gate; };
  useDeps({ plan: () => [planned('BL', 'stock', null), planned('BL2', 'stock', null)] });
  const a = await call('POST', '/api/research/bars/fetch', { tier: 'daily' });
  assert.equal(a.status, 202);
  assert.equal(a.body.job.kind, 'fetch');
  const b = await call('POST', '/api/research/bars/fetch', { tier: 'all' });
  assert.equal(b.status, 409);
  assert.match(b.body.error, /already running/);
  const p = await call('POST', '/api/research/bars/probe', {});
  assert.equal(p.status, 409);
  const s = await call('GET', '/api/research/bars/status');
  assert.equal(s.status, 200);
  assert.equal(s.body.running.kind, 'fetch');
  const st = await call('POST', '/api/research/bars/stop');
  assert.equal(st.status, 202);
  assert.equal(st.body.stopping, true);
  release();
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'stopped');
  const idle = await call('POST', '/api/research/bars/stop');
  assert.equal(idle.status, 200);
  assert.equal(idle.body.stopping, false);
});

test('router: input checks, the probe requirement and TradeStation authorization', async () => {
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 'weekly' })).status, 400);
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 'daily', symbols: [] })).status, 400);
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 'daily', symbols: 'SPY' })).status, 400);
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 't2', t2Years: 0 })).status, 400);
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 't1', t1From: '2020' })).status, 400);
  const noProbe = await call('POST', '/api/research/bars/fetch', { tier: 't1' });
  assert.equal(noProbe.status, 400);
  assert.match(noProbe.body.error, /probe first/);
  setProbe(false, null);
  const noTemplate = await call('POST', '/api/research/bars/fetch', { tier: 'all' });
  assert.equal(noTemplate.status, 400);
  assert.match(noTemplate.body.error, /regular session/);
  // Without an injected fetcher and no TradeStation login, nothing starts.
  J.setResearchDeps({ now: () => clock.t, sleep: fakeSleep });
  TS.setResearchFetcher(null);
  const noAuth = await call('POST', '/api/research/bars/fetch', { tier: 'daily' });
  assert.equal(noAuth.status, 400);
  assert.match(noAuth.body.error, /not authorized/);
  assert.equal(calls.length, 0);
});

test('router: nothing starts while this computer is handed off, PCC_IGNORE_HANDOFF or not', async () => {
  const marker = path.join(dir, 'HANDOFF.json');
  fs.writeFileSync(marker, '{}');
  process.env.PCC_IGNORE_HANDOFF = '1';
  try {
    useDeps({ plan: () => [] });
    const f = await call('POST', '/api/research/bars/fetch', { tier: 'daily' });
    assert.equal(f.status, 409);
    assert.match(f.body.error, /handed off/);
    const p = await call('POST', '/api/research/bars/probe', { force: true });
    assert.equal(p.status, 409);
    assert.equal(calls.length, 0);
  } finally {
    fs.unlinkSync(marker);
    delete process.env.PCC_IGNORE_HANDOFF;
  }
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 'daily' })).status, 202);
  await J.researchIdle();
});

test('router: fetch with symbols adds a symbol not in the plan by its look', async () => {
  world.daily.set('@ES', dailyOf(weekdays('2026-11-02', '2026-11-24'), 6000));
  world.daily.set('ADHOC', dailyOf(weekdays('2026-11-02', '2026-11-24')));
  useDeps({ plan: () => [] });
  const r = await call('POST', '/api/research/bars/fetch', { tier: 'daily', symbols: ['/es', 'adhoc'] });
  assert.equal(r.status, 202);
  await J.researchIdle();
  assert.equal(S.getSymbol('/ES')!.kind, 'future');
  assert.equal(S.getSymbol('/ES')!.wire, '@ES');
  assert.equal(S.getSymbol('ADHOC')!.daily_count, world.daily.get('ADHOC')!.length);
  const cov = await call('GET', '/api/research/bars/coverage', undefined, { symbol: 'ADHOC' });
  assert.equal(cov.status, 200);
  assert.equal(cov.body.symbol, 'ADHOC');
  assert.equal((await call('GET', '/api/research/bars/coverage', undefined, { symbol: 'NOTHERE' })).status, 404);
});

test('status: its cost is O(symbols) — no blob table is read, the month count comes from an index', async () => {
  for (let i = 0; i < 12; i++) {
    const sym = `ST${i}`;
    S.upsertSymbol({ symbol: sym, wire: sym, kind: 'stock', tier: 't1', reasons: ['test'] });
    S.replaceDaily(sym, sym, dailyOf(weekdays('2026-06-01', '2026-11-20')), '2026-11-20');
    S.mergeM15(sym, 'stock', truthOf(stock15(weekdays('2026-09-01', '2026-11-20'))));
  }
  const db = DB.getResearchDb();
  const seen: string[] = [];
  const orig = db.prepare.bind(db);
  (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => { seen.push(sql); return orig(sql); };
  let st;
  try {
    st = J.researchStatus();
  } finally {
    (db as unknown as { prepare: unknown }).prepare = orig;
  }
  assert.ok(!seen.some((q) => /rb_daily/.test(q)), 'rb_daily is not read');
  assert.deepEqual(seen.filter((q) => /rb_m15/.test(q)), ['SELECT COUNT(*) AS n FROM rb_m15']);
  const plan = (db.prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) AS n FROM rb_m15').all() as { detail: string }[]).map((r) => r.detail).join(' ');
  assert.match(plan, /COVERING INDEX/, plan);
  assert.equal(st.counts.daily.symbols, 12);
  assert.equal(st.counts.m15.symbols, 12);
  assert.equal(st.counts.m15.bars, 12 * weekdays('2026-09-01', '2026-11-20').length * 26);
  assert.equal(st.counts.m15.months, 12 * 3);
});

// ── The probe ──

function probeWorld(): void {
  const spyDays = weekdays('2026-06-01', '2026-11-24');
  world.m15.set('SPY', stock15(spyDays, 600));
  world.m15.set('NVDA', stock15(spyDays, 180));
  world.m15.set('CRWV', stock15(weekdays('2026-10-01', '2026-11-24'), 90));
  const nqDays = weekdays('2026-09-01', '2026-11-24');
  world.m15.set('@NQ', future15(nqDays));
  world.m15.set('@GC', future15(nqDays, 4000));
  world.pageCap.set('@NQ', 2000); // @NQ's history is deeper than one page
  world.native.set('SPY|60', nativeFrom(world.m15.get('SPY')!, 60, 'stock'));
  world.native.set('SPY|240', nativeFrom(world.m15.get('SPY')!, 240, 'stock'));
  world.native.set('@NQ|60', nativeFrom(world.m15.get('@NQ')!, 60, 'future'));
  world.native.set('@NQ|240', nativeFrom(world.m15.get('@NQ')!, 240, 'future'));
  const m1: RawBar[] = [];
  for (const d of weekdays('2026-11-16', '2026-11-24')) for (let k = 0; k < 390; k++) m1.push(raw(et(d, '09:30') + (k + 1) * 60_000, 600, 601, 599, 600, 10));
  world.m1.set('SPY', m1);
}

test('probe: 17 requests, results in rb_meta, fixtures in the given folder, the local resampler checked against native bars', async () => {
  probeWorld();
  const fixtureDir = path.join(dir, 'research', 'probe');
  useDeps({ fixtureDir });
  const r = await call('POST', '/api/research/bars/probe', {});
  assert.equal(r.status, 202);
  assert.equal(r.body.job.kind, 'probe');
  await J.researchIdle();
  assert.equal(J.researchStatus().last!.state, 'done');
  assert.equal(calls.length, 17);
  const p = DB.getMeta<import('../src/research/fetch/probe').ProbeResult>('probe')!;
  assert.ok(p, 'written to rb_meta');
  assert.equal(p.requests, 17);
  assert.equal(p.m15.SPY.count, world.m15.get('SPY')!.length);
  assert.equal(p.m15.SPY.more, false, 'one page held all of SPY');
  assert.equal(p.m15['/NQ'].count, 2000);
  assert.equal(p.m15['/NQ'].more, true, '@NQ has more behind its first page');
  // The older page is kept whole: its newest bar ends where the first page's oldest starts (this fake reads lastdate inclusively).
  assert.equal(p.m15['/NQ'].older!.count, 2000);
  assert.equal(p.m15['/NQ'].older!.endEqualsStart, true);
  assert.equal(p.m15['/NQ'].older!.gapBars, 0);
  assert.equal(p.m15['/NQ'].older!.overlap, 0);
  assert.equal(p.lastdate.reading, 'inclusive');
  assert.equal(p.m15.CRWV.more, false);
  assert.equal(p.m15.CRWV.first, new Date(et('2026-10-01', '09:30')).toISOString());
  assert.equal(p.depth.future.exhausted, false);
  assert.equal(p.depth.stock.exhausted, true);
  assert.equal(p.sessionTemplate.noParam?.regularOnly, true);
  assert.deepEqual([p.sessionTemplate.noParam?.from, p.sessionTemplate.noParam?.to], ['09:30', '16:00']);
  assert.equal(p.sessionTemplate.found, true);
  assert.equal(p.sessionTemplate.value, null, 'no parameter needed');
  for (const k of ['SPY|60', 'SPY|240', '/NQ|60', '/NQ|240']) {
    const n = p.native[k];
    assert.ok(n.parity && n.parity.matched > 0, `${k} compared`);
    assert.equal(n.parity!.mismatched, 0, `${k}: ${n.parity!.examples.join('; ')}`);
    assert.equal(n.parity!.unmatched, 0, `${k}: ${n.parity!.examples.join('; ')}`);
  }
  assert.equal(p.m1?.count, world.m1.get('SPY')!.length);
  const files = fs.readdirSync(fixtureDir).sort();
  assert.deepEqual(files, ['NQ-15m.json', 'NQ-240m.native.json', 'NQ-60m.native.json', 'SPY-15m.json', 'SPY-240m.native.json', 'SPY-60m.native.json', 'probe-summary.json']);
  // The saved 15-minute window starts at a session boundary, so the fixtures alone reproduce the native bars.
  for (const tag of ['SPY', 'NQ']) {
    const m = JSON.parse(fs.readFileSync(path.join(fixtureDir, `${tag}-15m.json`), 'utf8'));
    const bars = TS.parseIntraday(m.bars, 15, Infinity);
    for (const iv of [60, 240]) {
      const nat = JSON.parse(fs.readFileSync(path.join(fixtureDir, `${tag}-${iv}m.native.json`), 'utf8')).bars as RawBar[];
      const native = nat.map((x) => ({ end: Date.parse(x.TimeStamp), o: Number(x.Open), h: Number(x.High), l: Number(x.Low), c: Number(x.Close), v: Number(x.TotalVolume) }));
      const rep = R.compareWithNative(R.resampleIntraday(bars, iv, R.sessionKindOf(m.kind)), native);
      assert.equal(rep.unmatched.length + rep.mismatched.length, 0, `${tag} ${iv}m from the fixtures`);
      assert.ok(rep.matched > 0);
    }
  }
  const status = (await call('GET', '/api/research/bars/status')).body;
  assert.equal(status.probe.requests, 17);
  assert.equal(status.probe.sessionTemplate.found, true);
  assert.equal(status.probe.lastdate.reading, 'inclusive');
  // With the probe in, the 15-minute tiers can start.
  useDeps({ plan: () => [] });
  assert.equal((await call('POST', '/api/research/bars/fetch', { tier: 't1' })).status, 202);
  await J.researchIdle();
});

test('probe: the default fixture folder is beside the research store, never the repo\'s tests/', () => {
  assert.equal(J.probeFixtureDir(), path.join(path.dirname(DB.researchDbPath()), 'probe'));
  assert.ok(!J.probeFixtureDir().includes(`${path.sep}tests${path.sep}`));
});

test('probe: an exclusive lastdate shows as one bar missing between the pages', async () => {
  probeWorld();
  world.exclusive = true;
  useDeps({ fixtureDir: null });
  assert.equal((await call('POST', '/api/research/bars/probe', {})).status, 202);
  await J.researchIdle();
  const p = DB.getMeta<import('../src/research/fetch/probe').ProbeResult>('probe')!;
  assert.equal(p.m15['/NQ'].older!.gapBars, 1);
  assert.equal(p.m15['/NQ'].older!.endEqualsStart, false);
  assert.equal(p.lastdate.reading, 'exclusive');
});

test('probe: refused inside a pause window unless forced', async () => {
  probeWorld();
  clock.t = et('2026-11-24', '11:00');
  useDeps({ fixtureDir: null });
  const r = await call('POST', '/api/research/bars/probe', {});
  assert.equal(r.status, 409);
  assert.match(r.body.error, /market hours/);
  assert.equal(EW.etWallOf(Date.parse(r.body.until)), '2026-11-24T16:15');
  assert.equal(calls.length, 0);
  const f = await call('POST', '/api/research/bars/probe', { force: true });
  assert.equal(f.status, 202);
  await J.researchIdle();
  assert.equal(calls.length, 17);
  assert.equal(DB.getMeta<{ fixtures: unknown }>('probe')!.fixtures, null, 'no fixture folder: none written');
});

test('probe: when the default template includes pre-market, it finds sessiontemplate=Default and checks the native bars with it', async () => {
  probeWorld();
  const pre: RawBar[] = [];
  for (const d of weekdays('2026-11-16', '2026-11-24')) for (let k = 0; k < 6; k++) pre.push(raw(et(d, '08:00') + (k + 1) * M15, 600, 601, 599, 600, 5));
  world.ext.set('SPY', pre);
  useDeps({ fixtureDir: null });
  assert.equal((await call('POST', '/api/research/bars/probe', {})).status, 202);
  await J.researchIdle();
  const p = DB.getMeta<import('../src/research/fetch/probe').ProbeResult>('probe')!;
  assert.equal(p.sessionTemplate.noParam?.regularOnly, false);
  assert.equal(p.sessionTemplate.noParam?.from, '08:00');
  assert.equal(p.sessionTemplate.explicit.regularOnly, true);
  assert.equal(p.sessionTemplate.found, true);
  assert.equal(p.sessionTemplate.value, 'Default');
  const nativeCalls = calls.filter((c) => c.params.interval === '60' || c.params.interval === '240');
  assert.ok(nativeCalls.filter((c) => c.wire === 'SPY').every((c) => c.params.sessiontemplate === 'Default'));
  assert.ok(nativeCalls.filter((c) => c.wire === '@NQ').every((c) => !('sessiontemplate' in c.params)), 'futures: Globex, no template');
  for (const k of ['SPY|60', 'SPY|240']) assert.equal(p.native[k].parity!.mismatched + p.native[k].parity!.unmatched, 0, k);
});

test('fetch: an older page that ends before the stored bars fails the symbol and stores nothing (no hole)', async () => {
  setProbe(true, null);
  const sessions = weekdays('2026-10-01', '2026-11-24');
  world.m15.set('HOLE', stock15(sessions));
  world.daily.set('HOLE', dailyOf(sessions));
  world.pageCap.set('HOLE', 200);
  // TradeStation answering every lastdate an hour short: the 30-minute overlap is not enough.
  world.lastdateShiftMs = -60 * 60_000;
  useDeps({ plan: () => [planned('HOLE', 'stock', 't1')] });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const row = S.getSymbol('HOLE')!;
  assert.equal(row.m15_status, 'failed');
  assert.match(row.m15_error ?? '', /did not honour the overlap/);
  assert.equal(row.m15_done, 0);
  const stored = S.readM15('HOLE');
  const truth = truthOf(world.m15.get('HOLE')!);
  // Only the first page (asked from now) is in; nothing older that would leave a gap behind it.
  assert.ok(stored.length > 0 && stored.length < truth.length);
  assert.deepEqual(stored, truth.slice(truth.length - stored.length), 'the stored span is the newest bars, contiguous');
  assert.equal(row.status, 'ok', 'the study status follows the good daily data, not the 15-minute failure');
  assert.equal(row.daily_status, 'ok');
});

// ── TradeStation 500s on a page longer than the symbol's history (2026-11-25 probe: CRWV) ──

test('requestShrinking: a 5xx halves barsback until it answers; other errors and the floor throw', async () => {
  const JOB = await import('../src/research/fetch/job');
  const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { Message: 'Internal Server Error' } } });
  // A young listing: anything over 5,000 bars is a 500.
  const asked: number[] = [];
  const out = await JOB.requestShrinking(async (p) => {
    asked.push(Number(p.barsback));
    if (Number(p.barsback) > 5_000) throw http(500);
    return ['ok'];
  }, { interval: '15', unit: 'Minute', barsback: String(JOB.M15_BARS_BACK) });
  assert.deepEqual(out, ['ok']);
  assert.deepEqual(asked, [33_333, 16_666, 8_333, 4_166]);
  // A 400 (a refusal) is not retried.
  let calls = 0;
  await assert.rejects(JOB.requestShrinking(async () => { calls++; throw http(400); }, { barsback: '33333' }), /HTTP 400/);
  assert.equal(calls, 1);
  // A 500 at every size stops at the floor and throws the last error.
  const sizes: number[] = [];
  await assert.rejects(JOB.requestShrinking(async (p) => { sizes.push(Number(p.barsback)); throw http(500); }, { barsback: '33333' }), /HTTP 500/);
  assert.equal(sizes[sizes.length - 1], JOB.M15_MIN_SHRINK_BARS);
  assert.ok(sizes.length <= 8, `bounded retries (${sizes.length})`);
});

test('requestShrinking: the page-size hint learns from a full smaller page, not from a short history', async () => {
  const JOB = await import('../src/research/fetch/job');
  const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { Message: 'Internal Server Error' } } });
  const full = (n: number) => Array.from({ length: n }, () => ({}));
  // Load: 33,333 times out, 16,666 comes back full → the next request starts at 16,666.
  const hint = { size: JOB.M15_BARS_BACK };
  const asked: number[] = [];
  const load = async (p: Record<string, string>) => { const n = Number(p.barsback); asked.push(n); if (n > 20_000) throw http(504); return full(n); };
  await JOB.requestShrinking(load, { barsback: String(JOB.M15_BARS_BACK) }, hint);
  assert.equal(hint.size, 16_666);
  await JOB.requestShrinking(load, { barsback: String(JOB.M15_BARS_BACK) }, hint);
  assert.deepEqual(asked, [33_333, 16_666, 16_666], 'the second request starts at the size that worked');
  // A page that shrank but came back short of full teaches nothing.
  const short = { size: JOB.M15_BARS_BACK };
  await JOB.requestShrinking(async (p) => { const n = Number(p.barsback); if (n > 3_000) throw http(500); return full(Math.min(n, 1_500)); }, { barsback: String(JOB.M15_BARS_BACK) }, short);
  assert.equal(short.size, JOB.M15_BARS_BACK);
  // A young listing (500 above its 3,000 bars) looks like load: the full 2,083-bar page becomes the hint…
  const young = { size: JOB.M15_BARS_BACK };
  await JOB.requestShrinking(async (p) => { const n = Number(p.barsback); if (n > 3_000) throw http(500); return full(n); }, { barsback: String(JOB.M15_BARS_BACK) }, young);
  assert.equal(young.size, 2_083);
  // …and it grows back: after HINT_GROW_AFTER clean pages at the hinted size it tries double.
  for (let i = 0; i < JOB.HINT_GROW_AFTER; i++) await JOB.requestShrinking(async (p) => full(Number(p.barsback)), { barsback: String(JOB.M15_BARS_BACK) }, young);
  assert.equal(young.size, 4_167, 'the hint grew back');
  // A slow server (the night of 2026-11-25: only small pages answer): the hint follows it down, never below the floor.
  const deep = { size: JOB.M15_BARS_BACK };
  const deepAsked: number[] = [];
  const slow = async (p: Record<string, string>) => { const n = Number(p.barsback); deepAsked.push(n); if (n > 600) throw http(504); return full(n); };
  await JOB.requestShrinking(slow, { barsback: String(JOB.M15_BARS_BACK) }, deep);
  assert.equal(deep.size, 520);
  deepAsked.length = 0;
  await JOB.requestShrinking(slow, { barsback: String(JOB.M15_BARS_BACK) }, deep);
  assert.deepEqual(deepAsked, [520], 'the next page starts at the size that worked: no failed tries first');
  const floor = { size: JOB.M15_BARS_BACK };
  await JOB.requestShrinking(async (p) => { const n = Number(p.barsback); if (n > JOB.M15_MIN_SHRINK_BARS) throw http(500); return full(n); }, { barsback: String(JOB.M15_BARS_BACK) }, floor);
  assert.equal(floor.size, JOB.M15_MIN_SHRINK_BARS);
});

test('requestShrinking: at the floor a 5xx waits and asks again; after the last wait it throws; a stop in a wait ends it', async () => {
  const JOB = await import('../src/research/fetch/job');
  const RUN = await import('../src/research/fetch/runner');
  const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { Message: 'Internal Server Error' } } });
  const waits: number[] = [];
  const retry = { waits: [60_000, 180_000, 600_000], wait: async (ms: number) => { waits.push(ms); } };
  // Down until two waits have passed, then answering at the floor.
  let tries = 0;
  const out = await JOB.requestShrinking(async (p) => {
    tries++;
    if (waits.length < 2) throw http(500);
    return [Number(p.barsback)];
  }, { barsback: '33333' }, undefined, retry);
  assert.deepEqual(out, [JOB.M15_MIN_SHRINK_BARS], 'asked again at the floor');
  assert.deepEqual(waits, [60_000, 180_000]);
  assert.ok(tries <= 10, `bounded (${tries})`);
  // Down for good: every wait, then the last error.
  waits.length = 0;
  await assert.rejects(JOB.requestShrinking(async () => { throw http(504); }, { barsback: '33333' }, undefined, retry), /HTTP 504/);
  assert.deepEqual(waits, [60_000, 180_000, 600_000]);
  // A refusal is never waited on.
  waits.length = 0;
  await assert.rejects(JOB.requestShrinking(async () => { throw http(400); }, { barsback: '400' }, undefined, retry), /HTTP 400/);
  assert.deepEqual(waits, []);
  // A stop during a wait comes out as StopRequested, not as the server error.
  const stopping = { waits: [60_000], wait: async () => { throw new RUN.StopRequested(); } };
  await assert.rejects(JOB.requestShrinking(async () => { throw http(500); }, { barsback: '400' }, undefined, stopping), RUN.StopRequested);
});

test('fetch: TradeStation failing even floor-sized 15m pages is waited out, then the symbol goes on; still down after the waits, it fails', async () => {
  const JOB = await import('../src/research/fetch/job');
  setProbe(true, null);
  const sessions = weekdays('2026-10-01', '2026-11-24');
  world.daily.set('SLOW', dailyOf(sessions));
  world.m15.set('SLOW', stock15(sessions));
  world.pageCap.set('SLOW', 200);
  const naps: number[] = [];
  // The second 15-minute page: down at every size until partway through the second wait.
  const W = JOB.M15_SERVER_WAITS_MS;
  let downUntil: number | null = null;
  hook = (c) => {
    if (c.params.unit !== 'Minute') return;
    const minuteCalls = calls.filter((x) => x.params.unit === 'Minute').length;
    if (minuteCalls === 2) downUntil = clock.t + W[0] + W[1] / 2;
    if (downUntil !== null && clock.t < downUntil) throw Object.assign(new Error('HTTP 500'), { response: { status: 500, headers: {}, data: { Message: 'Internal Server Error' } } });
  };
  useDeps({ plan: () => [planned('SLOW', 'stock', 't1')], sleep: (ms) => { naps.push(ms); return fakeSleep(ms); } });
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  const last = J.researchStatus().last!;
  assert.equal(last.state, 'done');
  let row = S.getSymbol('SLOW')!;
  assert.equal(row.m15_status, 'ok');
  assert.equal(row.m15_done, 1);
  assert.deepEqual(S.readM15('SLOW').map((b) => b.t), truthOf(world.m15.get('SLOW')!).map((b) => b.t), 'every bar, no hole');
  assert.ok(naps.includes(W[0]) && naps.includes(W[1]), `waited the first two waits (${naps.filter((n) => n >= 1_000)})`);
  assert.ok(!naps.includes(W[2]), 'up again before the third');
  assert.equal(last.progress!.serverWaits, 2);

  // Down for good: the three waits, then the symbol fails (and the next run asks again).
  resetStore();
  setProbe(true, null);
  calls = [];
  naps.length = 0;
  hook = (c) => { if (c.params.unit === 'Minute') throw Object.assign(new Error('HTTP 500'), { response: { status: 500, headers: {}, data: { Message: 'Internal Server Error' } } }); };
  J.startFetch({ tier: 't1' });
  await J.researchIdle();
  row = S.getSymbol('SLOW')!;
  assert.equal(row.m15_status, 'failed');
  assert.equal(row.m15_done, 0);
  for (const w of JOB.M15_SERVER_WAITS_MS) assert.ok(naps.includes(w), `waited ${w / 1000} s`);
});
