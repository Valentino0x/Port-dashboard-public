import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-outcomes-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { DailyBar } from '../../src/ideas/types';
import type { TweetInput } from '../../src/tweet-feed/normalize';

// Static imports are hoisted above the DB_PATH line, so every src/ module is
// loaded in `before` — a static import here once ran this file against the
// live database.
let O: typeof import('../../src/tweet-feed/outcomes');
let P: typeof import('../../src/tweet-feed/performance');
let nextTradingDay: typeof import('../../src/util/market-hours').nextTradingDay;
let lastCompletedSession: typeof import('../../src/ideas/bars').lastCompletedSession;
let HEDGE: import('../../src/tweet-feed/outcomes').HedgeConfig;

const close = (v: number | null | undefined, expected: number, msg?: string) => {
  assert.ok(v !== null && v !== undefined && Math.abs(v - expected) < 1e-9, `${msg ?? ''} expected ${expected}, got ${v}`);
};

// ── Sessions ───────────────────────────────────────────────────────────────

test('sessions: the entry session is the one in progress or last closed at post time; next is the first open after it', () => {
  // 2026-10-26 is a Monday. ET = UTC-4 until Nov 1.
  assert.deepEqual(O.sessionsForPost('2026-10-26T14:30:00Z'), { entry: '2026-10-26', next: '2026-10-27' }, '10:30 AM ET Monday');
  assert.deepEqual(O.sessionsForPost('2026-10-26T13:30:00Z'), { entry: '2026-10-26', next: '2026-10-27' }, '9:30 AM exactly counts as open');
  assert.deepEqual(O.sessionsForPost('2026-10-26T21:30:00Z'), { entry: '2026-10-26', next: '2026-10-27' }, '5:30 PM ET Monday: Monday just closed');
  assert.deepEqual(O.sessionsForPost('2026-10-26T12:00:00Z'), { entry: '2026-10-23', next: '2026-10-26' }, '8 AM Monday: Friday is the last close, Monday the next open');
  assert.deepEqual(O.sessionsForPost('2026-10-24T15:00:00Z'), { entry: '2026-10-23', next: '2026-10-26' }, 'Saturday');
  assert.deepEqual(O.sessionsForPost('2026-10-25T23:00:00Z'), { entry: '2026-10-23', next: '2026-10-26' }, 'Sunday evening');
  assert.deepEqual(O.sessionsForPost('2026-11-25T22:00:00Z'), { entry: '2026-11-25', next: '2026-11-27' }, 'Wednesday before Thanksgiving: next is Friday');
  assert.deepEqual(O.sessionsForPost('2026-11-26T15:00:00Z'), { entry: '2026-11-25', next: '2026-11-27' }, 'a post on the holiday itself');
  assert.equal(O.sessionsForPost('not a time'), null);

  assert.equal(O.sessionAfter('2026-10-26', 1), '2026-10-27');
  assert.equal(O.sessionAfter('2026-10-26', 5), '2026-11-02');
  assert.equal(O.sessionAfter('2026-10-26', 20), '2026-11-23');
  assert.equal(O.sessionsBetween('2026-10-26', '2026-11-02'), 5);
  assert.equal(O.sessionsBetween('2026-10-26', '2026-10-26'), 0);

  assert.equal(O.expirySession('2026-11-20'), '2026-11-20', 'a Friday');
  assert.equal(O.expirySession('2026-11-21'), '2026-11-20', 'Saturday-dated monthly → Friday');
  assert.equal(O.expirySession('2027-03-26'), '2027-03-25', 'Good Friday → Thursday');
  assert.equal(O.expirySession(null), null);
  assert.equal(O.expirySession('November'), null);
});

test('symbols: OSI → TradeStation option symbol, cash indexes → $X.X', () => {
  assert.equal(O.tsOptionSymbol('AMZN261120C00262500'), 'AMZN 261120C262.5');
  assert.equal(O.tsOptionSymbol('SPY261022P00765000'), 'SPY 261022P765');
  assert.equal(O.tsOptionSymbol('BRK.B261120C00450000'), 'BRK.B 261120C450');
  assert.equal(O.tsOptionSymbol('SPX261023P07685000'), 'SPXW 261023P7685', 'a 0DTE off the monthly date is a weekly');
  assert.equal(O.tsOptionSymbol('SPX261120P07685000'), 'SPX 261120P7685', 'the November monthly keeps the SPX root');
  assert.equal(O.tsOptionSymbol('NDX261030C26000000'), 'NDXP 261030C26000');
  assert.equal(O.tsUnderlying('MXEA'), '$MXEA.X');
  assert.equal(O.tsOptionSymbol('garbage'), null);
  assert.equal(O.tsOptionSymbol(null), null);
  assert.equal(O.tsUnderlying('SPX'), '$SPX.X');
  assert.equal(O.tsUnderlying('spxw'), '$SPX.X');
  assert.equal(O.tsUnderlying('amzn'), 'AMZN');
});

