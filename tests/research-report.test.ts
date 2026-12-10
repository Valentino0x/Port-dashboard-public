import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch databases before any src/ import; src/ modules only via await import(). No network.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ten-ema-report-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.RESEARCH_DB_PATH = path.join(dir, 'research', 'bars.db');
process.env.STUDY_DB_PATH = path.join(dir, 'research', 'study.db');
process.env.TEN_EMA_DOCS_DIR = path.join(dir, 'docs');
process.env.ALERT_WEBHOOK_URL = '';

let C: typeof import('../src/research/ten-ema/calibrate');
let R: typeof import('../src/research/ten-ema/run');
let RD: typeof import('../src/research/ten-ema/results-db');
let RS: typeof import('../src/research/ten-ema/results');
let CK: typeof import('../src/research/ten-ema/report/check');
let MD: typeof import('../src/research/ten-ema/report/markdown');
let HT: typeof import('../src/research/ten-ema/report/html');
let BL: typeof import('../src/research/ten-ema/report/blocks');
let CR: typeof import('../src/research/ten-ema/calibration-review');
let P: typeof import('../src/research/ten-ema/prereg');
let W5: typeof import('../src/daily-five/write');
let MH: typeof import('../src/util/market-hours');

before(async () => {
  C = await import('../src/research/ten-ema/calibrate');
  R = await import('../src/research/ten-ema/run');
  RD = await import('../src/research/ten-ema/results-db');
  RS = await import('../src/research/ten-ema/results');
  CK = await import('../src/research/ten-ema/report/check');
  MD = await import('../src/research/ten-ema/report/markdown');
  HT = await import('../src/research/ten-ema/report/html');
  BL = await import('../src/research/ten-ema/report/blocks');
  CR = await import('../src/research/ten-ema/calibration-review');
  P = await import('../src/research/ten-ema/prereg');
  W5 = await import('../src/daily-five/write');
  MH = await import('../src/util/market-hours');
});

type Daily = import('../src/research/store/pack').DailyLike;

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

let RESULTS: import('../src/research/ten-ema/results').StudyResults | null = null;
let DB: import('better-sqlite3').Database | null = null;
let SRC: import('../src/research/ten-ema/calibrate').CalibrationSource | null = null;
async function results(mode: 'synthetic' | 'dev' | 'confirm' = 'synthetic') {
  if (!DB) {
    const dates = sessions('2014-01-02', 2900);
    const daily: Record<string, Daily[]> = {};
    const symbols: { symbol: string; kind: 'stock' | 'etf' }[] = [];
    for (let i = 0; i < 16; i++) { daily[`QR${i}`] = series(300 + i, dates); symbols.push({ symbol: `QR${i}`, kind: 'stock' }); }
    daily.SPY = series(299, dates, 200);
    symbols.push({ symbol: 'SPY', kind: 'etf' });
    DB = RD.openStudyDb(path.join(dir, 'research', 'report.db'));
    await R.runStudy({
      mode: 'synthetic', source: (SRC = C.memorySource({ symbols, daily, spy: daily.SPY })), studyDb: DB, log: () => {},
      fingerprint: { specHash: 'a'.repeat(64), codeHash: 'b'.repeat(64), harnessHash: null, gitCommit: 'test' }, timeframes: ['D', 'W', 'M'],
    });
  }
  DB.prepare('UPDATE rt_runs SET mode = ?').run(mode);
  const id = (DB.prepare('SELECT id FROM rt_runs ORDER BY id DESC LIMIT 1').get() as { id: number }).id;
  RESULTS = await RS.buildResults(DB, id, { now: new Date('2026-11-25T12:00:00Z') });
  return RESULTS;
}

