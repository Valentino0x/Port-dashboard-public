import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; src/ modules only via await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-harness-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.STUDY_DB_PATH = path.join(dir, 'research', 'study.db');
process.env.TEN_EMA_DOCS_DIR = path.join(dir, 'docs');
process.env.ALERT_WEBHOOK_URL = '';
const REPO = path.resolve(__dirname, '..');

let C: typeof import('../src/research/ten-ema/calibrate');
let R: typeof import('../src/research/ten-ema/run');
let RD: typeof import('../src/research/ten-ema/results-db');
let S: typeof import('../src/research/ten-ema/stats');
let K: typeof import('../src/research/ten-ema/controls');
let P: typeof import('../src/research/ten-ema/prereg');
let X: typeof import('../src/research/ten-ema/context');
let U: typeof import('../src/research/ten-ema/universe');
let T: typeof import('../src/strategies/ten-ema');
let MH: typeof import('../src/util/market-hours');
let EW: typeof import('../src/util/et-wall');

before(async () => {
  C = await import('../src/research/ten-ema/calibrate');
  R = await import('../src/research/ten-ema/run');
  RD = await import('../src/research/ten-ema/results-db');
  S = await import('../src/research/ten-ema/stats');
  K = await import('../src/research/ten-ema/controls');
  P = await import('../src/research/ten-ema/prereg');
  X = await import('../src/research/ten-ema/context');
  U = await import('../src/research/ten-ema/universe');
  T = await import('../src/strategies/ten-ema');
  MH = await import('../src/util/market-hours');
  EW = await import('../src/util/et-wall');
});

type Daily = import('../src/research/store/pack').DailyLike;
type RBar = import('../src/research/store/pack').RBar;
type Source = import('../src/research/ten-ema/calibrate').CalibrationSource;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());

function sessions(from: string, n: number): string[] {
  const out: string[] = [];
  let d = MH.isTradingDay(from) ? from : MH.nextTradingDay(from);
  while (out.length < n) { out.push(d); d = MH.nextTradingDay(d); }
  return out;
}

/** A trending, regime-switching daily series (plenty of streaks and touches). */
function trending(seed: number, dates: string[], start = 60): Daily[] {
  const r = rng(seed);
  let c = start;
  let drift = 0.003;
  return dates.map((date, i) => {
    if (i % 40 === 0) drift = (r() - 0.4) * 0.012;
    const o = c * (1 + (r() - 0.5) * 0.01);
    c = Math.max(20, o * (1 + drift + (r() - 0.5) * 0.025));
    return { date, open: o, high: Math.max(o, c) * (1 + r() * 0.01), low: Math.min(o, c) * (1 - r() * 0.01), close: c, volume: 2e6 * (0.6 + r()) };
  });
}

/**
 * A driftless random walk, each bar's open / high / low / close read off a
 * path of `steps` small moves (so a bar's low is where the path went, and
 * after touching a level the path goes on from there: a martingale, as a
 * market is to the eye of the strategy). No edge anywhere by construction.
 */
function pathBar(r: () => number, start: number, sigma: number, steps: number): { o: number; h: number; l: number; c: number } {
  let x = start;
  let h = x;
  let l = x;
  const s = sigma / Math.sqrt(steps);
  for (let k = 0; k < steps; k++) {
    x *= Math.exp(s * gauss(r) - (s * s) / 2);
    if (x > h) h = x;
    if (x < l) l = x;
  }
  return { o: start, h, l, c: x };
}

function randomWalk(seed: number, dates: string[], start = 50): Daily[] {
  const r = rng(seed);
  let c = start;
  return dates.map((date) => {
    const b = pathBar(r, c, 0.018, 200);
    c = b.c;
    return { date, open: b.o, high: b.h, low: b.l, close: b.c, volume: 1.5e6 * (0.5 + r()) };
  });
}

/** 15-minute bars over the last `n` sessions (9:30–16:00 ET), and the daily bars they make. */
function intraday(seed: number, dates: string[], start = 80): { m15: RBar[]; daily: Daily[] } {
  const r = rng(seed);
  let c = start;
  let drift = 0.0006;
  const m15: RBar[] = [];
  const daily: Daily[] = [];
  dates.forEach((d, k) => {
    if (k % 6 === 0) drift = (r() - 0.45) * 0.003;
    let dayO = 0, dayH = -Infinity, dayL = Infinity, dayV = 0;
    for (let j = 0; j < 26; j++) {
      const t = EW.etWallToUtcMs(d, `${String(9 + Math.floor((30 + 15 * j) / 60)).padStart(2, '0')}:${String((30 + 15 * j) % 60).padStart(2, '0')}`);
      const o = c;
      c = Math.max(10, o * (1 + drift + (r() - 0.5) * 0.006));
      const h = Math.max(o, c) * (1 + r() * 0.002);
      const l = Math.min(o, c) * (1 - r() * 0.002);
      const v = 2e5 * (0.5 + r());
      m15.push({ t, o, h, l, c, v });
      if (j === 0) dayO = o;
      dayH = Math.max(dayH, h); dayL = Math.min(dayL, l); dayV += v;
    }
    daily.push({ date: d, open: dayO, high: dayH, low: dayL, close: c, volume: dayV });
  });
  return { m15, daily };
}

const DATES = () => sessions('2014-01-02', 2900);

let SYN: Source | null = null;
function synthetic(): Source {
  if (SYN) return SYN;
  const dates = DATES();
  const daily: Record<string, Daily[]> = {};
  const m15: Record<string, RBar[]> = {};
  const symbols: { symbol: string; kind: 'stock' | 'etf' | 'future' }[] = [];
  for (let i = 0; i < 22; i++) { const s = `QH${i}`; daily[s] = trending(500 + i, dates); symbols.push({ symbol: s, kind: 'stock' }); }
  // Two stocks with 15-minute bars over their last 90 sessions (their daily bars built from them there).
  for (const [k, s] of ['QHI0', 'QHI1'].entries()) {
    const head = trending(900 + k, dates.slice(0, dates.length - 90), 70);
    const tail = intraday(950 + k, dates.slice(dates.length - 90), head[head.length - 1].close);
    daily[s] = [...head, ...tail.daily];
    m15[s] = tail.m15;
    symbols.push({ symbol: s, kind: 'stock' });
  }
  daily.QHE = trending(77, dates, 120); symbols.push({ symbol: 'QHE', kind: 'etf' });
  daily.SPY = trending(78, dates, 200); symbols.push({ symbol: 'SPY', kind: 'etf' });
  daily['/ES'] = trending(79, dates, 3000); symbols.push({ symbol: '/ES', kind: 'future' });
  daily['/NQ'] = trending(80, dates, 9000); symbols.push({ symbol: '/NQ', kind: 'future' });
  SYN = C.memorySource({
    symbols, daily, m15, spy: daily.SPY,
    baskets: [{ name: 'Theme', tickers: ['QH0', 'QH1', 'QH2', 'QHI0'], source: 'test' }],
  });
  return SYN;
}

/** Driftless intraday random walks over the last n sessions, and the daily bars they make. */
function randomIntraday(seed: number, dates: string[], start: number): { m15: RBar[]; daily: Daily[] } {
  const r = rng(seed);
  let c = start;
  const m15: RBar[] = [];
  const daily: Daily[] = [];
  for (const d of dates) {
    let dayO = 0, dayH = -Infinity, dayL = Infinity, dayV = 0;
    for (let j = 0; j < 26; j++) {
      const t = EW.etWallToUtcMs(d, `${String(9 + Math.floor((30 + 15 * j) / 60)).padStart(2, '0')}:${String((30 + 15 * j) % 60).padStart(2, '0')}`);
      const b = pathBar(r, c, 0.004, 200);
      const o = b.o; const h = b.h; const l = b.l;
      c = b.c;
      const v = 3e5 * (0.5 + r());
      m15.push({ t, o, h, l, c, v });
      if (j === 0) dayO = o;
      dayH = Math.max(dayH, h); dayL = Math.min(dayL, l); dayV += v;
    }
    daily.push({ date: d, open: dayO, high: dayH, low: dayL, close: c, volume: dayV });
  }
  return { m15, daily };
}