test('hedge: a put BUY on an index/ETF or at/above the premium line; config falls back field by field', () => {
  const cfg = O.parseHedgeConfig({ indexTickers: ['spy', 'QQQ', 'bad ticker!'], premiumUsd: 2_000_000 });
  assert.deepEqual([...cfg.indexTickers], ['SPY', 'QQQ']);
  assert.equal(cfg.premiumUsd, 2_000_000);
  assert.equal(O.isHedge({ ticker: 'SPY', right: 'P', side: 'buyer', premium_usd: 100_000 }, cfg), true);
  assert.equal(O.isHedge({ ticker: 'spy', right: 'P', side: 'buyer', premium_usd: null }, cfg), true, 'case-insensitive');
  assert.equal(O.isHedge({ ticker: 'AMZN', right: 'P', side: 'buyer', premium_usd: 2_000_000 }, cfg), true, 'big put buy anywhere');
  assert.equal(O.isHedge({ ticker: 'AMZN', right: 'P', side: 'buyer', premium_usd: 1_999_999 }, cfg), false);
  assert.equal(O.isHedge({ ticker: 'SPY', right: 'P', side: 'seller', premium_usd: 9e9 }, cfg), false, 'put sellers are not hedging');
  assert.equal(O.isHedge({ ticker: 'SPY', right: 'C', side: 'buyer', premium_usd: 9e9 }, cfg), false);

  const dflt = O.parseHedgeConfig({ indexTickers: 'SPY', premiumUsd: -1 });
  assert.deepEqual([...dflt.indexTickers], O.DEFAULT_HEDGE_TICKERS);
  assert.equal(dflt.premiumUsd, O.DEFAULT_HEDGE_PREMIUM_USD);
  assert.equal(O.loadHedgeConfig(path.join(dir, 'missing.json')).premiumUsd, O.DEFAULT_HEDGE_PREMIUM_USD);
  fs.writeFileSync(path.join(dir, 'bad.json'), '{ not json');
  assert.equal(O.loadHedgeConfig(path.join(dir, 'bad.json')).premiumUsd, O.DEFAULT_HEDGE_PREMIUM_USD, 'broken file → defaults, no throw');
  // The committed config lists SPY.
  assert.ok(O.loadHedgeConfig().indexTickers.has('SPY'));
});

// ── Synthetic bars ─────────────────────────────────────────────────────────

/** Trading sessions from `from` (inclusive) for `n` sessions. */
function sessions(from: string, n: number): string[] {
  const out = [from];
  while (out.length < n) out.push(nextTradingDay(out[out.length - 1]));
  return out;
}

/** Close = base + step × (index from 2026-10-26); open = previous close + half a step. */
function bars(base: number, step: number, from = '2026-10-19', n = 60): DailyBar[] {
  const days = sessions(from, n);
  const i0 = days.indexOf('2026-10-26');
  return days.map((date, i) => {
    const c = base + step * (i - i0);
    return { date, open: c - step / 2, high: c + 1, low: c - 1, close: c, volume: 1000 };
  });
}

const ENTRY_FLOW: import('../../src/tweet-feed/outcomes').OutcomeFlow = {
  id: 1, ticker: 'AMZN', right: 'C', side: 'buyer', direction: 'bullish', strike: 100, price: 2, premium_usd: 1_000_000,
  expiry_date: '2026-10-30', posted_at: '2026-10-26T14:30:00Z',
};