test('number check: an invented number is flagged, a rounded fact is not, and digits inside a hash or a name are not numbers', () => {
  const facts = new Set([12482, 23.4567, 0.1543, 2020, 12, 31, 7]);
  assert.deepEqual(CK.checkReport('12,482 trades, 23.5% winners, +0.15R, through 2020-12-31, 7 timeframes', facts).unsupported, []);
  const bad = CK.checkReport('12,482 trades but 9,999 wins and 0.37R', facts);
  assert.deepEqual(bad.unsupported, ['9,999', '0.37']);
  assert.match(bad.context[0], /9,999 wins/);
  assert.deepEqual(CK.checkReport('specHash 459c16f96d9e7faf, k1.5, X2, Q4, run_42', new Set()).unsupported, [], 'not numbers');
  // The same rules as Daily Five's checker on the same facts.
  const text = 'n 12,482; 23.5%; 23.46; 24; 0.15; 0.16; 2020; 2019; 31; 8';
  const fromW5 = W5.unsupportedNumbers(text, facts);
  assert.deepEqual(CK.checkReport(text, facts).unsupported, fromW5);
  assert.deepEqual(fromW5, ['24', '0.16', '2019', '8']);
  // Signs count: a printed −0.15 needs a negative fact; dates and ranges carry no sign.
  const signed = new Set([0.1543, -0.0812, 2026, 11, 25]);
  assert.deepEqual(CK.checkReport('vs random −0.15R; t −0.08 (≈−0.08); on 2026-11-25; 2-5 bp', signed).unsupported, ['−0.15', '2', '5']);
  assert.deepEqual(CK.checkReport('vs random +0.15R; t −0.08', signed).unsupported, []);
});

test('report: every number in the text comes from the results; the facts cover the spec, the counts and the run', async () => {
  const r = await results();
  const blocks = MD.reportBlocks(r);
  const text = BL.blocksText(blocks);
  const chk = CK.checkReport(text, CK.reportFacts(r));
  assert.deepEqual(chk.unsupported, [], chk.context.join(' | '));
  assert.ok(chk.checked > 300);
  // Tamper with one count the text quotes, and the check finds it.
  const tampered = text.replace(/of the 70 pre-registered cells/, 'of the 71234 pre-registered cells');
  assert.deepEqual(CK.checkReport(tampered, CK.reportFacts(r)).unsupported, ['71234']);
});

test('markdown and html: the sections in order, tables whole, charts as files in the md and inline in the html, nothing external', async () => {
  const r = await results('dev');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
  const blocks = MD.reportBlocks(r, { curves: new Map([['stock|D', svg]]), examples: [], owner: [] });
  const md = MD.blocksToMarkdown(blocks);
  const order = ['# Ten EMA Strat Study', '## The short answer', '## How it was tested', '## Results, stocks', '## What each filter adds', '## Walk-forward', '## Your own trades', '## Coverage and caveats', '## Exploratory', '## Year by year', '## About the numbers'];
  let at = -1;
  for (const h of order) { const i = md.indexOf(h); assert.ok(i > at, `${h} after the previous section`); at = i; }
  assert.match(md, /DEVELOPMENT SPLIT: for debugging only, not evidence/);
  assert.match(md, /Would-be verdict/);
  assert.match(md, /specHash a{64}/);
  assert.match(md, /!\[.*\]\(charts\/curve-D\.svg\)/);
  for (const b of blocks) if (b.kind === 'table') for (const row of b.rows) assert.equal(row.length, b.head.length, `${b.caption ?? b.head.join(',')}`);
  // Markdown tables: every row has the header's column count.
  for (const tbl of md.split('\n\n').filter((x) => x.startsWith('| '))) {
    const lines = tbl.split('\n').filter((l) => l.startsWith('|'));
    const cols = (l: string) => l.replace(/\\\|/g, '').split('|').length;
    for (const l of lines) assert.equal(cols(l), cols(lines[0]), l);
  }
  const html = HT.blocksToHtml(blocks, 'Ten EMA Strat Study');
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(!/<script|<link\b|<img\b|https?:\/\/(?!www\.w3\.org\/2000\/svg)/i.test(html), 'self-contained');
  assert.equal((html.match(/<svg /g) ?? []).length, 1);
  assert.equal((html.match(/<table>/g) ?? []).length, blocks.filter((b) => b.kind === 'table').length);
  assert.ok(html.includes('<h2>The short answer</h2>'));
  assert.ok(!BL.blocksText(blocks).includes('<svg'), 'the number check never reads chart drawing');
  assert.ok(HT.blocksToHtml([{ kind: 'p', text: '<b>x</b> & **y**' }], 't').includes('&lt;b&gt;x&lt;/b&gt; &amp; <b>y</b>'));
});