function nullUniverse(): Source {
  const dates = DATES();
  const daily: Record<string, Daily[]> = {};
  const m15: Record<string, RBar[]> = {};
  const symbols: { symbol: string; kind: 'stock' | 'etf' }[] = [];
  for (let i = 0; i < 40; i++) { const s = `QN${i}`; daily[s] = randomWalk(7000 + i, dates); symbols.push({ symbol: s, kind: 'stock' }); }
  // 12 names with driftless 15-minute bars over their last 120 sessions.
  for (let i = 0; i < 12; i++) {
    const s = `QNI${i}`;
    const head = randomWalk(7100 + i, dates.slice(0, dates.length - 120), 80);
    const tail = randomIntraday(7200 + i, dates.slice(dates.length - 120), head[head.length - 1].close);
    daily[s] = [...head, ...tail.daily];
    m15[s] = tail.m15;
    symbols.push({ symbol: s, kind: 'stock' });
  }
  daily.SPY = randomWalk(6999, dates, 300);
  symbols.push({ symbol: 'SPY', kind: 'etf' });
  return C.memorySource({ symbols, daily, m15, spy: daily.SPY });
}

const FP = { specHash: 'a'.repeat(64), codeHash: 'b'.repeat(64), harnessHash: null, gitCommit: 'test' };
const quiet = () => {};
const openDb = (name: string) => RD.openStudyDb(path.join(dir, 'research', name));

/** Every column of a run's trade rows except ids, keyed and sorted, for comparisons across runs. */
function tradeRows(db: import('better-sqlite3').Database, runId: number, where = '1 = 1'): string[] {
  const rows = db.prepare(`SELECT * FROM rt_trades WHERE run_id = ? AND ${where}`).all(runId) as Record<string, unknown>[];
  return rows.map((r) => { const { id, run_id, ...rest } = r; void id; void run_id; return JSON.stringify(rest); }).sort();
}

