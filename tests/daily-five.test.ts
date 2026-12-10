import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import — static imports are hoisted, so
// every src/ module is loaded in `before` (see tests/tweet-feed/outcomes.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-daily-five-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { DailyBar } from '../src/ideas/types';
import type { DailyFiveFacts, Pick } from '../src/daily-five/types';
import type { SetupCandidate, SelectEnv } from '../src/daily-five/select';

let S: typeof import('../src/daily-five/select');
let W: typeof import('../src/daily-five/write');
let C: typeof import('../src/daily-five/chart');
let P: typeof import('../src/daily-five/post');
let D: typeof import('../src/daily-five/db');
let F: typeof import('../src/daily-five/facts');
let SC: typeof import('../src/daily-five/scorecard');
let getDb: typeof import('../src/db/schema').getDb;

before(async () => {
  S = await import('../src/daily-five/select');
  W = await import('../src/daily-five/write');
  C = await import('../src/daily-five/chart');
  P = await import('../src/daily-five/post');
  D = await import('../src/daily-five/db');
  F = await import('../src/daily-five/facts');
  SC = await import('../src/daily-five/scorecard');
  ({ getDb } = await import('../src/db/schema'));
  getDb();
});

const plan = (entry: number, stop: number, target: number) => ({ entry, stop, target, riskReward: Math.round(((target - entry) / (entry - stop)) * 100) / 100 });
const NONE = { entry: null, stop: null, target: null, riskReward: null };

function setup(symbol: string, score: number, over: Partial<SetupCandidate> = {}): SetupCandidate {
  return {
    hitId: score, symbol, setupKey: 'ten-ema-tag', setupName: '10 EMA Tag', score,
    stats: { direction: 'long', close: 50, 'streak (days since last touch)': 9 },
    levels: plan(51, 48, 57.5), levelsConfirm: null, ...over,
  };
}

function env(over: Partial<SelectEnv> = {}): SelectEnv {
  return {
    liquidity: () => ({ close: 50, avgDollarVolM: 100, adrPct: 3 }),
    daysToEarnings: () => null,
    recent: new Set(),
    excluded: new Set(['SPY', 'QQQ', 'IWM']),
    ...over,
  };
}

// ── Selection ────────────────────────────────────────────────────────────────

test('select: five setups by score, each name once', () => {
  const sel = S.selectPicks(
    [setup('AAA', 90), setup('BBB', 95), setup('CCC', 80), setup('DDD', 70), setup('AAA', 60, { setupKey: 'ten-ema-tag-weekly' }), setup('EEE', 50), setup('FFF', 40)],
    env(),
  );
  assert.deepEqual(sel.setups.map((s) => s.candidate.symbol), ['BBB', 'AAA', 'CCC', 'DDD', 'EEE']);
  assert.equal(S.selectPicks([setup('AAA', 90), setup('BBB', 80)], env()).setups.length, 2, 'fewer qualify → a shorter list (MIN_PICKS decides whether it is built)');
});

test('select: filters — plan, direction, liquidity, pinned, earnings, repeats, watch hits', () => {
  const sel = S.selectPicks([
    setup('NOPLAN', 99, { levels: NONE }),
    setup('AMBIG', 98, { stats: { direction: 'long', 'direction ambiguous': 'gap crossed the band' } }),
    setup('THIN', 97),
    setup('PINNED', 96),
    setup('ER', 95),
    setup('RECENT', 94),
    setup('WATCH', 93, { setupKey: 'ten-ema-watch' }),
    setup('OK1', 50), setup('OK2', 40), setup('OK3', 30),
  ], env({
    liquidity: (s) => s === 'THIN' ? { close: 50, avgDollarVolM: 4, adrPct: 3 } : s === 'PINNED' ? { close: 72, avgDollarVolM: 200, adrPct: 0.16 } : { close: 50, avgDollarVolM: 100, adrPct: 3 },
    daysToEarnings: (s) => (s === 'ER' ? 3 : 40),
    recent: new Set(['RECENT']),
  }));
  assert.deepEqual(sel.setups.map((s) => s.candidate.symbol), ['OK1', 'OK2', 'OK3']);
  const why = Object.fromEntries(sel.skipped.map((s) => [s.symbol, s.reason]));
  assert.equal(why.NOPLAN, 'no trade plan tonight');
  assert.equal(why.AMBIG, 'direction ambiguous');
  assert.match(why.THIN, /thin/);
  assert.match(why.PINNED, /pinned/);
  assert.equal(why.ER, 'reports in 3 days');
  assert.equal(why.RECENT, 'on a recent list');
  assert.equal(why.WATCH, undefined, 'watch hits are context, not candidates');
});