test('an evidence run reports discovery and confirm apart, states the verdicts, and writes VERDICTS.md under its hashes', async () => {
  const r = await results('confirm');
  assert.equal(r.evidence, true);
  const md = MD.blocksToMarkdown(MD.reportBlocks(r));
  assert.match(md, /discovery \(to 2020\): how the trades did/);
  assert.match(md, /confirm \(2021 to mid-2025\): against the controls/);
  assert.match(md, /, the verdicts: /);
  assert.ok(!/DEVELOPMENT SPLIT|SYNTHETIC/.test(md));
  const docs = path.join(dir, 'docs-v');
  const store = { ready: true, pending: 0, incomplete: [], failed: [], byStatus: { 'daily ok': 3 } };
  const rec = P.verdictsRecord({ ...r, run: { ...r.run, params: { ...r.run.params, mode: 'confirm' } } }, store, { now: new Date('2026-11-26T00:00:00Z'), studyDb: 'study.db', attempts: [{ runId: r.run.id, studyDb: 'study.db', startedAt: '2026-11-25T00:00:00Z', status: 'done', override: null }] });
  const file = P.writeVerdicts(rec, docs);
  const v = fs.readFileSync(file, 'utf8');
  assert.deepEqual(P.hashesIn(v), { specHash: 'a'.repeat(64), codeHash: 'b'.repeat(64), harnessHash: null });
  const cells = v.split('\n').filter((l) => /^\| (stock|etf|future) \|/.test(l));
  assert.equal(cells.length, r.stats.groups.length * 5);
  assert.equal(P.readVerdicts(docs)?.cells.length, r.stats.groups.length * 5);
  assert.deepEqual(P.readVerdicts(docs)?.store, store);
  assert.match(v, /confirm attempts: run \d+ \(study\.db\), started 2026-11-25T00:00:00Z, done/);
  // Publish of the confirm run writes the recorded cells, three samples each, with the record's verdicts.
  const PB = await import('../src/research/ten-ema/publish');
  const S = await import('../src/research/ten-ema/stats');
  assert.equal(PB.publishRecords(DB!, { ...r, recorded: rec }), rec.cells.length * 3);
  assert.throws(() => PB.publishRecords(DB!, { ...r, recorded: { ...rec, runId: r.run.id + 1 } }), /records confirm run/);
  assert.throws(() => PB.publishRecords(DB!, { ...r, recorded: null }), /no VERDICTS\.md record/);
  // A holdout run takes its verdicts from the record (by run id), never from its own recomputation, and judges only the
  // recorded hold-ups, by the pre-registered holdout rule (stats.ts holdoutJudgement).
  const isDL = (c: { pool: string; tf: string; side: string; set: string }) => c.pool === 'stock' && c.tf === 'D' && c.side === 'long' && c.set === 'primary';
  const held = { ...rec, cells: rec.cells.map((c) => (isDL(c) ? { ...c, discovery: 'holds up', confirm: 'holds up', verdict: 'holds up' } : { ...c, verdict: 'no edge' })) };
  DB!.prepare('UPDATE rt_runs SET mode = ?, params = ?').run('holdout', JSON.stringify({ ...r.run.params, mode: 'holdout', verdictsRunId: rec.runId }));
  await assert.rejects(RS.buildResults(DB!, r.run.id), /read only against the VERDICTS\.md record/);
  await assert.rejects(RS.buildResults(DB!, r.run.id, { recorded: { ...held, runId: 999 } }), /not the recorded run 999/);
  const h = await RS.buildResults(DB!, r.run.id, { recorded: held, now: new Date('2026-11-25T12:00:00Z') });
  const dl = h.stats.groups.find((g) => g.pool === 'stock' && g.tf === 'D' && g.side === 'long')!;
  assert.equal(dl.combined.primary, 'holds up', 'the recorded verdict, not the recomputed one');
  assert.equal(dl.family.primary.discovery.verdict, 'holds up');
  assert.deepEqual(h.stats.summary.holdsUp, ['D long primary']);
  assert.equal(h.stats.recordedFrom, rec.runId);
  assert.equal(dl.holdout!.primary, S.holdoutJudgement(dl.family.primary.holdout, 'D'));
  assert.ok(h.stats.groups.every((g) => Object.entries(g.holdout ?? {}).every(([set, x]) => (g === dl && set === 'primary') || x === 'not judged')), 'every other cell is not judged');
  // The rule itself: n first, then net R and the excess.
  const fake = (paired: number, meanR: number, meanExcess: number) => ({ meanR, c2: { paired, meanExcess } }) as unknown as Parameters<typeof S.holdoutJudgement>[0];
  assert.equal(S.holdoutJudgement(fake(29, 1, 1), 'D'), 'too few to judge in the holdout');
  assert.equal(S.holdoutJudgement(fake(30, 0.1, 0.05), 'D'), 'keeps its verdict');
  assert.equal(S.holdoutJudgement(fake(30, 0.1, -0.05), '15m'), 'loses it');
  assert.equal(S.holdoutJudgement(fake(10, 0.1, 0.05), 'W'), 'keeps its verdict');
  assert.equal(S.holdoutJudgement(fake(9, 0.1, 0.05), 'Q'), 'too few to judge in the holdout');
  const hm = MD.blocksToMarkdown(MD.reportBlocks(h));
  assert.match(hm, /As recorded in VERDICTS\.md by confirm run \d+/);
  assert.match(hm, /The cells confirm run \d+ recorded as holding up in VERDICTS\.md/);
  assert.match(hm, /Daily long, primary \(streak 6\+, first touch, HTF agrees\): holdout [\d,]+ trades \([\d,]+ matched\)/);
  assert.ok(!/discovery \(to 2020\): how the trades did/.test(hm), 'a holdout report shows the holdout tables only');
  assert.deepEqual(CK.checkReport(BL.blocksText(MD.reportBlocks(h)), CK.reportFacts(h)).unsupported, [], 'every number in the holdout report is a fact');
  // Its publish writes only the recorded cells: the holdout rule on the recorded hold-up, 'not judged' on the rest.
  assert.equal(PB.publishRecords(DB!, h), held.cells.length);
  const pub = DB!.prepare("SELECT tf, side, set_name, verdict FROM rt_records WHERE sample = 'holdout'").all() as { tf: string; side: string; set_name: string; verdict: string }[];
  assert.equal(pub.length, held.cells.length);
  assert.deepEqual(pub.filter((x) => x.verdict !== 'not judged').map((x) => [x.tf, x.side, x.set_name, x.verdict]), [['D', 'long', 'primary', dl.holdout!.primary]]);
  DB!.prepare('UPDATE rt_runs SET params = ?').run(JSON.stringify(r.run.params));
  const dev = await results('dev');
  assert.throws(() => P.writeVerdicts(P.verdictsRecord(dev, store), docs), /only a confirm run/);
  // Before the holdout, the owner's trades show no outcomes.
  assert.ok(!/Which timeframe would have kept/.test(md));
});