test('computeOutcome: an intraday Monday post, read on Tuesday night — entry and 1d filled, later horizons pending', () => {
  const und = O.seriesOf(bars(100, 1));             // close 100 on 10-26, 101 on 10-27, ...; open 10-27 = 100.5
  const spy = O.seriesOf(bars(500, 0));             // flat
  const opt = O.seriesOf([
    { date: '2026-10-26', open: 2.2, high: 2.6, low: 2.0, close: 2.5, volume: 10 },
    { date: '2026-10-27', open: 2.8, high: 3.1, low: 2.7, close: 3.0, volume: 10 },
    { date: '2026-10-29', open: 3.9, high: 4.1, low: 3.8, close: 4.0, volume: 10 },
  ]);
  const r = O.computeOutcome({ flow: ENTRY_FLOW, underlying: und, spy, option: opt, lastSession: '2026-10-27', hedge: HEDGE })!;
  assert.equal(r.entry_session, '2026-10-26');
  assert.equal(r.next_session, '2026-10-27');
  assert.equal(r.expiry_session, '2026-10-30');
  close(r.entry_px, 100);
  close(r.entry_px_next_open, 100.5);
  close(r.px_1d, 101);
  close(r.ret_1d, 0.01);
  close(r.spy_ret_1d, 0);
  close(r.excess_1d, 0.01);
  assert.equal(r.px_5d, null);
  assert.equal(r.px_20d, null);
  assert.equal(r.px_expiry, null, 'Friday has not happened yet');
  assert.equal(r.ret_5d, null);
  close(r.opt_entry_mark, 2);
  close(r.opt_entry_mark_next_open, 2.8);
  close(r.opt_mark_1d, 3.0);
  close(r.opt_ret_1d, 0.5);
  assert.equal(r.opt_mark_5d, null);
  assert.equal(r.opt_mark_expiry, null);
  assert.equal(r.hedge_flag, 0);
  assert.equal(r.next_due, '2026-10-30', 'the expiry (Friday) is the earliest horizon still to come');
  assert.equal(r.error, null);
});

test('computeOutcome: once every horizon has passed the row is complete; expiry mark is intrinsic; sparse option prints use the last one', () => {
  const und = O.seriesOf(bars(100, 1));
  const spy = O.seriesOf(bars(500, 1));             // SPY also +1/day: 0.2%/day
  const opt = O.seriesOf([
    { date: '2026-10-26', open: 2.2, high: 2.6, low: 2.0, close: 2.5, volume: 10 },
    { date: '2026-10-27', open: 2.8, high: 3.1, low: 2.7, close: 3.0, volume: 10 },
    { date: '2026-10-29', open: 3.9, high: 4.1, low: 3.8, close: 4.0, volume: 10 },
  ]);
  const r = O.computeOutcome({ flow: ENTRY_FLOW, underlying: und, spy, option: opt, lastSession: '2026-11-30', hedge: HEDGE })!;
  close(r.px_5d, 105);  close(r.ret_5d, 0.05);   close(r.spy_ret_5d, 5 / 500);  close(r.excess_5d, 0.05 - 0.01);
  close(r.px_20d, 120); close(r.ret_20d, 0.2);   close(r.excess_20d, 0.2 - 20 / 500);
  close(r.px_expiry, 104, 'Friday 10-30 is 4 sessions after Monday'); close(r.ret_expiry, 0.04);
  close(r.opt_mark_expiry, 4, 'intrinsic: 104 − 100'); close(r.opt_ret_expiry, 1.0);
  close(r.opt_mark_5d, 4.0, 'no print on 11-02: the 10-29 close is the last mark'); close(r.opt_ret_5d, 1.0);
  close(r.opt_mark_20d, 4.0);
  assert.equal(r.next_due, null);
  assert.equal(r.error, null);
});

test('computeOutcome: direction and side adjust the signs; a hedge is flagged', () => {
  const und = O.seriesOf(bars(100, 1));           // rising
  const spy = O.seriesOf(bars(500, 0));
  const opt = O.seriesOf([{ date: '2026-10-27', open: 1.6, high: 1.6, low: 1.4, close: 1.5, volume: 1 }]);
  // Put buyer (bearish) on SPY, stock rose 1% → ret −1%; option fell from 2 to 1.5 → buyer −25%.
  const bear = O.computeOutcome({
    flow: { ...ENTRY_FLOW, ticker: 'SPY', right: 'P', side: 'buyer', direction: 'bearish' },
    underlying: und, spy, option: opt, lastSession: '2026-10-27', hedge: HEDGE,
  })!;
  close(bear.ret_1d, -0.01);
  close(bear.excess_1d, -0.01);
  close(bear.opt_ret_1d, -0.25);
  assert.equal(bear.hedge_flag, 1);
  // Put seller (bullish): ret +1%; the seller gains what the buyer lost: +25%.
  const sell = O.computeOutcome({
    flow: { ...ENTRY_FLOW, right: 'P', side: 'seller', direction: 'bullish' },
    underlying: und, spy, option: opt, lastSession: '2026-10-27', hedge: HEDGE,
  })!;
  close(sell.ret_1d, 0.01);
  close(sell.opt_ret_1d, 0.25);
  assert.equal(sell.hedge_flag, 0);
  // Bearish SPY benchmark: SPY −1% a day while the stock is flat → shorting the stock lagged shorting SPY.
  const spyDown = O.seriesOf(bars(500, -5));
  const flat = O.seriesOf(bars(100, 0));
  const lag = O.computeOutcome({ flow: { ...ENTRY_FLOW, right: 'P', direction: 'bearish' }, underlying: flat, spy: spyDown, option: null, lastSession: '2026-10-27', hedge: HEDGE })!;
  close(lag.ret_1d, 0);
  close(lag.spy_ret_1d, 0.01);
  close(lag.excess_1d, -0.01);
});