test('select: weekly/monthly tags fall back to the confirmation plan; daily tags are stop entries', () => {
  assert.equal(S.choosePlan('ten-ema-tag', 'long', plan(10, 9, 12.5), null, null).planKind, 'stop-entry');
  assert.equal(S.choosePlan('ten-ema-tag-monthly', 'long', plan(10, 9, 12.5), null, null).planKind, 'band');
  const c = S.choosePlan('ten-ema-tag-weekly', 'long', NONE, plan(10.2, 9, 13.2), null);
  assert.equal(c.planKind, 'confirm');
  assert.equal(c.plan?.entry, 10.2);
  assert.equal(S.choosePlan('ten-ema-tag', 'long', NONE, plan(10.2, 9, 13.2), null).problem, 'no trade plan tonight', 'daily tags have no confirm variant');
  assert.equal(S.orderType('long', 'band'), 'Buy limit');
  assert.equal(S.orderType('long', 'stop-entry'), 'Buy stop');
  assert.equal(S.orderType('short', 'band'), 'Sell limit');
  assert.equal(S.orderType('short', 'confirm'), 'Sell stop');
});

test('select: a plan must still be workable from the close (2026-11-17 MU: the price had fallen through the band limit)', () => {
  const at = (close: number, adrPct = 3) => ({ close, adrPct });
  // MU: monthly long, buy limit 764.39 at the top of the band, close 712.42 — the pullback already went through it.
  const mu = S.choosePlan('ten-ema-tag-monthly', 'long', plan(764.39, 712.25, 990), null, at(712.42, 6.25));
  assert.equal(mu.planKind, null);
  assert.match(mu.problem!, /already went through the buy limit \(764\.39; close 712\.42\)/);
  // …with a live confirmation stop entry, that one is published instead.
  const conf = S.choosePlan('ten-ema-tag-monthly', 'long', plan(764.39, 712.25, 990), plan(720, 700, 780), at(712.42, 6.25));
  assert.equal(conf.planKind, 'confirm');
  // PLNT: monthly short, sell limit 61.62 above a 61.14 close — live.
  assert.equal(S.choosePlan('ten-ema-tag-monthly', 'short', plan(61.62, 64.04, 51.14), null, at(61.14)).planKind, 'band');
  // TTD: daily long, buy stop 15.12 above a 14.93 close — live.
  assert.equal(S.choosePlan('ten-ema-tag', 'long', plan(15.12, 14.32, 16.42), null, at(14.93, 4)).planKind, 'stop-entry');
  // A buy stop at or under the close has already triggered; a close through the stop is done.
  assert.match(S.choosePlan('ten-ema-tag', 'long', plan(49, 47, 55), null, at(50)).problem!, /already past the buy stop/);
  assert.match(S.choosePlan('ten-ema-tag', 'short', plan(49, 51, 45), null, at(51.5)).problem!, /at or through the stop/);
  // An entry 6.7 daily ranges away isn't for tomorrow.
  assert.match(S.choosePlan('ten-ema-tag', 'long', plan(60, 45, 80), null, at(50)).problem!, /6\.7 daily ranges/);
  // Through selectPicks: the stale name is skipped with the reason.
  const sel = S.selectPicks([setup('MU', 90, { setupKey: 'ten-ema-tag-monthly', levels: plan(764.39, 712.25, 990) }), setup('OK', 50)], env({
    liquidity: (s) => (s === 'MU' ? { close: 712.42, avgDollarVolM: 25000, adrPct: 6.25 } : { close: 50, avgDollarVolM: 100, adrPct: 3 }),
  }));
  assert.deepEqual(sel.setups.map((s) => s.candidate.symbol), ['OK']);
  assert.match(sel.skipped.find((s) => s.symbol === 'MU')!.reason, /through the buy limit/);
});

// ── Writing checks ───────────────────────────────────────────────────────────