test('synthetic end to end: trades on every timeframe, C1 and C2 filled in, the results build, and the report writes with every number checked', async () => {
  const db = openDb('e2e.db');
  const out = await R.runStudy({ mode: 'synthetic', source: synthetic(), studyDb: db, log: quiet, fingerprint: FP });
  assert.equal(out.status, 'done');
  const run = RD.getRun(db, out.runId)!;
  assert.equal(run.status, 'done');
  assert.equal(run.spec_hash, FP.specHash);
  const byTf = db.prepare("SELECT tf, COUNT(*) n FROM rt_trades WHERE run_id = ? AND set_name = 'primary' GROUP BY tf").all(out.runId) as { tf: string; n: number }[];
  for (const tf of ['15m', '60m', 'D', 'W', 'M']) assert.ok((byTf.find((x) => x.tf === tf)?.n ?? 0) > 0, `primary trades on ${tf}: ${JSON.stringify(byTf)}`);
  assert.ok((db.prepare("SELECT COUNT(*) n FROM rt_futures_trades WHERE run_id = ?").get(out.runId) as { n: number }).n > 0, 'futures in their own table');
  assert.ok((db.prepare("SELECT COUNT(*) n FROM rt_lite WHERE run_id = ? AND set_name = 'C1'").get(out.runId) as { n: number }).n > 0);
  assert.ok((db.prepare("SELECT COUNT(*) n FROM rt_lite WHERE run_id = ? AND set_name = 'variant'").get(out.runId) as { n: number }).n > 0);
  // Every C1 trade came after a run of 1–5 bars; every primary trade after 6+.
  const c1 = db.prepare("SELECT COUNT(*) n FROM rt_lite WHERE run_id = ? AND set_name = 'C1' AND ordinal <> 1").get(out.runId) as { n: number };
  assert.equal(c1.n, 0, 'C1 keeps ordinal-1 trades only');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM rt_trades WHERE run_id = ? AND set_name = 'primary' AND streak < 6").get(out.runId) as { n: number }).n, 0);
  // C2: matched, from another symbol, on the same session.
  const c2 = db.prepare(`SELECT t.symbol ts, t.tf, t.entry_time te, c.symbol cs, c.entry_time ce, c.slot FROM rt_c2 c JOIN rt_trades t ON t.id = c.trade_id WHERE c.run_id = ? AND c.tbl = 'trades'`).all(out.runId) as { ts: string; tf: string; te: string; cs: string; ce: string; slot: number }[];
  assert.ok(c2.length > 50, `controls: ${c2.length}`);
  for (const x of c2) {
    assert.notEqual(x.cs, x.ts, 'a control is another symbol');
    if (x.tf === 'D' || x.tf === 'W' || x.tf === 'M' || x.tf === 'Q') assert.equal(x.ce, x.te, 'the same session / period');
    else {
      assert.equal(x.ce.slice(0, 10), x.te.slice(0, 10), 'the same session');
      assert.ok(Math.abs(Date.parse(x.ce) - Date.parse(x.te)) < 3_600_000, 'the same hour bucket');
    }
    assert.ok(x.slot < T.SPEC.study.controls.c2Draws);
  }
  // Results, verdicts, the report.
  const { buildResults } = await import('../src/research/ten-ema/results');
  const r = await buildResults(db, out.runId, { now: new Date('2026-11-25T12:00:00Z') });
  assert.equal(r.evidence, false);
  assert.ok(r.stats.groups.some((g) => g.pool === 'stock' && g.tf === 'D'));
  assert.equal(r.stats.bh.pooled.cells, 70);
  const { writeReport } = await import('../src/research/ten-ema/report/pdf');
  const w = await writeReport(r, { outDir: path.join(dir, 'report-e2e'), db, source: synthetic(), pdf: false });
  assert.equal(w.check.unsupported.length, 0, w.check.context.join(' | '));
  assert.ok(w.check.checked > 500);
  const md = fs.readFileSync(w.md, 'utf8');
  assert.match(md, /SYNTHETIC DATA/);
  assert.match(md, /## The short answer/);
  assert.ok(w.csvRows > 0 && fs.readFileSync(w.csv!, 'utf8').split('\n')[0].includes('c2_r_net'));
});

test('null universe: driftless random walks, daily and intraday, give no "holds up" verdict, and the rule and its controls both make about 0R gross', async () => {
  const db = openDb('null.db');
  const out = await R.runStudy({ mode: 'synthetic', source: nullUniverse(), studyDb: db, log: quiet, fingerprint: FP, timeframes: ['15m', '60m', 'D', 'W', 'M', 'Q'], variants: false });
  const st = S.computeStats(S.loadGroups(db, out.runId, 'synthetic'), RD.getRun(db, out.runId)!);
  const d = st.groups.find((g) => g.pool === 'stock' && g.tf === 'D' && g.side === 'long')!;
  assert.ok(d.family.primary.pooled.n > 300, `daily long trades: ${d.family.primary.pooled.n}`);
  assert.ok(d.family.primary.pooled.c2.paired > 200, `matched: ${d.family.primary.pooled.c2.paired}`);
  const i15 = st.groups.filter((g) => g.pool === 'stock' && g.tf === '15m');
  assert.ok(i15.reduce((a, g) => a + g.family.primary.pooled.n, 0) > 300, 'intraday trades too');
  assert.deepEqual(st.summary.holdsUp, [], 'no cell holds up on random walks');
  assert.equal(st.bh.pooled.holdsUp, 0);
  for (const g of st.groups.filter((x) => x.family.primary.pooled.c2.paired >= 100)) assert.ok(Math.abs(g.family.primary.pooled.c2.t ?? 0) < 4, `${g.tf} ${g.side}: t ${g.family.primary.pooled.c2.t}`);
  // Gross R (before costs) about 0 for the rule and for its matched random entries, daily and intraday.
  const near0 = (xs: number[], what: string) => {
    const m = xs.reduce((a, x) => a + x, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
    assert.ok(xs.length > 100, `${what}: ${xs.length}`);
    assert.ok(Math.abs(m) < Math.max(0.06, (4 * sd) / Math.sqrt(xs.length)), `${what}: mean gross R ${m.toFixed(3)} (sd ${sd.toFixed(2)}, n ${xs.length})`);
  };
  for (const tfs of [['D', 'W', 'M', 'Q'], ['15m', '60m']]) {
    const inList = tfs.map((x) => `'${x}'`).join(',');
    near0((db.prepare(`SELECT r_gross FROM rt_trades WHERE run_id = ? AND tf IN (${inList})`).all(out.runId) as { r_gross: number }[]).map((x) => x.r_gross), `the rule ${tfs.join('/')}`);
    near0((db.prepare(`SELECT c.r_gross FROM rt_c2 c JOIN rt_trades t ON t.id = c.trade_id WHERE c.run_id = ? AND t.tf IN (${inList})`).all(out.runId) as { r_gross: number }[]).map((x) => x.r_gross), `its controls ${tfs.join('/')}`);
  }
});

test('truncation: every trade that closed before D is the same, flags and all, when the data after D is removed (daily and intraday)', async () => {
  const dates = DATES();
  for (const D of ['2019-06-28', dates[dates.length - 40]]) {
    const a = openDb(`trunc-a-${D}.db`);
    const full = await R.runStudy({ mode: 'synthetic', source: synthetic(), studyDb: a, log: quiet, fingerprint: FP, variants: false });
    const where = `exit_date < '${D}' AND exit_reason <> 'end-of-data'`;
    const before = tradeRows(a, full.runId, where);
    const b = openDb(`trunc-b-${D}.db`);
    const cut = await R.runStudy({ mode: 'synthetic', source: R.truncatedSource(synthetic(), D), studyDb: b, log: quiet, fingerprint: FP, variants: false });
    const after = tradeRows(b, cut.runId, where);
    assert.ok(before.length > 200, `trades closed before ${D}: ${before.length}`);
    assert.deepEqual(after, before);
    if (D !== '2019-06-28') {
      const intraday = before.filter((x) => /"tf":"(15m|60m|240m)"/.test(x)).length;
      assert.ok(intraday > 20, `intraday trades closed before ${D}: ${intraday}`);
    }
    // And the cut run never reads past D.
    assert.equal((b.prepare('SELECT COUNT(*) n FROM rt_trades WHERE run_id = ? AND (exit_date > ? OR entry_date > ?)').get(cut.runId, D, D) as { n: number }).n, 0);
  }
});

test('C2 is deterministic and order-free: the same draws on a second run, and offered in any order a primary keeps the same controls', async () => {
  const a = openDb('det-a.db');
  const ra = await R.runStudy({ mode: 'synthetic', source: synthetic(), studyDb: a, log: quiet, fingerprint: FP, timeframes: ['D', 'W'], variants: false });
  const key = (db: import('better-sqlite3').Database, id: number) => (db.prepare(`SELECT t.c2_key, c.slot, c.symbol, c.entry_time, c.r_net, c.priority FROM rt_c2 c JOIN rt_trades t ON t.id = c.trade_id
    WHERE c.run_id = ? ORDER BY t.c2_key, c.slot`).all(id) as unknown[]).map((x) => JSON.stringify(x));
  const c1 = (db: import('better-sqlite3').Database, id: number) => (db.prepare("SELECT symbol, tf, side, entry_date, r_net FROM rt_lite WHERE run_id = ? AND set_name = 'C1' ORDER BY symbol, tf, side, entry_date").all(id) as unknown[]).map((x) => JSON.stringify(x));
  const b = openDb('det-b.db');
  const rb = await R.runStudy({ mode: 'synthetic', source: synthetic(), studyDb: b, log: quiet, fingerprint: FP, timeframes: ['D', 'W'], variants: false });
  assert.deepEqual(key(b, rb.runId), key(a, ra.runId));
  assert.ok(key(a, ra.runId).length > 50);
  assert.deepEqual(c1(b, rb.runId), c1(a, ra.runId));
  // Order-free selection: a need offered the same candidates in reverse keeps the same slots.
  const offers = Array.from({ length: 60 }, (_, i) => ({ sym: `S${i}`, time: `2020-01-${String((i % 28) + 1).padStart(2, '0')}`, fills: i % 3 !== 0 }));
  const fill = (o: (typeof offers)[number]) => () => (o.fills ? { symbol: o.sym, entryTime: o.time, limit: 1, rNet: 0, rGross: 0, mfeR: 0, maeR: 0, bars: 1, exitReason: 'x' } : null);
  const n1 = new K.C2Need(1, 'trades', 'stock', 'D', 'long', 'cell', 1, 'P|D|long|2020-01-01', 'P');
  const n2 = new K.C2Need(1, 'trades', 'stock', 'D', 'long', 'cell', 1, 'P|D|long|2020-01-01', 'P');
  for (const o of offers) n1.offer(K.c2Priority(n1.hp, K.candidateHash(o.sym, o.time)), fill(o));
  for (const o of offers.slice().reverse()) n2.offer(K.c2Priority(n2.hp, K.candidateHash(o.sym, o.time)), fill(o));
  assert.deepEqual(n1.slots.map((s) => s.out.symbol), n2.slots.map((s) => s.out.symbol));
  assert.equal(n1.slots.length, T.SPEC.study.controls.c2Draws);
  assert.ok(n1.slots.every((s) => offers.find((o) => o.sym === s.out.symbol)!.fills), 'only filled candidates are kept');
  // Priorities look uniform.
  const ps = Array.from({ length: 4000 }, (_, i) => K.c2Priority(K.primaryHash(`k${i % 7}`), K.candidateHash(`c${i}`, 't')));
  const meanP = ps.reduce((x, y) => x + y, 0) / ps.length;
  assert.ok(meanP > 0.47 && meanP < 0.53 && ps.every((p) => p >= 0 && p < 1), `mean ${meanP}`);
});

test('BH: Benjamini-Hochberg q-values match the textbook (R p.adjust "BH")', () => {
  const q = S.bhAdjust([0.01, 0.04, 0.03, 0.005, 0.2]);
  assert.deepEqual(q.map((x) => Math.round(x * 1e6) / 1e6), [0.025, 0.05, 0.05, 0.025, 0.2]);
  assert.deepEqual(S.bhAdjust([1, 1, 1]), [1, 1, 1]);
  const q2 = S.bhAdjust([0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205, 0.212, 0.216]);
  assert.deepEqual(q2.map((x) => Math.round(x * 1e4) / 1e4), [0.01, 0.04, 0.084, 0.084, 0.084, 0.1, 0.1057, 0.216, 0.216, 0.216]);
  assert.ok(Math.abs(S.pTwoSided(1.959964) - 0.05) < 1e-5);
  assert.equal(S.pTwoSided(null), 1);
});

test('BH: an unjudgeable cell enters with p = 1 and never moves the others (the reviewer\'s M short + theme leader, n 5, t 12)', () => {
  const base = S.cellStats([], [], 'D');
  const cell = (tf: string, paired: number, t: number, ci: [number, number] | null) => ({ ...base, n: paired, meanR: 0.3, years: { counted: 6, agree: 6 }, c2: { ...base.c2, paired, t, ci }, p: S.pOneSidedT(t, 40) });
  const mk = (withTiny: boolean) => {
    const results = ['D', 'W'].map((tf) => ({
      pool: 'stock', tf, side: 'long', combined: {}, exploratory: [], marginal: [], coverage: { primary: 0, withC2: 0, symbols: 0, firstEntry: null, lastEntry: null },
      family: Object.fromEntries(T.SPEC.study.family.sets.map((set) => [set, Object.fromEntries(['discovery', 'confirm', 'holdout', 'pooled'].map((smp) => [smp, cell(tf, 400, 2.9, [0.01, 0.2])]))])),
    }));
    if (withTiny) {
      results.push({
        pool: 'stock', tf: 'M', side: 'short', combined: {}, exploratory: [], marginal: [], coverage: { primary: 0, withC2: 0, symbols: 0, firstEntry: null, lastEntry: null },
        family: Object.fromEntries(T.SPEC.study.family.sets.map((set) => [set, Object.fromEntries(['discovery', 'confirm', 'holdout', 'pooled'].map((smp) => [smp, set === 'primary+themeLeader' ? cell('M', 5, 12, [0.5, 2]) : cell('M', 0, null as never, null)]))])),
      });
    }
    return S.finalizeStats(results as never, { id: 1, mode: 'synthetic' });
  };
  const without = mk(false);
  const withTiny = mk(true);
  const qOf = (st: ReturnType<typeof mk>) => st.groups.filter((g) => g.tf !== 'M').flatMap((g) => T.SPEC.study.family.sets.map((set) => g.family[set].pooled.q));
  assert.deepEqual(qOf(withTiny), qOf(without), 'the tiny cell changed nobody\'s q');
  const tiny = withTiny.groups.find((g) => g.tf === 'M')!.family['primary+themeLeader'].pooled;
  assert.equal(tiny.q, 1);
  assert.equal(tiny.verdict, 'too few to judge');
  // The t's p uses Student's t with clusters − 1 degrees of freedom.
  assert.ok(Math.abs(S.pOneSidedT(2.015, 5) - 0.05) < 0.001, `${S.pOneSidedT(2.015, 5)}`);
  assert.ok(Math.abs(S.pOneSidedT(1.645, 1e6) - 0.05) < 0.001);
  assert.equal(S.pOneSidedT(null, 10), 1);
});

test('the verdict: t vs C2 (one-sided), its month-block bootstrap interval, years, net R, n and q; the beat rate never decides', () => {
  const base = S.cellStats([], [], 'D');
  const cell = (over: Partial<import('../src/research/ten-ema/stats').CellStats> & { t?: number; z?: number; ci?: [number, number] | null; paired?: number }) => ({
    ...base, n: 500, meanR: 0.2, years: { counted: 6, agree: 5 }, ...over,
    c2: { ...base.c2, paired: over.paired ?? 500, t: over.t ?? 3, ci: over.ci === undefined ? [0.02, 0.2] as [number, number] : over.ci, z: over.z ?? 0, beatPct: 50 },
  });
  assert.equal(S.provisionalVerdict(cell({}), 'D', 0.05), 'holds up');
  assert.equal(S.provisionalVerdict(cell({ z: -9 }), 'D', 0.05), 'holds up', 'the beat rate is descriptive only');
  assert.equal(S.provisionalVerdict(cell({ t: 0, z: 9 }), 'D', 0.05), 'no edge', 'a high beat rate at zero excess is no edge');
  assert.equal(S.provisionalVerdict(cell({}), 'D', 0.2), 'no edge', 'q');
  assert.equal(S.provisionalVerdict(cell({ t: 2.4 }), 'D', 0.05), 'no edge', 't');
  assert.equal(S.provisionalVerdict(cell({ ci: [-0.01, 0.2] }), 'D', 0.05), 'no edge', 'the interval reaches 0');
  assert.equal(S.provisionalVerdict(cell({ ci: null }), 'D', 0.05), 'too few to judge', 'no interval');
  assert.equal(S.provisionalVerdict(cell({ meanR: -0.01 }), 'D', 0.05), 'no edge', 'net R');
  assert.equal(S.provisionalVerdict(cell({ years: { counted: 6, agree: 3 } }), 'D', 0.05), 'no edge', 'years');
  assert.equal(S.provisionalVerdict(cell({ years: { counted: 2, agree: 2 } }), 'D', 0.05), 'no edge', 'too few years');
  assert.equal(S.provisionalVerdict(cell({ paired: 99 }), 'D', 0.05), 'too few to judge', 'n');
  assert.equal(S.provisionalVerdict(cell({ paired: 31 }), 'M', 0.05), 'holds up', 'monthly needs 30');
  assert.equal(S.provisionalVerdict(cell({ t: -3, ci: [-0.3, -0.05] }), 'D', 0.05), 'worse than random');
  assert.equal(S.provisionalVerdict(cell({}), 'D', null), 'no edge', 'no BH yet, no verdict');
  // p is one-sided on t.
  assert.ok(Math.abs(S.pOneSided(1.644854) - 0.05) < 1e-5);
  assert.ok(S.pOneSided(-3) > 0.99);
  // The block bootstrap: seeded, month blocks, about the clustered mean.
  const months = Array.from({ length: 60 }, (_, i) => ({ key: `m${String(i).padStart(2, '0')}`, sum: (i % 7) - 2, count: 3 }));
  const ci = S.blockBootstrapCi(months, { reps: 2000, level: 0.95, seed: 'x' })!;
  const mu = months.reduce((x, m) => x + m.sum, 0) / months.reduce((x, m) => x + m.count, 0);
  assert.ok(ci[0] < mu && mu < ci[1], `${ci} around ${mu}`);
  assert.deepEqual(S.blockBootstrapCi(months.slice().reverse(), { reps: 2000, level: 0.95, seed: 'x' }), ci, 'order-free');
  assert.equal(S.blockBootstrapCi(months.slice(0, 1), { reps: 100, level: 0.95, seed: 'x' }), null);
});

test('a real cell: the beat rate sits far from 50% at zero mean excess, and the verdict ignores it', () => {
  // Trend-following shape: 4 small losses for every big win (mean 0), against controls at about 0: beat 20%, excess 0.
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: i, set: 'primary', variant: 'primary', symbol: `S${i % 30}`, sample: 'discovery' as const, year: 2000 + (i % 10), month: `${2000 + (i % 10)}-${String((i % 12) + 1).padStart(2, '0')}`,
    entryDate: '2000-01-03', exitDate: '2000-01-05', rNet: i % 5 === 0 ? 1 : -0.25, mfeR: 1, maeR: -0.5, bars: 3, ordinal: 1, tsf: 1, htf3: 1, htf1: 1,
    quiet: 0, rsLeader: 0, themeLeader: 0, spy200: 1, elig: 1, elig20: 1, eligNoGuard: 1, exitReason: 'close-through', rGross: i % 5 === 0 ? 1 : -0.25,
    c2: Math.floor(i / 5) % 2 ? 0.01 : -0.01, c2Tier: 1, c2Gross: 0, c2EmaDist: 0, c2T1: Math.floor(i / 5) % 2 ? 0.01 : -0.01, c2All: [],
  }));
  const c = S.cellStats(rows, [], 'D', 'demo');
  assert.ok(Math.abs(c.c2.meanExcess as number) < 1e-9, `mean excess ${c.c2.meanExcess}`);
  assert.ok(Math.abs((c.c2.beatPct as number) - 20) < 1e-9, `beat ${c.c2.beatPct}`);
  assert.ok((c.c2.z as number) < -2.5, `z ${c.c2.z}`);
  assert.ok(Math.abs(c.c2.t as number) < 1, `t ${c.c2.t}`);
  assert.ok(c.c2.ci && c.c2.ci[0] < 0 && c.c2.ci[1] > 0, 'the interval spans 0');
  assert.equal(S.provisionalVerdict(c, 'D', 0.01), 'no edge');
});