test('calibration review: the answers set beside the key, counted from it', () => {
  const item = (id: number, tf: string, ordinal: number, tsf: number, htf: string, quiet: boolean, pb: number, dv: number) => ({
    id, symbol: `S${id}`, kind: 'stock', timeframe: tf, side: 'long', touchBar: { index: 1, time: '2020-01-02', iso: null, first: null, last: null },
    decisionSession: '2020-01-01', streak: 7, ordinal, touchesSinceFlip: tsf, event: 'fill', gap: false, limit: 10, emaPrev: 10, limitExact: 10, atr14: 1, slopeAtr: 1,
    chart: { from: 0, to: 1, bars: 2, scale: 10, touchBar: 'at-touch' },
    eligibility: { eligible: true, close: 10, dollarVolume20: dv, liquid: true, aboveFloor: true, aboveSensitivity: true, liquidSensitivity: true, reason: null },
    filters: {
      htf: { verdict: htf, byLookback: { 1: { verdict: htf } } },
      firstTouch: {}, leader: { rsPercentile: 50 }, quiet: { pass: quiet, pullbackBars: pb },
    },
  });
  const key = {
    format: 'ten-ema-calibration-key/1', sampleId: 'abc123', seed: 's', generatedAt: '2026-11-25T00:00:00Z',
    spec: { version: 3, hash: 'f'.repeat(64), codeHash: 'e'.repeat(64) }, split: {}, sampling: { drawn: 4 }, source: {},
    items: [item(1, 'D', 1, 2, 'pass', true, 3, 30e6), item(2, '60m', 1, 1, 'fail', false, 0, 20e6), item(3, '15m', 1, 1, 'pass', false, 1, 25e6), item(4, 'W', 2, 3, 'untestable', false, 2, 90e6)],
  } as unknown as import('../src/research/ten-ema/calibrate').CalibrationKey;
  const rows = CR.reviewRows(key, CR.parseAnswers('1T 2S 3T 4U'), { 2: 'too thin' });
  const s = CR.reviewSummary(rows);
  assert.equal(s.takes, 2);
  assert.equal(s.htf3.takesPass, 2);
  assert.deepEqual(s.htf3.skipIdsFail, [2]);
  assert.equal(s.tsf1.takes, 1);
  assert.equal(s.quiet.takes, 1);
  assert.equal(s.quiet.takesPullbackLe1, 1);
  assert.deepEqual(s.v4Liquidity, { takesOut: [3], skipsOut: [2] }, '$50M intraday');
  const md = CR.calibrationMarkdown(key, '1T 2S 3T 4U', { 2: 'too thin' });
  assert.match(md, /`abc123`/);
  assert.match(md, /2 of 2 testable takes pass/);
  assert.match(md, /\| 2 \| S2 \| 60m .*out \(\$50M\) \| S \("too thin"\) \|/);
  assert.throws(() => CR.parseAnswers('1T 2X'), /not <number>/);
  // The owner's actual answers parse to 30 charts.
  const a = CR.parseAnswers(CR.CALIBRATION_ANSWERS);
  assert.equal(a.size, 30);
  assert.equal([...a.values()].filter((x) => x === 'T').length, 25);
});

