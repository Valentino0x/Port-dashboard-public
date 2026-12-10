import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import; every src/ module is loaded in
// `before` with await import() (a hoisted static import once ran against the
// live DB). No network: TradeStation is replaced by a fake fetcher over a
// "truth" series per symbol, and the router is called in-process (no port).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-idea-bars-heal-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

type Bar = import('../src/ideas/types').DailyBar;
let B: typeof import('../src/ideas/bars');
let H: typeof import('../src/ideas/series-heal');
let EV: typeof import('../src/ideas/bar-events');
let IDEAS: typeof import('../src/db/ideas');
let SERIES: typeof import('../src/jack/series');
let BREADTH: typeof import('../src/bottom-watch/breadth');
let STUDY: typeof import('../src/jack/event-study');
let ROUTER: typeof import('../src/server/ideas');
let SCANNER: typeof import('../src/ideas/scanner');
let REPAIR: typeof import('../src/ideas/split-repair');
let JHEAL: typeof import('../src/jack/heal');
let SHADOW: typeof import('../src/db/shadow-trades');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  B = await import('../src/ideas/bars');
  H = await import('../src/ideas/series-heal');
  EV = await import('../src/ideas/bar-events');
  IDEAS = await import('../src/db/ideas');
  SERIES = await import('../src/jack/series');
  BREADTH = await import('../src/bottom-watch/breadth');
  STUDY = await import('../src/jack/event-study');
  ROUTER = await import('../src/server/ideas');
  SCANNER = await import('../src/ideas/scanner');
  REPAIR = await import('../src/ideas/split-repair');
  JHEAL = await import('../src/jack/heal');
  SHADOW = await import('../src/db/shadow-trades');
  ({ getDb } = await import('../src/db/schema'));
  assert.ok(path.resolve(getDb().name).startsWith(path.resolve(dir)), 'tests must not touch the live database');
});

/** `n` weekdays ending on `last`, ascending. */
function weekdays(n: number, last = '2026-11-20'): string[] {
  const out: string[] = [];
  const d = new Date(`${last}T12:00:00Z`);
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() - 1);
  }
  return out.reverse();
}
const D = weekdays(320);
/** 6 PM ET on D's last day: that session is final, and it's the latest weekday. */
const NOW = new Date('2026-11-20T23:00:00Z');
const NEXT_NOW = new Date('2026-11-23T23:00:00Z');

/** A deterministic wiggle around `level`. */
const bar = (date: string, level: number, i: number): Bar => {
  const c = Math.round((level * (1 + 0.02 * Math.sin(i / 3))) * 100) / 100;
  return { date, open: c, high: Math.round(c * 101) / 100, low: Math.round(c * 99) / 100, close: c, volume: 1_000_000 };
};
const scale = (b: Bar, k: number): Bar => ({ ...b, open: b.open / k, high: b.high / k, low: b.low / k, close: b.close / k, volume: b.volume * k });

/** TradeStation's view of each symbol (today's adjusted frame). */
const truth = new Map<string, Bar[]>();
const calls: { symbol: string; barsback: number }[] = [];
const fake: import('../src/ideas/bars').DailyBarFetcher = async (symbol, barsback) => {
  calls.push({ symbol, barsback });
  return (truth.get(symbol) ?? []).slice(-barsback);
};

/**
 * A symbol that split 2:1 at D[310]: stored through D[309] in the old frame
 * (≈100), TradeStation's history halved before the split (≈50) and ≈50 after.
 */
function splitSymbol(symbol: string): { oldFrame: Bar[]; adjusted: Bar[] } {
  const oldFrame = D.slice(0, 310).map((d, i) => bar(d, 100, i));
  const adjusted = [...oldFrame.map((b) => scale(b, 2)), ...D.slice(310).map((d, i) => bar(d, 50, 310 + i))];
  truth.set(symbol, adjusted);
  IDEAS.upsertBars(symbol, oldFrame);
  return { oldFrame, adjusted };
}

/** A symbol whose stored bars (through D[309]) already match TradeStation's. */
function steadySymbol(symbol: string, level = 80): Bar[] {
  const all = D.map((d, i) => bar(d, level, i));
  truth.set(symbol, all);
  IDEAS.upsertBars(symbol, all.slice(0, 310));
  return all;
}

const near = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('splitRatioOf: 2:1, 3:1, 1:10, 3:2 and a revision', () => {
  assert.equal(H.splitRatioOf(100, 50), 2);
  assert.equal(H.splitRatioOf(521.94, 173.98), 3, "SOXX's stored close vs TradeStation's after its 3:1");
  assert.equal(H.splitRatioOf(1, 10), 0.1, 'a 1:10 reverse split');
  assert.equal(H.splitRatioOf(150, 100.5), 1.5, '3:2 within 2%');
  assert.equal(H.splitRatioOf(100, 97), 'revision');
  assert.equal(H.splitRatioOf(100, 0), 'revision');
  assert.equal(H.splitLabel(2), '2:1');
  assert.equal(H.splitLabel(3), '3:1');
  assert.equal(H.splitLabel(0.1), '1:10');
  assert.equal(H.splitLabel(1.5), '3:2');
  assert.equal(H.splitLabel('revision'), 'revision');
  // A step finder's wider slack: XP's 2:1 carried a −3% session on top.
  assert.equal(H.splitRatioOf(30.41, 15.71), 'revision');
  assert.equal(H.splitRatioOf(30.41, 15.71, 0.06), 2);
});