function pick(over: Partial<Pick> = {}): Pick {
  return {
    rank: 1, symbol: 'MTRN', name: 'Materion', kind: 'setup', label: '', held: false,
    stats: { close: 197.8, chg1d: -1.2, chg5d: 3.4, chg20d: -18.8, volVsAvg: 0.46, avgDollarVolM: 49.4, adrPct: 6.78, off52wHigh: -39.1, vsSma50: -8.2, vsSma200: 4.1 },
    setup: {
      setupKey: 'ten-ema-tag-monthly', setupName: '10 EMA Tag (Monthly)', timeframe: 'monthly', direction: 'long', score: 93.6,
      planKind: 'band', plan: { entry: 209.21, stop: 193.73, target: 252.81, riskReward: 2.82 },
      context: { 'monthly 10 EMA': 208.17, 'monthly streak just ended': 15 }, hitId: 7,
    },
    earnings: null,
    ...over,
  };
}

function facts(picks: Pick[]): DailyFiveFacts {
  return { date: '2026-11-16', forDate: '2026-11-17', market: [{ symbol: 'SPY', close: 590.12, chg1d: 0.4 }], spyVsSma50: 2.1, spyVsSma200: 8.3, picks, skipped: [] };
}

test('write: numbers in the text must come from the facts (rounding allowed, inventions flagged)', () => {
  const f = facts([pick()]);
  const nums = W.factNumbers(f);
  assert.deepEqual(W.unsupportedNumbers('A 15-bar monthly streak, down 18.8% in 20 sessions and 39% off the high.', nums), []);
  assert.deepEqual(W.unsupportedNumbers('Revenue grew 23% to $1.4 billion; the 10 EMA sits at 208.17.', nums), ['23', '1.4']);
  assert.deepEqual(W.unsupportedNumbers('Reports Nov 17 — the 50-day and 200-day are rising.', nums), [], 'dates of the list and chart vocabulary are fine');
  const checks = W.checkContent({ headline: 'Five names', intro: 'x', picks: [{ symbol: 'MTRN', take: 'Up 31% since May.', paragraph: 'ok' }], source: 'claude' }, f);
  assert.deepEqual(checks, [{ field: 'MTRN take', numbers: ['31'] }]);
});

test('write: X length counts CJK/emoji double and links as 23; every built post fits', () => {
  assert.equal(W.xLength('abc'), 3);
  assert.equal(W.xLength('🧵'), 2);
  assert.equal(W.xLength('see https://example.com/a/very/long/path/that/goes/on'), 4 + 23);
  const long = 'This take runs on and on about the setup and its context and why the stop matters so much here, '.repeat(4);
  const f = facts([pick({ held: true }), pick({ rank: 2, symbol: 'KD', kind: 'mover', setup: undefined, mover: { digestScore: 5, dir: 1, events: [{ title: 'New 52-week high', dir: 1 }, { title: 'Golden cross', dir: 1 }], headlines: [] } })]);
  const posts = W.buildThread(f, { headline: 'Momentum retests', intro: 'i', picks: [{ symbol: 'MTRN', take: long, paragraph: 'p' }, { symbol: 'KD', take: 'Breakout on volume.', paragraph: 'p' }], source: 'claude' });
  assert.equal(posts.length, 4);
  for (const p of posts) assert.ok(W.xLength(p.text) <= 280, `${W.xLength(p.text)}: ${p.text}`);
  assert.equal(posts[0].media, 'card.png');
  assert.match(posts[1].text, /^2\/ \$MTRN · 10 EMA tag · Monthly · Long\nBuy limit 209\.21 \(close 197\.80\) · Stop 193\.73 · Target 252\.81 \(2\.82R\)/);
  assert.match(posts[1].text, /…\n\nDisclosure: I hold \$MTRN\.$/, 'clipped take, disclosure kept');
  assert.equal(posts[1].media, 'chart-1-MTRN.png');
  assert.match(posts[2].text, /On the move · Up\nNew 52-week high · Golden cross/);
  assert.match(posts[3].text, /^4\/4 Watchlist for research, not investment advice\..* I hold positions in \$MTRN\./);
  assert.ok(posts.every((p) => !/https?:/.test(p.text)), 'no links (X charges $0.20 for one)');
});