test('confirm and holdout gates: three pinned hashes, VERDICTS.md once (an override is recorded, every superseded section carried forward), a complete run over a complete store (functions and the CLI)', async () => {
  const docs = path.join(dir, 'docs-gate');
  const fp = P.studyFingerprint();
  assert.match(fp.harnessHash, /^[0-9a-f]{64}$/);
  assert.match(P.confirmGate(docs, fp).reason as string, /SPEC\.json is missing/);
  P.writeSpecJson(docs, fp);
  assert.equal((JSON.parse(fs.readFileSync(path.join(docs, 'SPEC.json'), 'utf8')) as { harnessHash: string }).harnessHash, fp.harnessHash);
  assert.match(P.confirmGate(docs, fp).reason as string, /PREREG\.md is missing/);
  const pre = (h: Partial<typeof fp>) => fs.writeFileSync(path.join(docs, 'PREREG.md'), `- specHash: \`${h.specHash}\`\n- codeHash: \`${h.codeHash}\`\n- harnessHash: \`${h.harnessHash}\`\n`);
  pre({ ...fp, codeHash: '0'.repeat(64) });
  assert.match(P.confirmGate(docs, fp).reason as string, /PREREG\.md codeHash/);
  pre({ ...fp, harnessHash: '0'.repeat(64) });
  assert.match(P.confirmGate(docs, fp).reason as string, /PREREG\.md harnessHash/);
  pre(fp);
  assert.deepEqual(P.confirmGate(docs, fp), { ok: true, reason: null });
  assert.match(P.confirmGate(docs, { ...fp, harnessHash: 'c'.repeat(64) }).reason as string, /harnessHash/);
  assert.match(P.holdoutGate(docs, fp).reason as string, /VERDICTS\.md is missing/);
  // VERDICTS.md: a complete confirm run over a complete store unlocks the holdout; anything less doesn't.
  const full = { mode: 'confirm', split: 'eval', lastDate: '2025-06-30', timeframes: [...T.TIMEFRAMES], symbols: null, limit: null, variants: true };
  const studyFile = path.join(dir, 'research', 'gate-study.db');
  const rec = (over: Partial<import('../src/research/ten-ema/prereg').VerdictsRecord>) => ({
    format: 'ten-ema-verdicts/2' as const, runId: 7, studyDb: studyFile, writtenAt: '2026-11-26T00:00:00Z', specHash: fp.specHash, codeHash: fp.codeHash, harnessHash: fp.harnessHash,
    params: full, store: { ready: true, pending: 0, incomplete: [], failed: ['ZZZ (15m refused)'], byStatus: { 'daily ok': 9 } },
    inputs: { baskets: 'e'.repeat(64), basketCount: 3, names: 'f'.repeat(64), nameCount: 2 }, attempts: [],
    holdsUp: ['stock|D|long|primary'], cells: [{ pool: 'stock', tf: 'D', side: 'long', set: 'primary', discovery: 'holds up', confirm: 'holds up', verdict: 'holds up' }], ...over,
  });
  P.writeVerdicts(rec({ params: { ...full, limit: 10 } }), docs);
  assert.match(P.holdoutGate(docs, fp).reason as string, /partial confirm run/);
  assert.match(P.confirmGate(docs, fp).reason as string, /already exists/, 'a second confirm needs an override');
  assert.throws(() => P.writeVerdicts(rec({}), docs), /override/);
  P.writeVerdicts(rec({ runId: 8, store: { ready: false, pending: 12, incomplete: ['A (15m pending)'], failed: [], byStatus: { '15m pending': 12 } } }), docs, { override: 'the first run was partial', now: new Date('2026-11-27T00:00:00Z') });
  assert.match(P.holdoutGate(docs, fp).reason as string, /still downloading/);
  P.writeVerdicts(rec({ runId: 9 }), docs, { override: 'the store finished', now: new Date('2026-11-28T00:00:00Z') });
  const text = fs.readFileSync(path.join(docs, 'VERDICTS.md'), 'utf8');
  assert.match(text, /2026-11-27T00:00:00.000Z: run 8 replaced the verdicts above\. Reason: the first run was partial/);
  assert.match(text, /2026-11-28T00:00:00.000Z: run 9 replaced the verdicts above\. Reason: the store finished/);
  // Three runs: both earlier verdicts sections are carried forward, newest first, each with its own table; only the current record reads.
  assert.equal(text.split('\n## Superseded\n').length, 2, 'one Superseded section');
  assert.equal(text.split('\n## Overrides\n').length, 2, 'one Overrides section');
  const s8 = text.indexOf('### The verdicts of run 8,');
  const s7 = text.indexOf('### The verdicts of run 7,');
  assert.ok(s8 > 0 && s7 > s8, 'run 8 then run 7, both kept');
  assert.equal((text.match(/\| stock \| D \| long \| primary \|/g) ?? []).length, 3, 'all three tables');
  assert.equal((text.match(/\(record superseded\)/g) ?? []).length, 2);
  assert.match(text.slice(s7), /Written by the confirm run 7/);
  assert.match(text.slice(s8, s7), /Written by the confirm run 8/);
  assert.equal(P.readVerdicts(docs)?.runId, 9, 'the current record is the newest');
  assert.deepEqual(P.confirmGate(docs, fp, { override: 'again' }), { ok: true, reason: null });
  assert.deepEqual(P.holdoutGate(docs, fp), { ok: true, reason: null, record: P.readVerdicts(docs) });
  assert.match(P.holdoutGate(docs, { ...fp, codeHash: 'd'.repeat(64) }).reason as string, /differs|other hashes/);
  assert.throws(() => P.writeVerdicts(rec({ params: { ...full, mode: 'dev' } }), path.join(dir, 'docs-x')), /only a confirm run/);
  // The holdout reads only the study file VERDICTS.md names, where the run is done, with the same baskets and name map.
  assert.match(P.holdoutGate(docs, fp, { dbPath: path.join(dir, 'other.db') }).reason as string, /not in .*other\.db/);
  const gdb = RD.openStudyDb(studyFile);
  const addRun = (mode: string, status: string, h = fp) => Number(gdb.prepare(`INSERT INTO rt_runs (mode, status, started_at, spec_version, spec_hash, code_hash, harness_hash, params, params_key)
    VALUES (?, ?, '2026-11-26T00:00:00Z', 4, ?, ?, ?, '{}', ?)`).run(mode, status, h.specHash, h.codeHash, h.harnessHash, `${mode}-${status}-${Math.random()}`).lastInsertRowid);
  assert.match(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile }).reason as string, /holds as missing/);
  for (let k = 0; k < 9; k++) addRun('dev', 'done');
  gdb.prepare("UPDATE rt_runs SET mode = 'confirm' WHERE id = 9").run();
  const inputs = { baskets: 'e'.repeat(64), basketCount: 3, names: 'f'.repeat(64), nameCount: 2 };
  assert.match(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs: { ...inputs, baskets: '1'.repeat(64) } }).reason as string, /changed since: the theme baskets \(then 3,/);
  assert.match(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs: { ...inputs, names: '2'.repeat(64), nameCount: 5 } }).reason as string, /changed since: the name map the leveraged \/ inverse rule reads \(then 2 names/);
  assert.equal(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs }).ok, true);
  // A holdout runs once too: an attempt marker, or an earlier holdout run in the file, needs an override; resuming that very run doesn't.
  const hid = addRun('holdout', 'stopped');
  P.recordAttempt(docs, { mode: 'holdout', runId: hid, studyDb: studyFile, startedAt: '2026-11-29T00:00:00Z', ...fp, override: null, verdictsRunId: 9 }, { resumed: false });
  const resumes = P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs });
  assert.equal(resumes.ok, true);
  assert.equal(resumes.resumes, hid, 'resuming the stopped run is the same attempt');
  assert.match(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs, resume: false }).reason as string, /holdout run is made once/);
  P.recordAttempt(docs, { mode: 'holdout', runId: hid, studyDb: studyFile, startedAt: '2026-11-29T00:00:00Z', ...fp, override: null, verdictsRunId: 9 }, { resumed: true, now: new Date('2026-11-29T06:00:00Z') });
  assert.deepEqual(P.readAttempts(docs).find((a) => a.runId === hid)?.resumedAt, ['2026-11-29T06:00:00.000Z']);
  gdb.prepare("UPDATE rt_runs SET status = 'done' WHERE id = ?").run(hid);
  assert.match(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs }).reason as string, new RegExp(`run ${hid} in .*started 2026-11-29`), 'a finished holdout is never re-run without an override');
  assert.equal(P.holdoutGate(docs, fp, { db: gdb, dbPath: studyFile, inputs, override: 'the store was healed' }).ok, true);
  // A confirm: a marker written at its start blocks the next one even with no VERDICTS.md and nothing in this study file.
  const docs2 = path.join(dir, 'docs-gate2');
  P.writeSpecJson(docs2, fp);
  fs.copyFileSync(path.join(docs, 'PREREG.md'), path.join(docs2, 'PREREG.md'));
  P.recordAttempt(docs2, { mode: 'confirm', runId: 3, studyDb: path.join(dir, 'elsewhere.db'), startedAt: '2026-11-26T01:00:00Z', ...fp, override: null, verdictsRunId: null }, { resumed: false });
  const blocked = P.confirmGate(docs2, fp, { db: gdb, dbPath: studyFile });
  assert.match(blocked.reason as string, /confirm run is made once.*run 3 in .*elsewhere\.db/);
  assert.equal(P.confirmGate(docs2, fp, { db: gdb, dbPath: studyFile, override: 'the first was on a scratch file' }).ok, true);
  assert.equal(P.confirmAttempts(docs2, gdb, studyFile).length, 2, 'the marker and the study file\'s confirm run 9');
  gdb.close();
  // The report and publish gate: never a dryrun, an unfinished evaluation run, a confirm run VERDICTS.md doesn't name, another study file, or TEN_EMA_DOCS_DIR.
  const v9 = P.readVerdicts(docs);
  const ctx = { dbPath: studyFile, configuredDbPath: studyFile, verdicts: v9, docs: { ok: true, reason: null } };
  assert.match(P.reportGate({ id: 2, mode: 'dryrun', status: 'done', params: '{}' }, ctx).reason as string, /dryrun/);
  assert.equal(P.reportGate({ id: 2, mode: 'dev', status: 'stopped', params: '{}' }, ctx).ok, true, 'dev runs say they are not evidence');
  assert.match(P.reportGate({ id: 9, mode: 'confirm', status: 'stopped', params: '{}' }, ctx).reason as string, /stopped.*partial one never/);
  assert.match(P.reportGate({ id: 8, mode: 'confirm', status: 'done', params: '{}' }, ctx).reason as string, /records confirm run 9.*not run 8/);
  assert.equal(P.reportGate({ id: 9, mode: 'confirm', status: 'done', params: '{}' }, ctx).ok, true);
  assert.match(P.reportGate({ id: 9, mode: 'confirm', status: 'done', params: '{}' }, { ...ctx, dbPath: path.join(dir, 'x.db') }).reason as string, /not the configured one/);
  assert.match(P.reportGate({ id: 9, mode: 'confirm', status: 'done', params: '{}' }, { ...ctx, docs: undefined }).reason as string, /TEN_EMA_DOCS_DIR/);
  assert.equal(P.reportGate({ id: 12, mode: 'holdout', status: 'done', params: { verdictsRunId: 9 } }, ctx).ok, true);
  assert.match(P.reportGate({ id: 12, mode: 'holdout', status: 'done', params: { verdictsRunId: 8 } }, ctx).reason as string, /judged confirm run 8/);
  assert.match(P.reportGate({ id: 9, mode: 'confirm', status: 'done', params: '{}' }, { ...ctx, verdicts: null }).reason as string, /no VERDICTS\.md record/);
  assert.match(P.officialDocsGate().reason as string, /TEN_EMA_DOCS_DIR/, 'the tests point it elsewhere');
  // The store's readiness, from rb_symbols: daily ok, 15-minute tier symbols ok AND paged to their floor, or a listed failure.
  const row = (symbol: string, dailyStatus: string, tier: string | null, m15Status: string, m15Done: number) => ({ symbol, kind: 'stock', tier, dailyStatus, m15Status, m15Done });
  const okStore = P.storeReadiness([row('A', 'ok', 't1', 'ok', 1), row('B', 'ok', null, 'pending', 0), row('C', 'refused', 't2', 'failed', 0)]);
  assert.deepEqual(okStore, { ready: true, pending: 0, incomplete: [], failed: ['C (15m failed)', 'C (daily refused)'], byStatus: { 'daily ok': 2, 'daily refused': 1, '15m ok': 1, '15m failed': 1 } });
  const notYet = P.storeReadiness([row('A', 'ok', 't1', 'ok', 0), row('B', 'pending', null, 'pending', 0), row('C', 'ok', 't2', 'pending', 0)]);
  assert.equal(notYet.ready, false);
  assert.deepEqual(notYet.incomplete, ['A (15m ok, not paged to its floor)', 'B (daily pending)', 'C (15m pending)']);
  assert.match(P.storeNotReady(notYet), /3 planned symbols unfinished \(A \(15m ok, not paged to its floor\)/);
  assert.equal(P.storeReadiness([]).ready, false, 'no rows is not ready');
  // A confirm or holdout run refuses partial parameters on its own; a holdout needs the record's run id.
  assert.match(R.confirmCompleteness({ limit: 5 }) as string, /--limit/);
  assert.match(R.confirmCompleteness({ timeframes: ['D'] }) as string, /--tf/);
  assert.equal(R.confirmCompleteness({}), null);
  assert.match(R.evaluationCompleteness('holdout', { symbols: ['A'] }) as string, /a holdout run covers .*--symbols/);
  assert.equal(P.completeParams({ ...full, mode: 'holdout' }, 'holdout'), true);
  assert.equal(P.completeParams({ ...full, mode: 'holdout', limit: 3 }, 'holdout'), false);
  await assert.rejects(R.runStudy({ mode: 'confirm', source: synthetic(), studyDb: openDb('partial.db'), log: quiet, fingerprint: FP, variants: false }), /--no-variants/);
  await assert.rejects(R.runStudy({ mode: 'holdout', source: synthetic(), studyDb: openDb('partial.db'), log: quiet, fingerprint: FP, timeframes: ['D'] }), /holdout refused: .*--tf/);
  await assert.rejects(R.runStudy({ mode: 'holdout', source: synthetic(), studyDb: openDb('partial.db'), log: quiet, fingerprint: FP }), /verdictsRunId/);
  // The CLI refuses before it opens anything: TEN_EMA_DOCS_DIR is set here.
  const empty = path.join(dir, 'docs-empty');
  fs.mkdirSync(empty, { recursive: true });
  const env = { ...process.env, TEN_EMA_DOCS_DIR: empty, RESEARCH_DB_PATH: path.join(dir, 'none', 'bars.db'), STUDY_DB_PATH: path.join(dir, 'cli-study.db') };
  for (const mode of ['confirm', 'holdout']) {
    const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/research/ten-ema.ts', '--mode', mode], { cwd: REPO, encoding: 'utf8', env });
    assert.equal(res.status, 3, `${mode}: ${res.stderr}`);
    assert.match(res.stderr, new RegExp(`${mode} refused: TEN_EMA_DOCS_DIR`));
  }
  // Another study file than the configured one is refused too (the official docs folder, for this check only).
  const other = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/research/ten-ema.ts', '--mode', 'confirm', '--study-db', path.join(dir, 'scratch-study.db')], {
    cwd: REPO, encoding: 'utf8', env: { ...env, TEN_EMA_DOCS_DIR: '' },
  });
  assert.equal(other.status, 3, other.stderr);
  assert.match(other.stderr, /confirm refused: the study file in use .* is not the configured one/);
  assert.ok(!fs.existsSync(path.join(dir, 'none')), 'no store opened or created');
  assert.ok(!fs.existsSync(path.join(dir, 'cli-study.db')) && !fs.existsSync(path.join(dir, 'scratch-study.db')), 'no study file created');
});