test('computeOutcome: missing data — no bars is an error, a series that stops short is an error, a gap in a covering series is not', () => {
  const spy = O.seriesOf(bars(500, 0));
  const none = O.computeOutcome({ flow: ENTRY_FLOW, underlying: null, spy, option: null, lastSession: '2026-10-27', hedge: HEDGE })!;
  assert.equal(none.entry_px, null);
  assert.equal(none.ret_1d, null);
  assert.match(none.error!, /AMZN: no bars/);
  assert.equal(none.next_due, '2026-10-30', 'pending horizons are still tracked');

  const short = O.seriesOf(bars(100, 1).filter((b) => b.date <= '2026-10-26'));
  const behind = O.computeOutcome({ flow: ENTRY_FLOW, underlying: short, spy, option: null, lastSession: '2026-10-27', hedge: HEDGE })!;
  close(behind.entry_px, 100);
  assert.equal(behind.px_1d, null);
  assert.match(behind.error!, /AMZN: bars end before 2026-10-27/);

  const gap = O.seriesOf(bars(100, 1).filter((b) => b.date !== '2026-10-27'));
  const halted = O.computeOutcome({ flow: ENTRY_FLOW, underlying: gap, spy, option: null, lastSession: '2026-10-28', hedge: HEDGE })!;
  assert.equal(halted.px_1d, null);
  assert.equal(halted.entry_px_next_open, null);
  assert.equal(halted.error, null, 'the series covers the date; the name just did not print');

  const noExpiry = O.computeOutcome({ flow: { ...ENTRY_FLOW, expiry_date: null }, underlying: O.seriesOf(bars(100, 1)), spy, option: null, lastSession: '2026-11-30', hedge: HEDGE })!;
  assert.equal(noExpiry.expiry_session, null);
  assert.equal(noExpiry.px_expiry, null);
  assert.equal(noExpiry.next_due, null, 'without an expiry the row completes on the 20d horizon');
  assert.equal(O.computeOutcome({ flow: { ...ENTRY_FLOW, posted_at: 'nope' }, underlying: null, spy: null, option: null, lastSession: '2026-10-27', hedge: HEDGE }), null);
  assert.equal(O.adjReturn(0, 5, 1), null, 'a zero entry has no return');
});

// ── The job, with the network faked ────────────────────────────────────────

const AT = (iso: string) => iso;
function input(id: string, text: string, createdAt: string, author = 'CTLNews'): TweetInput {
  return { id, author, text, createdAt, url: `https://x.com/${author}/status/${id}`, media: [], isRetweet: false, isReply: false, source: 'browser', raw: { id } };
}

// Built in `before` (bars() needs the calendar module, loaded there).
let BARS: Record<string, DailyBar[]> = {};
let OPTION_BARS: Record<string, DailyBar[]> = {};
/** Quote snapshots: the session each contract last traded. */
let OPTION_QUOTES: Record<string, DailyBar> = {};
const quoteBatches: string[][] = [];
let clock = new Date('2026-10-27T22:30:00Z'); // 6:30 PM ET Tuesday → last completed session 2026-10-27
const refreshed: string[][] = [];
const optionFetches: string[] = [];

let server: http.Server;
let base = '';
async function get(p: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p);
  return { status: res.status, json: await res.json() };
}
async function post(p: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, { method: 'POST' });
  return { status: res.status, json: await res.json() };
}