test('write: JACK event titles shorten for display, screen entries go last, names lose share-class boilerplate', () => {
  assert.equal(W.shortEvent({ type: 'new_high_52w', title: 'new 52-week closing high (84.78) on 8.2× volume' }), 'New 52-week high');
  assert.equal(W.shortEvent({ type: 'gap_up', title: 'gapped up 21.0% above the prior high, faded intraday' }), 'Gapped up 21.0%, faded');
  assert.equal(W.shortEvent({ type: 'volume_surge', title: 'volume 8.2× 20d avg on +14.0%' }), 'Volume 8.2× average');
  assert.equal(W.shortEvent({ type: 'lose_sma200', title: 'closed below 200d SMA (99.10)' }), 'Lost the 200-day');
  assert.equal(W.shortEvent({ type: 'big_up', title: '+12.2% day (4.4× ATR)' }), '+12.2% day');
  const p = pick({ kind: 'mover', setup: undefined, mover: { digestScore: 1, dir: 1, headlines: [], events: [
    { type: 'screen_enter', title: "joined screen 'new_highs': closing at a fresh 52-week high (rank 1 of 18)", dir: 1 },
    { type: 'new_high_52w', title: 'new 52-week closing high (84.78)', dir: 1 },
    { type: 'gap_up', title: 'gapped up 21.0% above the prior high', dir: 1 },
  ] } });
  assert.equal(W.eventsLine(p, 3), 'New 52-week high · Gapped up 21.0% · Joined the new highs screen');
  assert.equal(W.cleanName('Ecopetrol S.A. American Depositary Shares'), 'Ecopetrol S.A.');
  assert.equal(W.cleanName('Alphabet Inc. Class A Common Stock'), 'Alphabet Inc.');
  assert.equal(W.cleanName('Telus Corporation Ordinary Shares'), 'Telus Corporation');
  assert.equal(W.cleanName('Unity Software Inc.'), 'Unity Software Inc.');
});

test('write: the template covers every pick when Claude is unavailable', () => {
  const f = facts([pick()]);
  const c = W.templateContent(f, 'no key');
  assert.equal(c.source, 'template');
  assert.equal(c.picks.length, 1);
  assert.deepEqual(W.checkContent(c, f), [], 'template text uses only fact numbers');
});

// ── Charts ───────────────────────────────────────────────────────────────────

function bars(n: number, start = 100): DailyBar[] {
  const out: DailyBar[] = [];
  const d = new Date('2021-01-04T12:00:00Z');
  let c = start;
  for (let i = 0; out.length < n; i++) {
    const day = new Date(d.getTime() + i * 86_400_000);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    const o = c;
    c = Math.max(1, c * (1 + Math.sin(out.length / 9) * 0.01));
    out.push({ date: day.toISOString().slice(0, 10), open: o, high: Math.max(o, c) * 1.01, low: Math.min(o, c) * 0.99, close: c, volume: 1e6 + out.length });
  }
  return out;
}

test('chart: setups draw their own timeframe with the band and the plan; movers get 50/200-day lines', () => {
  const daily = bars(1300);
  const spec = C.chartSpecFor(pick(), daily);
  assert.equal(spec.timeframe, 'monthly');
  assert.ok(spec.bars.length <= 54 && spec.bars.length > 40);
  assert.deepEqual(spec.levels.map((l) => l.label), ['Target 252.81', 'Buy limit 209.21', 'Stop 193.73']);
  assert.equal(spec.band!.upper.length, spec.bars.length);
  const svg = C.renderChartSvg(spec, { width: 1200, height: 675, title: '$MTRN · Monthly' });
  assert.match(svg, /^<svg [^>]*viewBox="0 0 1200 675"/);
  assert.match(svg, /Buy limit 209\.21/);
  assert.ok(!/NaN|undefined/.test(svg), 'no NaN coordinates');
  const m = C.chartSpecFor(pick({ kind: 'mover', setup: undefined, mover: { digestScore: 1, dir: 1, events: [], headlines: [] } }), daily);
  assert.equal(m.timeframe, 'daily');
  assert.deepEqual(m.legend.map((l) => l.label), ['50-day', '200-day']);
  assert.ok(!/NaN/.test(C.renderChartSvg(m, { width: 372, height: 168, axes: false })));
  assert.deepEqual(C.niceTicks(193.7, 252.9, 5), [200, 210, 220, 230, 240, 250]);
});

test('facts: bar statistics as of the list session', () => {
  const b = bars(300);
  const st = F.barStats(b)!;
  assert.equal(st.close, Math.round(b[299].close * 100) / 100);
  assert.equal(st.chg1d, Math.round(((b[299].close / b[298].close) - 1) * 1000) / 10);
  assert.ok(st.vsSma200 !== null && st.off52wHigh !== null && st.off52wHigh <= 0);
});