test('the futures tail checks keep their tolerance after the move (re-exported)', async () => {
  const F = await import('../src/jack/futures');
  const S = await import('../src/stretch/bars');
  assert.equal(F.seriesReshifted, H.seriesReshifted);
  assert.equal(F.changedCloses, H.changedCloses);
  assert.equal(S.mergeDownload, H.mergeDownload);
  const a = D.slice(0, 20).map((d, i) => bar(d, 100, i));
  const tiny = a.map((b) => ({ ...b, close: b.close * (1 + 1e-5) }));
  assert.equal(H.seriesReshifted(a, tiny), true, 'futures: 1e-9 sees a 1e-5 change');
  assert.equal(H.seriesReshifted(a, tiny, H.STOCK_TOLERANCE), false, 'stocks: print noise is not a split');
  assert.equal(H.changedCloses(a, tiny, H.STOCK_TOLERANCE), 0);
});

test('a synthetic 2:1 split: the incremental check reloads the whole series, stored bars rescaled', async () => {
  const { adjusted } = splitSymbol('SPLT');
  calls.length = 0;
  const before = EV.barsRewriteCount();
  const r = await B.refreshBars(['SPLT'], undefined, { fetcher: fake, now: NOW, gapMs: 0 });
  assert.deepEqual(r.failed, []);
  assert.equal(r.fetched, 1);
  assert.equal(calls.length, 2, 'the tail fetch, then the whole series');
  assert.ok(calls[0].barsback >= 5 && calls[0].barsback < 30, `tail fetch ${calls[0].barsback}`);
  assert.ok(calls[1].barsback >= 1300, 'the whole series');
  const after = IDEAS.allBars('SPLT');
  assert.equal(after.length, 320);
  assert.deepEqual(after.map((b) => b.close), adjusted.map((b) => b.close), 'every stored bar in TradeStation\'s frame');
  near(after[0].close, adjusted[0].close);
  assert.ok(after[309].close < 60 && after[310].close < 60, 'no step left at the split');
  assert.equal(r.healed.length, 1);
  const h = r.healed[0];
  assert.equal(h.kind, 'split');
  assert.equal(h.ratio, 2);
  assert.equal(h.label, '2:1');
  assert.equal(h.firstDiffDate, D[0]);
  assert.ok(h.lastDiffDate! < D[310] && h.lastDiffDate! >= D[300], `frames diverged just before the split (${h.lastDiffDate})`);
  assert.equal(h.applied, true);
  assert.equal(EV.barsRewriteCount(), before + 1, 'one rewrite announced');
  const log = IDEAS.listBarHeals('SPLT');
  assert.equal(log.length, 1);
  assert.equal(log[0].ratio, 2);
  assert.equal(log[0].source, 'incremental');
  assert.equal(log[0].bars_before, 310);
  assert.equal(log[0].bars_after, 320);
});