test('audit: 20 seeded family trades from a dev run only, spread over the timeframes, each charted with its numbers', async () => {
  const A = await import('../src/research/ten-ema/audit');
  await results('confirm');
  const id = (DB!.prepare('SELECT id FROM rt_runs ORDER BY id DESC LIMIT 1').get() as { id: number }).id;
  assert.throws(() => A.drawAudit(DB!, id, 20, 's'), /development split only/);
  await results('dev');
  const a = A.drawAudit(DB!, id, 20, 's');
  assert.equal(a.length, 20);
  assert.deepEqual(A.drawAudit(DB!, id, 20, 's').map((t) => t.id), a.map((t) => t.id), 'seeded');
  assert.notDeepEqual(A.drawAudit(DB!, id, 20, 'other').map((t) => t.id), a.map((t) => t.id));
  assert.ok(new Set(a.map((t) => t.tf)).size >= 3, 'spread over the timeframes');
  assert.ok(a.every((t) => t.ordinal === 1));
  const cards = A.auditCards(a, SRC!);
  assert.ok(cards.filter((c) => c.svg).length >= 18, cards.map((c) => c.note).join(' | '));
  // Drawn through the run's as-of date only: a trade entered after it can't be rebuilt from what the run could see.
  const late = a.filter((t) => t.entryTime.slice(0, 10) > '2016-01-04');
  assert.ok(late.length > 0);
  for (const c of A.auditCards(late, SRC!, '2016-01-04')) assert.match(c.note ?? '', /not in the rebuilt series|not in the source/, c.trade.entryTime);
  const html = A.auditHtml(cards, { runId: id, seed: 's', specHash: 'a'.repeat(64), codeHash: 'b'.repeat(64) });
  assert.equal((html.match(/<svg /g) ?? []).length, cards.filter((c) => c.svg).length);
  assert.ok(html.includes('E(t−1), the limit before rounding'));
  assert.ok(!/<script|https?:\/\/(?!www\.w3\.org)/i.test(html));
  // The rebuilt limit agrees with the stored one.
  for (const c of cards.filter((x) => x.svg)) {
    const k = Object.keys(c.checks).find((x) => x.startsWith('limit on'))!;
    const m = /^(\S+) \(rebuilt (\S+)\)$/.exec(c.checks[k])!;
    assert.equal(m[1], m[2], c.trade.symbol);
  }
});

