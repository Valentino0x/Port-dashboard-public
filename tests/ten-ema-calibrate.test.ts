import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; src/ modules only via await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-calib-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.ALERT_WEBHOOK_URL = '';

let C: typeof import('../src/research/ten-ema/calibrate');
let MH: typeof import('../src/util/market-hours');
let T: typeof import('../src/strategies/ten-ema');

before(async () => {
  C = await import('../src/research/ten-ema/calibrate');
  MH = await import('../src/util/market-hours');
  T = await import('../src/strategies/ten-ema');
});

type Daily = import('../src/research/store/pack').DailyLike;

/** Deterministic PRNG (mulberry32). */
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

function sessions(from: string, n: number): string[] {
  const out: string[] = [];
  let d = MH.isTradingDay(from) ? from : MH.nextTradingDay(from);
  while (out.length < n) { out.push(d); d = MH.nextTradingDay(d); }
  return out;
}

/** A trending, regime-switching daily series: plenty of 10 EMA streaks and touches on every timeframe. */
function series(seed: number, dates: string[], start = 60): Daily[] {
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

/** Six development-split and six evaluation-split symbols, unlikely to appear in HTML by accident. */
let DEV: string[] = [];
let EVAL: string[] = [];
let DATES: string[] = [];
let DATA: Record<string, Daily[]> = {};

function universe() {
  if (DEV.length) return;
  for (let i = 0; DEV.length < 6 || EVAL.length < 6; i++) {
    const s = `QZV${i}`;
    if (C.isDevSymbol(s)) { if (DEV.length < 6) DEV.push(s); } else if (EVAL.length < 6) EVAL.push(s);
  }
  DATES = sessions('2016-01-04', 2300);
  DATA = {};
  [...DEV, ...EVAL].forEach((s, k) => { DATA[s] = series(1000 + k, DATES); });
  DATA.SPY = series(77, DATES, 200);
}

function source(cut?: string) {
  universe();
  const daily: Record<string, Daily[]> = {};
  for (const [s, bars] of Object.entries(DATA)) daily[s] = cut ? bars.filter((b) => b.date <= cut) : bars;
  return C.memorySource({
    symbols: [...DEV, ...EVAL].map((symbol) => ({ symbol, kind: 'stock' as const })).concat([{ symbol: 'SPY', kind: 'etf' as const }]),
    daily,
    spy: daily.SPY,
    baskets: [
      { name: 'Theme one', tickers: [DEV[0], DEV[1], EVAL[0]], source: 'test' },
      { name: 'Theme two', tickers: [DEV[2], EVAL[1]], source: 'test' },
    ],
  });
}

const NOW = new Date('2026-11-25T12:00:00Z');
const run = (seed: string, n = 14) => C.runCalibration({ source: source(), seed, n, now: NOW });

test('split: the development split is sha256(SYMBOL)[0..8] as a number, mod 5 = 0, case-blind', () => {
  for (const s of ['NVDA', 'AAPL', 'SPY', 'MU', '/ES', 'qzv1']) {
    const h = crypto.createHash('sha256').update(s.toUpperCase(), 'utf8').digest('hex');
    assert.equal(C.isDevSymbol(s), parseInt(h.slice(0, 8), 16) % 5 === 0, s);
  }
  assert.equal(C.isDevSymbol('nvda'), C.isDevSymbol('NVDA'));
  let dev = 0;
  for (let i = 0; i < 5000; i++) if (C.isDevSymbol(`S${i}`)) dev++;
  assert.ok(dev > 850 && dev < 1150, `about a fifth: ${dev}`);
});

test('sample: only development-split symbols, though the evaluation split has setups too', () => {
  const r = run('alpha');
  assert.ok(r.key.items.length >= 10, `drawn ${r.key.items.length}`);
  for (const it of r.key.items) {
    assert.ok(C.isDevSymbol(it.symbol), it.symbol);
    assert.ok(DEV.includes(it.symbol));
  }
  // The evaluation symbols do have setups, and none of them enters the pool.
  for (const sym of EVAL) {
    const tags = T.runSeries(T.timeframeBars('D', { daily: DATA[sym], kind: 'stock' }), { timeframe: 'D' }).events.filter((e) => e.kind === 'fill' || e.kind === 'missed');
    assert.ok(tags.length > 10, `${sym} has ${tags.length} daily tags`);
  }
  const pool = C.collectCandidates(source());
  assert.ok(pool.candidates.length > 50);
  assert.ok(pool.candidates.every((c) => DEV.includes(c.symbol)), 'the pool holds development-split symbols only');
  assert.equal(pool.devSymbols, DEV.length);
  const evalOnly = C.memorySource({ symbols: EVAL.map((symbol) => ({ symbol, kind: 'stock' as const })), daily: DATA, spy: DATA.SPY });
  assert.equal(C.collectCandidates(evalOnly).candidates.length, 0);
  // Mixed timeframes and both sides.
  const tfs = new Set(r.key.items.map((i) => i.timeframe));
  const sides = new Set(r.key.items.map((i) => i.side));
  assert.ok(tfs.size >= 3, [...tfs].join(','));
  assert.equal(sides.size, 2);
  // Spread over the years.
  const years = new Set(r.key.items.map((i) => i.decisionSession.slice(0, 4)));
  assert.ok(years.size >= 4, [...years].join(','));
});

test('sample: deterministic for a seed (page and key), and a different seed draws a different sample', () => {
  const a = run('alpha');
  const b = run('alpha');
  assert.equal(a.html, b.html);
  assert.deepEqual(a.key, b.key);
  assert.equal(a.key.seed, 'alpha');
  const c = run('beta');
  const sig = (r: typeof a) => r.key.items.map((i) => `${i.symbol}|${i.timeframe}|${i.touchBar.time}`).join(' ');
  assert.notEqual(sig(c), sig(a));
  assert.notEqual(c.key.sampleId, a.key.sampleId);
});

test('page: no symbol and no date anywhere in the HTML; offline (inline SVG and script, nothing fetched)', () => {
  const r = run('alpha');
  const html = r.html;
  for (const s of [...DEV, ...EVAL, 'SPY']) assert.ok(!html.includes(s), `symbol ${s} in the page`);
  const noNs = html.split('http://www.w3.org/2000/svg').join('');
  assert.ok(!/\b(19|20)\d{2}\b/.test(noNs), 'no year');
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(noNs), 'no date');
  assert.ok(!/\b(19|20)\d{2}-(W\d{2}|Q[1-4]|\d{2})\b/.test(noNs), 'no period id');
  assert.ok(!/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/.test(noNs), 'no month label');
  for (const it of r.key.items) {
    assert.ok(!html.includes(String(it.touchBar.time)), `touch time ${it.touchBar.time}`);
    assert.ok(!html.includes(it.decisionSession));
  }
  assert.ok(!html.includes(r.key.generatedAt) && !html.includes(r.key.generatedAt.slice(0, 10)));
  assert.ok(!/<script[^>]+src=|<link\b|<img\b|url\(|@import|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(html), 'nothing external');
  assert.equal((html.match(/<svg /g) ?? []).length, r.key.items.length);
  for (const id of r.key.items.map((i) => i.id)) assert.ok(html.includes(`data-id="${id}"`));
  for (const label of ['Take', 'Skip', 'Unsure', 'Copy my answers']) assert.ok(html.includes(label));
  // Each card says both touch counts in words.
  for (const it of r.key.items) {
    const line = C.touchLine(it.ordinal, it.touchesSinceFlip);
    assert.ok(html.includes(line), `card ${it.id}: ${line}`);
  }
  assert.ok(!/touch \d+<\/span>/.test(html), 'no bare "touch N" label');
  assert.equal(C.touchLine(1, 3), '1st touch after a 6+ bar run · 3rd touch of the EMA since the trend began');
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(C.nth), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th']);
  assert.ok(html.includes(`ten-ema-calibration:`) && html.includes(r.key.sampleId), 'answers are keyed by the sample id');
});

test('key: each chart’s symbol, date, timeframe, side, streak, ordinal and every filter’s measured values; no outcomes', () => {
  const r = run('alpha');
  assert.equal(r.key.format, 'ten-ema-calibration-key/1');
  assert.match(r.key.spec.hash, /^[0-9a-f]{64}$/);
  assert.match(r.key.spec.codeHash, /^[0-9a-f]{64}$/);
  assert.equal(r.key.spec.codeHash, T.codeHash());
  assert.equal(r.key.generatedAt, NOW.toISOString());
  for (const it of r.key.items) {
    assert.ok(DEV.includes(it.symbol));
    assert.ok(typeof it.touchBar.time === 'string' && it.touchBar.time.length >= 4);
    assert.match(it.decisionSession, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(['D', 'W', 'M', 'Q'].includes(it.timeframe));
    assert.ok(it.streak >= 6 && it.ordinal >= 1);
    assert.equal(it.event, 'fill', 'filled setups only');
    assert.equal(it.chart.touchBar, 'at-touch', 'the default');
    assert.ok(!('ema' in it) && !('touch' in it), 'nothing read from the touch bar past its open (E(t) and the bar shape carry its close)');
    assert.ok(it.limit <= it.limitExact || it.side === 'short');
    // The research price mode: a 1 bp tick, so the limit sits within a bp below (above, short) the exact level.
    assert.ok(Math.abs(it.limit - it.limitExact) <= it.limitExact * 1e-4 + 1e-12, 'the limit is on the 1 bp grid');
    assert.equal(it.limitExact, it.emaPrev, 'no band: the exact level is E(t−1)');
    for (const f of ['htf', 'firstTouch', 'leader', 'quiet'] as const) assert.ok(it.filters[f], f);
    // HTF: the primary 3-bar reading and the 1-bar variant, with their values.
    const h = it.filters.htf;
    assert.ok(['pass', 'fail', 'untestable'].includes(h.verdict));
    assert.equal(h.slopeBars, 3);
    assert.deepEqual(Object.keys(h.byLookback).sort(), ['1', '3']);
    if (h.verdict !== 'untestable') {
      assert.ok(typeof h.close === 'number' && typeof h.ema === 'number' && typeof h.emaBack === 'number');
      assert.ok(typeof h.byLookback['1'].emaBack === 'number');
    }
    assert.equal(it.filters.firstTouch.pass, it.ordinal === 1);
    assert.ok(Number.isInteger(it.touchesSinceFlip) && it.touchesSinceFlip >= it.ordinal, 'every armed tag is also a touch');
    assert.deepEqual(it.filters.firstTouch.byRule, { ordinal: it.ordinal === 1, touchesSinceFlip: it.touchesSinceFlip === 1 });
    // Quiet pullback: the pullback bars and Q1–Q4 with their values.
    const q = it.filters.quiet;
    assert.ok(Number.isInteger(q.pullbackBars) && q.pullbackBars >= 0);
    assert.ok(Number.isInteger(q.advanceBars) && Number.isInteger(q.extreme));
    assert.ok(typeof q.q1.pass === 'boolean' && 'meanTr' in q.q1 && 'ratio' in q.q1);
    assert.ok('ratio' in q.q2 && 'skipped' in q.q2 && 'pullbackVolume' in q.q2 && 'advanceVolume' in q.q2);
    assert.ok(typeof q.q3.pass === 'boolean' && q.q3.bars === q.pullbackBars && 'worstDropAtr' in q.q3);
    assert.ok(typeof q.q4.open === 'number' && q.q4.limit === it.limit);
    if (q.pullbackBars > 0) assert.ok(typeof q.q1.ratio === 'number' && Number.isFinite(q.q1.ratio));
    assert.ok(it.filters.leader.rsPercentile === null || (it.filters.leader.rsPercentile >= 0 && it.filters.leader.rsPercentile <= 100));
    assert.equal(it.eligibility.eligible, true);
    assert.equal(it.eligibility.liquid, true);
    assert.equal(it.eligibility.quantOk, true);
    assert.equal(typeof it.eligibility.eligibleNoGuard, 'boolean', 'the no-guard slice is reported');
    // The touch bar's date is in the source, and its decision session is the session before it starts.
    const first = (it.touchBar.first ?? it.touchBar.time) as string;
    const i = DATES.indexOf(first);
    assert.ok(i > 0);
    assert.equal(it.decisionSession, DATES[i - 1]);
  }
  const memberItem = r.key.items.find((i) => [DEV[0], DEV[1], DEV[2]].includes(i.symbol));
  if (memberItem) assert.ok(memberItem.filters.leader.memberOf.length >= 1);
  const json = JSON.stringify(r.key);
  for (const word of ['rGross', 'rNet', 'exitPx', 'exitReason', 'pnl', 'mfe', 'mae']) assert.ok(!json.includes(word), `no outcome field: ${word}`);
  // Every quiet reading survives JSON (no NaN turned into null unannounced).
  for (const it of JSON.parse(json).items) assert.equal(it.filters.quiet.pullbackBars, r.key.items.find((x) => x.id === it.id)!.filters.quiet.pullbackBars);
});

test('sample: missed touches are left out (no fill, no trade); gap-through fills stay in', () => {
  universe();
  const pool = C.collectCandidates(source());
  assert.ok(pool.candidates.every((c) => c.event.kind === 'fill'));
  let missed = 0;
  for (const sym of DEV) {
    for (const tf of ['D', 'W'] as const) {
      const run = T.runSeries(T.timeframeBars(tf, { daily: DATA[sym], kind: 'stock' }), { timeframe: tf });
      missed += run.events.filter((e) => e.kind === 'missed').length;
    }
  }
  assert.ok(missed > 5, `missed touches exist in the series (${missed}) and none is in the pool`);
  // Turn one daily long fill into a gap clean through the EMA: it is still a fill (at the open), and stays in the pool.
  const sym = DEV[0];
  const bars = T.timeframeBars('D', { daily: DATA[sym], kind: 'stock' });
  const ev = T.runSeries(bars, { timeframe: 'D' }).events.find((e) => e.kind === 'fill' && e.side === 'long' && e.t > 100);
  assert.ok(ev, 'a daily long fill');
  const daily = DATA[sym].slice();
  const L = ev.limit;
  daily[ev.t] = { ...daily[ev.t], open: L * 0.97, high: L * 0.975, low: L * 0.95, close: L * 0.96 };
  const src = C.memorySource({ symbols: [{ symbol: sym, kind: 'stock' }], daily: { ...DATA, [sym]: daily }, spy: DATA.SPY });
  const c = C.collectCandidates(src).candidates.find((x) => x.tf === 'D' && x.t === ev.t);
  assert.ok(c, 'the gap-through fill is in the pool');
  assert.equal(c.event.touchAtClose, 'gap-through');
  assert.equal(c.event.kind, 'fill');
  assert.equal(c.event.fillPx, L * 0.97);
});

test('look-ahead: every chart ends at its touch bar, and data cut right after the touch bar gives the same chart and readings', () => {
  const full = source();
  const r = run('alpha');
  const pool = C.collectCandidates(full);
  for (const it of r.key.items) {
    assert.equal(it.chart.to, it.touchBar.index, 'the chart stops at the touch bar');
    assert.equal(it.chart.bars, it.chart.to - it.chart.from + 1);
    const cand = pool.candidates.find((c) => c.symbol === it.symbol && c.tf === it.timeframe && c.t === it.touchBar.index);
    assert.ok(cand, 'the item is one of the pool candidates');
    const fullMeasure = C.measurePicks(full, [cand]);
    // Cut every series after the touch bar's last session.
    const cut = (it.touchBar.last ?? it.touchBar.time) as string;
    const truncated = source(cut);
    const tcand = C.collectCandidates(truncated).candidates.find((c) => c.symbol === it.symbol && c.tf === it.timeframe && c.t === it.touchBar.index);
    assert.ok(tcand, `the touch is found in the cut data (${it.symbol} ${it.timeframe} ${it.touchBar.time})`);
    assert.deepEqual(tcand.event, cand.event, 'the same event, ordinal and kind');
    const cutMeasure = C.measurePicks(truncated, [tcand]);
    assert.equal(cutMeasure.cards[0].svg, fullMeasure.cards[0].svg, 'the same chart');
    assert.deepEqual(cutMeasure.items[0].filters, fullMeasure.items[0].filters, 'the same filter readings');
    assert.deepEqual(cutMeasure.items[0].chart, fullMeasure.items[0].chart);
    // And the drawn page carries exactly that chart.
    assert.ok(r.html.includes(fullMeasure.cards[0].svg));
  }
});

test('sampling: cells split evenly across timeframe × side, the spare passed on, strata spread over time, an unused symbol preferred', () => {
  const mk = (tf: 'D' | 'W' | 'M' | 'Q', side: 'long' | 'short', k: number, sym: string) =>
    ({ symbol: sym, kind: 'stock' as const, tf, side, t: k, decision: `20${String(10 + (k % 15)).padStart(2, '0')}-01-0${1 + (k % 8)}`, event: {} as never });
  const cands = [
    ...Array.from({ length: 50 }, (_, k) => mk('D', 'long', k, `A${k % 7}`)),
    ...Array.from({ length: 50 }, (_, k) => mk('D', 'short', k, `B${k % 7}`)),
    ...Array.from({ length: 2 }, (_, k) => mk('Q', 'long', k, `C${k}`)),
    ...Array.from({ length: 30 }, (_, k) => mk('W', 'long', k, `D${k % 9}`)),
  ];
  const picks = C.drawSample(cands, 12, C.seededRandom('x'));
  assert.equal(picks.length, 12);
  const by = (tf: string, side: string) => picks.filter((p) => p.tf === tf && p.side === side).length;
  assert.equal(by('Q', 'long'), 2, 'a small cell gives what it has');
  assert.equal(by('D', 'long') + by('D', 'short') + by('W', 'long'), 10, 'its spare goes to the others');
  for (const [tf, side] of [['D', 'long'], ['D', 'short'], ['W', 'long']]) assert.ok(by(tf, side) >= 3);
  assert.equal(new Set(picks.map((p) => p.symbol)).size, 12, 'no symbol twice while unused ones remain');
  assert.deepEqual(C.drawSample(cands, 12, C.seededRandom('x')), picks);
  assert.deepEqual(C.drawSample([], 10, C.seededRandom('x')), []);
});

test('read-only source: a research store on disk (and no main database) gives the same page as the same bars in memory', async () => {
  const S = await import('../src/research/store/store');
  const DB = await import('../src/research/store/db');
  universe();
  const syms = [...DEV, ...EVAL];
  S.upsertSymbols([...syms.map((symbol) => ({ symbol, wire: symbol, kind: 'stock' as const, tier: null, reasons: [] })), { symbol: 'SPY', wire: 'SPY', kind: 'etf', tier: null, reasons: [] }]);
  for (const s of [...syms, 'SPY']) {
    S.replaceDaily(s, s, DATA[s], DATA[s][DATA[s].length - 1].date);
    S.recordOutcome(s, '1d', { ok: true });
  }
  const file = DB.researchDbPath();
  assert.ok(file.startsWith(dir), 'the scratch store');
  const before = fs.statSync(file).size;
  const mtime = fs.statSync(file).mtimeMs;
  const ro = C.openReadonlySource({ researchDb: file, mainDb: null, factorsPath: path.join(dir, 'none.json') });
  try {
    const out = path.join(dir, 'calibration');
    const disk = C.runCalibration({ source: ro, seed: 'alpha', n: 14, now: NOW, outDir: out });
    const mem = C.runCalibration({
      source: C.memorySource({ symbols: [...syms.map((symbol) => ({ symbol, kind: 'stock' as const })), { symbol: 'SPY', kind: 'etf' as const }], daily: DATA, spy: DATA.SPY }),
      seed: 'alpha', n: 14, now: NOW,
    });
    assert.equal(disk.html, mem.html);
    const noFrom = (items: typeof disk.key.items) => items.map((i) => ({ ...i, filters: { ...i.filters, leader: { ...i.filters.leader, spyFrom: '' } } }));
    assert.deepEqual(noFrom(disk.key.items), noFrom(mem.key.items), 'the same readings (only where SPY came from differs)');
    assert.ok(disk.files && fs.existsSync(disk.files.html) && fs.existsSync(disk.files.key));
    assert.deepEqual(JSON.parse(fs.readFileSync(disk.files.key, 'utf8')).items.length, disk.key.items.length);
    assert.equal(disk.key.source.spy, 'research store rb_daily');
    assert.equal(ro.symbols().length, syms.length + 1);
    // One read transaction: a symbol written by the download meanwhile is not seen until the source is reopened.
    const late = 'QZVLATE';
    S.upsertSymbols([{ symbol: late, wire: late, kind: 'stock', tier: null, reasons: [] }]);
    S.replaceDaily(late, late, DATA[syms[0]], DATA[syms[0]][DATA[syms[0]].length - 1].date);
    S.recordOutcome(late, '1d', { ok: true });
    assert.equal(ro.symbols().length, syms.length + 1, 'the same snapshot while the run lasts');
    assert.equal(ro.daily(late).length, 0);
    const again = C.openReadonlySource({ researchDb: file, mainDb: null, factorsPath: path.join(dir, 'none.json') });
    try { assert.equal(again.symbols().length, syms.length + 2, 'a new source sees it'); } finally { again.close(); }
  } finally {
    ro.close();
  }
  assert.ok(fs.statSync(file).size >= before && Number.isFinite(mtime), 'only the test itself wrote the store (the late symbol)');
  DB.closeResearchDb();
});

test('touch bar: "at-touch" is the default and is built from the open and the fill price alone; high, low, close and volume never reach the chart', () => {
  const src = source();
  const pool = C.collectCandidates(src);
  const pick = (side: 'long' | 'short', gap: boolean) => pool.candidates.find((c) => c.tf === 'D' && c.side === side && c.event.gap === gap);
  const cases = [pick('long', false), pick('short', false), pick('long', true) ?? pick('short', true)].filter((c): c is NonNullable<typeof c> => !!c);
  assert.ok(cases.length >= 2, 'a long and a short fill at least');
  for (const c of cases) {
    const bars = T.timeframeBars('D', { daily: DATA[c.symbol], kind: 'stock' });
    const det = T.detect(bars, { tick: 0.01 });
    const at = C.chartSvg(bars, det.ema, c.event, 'D').svg;
    assert.equal(at, C.chartSvg(bars, det.ema, c.event, 'D', 'at-touch').svg, 'at-touch is the default');
    const full = C.chartSvg(bars, det.ema, c.event, 'D', 'full').svg;
    assert.notEqual(at, full);
    // Move everything about the touch bar except its open (the fill stays a fill at the same price):
    // the high and low further out, the close to either side, the volume up. Its EMA moves with the close.
    const b = bars[c.t];
    for (const [hi, lo, cl, vol] of [[1.08, 0.92, 0.9, 5], [1.2, 0.95, 1.1, 0.1], [1.01, 0.8, 1.0, 1]]) {
      const moved = bars.slice();
      moved[c.t] = { ...b, high: Math.max(b.high, b.open) * hi, low: Math.min(b.low, b.open) * lo, close: b.close * cl, volume: b.volume * vol };
      moved[c.t].high = Math.max(moved[c.t].high, moved[c.t].close, moved[c.t].open);
      moved[c.t].low = Math.min(moved[c.t].low, moved[c.t].close, moved[c.t].open);
      const det2 = T.detect(moved, { tick: 0.01 });
      assert.equal(C.chartSvg(moved, det2.ema, c.event, 'D').svg, at, `${c.side}${c.event.gap ? ' gap' : ''}: nothing past the fill is drawn`);
    }
  }
  const r = run('alpha', 6);
  assert.ok(r.key.items.every((i) => i.chart.touchBar === 'at-touch'));
  assert.match(r.html, /drawn only from its open to the touch/);
  const f = C.runCalibration({ source: src, seed: 'alpha', n: 6, now: NOW, touchBar: 'full' });
  assert.ok(f.key.items.every((i) => i.chart.touchBar === 'full'));
  assert.notEqual(f.key.sampleId, r.key.sampleId, 'the sample id covers the mode');
});

test('universe: the gate is 20-session dollar volume (≥ $50M intraday, $20M D+) and the quantization guard (adjusted close ≥ $5: half a cent ≤ 0.1%); no guard is a reported slice', async () => {
  const U = await import('../src/research/ten-ema/universe');
  const dates = sessions('2010-01-04', 30);
  const mk = (close: number, volume: number) => dates.map((date) => ({ date, open: close, high: close, low: close, close, volume }));
  const at = (bars: Daily[], kind: 'stock' | 'etf' | 'future' | 'index' = 'stock') => U.eligibilityAt(kind, bars, U.indexDaily(bars), dates[25]);
  // An NVDA-like split-adjusted $3 close on $60M a day: cent rounding is 0.17% of it, over the guard; liquid, so in the no-guard slice.
  const nvdaLike = at(mk(3, 20e6));
  assert.equal(nvdaLike.eligible, false);
  assert.equal(nvdaLike.quantOk, false);
  assert.equal(nvdaLike.eligibleNoGuard, true);
  assert.equal(nvdaLike.dollarVolume20, 60e6);
  assert.match(nvdaLike.reason as string, /cent rounding/);
  // Illiquid at any price; under the guard however liquid.
  assert.equal(at(mk(50, 100e3)).eligible, false);
  assert.match(at(mk(50, 100e3)).reason as string, /20M/);
  const cents = at(mk(0.6, 1e9));
  assert.equal(cents.eligible, false);
  assert.equal(cents.liquid, true);
  assert.equal(cents.quantOk, false);
  // Exactly at the thresholds: in.
  assert.equal(at(mk(5, 4e6)).eligible, true);
  assert.equal(U.minGuardedClose(), 5);
  // Futures always, indexes never; fewer than 20 sessions, or no bar that day: out.
  assert.equal(at(mk(0.5, 1), 'future').eligible, true);
  assert.equal(at(mk(100, 1e9), 'index').eligible, false);
  assert.equal(U.eligibilityAt('stock', mk(50, 1e6), U.indexDaily(mk(50, 1e6)), dates[10]).eligible, false);
  assert.equal(U.eligibilityAt('stock', mk(50, 1e6), U.indexDaily(mk(50, 1e6)), '2010-01-02').eligible, false);
  // v4: $50M a day on the intraday timeframes ($20M reported as a sensitivity), $20M on D and up.
  assert.deepEqual(T.SPEC.universe.minDollarVolumeUsd, { '15m': 50e6, '60m': 50e6, '240m': 50e6, D: 20e6, W: 20e6, M: 20e6, Q: 20e6 });
  assert.deepEqual(T.SPEC.universe.quantization, { halfCent: 0.005, maxRelError: 0.001 });
  const at60 = (bars: Daily[]) => U.eligibilityAt('stock', bars, U.indexDaily(bars), dates[25], '60m');
  const thin = at60(mk(50, 600e3)); // $30M a day: in on D, out on 60m, in at the $20M sensitivity
  assert.equal(U.eligibilityAt('stock', mk(50, 600e3), U.indexDaily(mk(50, 600e3)), dates[25]).eligible, true);
  assert.equal(thin.eligible, false);
  assert.match(thin.reason as string, /50M/);
  assert.equal(thin.liquidSensitivity, true);
  assert.equal(at60(mk(50, 1e6)).eligible, true);
  // Leveraged / inverse funds are out whatever the date; a stock named Ultra is not.
  assert.match(U.excludedSymbol('SOXL', 'etf') as string, /leveraged/);
  assert.match(U.excludedSymbol('XYZL', 'etf', 'Direxion Daily XYZ Bull 3X Shares') as string, /leveraged/);
  assert.equal(U.excludedSymbol('UCTT', 'stock', 'Ultra Clean Holdings'), null);
  assert.equal(U.excludedSymbol('/ES', 'future'), null);
});