test('the harness hash covers the harness, the bar plumbing and the indicators, not the report rendering', async () => {
  const H = await import('../src/research/ten-ema/harness-hash');
  const files = H.harnessFiles();
  for (const f of ['src/research/ten-ema/stats.ts', 'src/research/ten-ema/controls.ts', 'src/research/ten-ema/context.ts', 'src/research/ten-ema/universe.ts', 'src/research/ten-ema/bad-bars.ts',
    'src/research/ten-ema/run.ts', 'src/research/ten-ema/results.ts', 'src/research/ten-ema/walkforward.ts', 'src/research/store/resample.ts', 'src/ideas/indicators.ts', 'src/jack/event-study.ts', 'scripts/research/ten-ema.ts',
    'src/research/fetch/tiers.ts', 'src/calendar/mechanics.ts', 'src/research/ten-ema/prereg.ts', 'src/research/ten-ema/publish.ts']) {
    assert.ok(files.includes(f), f);
  }
  assert.ok(!files.some((f) => f.includes('/report/')), 'rendering is out');
  assert.equal(H.harnessHash(), H.harnessHash());
});

test('resume: a run stopped part way (or by Ctrl-C) finishes where it stopped, with the same symbols, as-of date and rows as an uninterrupted run', async () => {
  const a = openDb('resume-a.db');
  const opts = { mode: 'synthetic' as const, source: synthetic(), studyDb: a, log: quiet, fingerprint: FP, timeframes: ['D', 'W', 'M'] as import('../src/strategies/ten-ema').Timeframe[], variants: false };
  const first = await R.runStudy({ ...opts, stopAfter: 5 });
  assert.equal(first.status, 'stopped');
  assert.equal(RD.getRun(a, first.runId)!.status, 'stopped');
  assert.equal(RD.doneSymbols(a, first.runId, 'trades').size, 5);
  const pinned = RD.getRun(a, first.runId)!;
  assert.ok(pinned.as_of && JSON.parse(pinned.symbols!).length > 20, 'the symbols and the as-of date are pinned');
  // Ctrl-C: shouldStop after a few symbols.
  let calls = 0;
  const second = await R.runStudy({ ...opts, shouldStop: () => ++calls > 3 });
  assert.equal(second.status, 'stopped');
  assert.equal(second.runId, first.runId);
  const third = await R.runStudy(opts);
  assert.equal(third.resumed, true);
  assert.equal(third.runId, first.runId);
  assert.equal(third.status, 'done');
  assert.equal(RD.getRun(a, first.runId)!.symbols, pinned.symbols, 'the same symbol list');
  assert.equal(RD.getRun(a, first.runId)!.as_of, pinned.as_of);
  const b = openDb('resume-b.db');
  const whole = await R.runStudy({ ...opts, studyDb: b });
  assert.deepEqual(tradeRows(a, first.runId), tradeRows(b, whole.runId));
  // A finished run is not resumed: the next one is new; and failed runs are never the latest.
  const fourth = await R.runStudy({ ...opts, symbols: ['QH0', 'QH1'] });
  assert.notEqual(fourth.runId, first.runId);
  a.prepare("UPDATE rt_runs SET status = 'failed', mode = 'dev' WHERE id = ?").run(fourth.runId);
  assert.equal(RD.latestRun(a, ['dev']), null);
});