test('an unchanged series causes no reload', async () => {
  const all = steadySymbol('SAME');
  calls.length = 0;
  const before = EV.barsRewriteCount();
  const r = await B.refreshBars(['SAME'], undefined, { fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(calls.length, 1, 'the tail fetch only');
  assert.deepEqual(r.healed, []);
  assert.equal(EV.barsRewriteCount(), before);
  assert.deepEqual(IDEAS.allBars('SAME').map((b) => b.close), all.map((b) => b.close), 'the new bars appended');
  // Current already: no request at all.
  calls.length = 0;
  const again = await B.refreshBars(['SAME'], undefined, { fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(again.skipped, 1);
  assert.equal(calls.length, 0);
});

test('a short download never deletes stored bars', async () => {
  // (a) A split, but TradeStation hands back far fewer bars than stored: nothing is written.
  const { oldFrame } = splitSymbol('SHRT');
  const shortFetch: import('../src/ideas/bars').DailyBarFetcher = async (symbol, barsback) =>
    (truth.get(symbol) ?? []).slice(-Math.min(barsback, 100));
  const r = await B.refreshBars(['SHRT'], undefined, { fetcher: shortFetch, now: NOW, gapMs: 0 });
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].error, /kept the stored ones/);
  const kept = IDEAS.allBars('SHRT');
  assert.equal(kept.length, 310, 'stored bars untouched');
  assert.deepEqual(kept.map((b) => b.close), oldFrame.map((b) => b.close), 'and no tail bars mixed into the old frame');
  assert.deepEqual(IDEAS.listBarHeals('SHRT'), []);

  // (b) TradeStation's history ends two sessions before what's stored (a revised old print forces a replace):
  // the stored bars past its end stay (mergeDownload).
  const all = D.map((d, i) => bar(d, 60, i));
  IDEAS.upsertBars('LAGS', all);
  const revised = all.slice(0, 318).map((b, i) => (i === 100 ? { ...b, close: b.close * 1.03, high: b.high * 1.03 } : b));
  truth.set('LAGS', revised);
  const v = await B.runBarsVerify({ symbols: ['LAGS'], fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(v.healed, 1);
  assert.equal(v.changed[0].kind, 'revision');
  assert.equal(v.changed[0].firstDiffDate, D[100]);
  const after = IDEAS.allBars('LAGS');
  assert.equal(after.length, 320, 'D[318] and D[319] kept although the download stops at D[317]');
  assert.equal(after[319].date, D[319]);
  near(after[100].close, revised[100].close);
});

test('the rolling verify covers every symbol within 10 nights, after a first-night full pass', () => {
  const syms = Array.from({ length: 500 }, (_, i) => `S${i}`);
  const first = H.rollingVerifyPlan(null, '2026-11-02', syms);
  assert.equal(first.full, true);
  assert.equal(first.symbols.length, 500, 'first night: the whole universe');
  let marker = first.next;
  assert.deepEqual(H.rollingVerifyPlan(marker, '2026-11-02', syms).symbols, [], 'one pass a session');
  const seen = new Map<string, number>();
  const sessions = weekdays(10, '2026-11-16');
  for (const s of sessions) {
    const p = H.rollingVerifyPlan(marker, s, syms);
    assert.equal(p.full, false);
    assert.ok(p.symbols.length < 500 * 0.2, `about a tenth a night (${p.symbols.length})`);
    for (const x of p.symbols) seen.set(x, (seen.get(x) ?? 0) + 1);
    marker = p.next;
  }
  assert.equal(seen.size, 500, 'every symbol within 10 nights');
  assert.ok([...seen.values()].every((n) => n === 1), 'each exactly once');
  // The bucket is the symbol's own, whatever else is in the universe.
  assert.equal(H.verifyBucketOf('SOXX'), H.verifyBucketOf('SOXX'));
  assert.ok(H.verifyBucketOf('SOXX') >= 0 && H.verifyBucketOf('SOXX') < H.VERIFY_BUCKETS);
});

test('the nightly verify: first scan compares everything stored and heals an old step; then a tenth a night', async () => {
  getDb().prepare("DELETE FROM idea_meta WHERE key = 'bars_verify'").run();
  // OLD: a 3:1 split long ago, its step older than any tail fetch can see; stored through today.
  const pre = D.slice(0, 200).map((d, i) => bar(d, 90, i));
  const post = D.slice(200).map((d, i) => bar(d, 30, 200 + i));
  IDEAS.upsertBars('OLD', [...pre, ...post]);
  truth.set('OLD', [...pre.map((b) => scale(b, 3)), ...post]);
  const tickers = ['OLD', 'SAME'];
  const plan = B.nightlyVerifyPlan(tickers, NOW);
  assert.equal(plan.full, true);
  assert.ok(plan.symbols.includes('OLD') && plan.symbols.includes('SPLT') && plan.symbols.includes('LAGS'), 'every stored symbol, in the universe or not');
  const r = await B.refreshBars(tickers, undefined, { verify: plan.symbols, verifySource: 'first-pass', fetcher: fake, now: NOW, gapMs: 0 });
  const old = r.healed.find((h) => h.symbol === 'OLD');
  assert.ok(old, 'the old step healed');
  assert.equal(old!.ratio, 3);
  assert.equal(old!.source, 'first-pass');
  assert.equal(old!.lastDiffDate, D[199]);
  assert.ok(IDEAS.allBars('OLD').every((b) => b.close < 40), 'one frame throughout');
  const note = B.finishNightlyVerify(plan, r);
  assert.match(note!, /first full pass/);
  const marker = IDEAS.getBarVerifyMarker();
  assert.equal(marker?.session, D[319]);
  assert.equal(marker?.bucket, H.VERIFY_BUCKETS - 1);

  // The next scan night: the first bucket only, and a second scan that night verifies nothing.
  const next = B.nightlyVerifyPlan(tickers, NEXT_NOW);
  assert.equal(next.full, false);
  assert.equal(next.bucket, 0);
  assert.ok(next.symbols.every((s) => H.verifyBucketOf(s) === 0));
  // A night the compares fail (logged out) leaves the marker, so the slice runs again.
  const failing: import('../src/ideas/bars').DailyBarFetcher = async () => { throw new Error('not authorized'); };
  const bad = await B.refreshBars([], undefined, { verify: ['OLD', 'SAME', 'SPLT'], fetcher: failing, now: NEXT_NOW, gapMs: 0 });
  B.finishNightlyVerify({ ...next, symbols: ['OLD', 'SAME', 'SPLT'] }, bad);
  assert.equal(IDEAS.getBarVerifyMarker()?.session, D[319], 'marker unchanged');
});

test('onBarsRewritten fires and the caches drop', async () => {
  // HOOK: stored through today with a missed 2:1 step at D[250], so the heal
  // moves neither its newest date nor the count of names on it (the breadth
  // key's other parts): only the rewrite counter can tell the cache.
  const pre = D.slice(0, 250).map((d, i) => bar(d, 120, i));
  const post = D.slice(250).map((d, i) => bar(d, 60, 250 + i));
  IDEAS.upsertBars('HOOK', [...pre, ...post]);
  const adjusted = [...pre.map((b) => scale(b, 2)), ...post];
  truth.set('HOOK', adjusted);
  // JACK's series cache holds the old frame until told.
  const cachedBefore = SERIES.completedBars('HOOK');
  assert.ok(cachedBefore[0].close > 100);

  // Breadth: a tracked universe of stocks, built once.
  const db = getDb();
  const stocks = Array.from({ length: 3 }, (_, i) => `BRD${i}`);
  for (const s of [...stocks, 'HOOK']) {
    steadyIfMissing(s);
    db.prepare('INSERT OR IGNORE INTO idea_universe (ticker) VALUES (?)').run(s);
    db.prepare("INSERT OR REPLACE INTO jack_symbols (symbol, kind, updated_at) VALUES (?, 'stock', datetime('now'))").run(s);
  }
  await BREADTH.universeBreadthReady();
  assert.equal(BREADTH.universeBreadth().building, false, 'cached');

  // JACK rows recorded on the mixed bars: the 2:1 step read as a crash, and a screen row after it.
  const ev = db.prepare("INSERT INTO jack_events (symbol, date, type, key, severity, title, data_json) VALUES (?, ?, ?, ?, 2, ?, '{}')");
  ev.run('HOOK', D[240], 'rsi_overbought', '', 'before the step');
  ev.run('HOOK', D[250], 'big_down', '', '-50.0% day');
  ev.run('HOOK', D[250], 'gap_down', '', 'gapped down 50%');
  ev.run('HOOK', D[255], 'screen_enter', 'leaders', "entered screen 'leaders'");
  ev.run('HOOK', D[256], 'filing_8k', 'acc-1', '8-K item 2.02');
  const mem = db.prepare('INSERT INTO jack_screen_members (screen, date, symbol, rank, universe_size) VALUES (?, ?, ?, 1, 100)');
  mem.run('leaders', D[245], 'HOOK');
  mem.run('leaders', D[255], 'HOOK');

  const seen: string[] = [];
  const off = EV.onBarsRewritten((s) => seen.push(s));
  const r = await B.runBarsVerify({ symbols: ['HOOK'], fetcher: fake, now: NOW, gapMs: 0 });
  off();
  assert.deepEqual(seen, ['HOOK'], 'fired once, with the symbol');
  assert.equal(r.healed, 1);
  const cachedAfter = SERIES.completedBars('HOOK');
  assert.notEqual(cachedAfter, cachedBefore, 'JACK reread the series');
  near(cachedAfter[0].close, adjusted[0].close);
  assert.equal(BREADTH.universeBreadth().building, true, 'the breadth key moved: a rebuild started');
  await BREADTH.universeBreadthReady();
  // JACK: bar events redone on the healed bars (no crash on the split day); screen and filing events kept;
  // membership from the session the frames diverged dropped, the row before it kept.
  const evs = db.prepare("SELECT date, type FROM jack_events WHERE symbol = 'HOOK' ORDER BY date, type").all() as { date: string; type: string }[];
  assert.ok(!evs.some((e) => e.type === 'big_down' || e.type === 'gap_down'), `no step events left: ${JSON.stringify(evs)}`);
  assert.ok(evs.some((e) => e.type === 'screen_enter') && evs.some((e) => e.type === 'filing_8k'), 'screen and filing events untouched');
  const mems = db.prepare("SELECT date FROM jack_screen_members WHERE symbol = 'HOOK'").all() as { date: string }[];
  assert.deepEqual(mems.map((m) => m.date), [D[245]], 'membership from the split session on dropped');
  assert.equal(IDEAS.listBarHeals('HOOK')[0].frames_from, D[250], 'a plain split: the frames diverged at the step');
  assert.equal(JHEAL.applyBarHealsToJack().heals, 0, 'each heal applied once');
  assert.equal(STUDY.eventStudyBarsRewritten(), true, 'the event study is marked stale');
  // No SPY bars here, so the study can't run: the mark stays for the next try.
  assert.equal(await STUDY.runEventStudy(), null);
  assert.equal(STUDY.eventStudyBarsRewritten(), true);
});

function steadyIfMissing(symbol: string): void {
  if (IDEAS.allBars(symbol).length) return;
  steadySymbol(symbol, 40 + symbol.charCodeAt(symbol.length - 1) % 20);
}

// ── The verify route, called in-process ──────────────────────────────────────

interface Reply { status: number; body: any }
function call(method: 'GET' | 'POST', url: string, body?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let status = 200;
    const req = { method, url, originalUrl: url, body, headers: {}, query: {} } as never;
    const res = {
      statusCode: 200,
      status(c: number) { status = c; this.statusCode = c; return this; },
      json(b: unknown) { resolve({ status, body: b }); return this; },
      setHeader() { return this; },
      getHeader() { return undefined; },
    } as never;
    (ROUTER.ideasRouter as unknown as (q: unknown, s: unknown, n: (e?: unknown) => void) => void)(req, res, (e?: unknown) =>
      reject(e ?? new Error(`no route for ${method} ${url}`)));
  });
}

const fingerprint = (symbol: string) => JSON.stringify(IDEAS.allBars(symbol));

test('the verify route with dryRun changes nothing', async () => {
  B.setDailyBarFetcher(fake);
  try {
    splitSymbol('RTSPL');
    steadySymbol('RTSAME');
    IDEAS.upsertBars('RTSAME', truth.get('RTSAME')!);
    const before = { a: fingerprint('RTSPL'), b: fingerprint('RTSAME'), heals: IDEAS.listBarHeals().length, rewrites: EV.barsRewriteCount() };

    const bad = await call('POST', '/api/ideas/bars/verify', { dryRun: 'yes' });
    assert.equal(bad.status, 400);

    const r = await call('POST', '/api/ideas/bars/verify', { dryRun: true, symbols: ['rtspl', 'RTSAME', '/NQ', 'NOSUCH'] });
    assert.equal(r.status, 200);
    assert.equal(r.body.dryRun, true);
    assert.equal(r.body.checked, 2);
    assert.equal(r.body.healed, 0);
    assert.equal(r.body.changed.length, 1);
    const c = r.body.changed[0];
    assert.equal(c.symbol, 'RTSPL');
    assert.equal(c.ratio, 2);
    assert.equal(c.firstDiffDate, D[0]);
    near(c.storedClose / c.fetchedClose, 2, 1e-6);
    assert.equal(c.applied, false);
    assert.deepEqual(r.body.skipped.map((s: { symbol: string }) => s.symbol).sort(), ['/NQ', 'NOSUCH']);

    assert.equal(fingerprint('RTSPL'), before.a, 'stored bars untouched');
    assert.equal(fingerprint('RTSAME'), before.b);
    assert.equal(IDEAS.listBarHeals().length, before.heals, 'no heal logged');
    assert.equal(EV.barsRewriteCount(), before.rewrites, 'no rewrite announced');

    const st = await call('GET', '/api/ideas/bars/verify/status');
    assert.equal(st.body.running, false);
    assert.equal(st.body.last.dryRun, true);
    assert.equal(st.body.last.changed[0].symbol, 'RTSPL');

    // Never two at once: a run in flight answers 409.
    let release!: () => void;
    const gate = new Promise<void>((res) => { release = res; });
    const slow = B.runBarsVerify({ symbols: ['RTSAME'], dryRun: true, gapMs: 0, fetcher: async (s, n) => { await gate; return fake(s, n); } });
    const busy = await call('POST', '/api/ideas/bars/verify', { dryRun: true });
    assert.equal(busy.status, 409);
    await assert.rejects(B.runBarsVerify({ dryRun: true }), B.BarsVerifyBusyError);
    release();
    await slow;

    // Without dryRun the same compare heals.
    const live = await call('POST', '/api/ideas/bars/verify', { symbols: ['RTSPL'] });
    assert.equal(live.status, 200);
    assert.equal(live.body.healed, 1);
    assert.equal(live.body.changed[0].applied, true);
    assert.deepEqual(IDEAS.allBars('RTSPL').map((b) => b.close), truth.get('RTSPL')!.map((b) => b.close));
    assert.equal(IDEAS.listBarHeals('RTSPL')[0].source, 'verify');
  } finally {
    B.setDailyBarFetcher(null);
  }
});

// ── Review follow-ups (2026-11-25) ───────────────────────────────────────────

test('a differing newest (unsettled) bar does not heal in the verify path', async () => {
  const all = D.map((d, i) => bar(d, 70, i));
  truth.set('UNSET', all);
  // The last bar stored before its print settled: 1% off.
  IDEAS.upsertBars('UNSET', all.map((b, i) => (i === all.length - 1 ? { ...b, close: b.close * 1.01, high: b.high * 1.01 } : b)));
  const heals = IDEAS.listBarHeals().length;
  const v = await B.runBarsVerify({ symbols: ['UNSET'], fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(v.checked, 1);
  assert.deepEqual(v.changed, [], 'not a heal');
  assert.equal(IDEAS.listBarHeals().length, heals);
  near(IDEAS.allBars('UNSET').at(-1)!.close, all.at(-1)!.close);
});

test('a tail fetch with no overlap leads to a whole fetch', async () => {
  const all = steadySymbol('NOOV', 33);
  calls.length = 0;
  const noOverlap: import('../src/ideas/bars').DailyBarFetcher = async (symbol, barsback) => {
    calls.push({ symbol, barsback });
    const t = truth.get(symbol)!;
    return barsback >= 1300 ? t.slice(-barsback) : t.filter((b) => b.date > D[309]);
  };
  const r = await B.refreshBars(['NOOV'], undefined, { fetcher: noOverlap, now: NOW, gapMs: 0 });
  assert.equal(calls.length, 2, 'the tail, then the whole series');
  assert.ok(calls[1].barsback >= 1300);
  assert.deepEqual(r.healed, [], 'one frame: nothing to heal');
  assert.deepEqual(IDEAS.allBars('NOOV').map((b) => b.close), all.map((b) => b.close));
});

test('a futures root passes through refreshBars untouched (src/jack/futures.ts heals its own)', async () => {
  const { oldFrame } = splitSymbol('/ZZ');
  calls.length = 0;
  const r = await B.refreshBars(['/ZZ'], undefined, { verify: ['/ZZ'], fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(calls.length, 1, 'the tail only: no reshift check, no verify');
  assert.deepEqual(r.healed, []);
  const after = IDEAS.allBars('/ZZ');
  assert.equal(after[0].close, oldFrame[0].close, 'older bars as they were');
  assert.equal(after.at(-1)!.date, D[319]);
});

test('a failed verify falls back to the incremental refresh, unless the frames are mixed', async () => {
  // (a) The whole fetch fails (HTTP 500): tonight's bars still come in, the incremental way.
  steadySymbol('FBK', 44);
  const failWhole: import('../src/ideas/bars').DailyBarFetcher = async (symbol, barsback) => {
    if (barsback >= 1300) throw Object.assign(new Error('Request failed with status code 500'), { response: { status: 500 } });
    return (truth.get(symbol) ?? []).slice(-barsback);
  };
  const a = await B.refreshBars(['FBK'], undefined, { verify: ['FBK'], fetcher: failWhole, now: NOW, gapMs: 0 });
  assert.deepEqual(a.failed, []);
  assert.deepEqual(a.verified.failed.map((f) => f.error), ['HTTP 500']);
  assert.equal(IDEAS.allBars('FBK').at(-1)!.date, D[319], 'refreshed incrementally');

  // (b) A split the verify can't apply (TradeStation's history too short): no fallback, the symbol stays stale.
  splitSymbol('FBS');
  const shortWhole: import('../src/ideas/bars').DailyBarFetcher = async (symbol, barsback) =>
    (truth.get(symbol) ?? []).slice(-Math.min(barsback, 100));
  const b = await B.refreshBars(['FBS'], undefined, { verify: ['FBS'], fetcher: shortWhole, now: NOW, gapMs: 0 });
  assert.equal(b.failed.length, 1);
  assert.match(b.failed[0].error, /split.*kept the stored ones/);
  assert.equal(IDEAS.allBars('FBS').length, 310, 'nothing written: no new bars on the old frame');

  // (c) The same short history over a plain revision: not a frame problem, so the tail comes in.
  const all = D.map((d, i) => bar(d, 55, i));
  truth.set('FBR', all);
  IDEAS.upsertBars('FBR', all.slice(0, 310).map((x, i) => (i === 250 ? { ...x, close: x.close * 1.03 } : x)));
  const c = await B.refreshBars(['FBR'], undefined, { verify: ['FBR'], fetcher: shortWhole, now: NOW, gapMs: 0 });
  assert.deepEqual(c.failed, []);
  assert.equal(c.verified.failed.length, 1);
  assert.equal(IDEAS.allBars('FBR').at(-1)!.date, D[319]);
});

test('a refetch with a price ≤ 0 where the stored bar was positive is refused', async () => {
  const { oldFrame } = splitSymbol('NEGP');
  const t = truth.get('NEGP')!;
  t[200] = { ...t[200], low: -0.05 };
  const v = await B.runBarsVerify({ symbols: ['NEGP'], fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(v.healed, 0);
  assert.match(v.failed[0].error, /≤ 0/);
  assert.deepEqual(IDEAS.allBars('NEGP').map((b) => b.close), oldFrame.map((b) => b.close), 'stored series kept');
});

test('a heal classifies on the newest differing bar: an old revised print never hides a split', async () => {
  const pre = D.slice(0, 300).map((d, i) => bar(d, 90, i));
  const post = D.slice(300).map((d, i) => bar(d, 45, 300 + i));
  const adjusted = [...pre.map((b) => scale(b, 2)), ...post];
  truth.set('MIXD', adjusted);
  // Stored: the old frame before the split, its oldest print one TradeStation later corrected.
  IDEAS.upsertBars('MIXD', [...pre.map((b, i) => (i === 0 ? { ...b, close: b.close * 1.3 } : b)), ...post]);
  const v = await B.runBarsVerify({ symbols: ['MIXD'], fetcher: fake, now: NOW, gapMs: 0, dryRun: true });
  const c = v.changed[0];
  assert.equal(c.kind, 'split', 'classified on the newest differing bar');
  assert.equal(c.ratio, 2);
  assert.equal(c.lastDiffDate, D[299]);
  assert.equal(c.firstDiffDate, D[0]);
  assert.equal(c.firstLabel, 'revision', 'the oldest differing bar alone reads as a revision');
  assert.equal(c.framesFrom, D[0], 'with a revised print among them, the bad sessions start at it');
});

test('route: 400 for symbols: [], 409 for a verify while a scan runs and for a scan while a verify runs; a scheduled scan waits', async () => {
  const empty = await call('POST', '/api/ideas/bars/verify', { symbols: [] });
  assert.equal(empty.status, 400);
  const none = await B.runBarsVerify({ symbols: [], dryRun: true, gapMs: 0, fetcher: fake });
  assert.equal(none.checked, 0, 'an explicit empty list compares nothing');

  const db = getDb();
  db.prepare('DELETE FROM idea_universe').run();
  db.prepare("INSERT INTO idea_universe (ticker) VALUES ('NOBARS')").run();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  B.setDailyBarFetcher(async () => { await gate; return []; });
  try {
    const scan = SCANNER.runIdeaScan('manual', { memos: false }).then(() => null, (e: Error) => e);
    assert.equal(SCANNER.getScanProgress().running, true);
    const during = await call('POST', '/api/ideas/bars/verify', { dryRun: true });
    assert.equal(during.status, 409);
    assert.match(during.body.error, /scan is running/);
    release();
    const err = await scan;
    assert.match(String(err), /No bar data/, 'no bars for the lone ticker, so no hits and no memo files');

    // A verify in flight: a manual scan is refused, a scheduled one waits for it.
    let releaseV!: () => void;
    const gateV = new Promise<void>((r) => { releaseV = r; });
    const slow = B.runBarsVerify({ symbols: ['SAME'], dryRun: true, gapMs: 0, fetcher: async (s, n) => { await gateV; return fake(s, n); } });
    const refused = await call('POST', '/api/ideas/scan');
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /verify is running/);
    const waiting = SCANNER.runIdeaScan('cron', { memos: false }).then(() => null, (e: Error) => e);
    await new Promise((r) => setTimeout(r, 20));
    assert.match(SCANNER.getScanProgress().detail, /waiting for the bar verify/);
    releaseV();
    await slow;
    assert.match(String(await waiting), /No bar data/, 'then it ran');
  } finally {
    B.setDailyBarFetcher(null);
  }
});

// ── scripts/repair-split-hits.ts (src/ideas/split-repair.ts) ─────────────────

const step = (symbol: string, date: string, splitRatio: number | null, kind: 'split' | 'outlier' = 'split'): import('../src/ideas/split-repair').SplitStep => ({
  symbol, date, prevDate: date, prevClose: 100, close: splitRatio ? 100 / splitRatio : 30, ratio: splitRatio ? 1 / splitRatio : 0.3,
  kind, split: splitRatio ? `${splitRatio}:1` : null, splitRatio, gapRatio: null, volumeRatio: null, volumeAgrees: null,
});
const heal = (kind: string, ratio: number | null, lastDiff: string, healedAt = '2026-11-18T01:30:00.000Z') => ({
  id: 1, symbol: 'X', healed_at: healedAt, source: 'first-pass', kind, ratio, label: kind, last_diff: lastDiff,
});

test('repair: a step is confirmed only by a split heal of the same ratio just before it', () => {
  const c = REPAIR.confirmsStep;
  assert.equal(c(heal('split', 2, D[299]), step('X', D[300], 2)), true);
  assert.equal(c(heal('split', 8, D[299]), step('X', D[300], 8)), true);
  // VISN: TradeStation corrected a −0.05 print on 2025-10-10; the bounces after it are steps, not splits.
  assert.equal(c(heal('revision', null, '2025-10-10'), step('VISN', '2025-10-14', 2)), false, 'a revision confirms nothing');
  assert.equal(c(heal('split', 10, D[299]), step('X', D[300], 2)), false, 'a different ratio');
  assert.equal(c(heal('split', 2, D[299]), step('X', D[300], null, 'outlier')), false, 'an outlier step');
  assert.equal(c(heal('split', 2, D[270]), step('X', D[300], 2)), false, 'differences ending weeks before the step');
  assert.equal(c(heal('split', 2, D[299], '2026-10-01T12:00:00.000Z'), step('X', D[300], 2)), false, 'healed before the step');
});

test('repair: a dry run writes nothing; --write backs up, voids only confirmed rows and purges JACK rows', async () => {
  const db = getDb();
  const dbPath = process.env.DB_PATH!;
  const healedAt = '2026-11-18T01:30:00.000Z'; // ET 2026-11-17: the window ends there
  for (const s of ['RPSPL', 'RPREV', 'RPMIS']) steadySymbol(s, 50);
  const base = { source: 'first-pass', missing: 0, extra: 0, bars_before: 320, bars_after: 320, healed_at: healedAt };
  IDEAS.recordBarHeal({ ...base, symbol: 'RPSPL', kind: 'split', ratio: 2, label: '2:1', first_ratio: 2,
    first_diff: D[0], last_diff: D[299], frames_from: D[300], stored_close: 100, fetched_close: 50, changed: 295 });
  IDEAS.recordBarHeal({ ...base, symbol: 'RPREV', kind: 'revision', ratio: null, label: 'revision', first_ratio: null,
    first_diff: D[290], last_diff: D[290], frames_from: D[290], stored_close: -0.05, fetched_close: 0.3, changed: 1 });
  IDEAS.recordBarHeal({ ...base, symbol: 'RPMIS', kind: 'split', ratio: 10, label: '10:1', first_ratio: 10,
    first_diff: D[0], last_diff: D[299], frames_from: D[300], stored_close: 500, fetched_close: 50, changed: 295 });
  const scanId = IDEAS.createScan(D[305], 'cron');
  const levels = { entry: 9999, stop: 9000, target: 12000, riskReward: 1 };
  const hitId = IDEAS.upsertHit(scanId, D[305], { ticker: 'RPSPL', setupKey: 'ten-ema-tag', setupName: 't', score: 50, stats: { direction: 'long' }, levels });
  const arm = (ticker: string, scan: string, key: string, hit: number | null) => ({
    hitId: hit as number, scanDate: scan, periodId: scan, ticker, setupKey: key, setupName: 't', score: 50, side: 'long' as const,
    entryKind: 'stop' as const, entry: 52, stop: 48, target: 60, quantity: 10, riskUsd: 40, expiresOn: '2026-12-31',
  });
  SHADOW.armTrades([
    arm('RPSPL', D[295], 'ten-ema-tag', null),              // armed before the split: pre-split levels
    arm('RPSPL', D[305], 'ten-ema-tag', hitId),             // from a hit fired on the mixed bars (made open below)
    arm('RPSPL', D[306], 'ten-ema-tag-weekly', hitId),      // the same hit's weekly row, closed
    arm('RPREV', D[285], 'ten-ema-tag', null),              // before a revision "step": must stay
    arm('RPMIS', D[295], 'ten-ema-tag', null),              // before a step of another ratio: must stay
  ]);
  db.prepare("UPDATE shadow_trades SET status = 'open' WHERE ticker = 'RPSPL' AND scan_date = ?").run(D[305]);
  db.prepare("UPDATE shadow_trades SET status = 'closed', exited_at = ?, r_multiple = -1 WHERE ticker = 'RPSPL' AND scan_date = ?").run(`${D[308]} 15:00:00`, D[306]);
  const ev = db.prepare("INSERT INTO jack_events (symbol, date, type, key, severity, title, data_json, created_at) VALUES (?, ?, ?, ?, 2, ?, '{}', ?)");
  ev.run('RPSPL', D[300], 'big_down', '', '-50.0% day', '2026-10-23 21:00:00');
  ev.run('RPSPL', D[301], 'screen_enter', 'leaders', 'entered', '2026-10-24 01:00:00');
  ev.run('RPSPL', D[310], 'volume_surge', '', 'redone after the heal', '2026-11-19 01:00:00');
  const mem = db.prepare('INSERT INTO jack_screen_members (screen, date, symbol, rank, universe_size) VALUES (?, ?, ?, 1, 100)');
  for (const d of [D[299], D[301], D[316]]) mem.run('leaders', d, 'RPSPL');

  const steps = [step('RPSPL', D[300], 2), step('RPREV', D[292], 2), step('RPMIS', D[300], 2)];
  const state = () => JSON.stringify({
    shadow: db.prepare('SELECT id, status FROM shadow_trades ORDER BY id').all(),
    events: db.prepare('SELECT COUNT(*) AS n FROM jack_events').get(),
    members: db.prepare('SELECT COUNT(*) AS n FROM jack_screen_members').get(),
    hits: db.prepare('SELECT COUNT(*) AS n FROM idea_hits').get(),
  });
  const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('pre-split-repair-'));

  const before = state();
  const dry = await REPAIR.runSplitRepair({ dbPath, steps });
  assert.equal(state(), before, 'a dry run writes nothing');
  assert.deepEqual(backups(), []);
  assert.deepEqual(dry.plan.steps.filter((s) => s.heal).map((s) => s.step.symbol), ['RPSPL']);
  assert.equal(dry.plan.toVoid.length, 2);
  assert.ok(dry.plan.toVoid.every((x) => x.row.ticker === 'RPSPL'));
  assert.equal(dry.plan.closed.length, 1);
  assert.deepEqual(dry.plan.events.map((e) => e.type), ['big_down'], 'only bar events made before the heal');
  assert.deepEqual(dry.plan.members.map((m) => m.date), [D[301]], 'only the window from the step to the heal');

  const refused = await REPAIR.runSplitRepair({ dbPath, steps, write: true, writers: () => ['the dashboard backend'] });
  assert.deepEqual(refused.refused, ['the dashboard backend']);
  assert.equal(state(), before, 'refused: nothing written');

  const w = await REPAIR.runSplitRepair({ dbPath, steps, write: true, writers: () => [] });
  assert.ok(w.backup && fs.existsSync(w.backup), 'backed up first');
  assert.equal(backups().length, 1);
  assert.equal(w.voided, 2);
  const statusOf = (ticker: string, scan: string) =>
    (db.prepare('SELECT status, void_reason FROM shadow_trades WHERE ticker = ? AND scan_date = ?').get(ticker, scan) as { status: string; void_reason: string | null });
  assert.deepEqual({ ...statusOf('RPSPL', D[295]) }, { status: 'void', void_reason: 'split-unadjusted bars' });
  assert.equal(statusOf('RPSPL', D[305]).status, 'void');
  assert.equal(statusOf('RPSPL', D[306]).status, 'closed', 'closed rows only with includeClosed');
  assert.equal(statusOf('RPREV', D[285]).status, 'armed', 'a revision confirms nothing');
  assert.equal(statusOf('RPMIS', D[295]).status, 'armed', 'nor does a heal of another ratio');
  const evTypes = (db.prepare("SELECT type FROM jack_events WHERE symbol = 'RPSPL' ORDER BY date").all() as { type: string }[]).map((e) => e.type);
  assert.deepEqual(evTypes, ['screen_enter', 'volume_surge']);
  const memDates = (db.prepare("SELECT date FROM jack_screen_members WHERE symbol = 'RPSPL' ORDER BY date").all() as { date: string }[]).map((m) => m.date);
  assert.deepEqual(memDates, [D[299], D[316]]);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM idea_hits WHERE ticker = 'RPSPL'").get() as { n: number }).n, 1, 'hits never deleted');

  // Idempotent.
  const again = await REPAIR.runSplitRepair({ dbPath, steps, write: true, writers: () => [] });
  assert.equal(again.voided, 0);
  assert.equal(again.eventsDeleted + again.membersDeleted, 0);
});

test('a heal does not keep growing history backwards: from the stored oldest bar or 1300 sessions, whichever is older', async () => {
  const long = weekdays(1600);
  const pre = long.slice(0, 1550).map((d, i) => bar(d, 80, i));
  const post = long.slice(1550).map((d, i) => bar(d, 40, 1550 + i));
  truth.set('GROW', [...pre.map((b) => scale(b, 2)), ...post]);
  // 1,450 sessions stored (more than 1,300), the old frame before the split. The whole fetch asks for
  // weekdays since the oldest stored bar + 5, so TradeStation hands back a few bars older than it.
  IDEAS.upsertBars('GROW', [...pre.slice(-1400), ...post]);
  calls.length = 0;
  const v = await B.runBarsVerify({ symbols: ['GROW'], fetcher: fake, now: NOW, gapMs: 0 });
  assert.equal(v.healed, 1);
  assert.ok(calls[0].barsback > 1450, 'the fetch reached past the oldest stored bar');
  const after = IDEAS.allBars('GROW');
  assert.equal(after[0].date, long[150], 'from the stored oldest date, not the older bars the fetch brought');
  assert.equal(after.length, 1450);

  // A short stored history takes the full 1,300 sessions (the scan's window), no more.
  IDEAS.upsertBars('GROW2', [...pre.slice(-50), ...post]);
  truth.set('GROW2', truth.get('GROW')!);
  const fetchAll: import('../src/ideas/bars').DailyBarFetcher = async (symbol) => truth.get(symbol) ?? [];
  await B.runBarsVerify({ symbols: ['GROW2'], fetcher: fetchAll, now: NOW, gapMs: 0 });
  assert.equal(IDEAS.allBars('GROW2').length, 1300, 'not the 1,600 TradeStation offered');
});