test('readings: each cell names the criterion it failed, in its own numbers, signs kept and a near-zero mean never shown as +0.00R', async () => {
  const S = await import('../src/research/ten-ema/stats');
  type Cell = Parameters<typeof S.explainCell>[0];
  const cell = (o: { verdict?: string; paired?: number; t?: number | null; ci?: [number, number] | null; meanR?: number; agree?: number; counted?: number; q?: number | null }): Cell => ({
    verdict: o.verdict ?? 'no edge', meanR: o.meanR ?? 0, q: o.q ?? 0.5,
    years: { agree: o.agree ?? 4, counted: o.counted ?? 5 },
    c2: { paired: o.paired ?? 500, t: o.t === undefined ? 1 : o.t, ci: o.ci === undefined ? [-0.01, 0.05] : o.ci },
  }) as unknown as Cell;
  const r = (c: Cell, tf: 'D' | 'M' = 'D') => S.explainCell(c, tf);

  assert.deepEqual(r(cell({ paired: 40 })), { reading: 'too few to judge', why: 'only 40 trades with a matched random entry (needs 100)' });
  assert.equal(r(cell({ paired: 40 }), 'M').reading, 'no edge', 'monthly and quarterly need 30, not 100');
  assert.equal(r(cell({ t: null })).reading, 'too few to judge');
  assert.deepEqual(r(cell({ t: 3.6, ci: [0.05, 0.3], meanR: -0.19 })), { reading: 'beats random but net loss', why: 'it beat random at t 3.60 but lost money after costs (−0.19R a trade)' });
  assert.deepEqual(r(cell({ t: 1.84, meanR: 0.004 })), { reading: 'net profit but no better than random', why: 'it made +0.004R a trade after costs, but no more than its random twins (t 1.84, under 2.5)' });
  assert.equal(r(cell({ t: 2.7, ci: [-0.003, 0.2], meanR: 0.3 })).why, 'it made +0.30R a trade after costs, but no more than its random twins (its interval reaches −0.003R)');
  assert.deepEqual(r(cell({ t: -1.33, meanR: -0.16 })), { reading: 'no edge', why: 'it averaged −0.16R a trade after costs and did no better than random (t −1.33)' });
  assert.equal(r(cell({ verdict: 'worse than random', t: -3.1, ci: [-0.3, -0.1], meanR: -0.4 })).why, 'it did worse than random at t −3.10');
  assert.deepEqual(r(cell({ t: 3, ci: [0.02, 0.2], meanR: 0.2, agree: 2, counted: 5, q: 0.2 })), {
    reading: 'beats random and profits, but fails a check', why: 'it beat random at t 3.00 and made +0.20R a trade, but only 2 of 5 years agree and q 0.20 after the correction for 70 cells',
  });
  assert.deepEqual(r(cell({ verdict: 'holds up', t: 3, ci: [0.02, 0.2], meanR: 0.2, q: 0.05 })), { reading: 'holds up', why: 'it beat random at t 3.00 and made +0.20R a trade after costs' });
});