test('walk-forward: a trade counts as prior for year Y only once it AND its matched control have exited before Y-01-01', async () => {
  const WF = await import('../src/research/ten-ema/walkforward');
  const mkRow = (id: number, entry: string, exit: string, r: number, c2: number, c2Exit: string | null = null) => ({
    id, set: 'primary', variant: 'primary', symbol: `S${id % 7}`, sample: 'discovery' as const, year: Number(entry.slice(0, 4)), month: entry.slice(0, 7),
    entryDate: entry, exitDate: exit, rNet: r, rGross: r, mfeR: 0, maeR: 0, bars: 5, ordinal: 1, tsf: 1, htf3: 1, htf1: 1, quiet: 0, rsLeader: 0, themeLeader: 0,
    spy200: 1, elig: 1, elig20: 1, eligNoGuard: 1, exitReason: 'close-through', c2, c2Tier: 1, c2Gross: c2, c2EmaDist: 0, c2ExitDate: c2Exit, c2T1: c2, c2All: [c2],
  });
  // 2020: 40 trades entered in 2020; 30 exit in 2020 (excess +1), 10 exit in 2021 (excess −5 each). 2021: 40 more.
  const rows = [];
  let id = 0;
  for (let k = 0; k < 30; k++) rows.push(mkRow(id++, `2020-${String((k % 11) + 1).padStart(2, '0')}-10`, `2020-${String((k % 11) + 1).padStart(2, '0')}-20`, 1 + (k % 3) * 0.2, 0));
  for (let k = 0; k < 10; k++) rows.push(mkRow(id++, '2020-12-15', '2021-02-01', -5, 0));
  for (let k = 0; k < 40; k++) rows.push(mkRow(id++, `2021-${String((k % 11) + 1).padStart(2, '0')}-10`, `2021-${String((k % 11) + 1).padStart(2, '0')}-20`, 0.5, 0));
  const wf = WF.walkForward({ pool: 'stock', tf: 'D', side: 'long', rows, variants: new Map() }, 'synthetic');
  const pick2021 = wf.picks.find((x) => x.year === 2021);
  assert.ok(pick2021, 'a pick for 2021 from the 30 trades that had exited');
  // Had the 10 trades still open on Jan 1 counted, the prior excess would be (30 − 50) / 40 < 0 and its t negative.
  assert.ok((pick2021!.priorT ?? 0) > 0, `prior t ${pick2021!.priorT}`);
  // The same 30 good trades, but 15 of their controls still open on Jan 1: only 15 are known, under the 30 a pick needs.
  const late = rows.map((r, k) => (k < 15 ? { ...r, c2ExitDate: '2021-01-05' } : r));
  assert.equal(WF.knownAt(late[0]), '2021-01-05', 'known when the later of the two exits');
  assert.equal(WF.knownAt(late[20]), late[20].exitDate);
  const wf2 = WF.walkForward({ pool: 'stock', tf: 'D', side: 'long', rows: late, variants: new Map() }, 'synthetic');
  assert.equal(wf2.picks.find((x) => x.year === 2021), undefined, 'controls still open on Jan 1 keep their trades out of the prior data');
});