// ── Posting ──────────────────────────────────────────────────────────────────

test('post: a thread chains replies, saves each id, and a retry resumes without double-posting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-d5-post-'));
  fs.writeFileSync(path.join(tmp, 'card.png'), 'x');
  fs.writeFileSync(path.join(tmp, 'chart-1-A.png'), 'x');
  const posts = [{ text: 'one', media: 'card.png' }, { text: 'two', media: 'chart-1-A.png' }, { text: 'three', media: null }];
  const calls: string[] = [];
  let failOn = 'three';
  let n = 0;
  const poster = {
    async uploadImage(file: string) { calls.push(`upload ${path.basename(file)}`); return `m${++n}`; },
    async createPost(text: string, replyTo: string | null, media: string[]) {
      if (text === failOn) throw new Error('X 503: busy');
      calls.push(`post ${text} reply=${replyTo} media=${media.join(',')}`);
      return `t-${text}`;
    },
  };
  const saved: (string | null)[][] = [];
  const first = await P.postThread(posts, tmp, [], poster, (ids) => saved.push([...ids]));
  assert.equal(first.error, 'post 3 of 3: X 503: busy');
  assert.deepEqual(first.postedIds, ['t-one', 't-two', null]);
  assert.equal(saved.length, 2, 'saved after each post');
  failOn = '';
  calls.length = 0;
  const second = await P.postThread(posts, tmp, first.postedIds, poster, () => undefined);
  assert.equal(second.error, null);
  assert.deepEqual(calls, ['post three reply=t-two media='], 'only the missing post, replying to the last one up');
  assert.deepEqual(P.threadProblems([{ text: 'x'.repeat(281), media: 'nope.png' }, { text: 'see https://x.com', media: null }], tmp), [
    'post 1 is 281 characters (max 280)', "post 1's image nope.png hasn't been rendered", 'post 2 has a link (X charges $0.20 for a post with a link)',
  ]);
});

// ── DB + scorecard ───────────────────────────────────────────────────────────

test('db: lists save with their items, posted lists are frozen, recent symbols feed the no-repeat rule', () => {
  const f = facts([pick(), pick({ rank: 2, symbol: 'KD', kind: 'mover', setup: undefined, mover: { digestScore: 5, dir: -1, events: [], headlines: [] } })]);
  const content = W.templateContent(f);
  D.saveList({ date: '2026-11-16', status: 'draft', trigger: 'test', facts: f, content, posts: W.buildThread(f, content), checks: [], model: null, costUsd: 0.05 });
  const rec = D.getList('2026-11-16')!;
  assert.equal(rec.status, 'draft');
  assert.equal(rec.posts.length, 4);
  assert.deepEqual([...D.recentSymbols('2026-11-17', 5)].sort(), ['KD', 'MTRN']);
  assert.equal(D.recentSymbols('2026-11-16', 5).size, 0, 'only lists before the date');
  D.saveList({ date: '2026-11-16', status: 'draft', trigger: 'test', facts: f, content, posts: [], checks: [], model: null, costUsd: 0.05 });
  assert.equal(D.getList('2026-11-16')!.costUsd, 0.1, 'a rebuild adds its cost');
  D.updateList('2026-11-16', { status: 'posted', postedIds: ['1', '2'] });
  assert.throws(() => D.saveList({ date: '2026-11-16', status: 'draft', trigger: 'test', facts: f, content, posts: [], checks: [], model: null, costUsd: 0 }), /posted/);

  // Scorecard: KD is a short-leaning mover; it fell 10% while SPY rose 1% → +11 excess.
  const db = getDb();
  const ins = db.prepare('INSERT OR REPLACE INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const days = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23'];
  days.forEach((d, i) => {
    ins.run('SPY', d, 100, 100, 100, 100 + (i === 1 ? 1 : i * 0.5), 1);
    ins.run('KD', d, 50, 50, 50, i === 1 ? 45 : 50 - i, 1);
    ins.run('MTRN', d, 197.8, 197.8, 197.8, 197.8, 1);
  });
  const card = SC.scorecard();
  const kd = card.rows.find((r) => r.symbol === 'KD')!;
  assert.equal(kd.raw[1], -10);
  assert.equal(kd.excess[1], 11);
  assert.equal(kd.excess[20], null, 'not there yet');
  const all1 = card.summary.find((s) => s.kind === 'all' && s.horizon === 1)!;
  assert.equal(all1.n, 2);
});