test.before(async () => {
  const { getDb } = await import('../../src/db/schema');
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  O = await import('../../src/tweet-feed/outcomes');
  P = await import('../../src/tweet-feed/performance');
  ({ nextTradingDay } = await import('../../src/util/market-hours'));
  ({ lastCompletedSession } = await import('../../src/ideas/bars'));
  HEDGE = O.parseHedgeConfig({ indexTickers: ['SPY'], premiumUsd: 5_000_000 });
  BARS = { AMZN: bars(100, 1), SPY: bars(500, 1), NVDA: bars(200, -1) };
  OPTION_BARS = { 'AMZN 261120C262.5': bars(6.6, 0.1).filter((b) => b.date >= '2026-10-26') };
  // The quote for 10-27 says the same as the (late) daily bar will: close 6.7.
  OPTION_QUOTES = { 'AMZN 261120C262.5': { date: '2026-10-27', open: 6.65, high: 6.8, low: 6.6, close: 6.7, volume: 500 } };
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');

  O.useOutcomeProviders({
    refreshUnderlying: async (symbols) => {
      refreshed.push(symbols);
      return { failed: symbols.filter((s) => !BARS[s]).map((symbol) => ({ symbol, error: 'HTTP 404' })) };
    },
    underlyingBars: (symbol, from, to) => (BARS[symbol] ?? []).filter((b) => b.date >= from && b.date <= to),
    fetchOptionBars: async (symbol) => {
      optionFetches.push(symbol);
      const b = OPTION_BARS[symbol];
      if (!b) throw new Error('HTTP 404');
      // TradeStation publishes the latest session's daily bar late: never the clock's last session.
      return b.filter((x) => x.date <= O.sessionAfter('2026-10-26', 30) && x.date < lastCompletedSession(clock));
    },
    fetchOptionQuotes: async (symbols) => {
      quoteBatches.push(symbols);
      return symbols.filter((s) => OPTION_QUOTES[s]).map((s) => ({ symbol: s, ...OPTION_QUOTES[s] }));
    },
    now: () => clock,
  });

  const ctl = db.getSourceByHandle('CTLNews')!;
  const other = db.insertSource({ handle: 'OtherFlow', parser_profile: 'ctl', access: 'browser' });
  poller.ingestOne(ctl, input('1981000000000000001', '2000 $AMZN November 20th 262.5 calls $6.60 ($1.32M Premium)', AT('2026-10-26T14:30:00Z')));
  poller.ingestOne(other, input('1981000000000000002', '1000 $AMZN November 20th 262.5 calls $6.70 ($670K Premium)', AT('2026-10-26T14:40:00Z'), 'OtherFlow'));
  poller.ingestOne(ctl, input('1981000000000000003', '1500 $SPY November 20th 650 puts $5.00 ($750K Premium)', AT('2026-10-26T15:00:00Z')));
  poller.ingestOne(ctl, input('1981000000000000004', '300 $NVDA December 18th 200 put seller $7.95 ($238K Premium)', AT('2026-10-26T21:30:00Z')));
  poller.ingestOne(ctl, input('1981000000000000005', '100 $ZZZZ November 20th 10 calls $1.00 ($10K Premium)', AT('2026-10-26T16:00:00Z')));

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('run: fills every flow it can, records symbol failures on their rows, fetches each contract once', async () => {
  const { getDb } = await import('../../src/db/schema');
  const s = (await O.runOutcomes({ trigger: 'manual' }))!;
  assert.equal(s.trigger, 'manual');
  assert.equal(s.lastSession, '2026-10-27');
  assert.equal(s.considered, 5);
  assert.equal(s.updated, 5);
  assert.deepEqual(refreshed.at(-1)!.sort(), ['AMZN', 'NVDA', 'SPY', 'ZZZZ'], 'underlyings plus SPY, once');
  assert.deepEqual([...optionFetches], ['AMZN 261120C262.5', 'SPY 261120P650', 'ZZZZ 261120C10', 'NVDA 261218P200'], 'in posting order; the two AMZN flows share one contract');
  assert.equal(s.optionContractsFetched, 4);
  assert.equal(s.optionContractsQuoted, 1, 'the AMZN contract\'s Tuesday came from the quote; the failed contracts were not asked for');
  assert.deepEqual(quoteBatches, [['AMZN 261120C262.5']]);
  assert.ok(s.failures.some((f) => f.symbol === 'ZZZZ' && f.error === 'HTTP 404'));

  const rows = getDb().prepare(`
    SELECT f.ticker, f.tweet_id, o.* FROM flow_outcomes o JOIN flow_alerts f ON f.id = o.flow_alert_id ORDER BY f.posted_at, f.id
  `).all() as any[];
  assert.equal(rows.length, 5);
  const amzn = rows.find((r) => r.tweet_id === '1981000000000000001');
  close(amzn.entry_px, 100);
  close(amzn.entry_px_next_open, 100.5);
  close(amzn.px_1d, 101);
  close(amzn.excess_1d, 0.01 - 1 / 500);
  close(amzn.opt_entry_mark, 6.6);
  close(amzn.opt_entry_mark_next_open, 6.65, 'the next session\'s open, from the quote');
  close(amzn.opt_mark_1d, 6.7);
  assert.equal(amzn.next_due, '2026-11-02');
  assert.equal(amzn.error, null);
  assert.equal(amzn.hedge_flag, 0);
  const spy = rows.find((r) => r.ticker === 'SPY');
  assert.equal(spy.hedge_flag, 1, 'put buyer on SPY');
  assert.match(spy.error, /SPY 261120P650: HTTP 404/, 'the contract fetch failed: recorded, retried');
  close(spy.ret_1d, -1 / 500, 'bearish: SPY rose');
  const nvda = rows.find((r) => r.ticker === 'NVDA');
  assert.equal(nvda.entry_session, '2026-10-26', 'posted after the close → Monday is the entry session');
  close(nvda.ret_1d, -0.005, 'put seller is bullish; NVDA fell 1 of 200');
  const zzzz = rows.find((r) => r.ticker === 'ZZZZ');
  assert.equal(zzzz.entry_px, null);
  assert.match(zzzz.error, /ZZZZ: no bars/);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM flow_option_bars').pluck().get(), OPTION_BARS['AMZN 261120C262.5'].filter((b) => b.date <= '2026-10-27').length, 'daily bars through Monday plus the quoted Tuesday');
  assert.deepEqual(getDb().prepare("SELECT open, close, volume FROM flow_option_bars WHERE symbol = 'AMZN 261120C262.5' AND date = '2026-10-27'").get(), { open: 6.65, close: 6.7, volume: 500 });
  assert.equal(O.outcomesStatus().lastSession, '2026-10-27');
  assert.equal(O.outcomesStatus().lastRun?.considered, 5);
});

test('run: idempotent — a second run the same night touches only the rows in error, and changes nothing else', async () => {
  const { getDb } = await import('../../src/db/schema');
  const before = getDb().prepare('SELECT flow_alert_id, updated_at, error FROM flow_outcomes ORDER BY flow_alert_id').all() as any[];
  clock = new Date('2026-10-27T23:00:00Z');
  const fetchesBefore = optionFetches.length;
  const s = (await O.runOutcomes({ trigger: 'cron' }))!;
  assert.equal(s.considered, 3, 'SPY, NVDA and ZZZZ carry errors; the AMZN rows are clean and not due');
  const after = getDb().prepare('SELECT flow_alert_id, updated_at, error FROM flow_outcomes ORDER BY flow_alert_id').all() as any[];
  for (const b of before) {
    const a = after.find((x) => x.flow_alert_id === b.flow_alert_id);
    if (b.error === null) assert.equal(a.updated_at, b.updated_at, `row ${b.flow_alert_id} untouched`);
  }
  assert.equal(optionFetches.length - fetchesBefore, 3, 'the three failing contracts were retried once each');
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM flow_outcomes').pluck().get(), 5, 'no duplicates');
});

test('run: a contract that keeps failing is given up on after OPTION_MAX_FAILS, and its row stops carrying the error', async () => {
  const { getDb } = await import('../../src/db/schema');
  // Two runs so far → count 2. The third fails again → given up.
  const s = (await O.runOutcomes({ trigger: 'cron' }))!;
  assert.equal(O.optionFailCount('SPY 261120P650'), 3);
  assert.ok(!s.failures.some((f) => f.symbol === 'SPY 261120P650'), 'no longer reported');
  const spy = getDb().prepare("SELECT o.error FROM flow_outcomes o JOIN flow_alerts f ON f.id = o.flow_alert_id WHERE f.ticker = 'SPY'").get() as any;
  assert.equal(spy.error, null);
  const fetches = optionFetches.length;
  await O.runOutcomes({ trigger: 'cron' });
  assert.ok(!optionFetches.slice(fetches).includes('SPY 261120P650'), 'not asked for again');
});

test('run: a week later the 5-session horizon is due; the expiry stays pending; hedge flags follow the config', async () => {
  const { getDb } = await import('../../src/db/schema');
  clock = new Date('2026-11-03T22:30:00Z'); // Tuesday 11-03 → last session 11-03; 5d after 10-26 is 11-02
  const s = (await O.runOutcomes({ trigger: 'cron' }))!;
  assert.equal(s.lastSession, '2026-11-03');
  assert.ok(s.considered >= 4, 'everything with a due horizon plus the ZZZZ error row');
  const amzn = getDb().prepare("SELECT o.* FROM flow_outcomes o JOIN flow_alerts f ON f.id = o.flow_alert_id WHERE f.tweet_id = '1981000000000000001'").get() as any;
  const tue = getDb().prepare("SELECT open, close, volume FROM flow_option_bars WHERE symbol = 'AMZN 261120C262.5' AND date = '2026-10-27'").get() as any;
  assert.equal(tue.volume, 1000, 'the official daily bar replaced the quoted one');
  close(tue.open, 6.65);
  close(tue.close, 6.7);
  close(amzn.px_5d, 105);
  close(amzn.excess_5d, 0.05 - 5 / 500);
  assert.equal(amzn.px_20d, null);
  assert.equal(amzn.next_due, '2026-11-20', 'the expiry comes before the 20-session horizon');
  close(amzn.opt_mark_5d, 6.6 + 0.5);

  const cfg = O.parseHedgeConfig({ indexTickers: [], premiumUsd: 1e9 });
  assert.equal(O.refreshHedgeFlags(cfg), 1, 'with no index list and an unreachable premium line the SPY row is un-flagged');
  assert.equal(O.refreshHedgeFlags(cfg), 0, 'nothing left to change');
  assert.equal(O.refreshHedgeFlags(O.loadHedgeConfig()), 1, 'the committed config flags it again');
  assert.equal(await O.catchUpOutcomes(), null, 'already filled through the last completed session');
});

// ── Performance ────────────────────────────────────────────────────────────

test('performance filters: defaults and 400s', () => {
  const f = P.parsePerfFilters({});
  assert.deepEqual(f, { sources: [], basis: 'at_post', excludeHedge: false, returns: 'underlying', from: null, to: null, rank: '20d', top: 10 });
  assert.equal(P.parsePerfFilters({ basis: 'next_open', returns: 'option', exclude_hedge: '1', rank: '5d', top: '99', source: 'ctlnews' }).top, P.MAX_TOP);
  for (const bad of [{ basis: 'intraday' }, { returns: 'spy' }, { exclude_hedge: 'maybe' }, { rank: '3d' }, { top: '0' }, { from: 'yesterday' }, { source: 'bad handle' }]) {
    assert.throws(() => P.parsePerfFilters(bad), /SourceError|must|not a date|handle/, JSON.stringify(bad));
  }
  assert.equal(P.premiumBucket(249_999), 'lt250k');
  assert.equal(P.premiumBucket(250_000), '250k-1m');
  assert.equal(P.premiumBucket(5_000_000), 'gt5m');
  assert.equal(P.premiumBucket(null), 'unknown');
  assert.equal(P.dteBucket(6), 'lt7');
  assert.equal(P.dteBucket(7), '7-30');
  assert.equal(P.dteBucket(90), 'gt90');
  assert.deepEqual(P.stat([3, null, 1, 2]), { n: 3, mean: 2, median: 2 });
  assert.deepEqual(P.stat([4, 1, 2, 3]), { n: 4, mean: 2.5, median: 2.5 });
  assert.deepEqual(P.stat([null]), { n: 0, mean: null, median: null });
});

test('performance: summary, slices with N, confirmed flows, best/worst, and the two bases / return kinds', async () => {
  const perf = P.performance(P.parsePerfFilters({ rank: '5d' }));
  assert.equal(perf.coverage.flows, 5);
  assert.equal(perf.coverage.withOutcome, 5);
  assert.equal(perf.coverage.tracked, 4, 'ZZZZ has no price');
  assert.equal(perf.coverage.horizons['5d'], 4);
  assert.equal(perf.coverage.horizons['20d'], 0);
  assert.equal(perf.coverage.hedgeFlagged, 1);
  assert.equal(perf.summary.n, 4);
  assert.equal(perf.summary.hit.n, 4);
  // AMZN ×2 beat SPY (+5% vs +1%); SPY put: −1%; NVDA put seller: −2.5% vs SPY +1% → 2 of 4.
  close(perf.summary.hit.rate, 0.5);
  assert.deepEqual(perf.slices.source.map((c) => [c.label, c.n]), [['@CTLNews', 3], ['@OtherFlow', 1]]);
  assert.deepEqual(perf.slices.side.map((c) => [c.key, c.n]), [['buyer', 3], ['seller', 1]]);
  assert.deepEqual(perf.slices.right.map((c) => [c.key, c.n]), [['C', 2], ['P', 2]]);
  assert.deepEqual(perf.slices.premium.map((c) => [c.key, c.n]), [['lt250k', 1], ['250k-1m', 2], ['1m-5m', 1]]);
  assert.deepEqual(perf.slices.dte.map((c) => [c.key, c.n]), [['7-30', 3], ['30-90', 1]]);
  assert.deepEqual(perf.slices.ticker.map((c) => [c.label, c.n]), [['$AMZN', 2], ['$NVDA', 1], ['$SPY', 1]]);
  assert.deepEqual(perf.slices.confirmed.map((c) => [c.key, c.n]), [['confirmed', 2], ['single', 2]], 'the two AMZN call buys 10 min apart from different sources');
  assert.equal(perf.best[0].ticker, 'AMZN');
  assert.equal(perf.best.length, 4);
  assert.deepEqual(perf.worst, [], 'fewer rows than top: the best list already shows them all');
  assert.equal(perf.best[0].confirmed, true);
  assert.equal(perf.best[0].url, 'https://x.com/CTLNews/status/1981000000000000001');

  const top1 = P.performance(P.parsePerfFilters({ rank: '5d', top: '1' }));
  assert.equal(top1.best[0].ticker, 'AMZN');
  assert.equal(top1.worst[0].ticker, 'NVDA', 'worst 5d excess: the put seller while NVDA fell');

  const noHedge = P.performance(P.parsePerfFilters({ exclude_hedge: '1' }));
  assert.equal(noHedge.coverage.flows, 4);
  assert.ok(!noHedge.slices.ticker.some((c) => c.label === '$SPY'));

  const ctlOnly = P.performance(P.parsePerfFilters({ source: 'CTLNews' }));
  assert.equal(ctlOnly.summary.n, 3);
  assert.equal(ctlOnly.slices.confirmed.find((c) => c.key === 'confirmed')?.n, 1, 'confirmation still counts the other source\'s post');

  const nextOpen = P.performance(P.parsePerfFilters({ basis: 'next_open', rank: '1d' }));
  const amznNext = nextOpen.best.find((r) => r.tweet_id === '1981000000000000001')!;
  close(amznNext.entry, 100.5);
  close(amznNext.raw['1d'], 101 / 100.5 - 1);

  const opt = P.performance(P.parsePerfFilters({ returns: 'option', rank: '1d' }));
  assert.equal(opt.coverage.optionTracked, 2, 'only the AMZN contract has bars');
  assert.equal(opt.coverage.tracked, 2);
  const amznOpt = opt.best.find((r) => r.tweet_id === '1981000000000000001')!;
  close(amznOpt.entry, 6.6);
  close(amznOpt.r['1d'], 6.7 / 6.6 - 1);
  assert.equal(opt.summary.n, 2, 'contracts without bars are not tracked in option mode, whatever the posted fill price');
});

test('HTTP: performance payload with job status, 400 on bad filters, status and manual run', async () => {
  const r = await get('/tweet-feed/api/performance?basis=at_post&rank=5d');
  assert.equal(r.status, 200);
  assert.equal(r.json.summary.n, 4);
  assert.equal(r.json.job.rows, 5);
  assert.equal(r.json.job.lastSession, '2026-11-03');
  assert.ok(Array.isArray(r.json.job.hedge.indexTickers));
  assert.equal((await get('/tweet-feed/api/performance?basis=nope')).status, 400);
  assert.equal((await get('/tweet-feed/api/outcomes/status')).json.flows, 5);
  const run = await post('/tweet-feed/outcomes/run?force=1');
  assert.equal(run.status, 200);
  assert.equal(run.json.considered, 5, 'force recomputes every row');
  assert.equal(run.json.trigger, 'manual');
});

test('schema: outcomes cascade when flow rows are rebuilt (reparse) or purged', async () => {
  const { getDb } = await import('../../src/db/schema');
  const { reparseTweets } = await import('../../src/tweet-feed/reparse');
  const { purgeSource, getSourceByHandle } = await import('../../src/tweet-feed/db');
  const db = getDb();
  assert.equal(db.prepare('SELECT COUNT(*) FROM flow_outcomes').pluck().get(), 5);
  reparseTweets('OtherFlow');
  assert.equal(db.prepare('SELECT COUNT(*) FROM flow_outcomes').pluck().get(), 4, 'the rebuilt row\'s outcome went with it');
  await O.runOutcomes({ trigger: 'reparse' });
  assert.equal(db.prepare('SELECT COUNT(*) FROM flow_outcomes').pluck().get(), 5, 'and is recomputed');
  purgeSource(getSourceByHandle('OtherFlow')!.id);
  assert.equal(db.prepare('SELECT COUNT(*) FROM flow_outcomes').pluck().get(), 4);
  assert.equal(db.prepare('SELECT COUNT(*) FROM flow_outcomes o WHERE NOT EXISTS (SELECT 1 FROM flow_alerts f WHERE f.id = o.flow_alert_id)').pluck().get(), 0, 'no orphans');
});

test.after(async () => {
  server?.close();
  O.useOutcomeProviders(null);
  const { closeDb } = await import('../../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