test('bad prices: a symbol with bad bars in 2002 is used from after its last bad bar, its trades never span one, and one left with nothing is out', async () => {
  const dates = sessions('1998-01-02', 3000);
  const daily: Record<string, Daily[]> = {};
  const symbols: { symbol: string; kind: 'stock' | 'etf' }[] = [];
  for (let i = 0; i < 12; i++) { daily[`QB${i}`] = trending(4000 + i, dates); symbols.push({ symbol: `QB${i}`, kind: 'stock' }); }
  // QBAD: two bad bars in 2002 (a zero close, a negative low).
  const bad = trending(4100, dates).map((b) => ({ ...b }));
  const i1 = dates.indexOf(dates.find((d) => d >= '2002-03-15')!);
  const i2 = dates.indexOf(dates.find((d) => d >= '2002-07-10')!);
  bad[i1].close = 0;
  bad[i2].low = -1;
  daily.QBAD = bad; symbols.push({ symbol: 'QBAD', kind: 'stock' });
  // QEND: a bad bar ten sessions before its end: nothing usable left.
  const end = trending(4200, dates).map((b) => ({ ...b }));
  end[dates.length - 10].open = Number.NaN;
  daily.QEND = end; symbols.push({ symbol: 'QEND', kind: 'stock' });
  // QM15: daily fine, one bad 15-minute bar in 2005: its daily bars are cut there too.
  daily.QM15 = trending(4300, dates);
  symbols.push({ symbol: 'QM15', kind: 'stock' });
  const s05 = dates.find((d) => d >= '2005-06-01')!;
  const t05 = EW.etWallToUtcMs(s05, '10:00');
  const m15 = { QM15: [{ t: t05 - 900_000, o: 10, h: 10.1, l: 9.9, c: 10, v: 1e5 }, { t: t05, o: 10, h: 10.1, l: 0, c: 10, v: 1e5 }] };
  daily.SPY = trending(4099, dates, 200); symbols.push({ symbol: 'SPY', kind: 'etf' });
  const src = C.memorySource({ symbols, daily, m15, spy: daily.SPY });
  const cut = dates[i2];
  const cuts = new Map((src.badBars?.() ?? []).map((x) => [x.symbol, x]));
  assert.equal(cuts.get('QBAD')?.cut, cut);
  assert.equal(cuts.get('QBAD')?.dailyBad, 2);
  assert.equal(cuts.get('QBAD')?.usableFrom, dates[i2 + 1]);
  assert.ok(Math.abs((cuts.get('QBAD')?.yearsDropped ?? 0) - 4.5) < 0.1, `${cuts.get('QBAD')?.yearsDropped}`);
  assert.equal(src.daily('QBAD')[0].date, dates[i2 + 1], 'the series starts after the last bad bar');
  assert.ok(src.daily('QBAD').every((b) => b.close > 0 && b.low > 0));
  assert.equal(cuts.get('QEND')?.excluded, true);
  assert.ok(!src.symbols().some((x) => x.symbol === 'QEND'), 'nothing usable left: out');
  assert.equal(cuts.get('QM15')?.cut, s05, 'a bad 15-minute bar cuts the daily bars too');
  assert.ok(src.daily('QM15')[0].date > s05);
  assert.equal(src.m15('QM15').length, 0);
  // Eligibility on raw bars respects the window on its own.
  const idx = U.indexDaily(bad);
  assert.match(U.eligibilityAt('stock', bad, idx, dates[i2 + 5]).reason as string, /bad bar/);
  assert.equal(U.eligibilityAt('stock', bad, idx, dates[i2 + 25]).eligible, true);
  assert.equal(U.eligibilityAt('stock', bad, idx, dates[i1 - 30]).eligible, false, 'before the last bad bar too');
  // A horizon before the bad bars sees no cut (confirm mode never learns of a later bad bar).
  const early = src.horizon!('2001-12-31');
  assert.equal(early.daily('QBAD')[0].date, dates[0]);
  assert.ok(early.daily('QBAD').every((b) => b.date <= '2001-12-31'));
  // The run: QBAD trades only after the cut, from its own warm-up on; the run reports the windows.
  const db = openDb('bad.db');
  const out = await R.runStudy({ mode: 'synthetic', source: src, studyDb: db, log: quiet, fingerprint: FP, timeframes: ['D', 'W', 'M'], variants: false });
  const rows = db.prepare("SELECT tf, t, entry_date, exit_date, decision FROM rt_trades WHERE run_id = ? AND symbol = 'QBAD'").all(out.runId) as { tf: string; t: number; entry_date: string; exit_date: string; decision: string }[];
  assert.ok(rows.length > 20, `QBAD trades: ${rows.length}`);
  for (const r of rows) {
    assert.ok(r.entry_date > cut && r.decision > cut, `${r.tf} ${r.entry_date}`);
    assert.ok(r.t >= T.SPEC.warmup, 'the warm-up restarts at the cut');
  }
  const lite = db.prepare("SELECT MIN(entry_date) d FROM rt_lite WHERE run_id = ? AND symbol = 'QBAD'").get(out.runId) as { d: string };
  assert.ok(lite.d > cut, 'C1 and the variants too');
  assert.ok(!(db.prepare("SELECT 1 FROM rt_c2 WHERE run_id = ? AND symbol = 'QBAD' AND entry_time <= ?").get(out.runId, cut)), 'no control drawn from before the cut');
  const store = JSON.parse(RD.getRun(db, out.runId)!.store!) as { badBars: { affected: number; excluded: string[]; perSymbol: { symbol: string }[] } };
  assert.equal(store.badBars.affected, 3);
  assert.deepEqual(store.badBars.excluded, ['QEND']);
  assert.deepEqual(store.badBars.perSymbol.map((x) => x.symbol), ['QBAD', 'QEND', 'QM15']);
});

test('v1 parity: the old rules streamed through the harness reproduce scripts/shadow-backtest.ts trade for trade', async () => {
  // A fixture main database holding only idea_bars (what the script reads).
  const fixture = path.join(dir, 'v1-main.db');
  const Database = (await import('better-sqlite3')).default;
  const m = new Database(fixture);
  m.exec('CREATE TABLE idea_bars (symbol TEXT, date TEXT, open REAL, high REAL, low REAL, close REAL, volume REAL, PRIMARY KEY (symbol, date))');
  const dates = sessions('2016-01-04', 1100);
  const series: Record<string, Daily[]> = { QVA: trending(11, dates), QVB: trending(12, dates, 90), QVC: trending(13, dates, 40) };
  const ins = m.prepare('INSERT INTO idea_bars VALUES (?, ?, ?, ?, ?, ?, ?)');
  m.transaction(() => { for (const [s, bars] of Object.entries(series)) for (const b of bars) ins.run(s, b.date, b.open, b.high, b.low, b.close, b.volume); })();
  m.close();
  const out = path.join(dir, 'v1-script.json');
  const res = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/shadow-backtest.ts', '2019-01-01', '2019-12-31', '--out', out], {
    cwd: REPO, encoding: 'utf8', env: { ...process.env, DB_PATH: fixture }, maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(res.status, 0, res.stderr);
  const script = (JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, unknown>[]).map(({ score, ...t }) => { void score; return t; });
  const V1 = await import('../src/research/ten-ema/v1');
  const db = openDb('v1-study.db');
  const run = db.prepare(`INSERT INTO rt_runs (mode, status, started_at, spec_version, spec_hash, code_hash, params, params_key) VALUES ('synthetic', 'running', ?, 1, 'v1', 'v1', '{}', 'v1')`).run(new Date().toISOString());
  const src = C.memorySource({ symbols: Object.keys(series).map((symbol) => ({ symbol, kind: 'stock' as const })), daily: series });
  const mine = V1.runV1(db, Number(run.lastInsertRowid), src, '2019-01-01', '2019-12-31');
  const norm = (xs: Record<string, unknown>[]) => xs.map((t) => JSON.stringify({ ...t, r: Math.round((t.r as number) * 1e9) / 1e9 })).sort();
  assert.ok(script.length > 10, `the script found ${script.length} trades`);
  // Tolerance: R to 1e-9 (the same arithmetic; rounding only guards float printing). Everything else exact.
  assert.deepEqual(norm(mine as unknown as Record<string, unknown>[]), norm(script));
});

test('context: the inlined eligibility equals universe.ts eligibilityAt on D, and the RS percentile leaves the symbol itself out', () => {
  const dates = sessions('2015-01-02', 120);
  const bars = trending(5, dates).map((b, i) => ({ ...b, volume: i % 7 === 0 ? 1e4 : b.volume }));
  const idx = U.indexDaily(bars);
  const atr = T.wilderAtr(bars);
  for (let i = 0; i < bars.length; i++) {
    assert.equal(X.readingAt(bars, idx.dv, atr, i).eligible, U.eligibilityAt('stock', bars, idx, bars[i].date, 'D').eligible, `bar ${i}`);
  }
  const ctx = X.StudyContext.fromParts({ rs: new Map([['2020-01-02', [0.1, 0.2, 0.3, 0.4]]]), atr: new Map(), spy: [], baskets: [], symbols: 4 });
  assert.equal(ctx.rsPercentile('2020-01-02', 0.3, true), (100 * 2) / 3, 'two of the three others are below');
  assert.equal(ctx.rsPercentile('2020-01-02', 0.25, false), 50);
});

test('the committed pre-registration pins today\'s spec, code and harness (re-freeze with --mode spec and PREREG.md if this fails)', () => {
  const g = P.pinsGate(P.DEFAULT_DOCS_DIR, P.studyFingerprint());
  assert.equal(g.reason, null);
  const doc = JSON.parse(fs.readFileSync(path.join(P.DEFAULT_DOCS_DIR, 'SPEC.json'), 'utf8')) as { spec: unknown; specVersion: number };
  assert.deepEqual(doc.spec, JSON.parse(T.specJson()));
  assert.equal(doc.specVersion, T.SPEC_VERSION);
});

test('C1 trades with the family trades\' mechanics: in the research price mode its limits are the exact E(t-1), as the family\'s are, never a cent grid', async () => {
  // Prices with fractional cents, so a cent grid would move almost every limit.
  const bars = T.dailyBars(trending(611, DATES().slice(0, 1200), 37.1234));
  const inst = R.instrumentOf('QC1', 'stock')!;
  assert.equal(inst.tickBps, 1, 'stocks are studied in the research mode');
  const fam = T.runSeries(bars, { timeframe: 'D', instrument: inst });
  const c1 = K.c1Trades(bars, { timeframe: 'D', instrument: inst });
  assert.ok(fam.trades.length >= 5 && c1.trades.length >= 5, `${fam.trades.length} family, ${c1.trades.length} C1 trades`);
  const onCents = (x: number) => Math.abs(x * 100 - Math.round(x * 100)) < 1e-9;
  for (const [name, trades, ema] of [['family', fam.trades, fam.ema], ['C1', c1.trades, c1.ema]] as const) {
    for (const tr of trades) {
      assert.equal(tr.event.limit, tr.event.limitExact, `${name} limit at bar ${tr.event.t} is the exact level`);
      assert.ok(Math.abs(tr.event.limitExact - ema[tr.event.t - 1]) < 1e-9, `${name} limit at bar ${tr.event.t} is E(t-1)`);
    }
  }
  assert.ok(c1.trades.filter((tr) => !onCents(tr.event.limit)).length > c1.trades.length / 2, 'C1 limits are off the cent grid, like the family\'s');
  // The same series' EMA in both, so a C1 and a family limit on the same bar are the same number.
  assert.deepEqual(c1.ema, fam.ema);
});
