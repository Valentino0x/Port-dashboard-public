import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts). Every src/
// module is loaded with a dynamic import in `before` — never statically.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-news-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-never-used';

import type { TweetInput } from '../../src/tweet-feed/normalize';

let N: typeof import('../../src/tweet-feed/news');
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

// Two days ago (to the minute), so the real-clock endpoints see these posts as recent.
const T0 = Math.floor((Date.now() - 48 * 60 * 60_000) / 60_000) * 60_000;
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
function input(id: string, text: string, createdAt: string, author = 'CTLNews', extra: Partial<TweetInput> = {}): TweetInput {
  return { id, author, text, createdAt, url: `https://x.com/${author}/status/${id}`, media: [], isRetweet: false, isReply: false, source: 'browser', raw: { id }, ...extra };
}

/** The fake model: scripted replies by post id; `calls` records every prompt. */
const replies: Record<string, unknown | Error | null> = {};
const calls: { id: string; prompt: string; model: string }[] = [];

test.before(async () => {
  const { getDb } = await import('../../src/db/schema');
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  N = await import('../../src/tweet-feed/news');
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  useHighlightProviders({ watchlist: () => [], positions: async () => [] });

  N.useExtractor(async ({ prompt, model }) => {
    const id = /status\/(\d+)/.exec(prompt)?.[1] ?? /\((\d{19})\)/.exec(prompt)?.[1] ?? '';
    // The prompt carries no id, so the fake keys replies on the post text instead.
    const key = Object.keys(replies).find((k) => prompt.includes(k)) ?? id;
    calls.push({ id: key, prompt, model });
    const r = replies[key];
    if (r instanceof Error) throw r;
    if (r === null) return { data: null, model, stopReason: 'refusal', usage: { input_tokens: 300, output_tokens: 0, estimated_cost_usd: 0.00003 } };
    return { data: r, model, stopReason: 'end_turn', usage: { input_tokens: 300, output_tokens: 60, estimated_cost_usd: 0.00006 } };
  });

  const ctl = db.getSourceByHandle('CTLNews')!;
  // A news post about AAPL at 9 AM ET, a chart post about SPY, a flow line on AAPL an hour later, a plain flow on NVDA.
  replies['Apple guides Q1 revenue above consensus'] = { tickers: ['aapl', '$MSFT', 'not a ticker', '123'], sentiment: 'bullish', summary: '  Apple guided Q1 revenue above consensus;  shares up premarket. ' };
  replies['SPY daily, 50-day holding'] = { tickers: [], sentiment: 'neutral', summary: 'SPY is holding its 50-day average.' };
  replies['Refused post'] = null;
  replies['Broken post'] = new Error('HTTP 529 overloaded');
  poller.ingestOne(ctl, input('1990000000000000001', 'Apple guides Q1 revenue above consensus https://t.co/abc', at(0)));
  poller.ingestOne(ctl, input('1990000000000000002', 'SPY daily, 50-day holding https://t.co/x', at(5), 'CTLNews', { media: [{ type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg', thumbnail: null }] }));
  poller.ingestOne(ctl, input('1990000000000000003', '3000 $AAPL November 20th 240 calls $5.10 ($1.53M Premium)', at(60)));
  poller.ingestOne(ctl, input('1990000000000000004', '500 $NVDA November 20th 200 puts $4.00 ($200K Premium)', at(61)));
  poller.ingestOne(ctl, input('1990000000000000005', 'Refused post', at(10)));
  poller.ingestOne(ctl, input('1990000000000000006', 'Broken post', at(11)));

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('news: the prompt and the normalizer are pure and defensive', () => {
  const prompt = N.buildPrompt({ text: 'Apple guides up https://t.co/abc', author: 'CTLNews', created_at: '2026-10-26T14:00:00Z', kind: 'news', mediaCount: 2 });
  assert.match(prompt, /Post by @CTLNews at 2026-10-26T14:00:00Z \(news, 2 image\(s\) not shown\)/);
  assert.ok(!prompt.includes('t.co'), 'links are stripped');
  assert.deepEqual(N.cashtagsIn('$AAPL and $msft, not $1M or $ or email$x'), ['AAPL', 'MSFT']);
  const e = N.normalizeExtraction({ tickers: ['aapl', '$MSFT', 'not a ticker', '123', 'BRK.B'], sentiment: 'bullish', summary: '  two   spaces ' }, 'about $GOOGL too');
  assert.deepEqual(e, { tickers: ['GOOGL', 'AAPL', 'MSFT', 'BRK.B'], sentiment: 'bullish', summary: 'two spaces' });
  assert.deepEqual(N.normalizeExtraction(null, 'nothing'), { tickers: [], sentiment: 'neutral', summary: '' });
  assert.deepEqual(N.normalizeExtraction({ sentiment: 'euphoric', summary: 42 }, ''), { tickers: [], sentiment: 'neutral', summary: '' });
  assert.equal(N.normalizeExtraction({ tickers: [], sentiment: 'mixed', summary: 'x'.repeat(300) }, '').summary.length, 200);
  assert.equal(N.normalizeExtraction({ tickers: Array.from({ length: 20 }, (_, i) => `T${i}`), sentiment: 'neutral', summary: '' }, '').tickers.length, 12);
});

test('news: the sweep extracts news and chart posts, keeps failures with attempts, never touches flow posts, and is idempotent', async () => {
  const { getDb } = await import('../../src/db/schema');
  const s = (await N.sweepNews())!;
  assert.equal(s.considered, 4, 'two good posts, one refusal, one broken; the two flow posts are not news');
  assert.equal(s.ok, 2);
  assert.equal(s.failed, 2);
  assert.equal(s.stopped, null);
  assert.ok(s.costUsd > 0);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].model, 'claude-haiku-5-5', 'the configured model');

  const apple = N.getExtraction('1990000000000000001')!;
  assert.equal(apple.status, 'ok');
  assert.deepEqual(JSON.parse(apple.tickers_json), ['AAPL', 'MSFT'], 'tidied, the junk dropped');
  assert.equal(apple.sentiment, 'bullish');
  assert.equal(apple.summary, 'Apple guided Q1 revenue above consensus; shares up premarket.');
  assert.equal(apple.attempts, 1);
  const refused = N.getExtraction('1990000000000000005')!;
  assert.equal(refused.status, 'failed');
  assert.match(refused.error!, /no data \(refusal\)/);
  const broken = N.getExtraction('1990000000000000006')!;
  assert.equal(broken.status, 'failed');
  assert.equal(broken.error, 'HTTP 529 overloaded');
  assert.equal(N.getExtraction('1990000000000000003'), null, 'a flow post is never extracted');
  assert.equal(getDb().prepare("SELECT COUNT(*) FROM jack_llm_spend WHERE purpose = 'tweet-news'").pluck().get(), 3, 'every call that answered is in the spend ledger, the refusal included; the one that threw cost nothing');

  // Second sweep: the two failures are retried (attempts 2), the successes are not.
  const s2 = (await N.sweepNews())!;
  assert.equal(s2.considered, 2);
  assert.equal(calls.length, 6);
  assert.equal(N.getExtraction('1990000000000000006')!.attempts, 2);
  await N.sweepNews();
  assert.equal(N.getExtraction('1990000000000000006')!.attempts, 3);
  const s4 = (await N.sweepNews())!;
  assert.equal(s4.considered, 0, 'given up after MAX_ATTEMPTS');
  assert.equal(calls.length, 8);
  assert.equal((await N.extractTweet({ id: '1990000000000000006', text: 'Broken post', author: 'CTLNews', created_at: at(11), kind: 'news', media_json: null })).status, 'skipped');
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM news_extractions').pluck().get(), 4, 'one row per post');
});

test('news: the spend cap stops a sweep before the call, writing nothing', async () => {
  const { setSetting } = await import('../../src/db/settings');
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');
  replies['Capped post'] = { tickers: ['TSLA'], sentiment: 'bearish', summary: 'Tesla recall.' };
  poller.ingestOne(db.getSourceByHandle('CTLNews')!, input('1990000000000000007', 'Capped post', at(20)));
  setSetting('jackLlmDailyCap', 0.00001);
  const before = calls.length;
  const s = (await N.sweepNews())!;
  assert.equal(s.considered, 1);
  assert.equal(s.skipped, 1);
  assert.match(s.stopped!, /daily AI cap reached/);
  assert.equal(calls.length, before, 'no call was made');
  assert.equal(N.getExtraction('1990000000000000007'), null, 'and no row written, so it is picked up once the cap clears');
  assert.equal(N.newsStatus().pending, 1);
  setSetting('jackLlmDailyCap', null);
  const s2 = (await N.sweepNews())!;
  assert.equal(s2.ok, 1);
  assert.equal(N.newsStatus().pending, 0);
  assert.equal(N.newsStatus().ok, 3);
  assert.equal(N.newsStatus().failed, 2, 'the two given up on');
});

test('news: tickers in the news, and flow rows carry the news around them', async () => {
  const now = T0 + 2 * 60 * 60_000;
  const t = N.tickersInNews(24, now);
  assert.deepEqual(t.map((x) => [x.ticker, x.n, x.bullish, x.bearish]), [['TSLA', 1, 0, 1], ['AAPL', 1, 1, 0], ['MSFT', 1, 1, 0]], 'most mentioned, then newest, then name');
  assert.equal(t[1].latest.summary, 'Apple guided Q1 revenue above consensus; shares up premarket.');
  assert.equal(N.tickersInNews(0.5, now).length, 0, 'outside the window');

  const r = await get('/tweet-feed/api/flows');
  assert.equal(r.status, 200);
  const aapl = r.json.rows.find((x: any) => x.ticker === 'AAPL');
  assert.equal(aapl.news.length, 1, 'the Apple news post an hour before the flow');
  assert.equal(aapl.news[0].tweet_id, '1990000000000000001');
  assert.equal(aapl.news[0].sentiment, 'bullish');
  assert.equal(aapl.news[0].handle, 'CTLNews');
  const nvda = r.json.rows.find((x: any) => x.ticker === 'NVDA');
  assert.deepEqual(nvda.news, []);

  const feed = await get('/tweet-feed/api/tweets?kind=news');
  const apple = feed.json.rows.find((x: any) => x.id === '1990000000000000001');
  assert.deepEqual(apple.extraction, { tickers: ['AAPL', 'MSFT'], sentiment: 'bullish', summary: 'Apple guided Q1 revenue above consensus; shares up premarket.' });
  assert.equal(feed.json.rows.find((x: any) => x.id === '1990000000000000005').extraction, null, 'a failed extraction shows nothing');

  const nt = await get('/tweet-feed/api/news-tickers?hours=720');
  assert.equal(nt.status, 200);
  assert.ok(nt.json.tickers.some((x: any) => x.ticker === 'AAPL'));
  assert.equal((await get('/tweet-feed/api/news-tickers?hours=0')).status, 400);
  const st = await get('/tweet-feed/api/news/status');
  assert.equal(st.json.enabled, true);
  assert.equal(st.json.model, 'claude-haiku-5-5');
  const sw = await post('/tweet-feed/extract?limit=5');
  assert.equal(sw.status, 200);
  assert.equal(sw.json.considered, 0);
  assert.equal((await post('/tweet-feed/extract?limit=0')).status, 400);
  const ctx = await get('/tweet-feed/api/context');
  assert.equal(ctx.json.news.ok, 3);
});

test('news: an extraction goes with its post when the source is purged', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = await import('../../src/tweet-feed/db');
  const poller = await import('../../src/tweet-feed/poller');
  const other = db.insertSource({ handle: 'OtherNews', parser_profile: 'generic', access: 'browser' });
  replies['Other news about $AMD'] = { tickers: ['AMD'], sentiment: 'bullish', summary: 'AMD wins a deal.' };
  poller.ingestOne(other, input('1990000000000000008', 'Other news about $AMD', at(30), 'OtherNews'));
  await N.sweepNews();
  assert.equal(N.getExtraction('1990000000000000008')?.status, 'ok');
  db.purgeSource(other.id);
  assert.equal(N.getExtraction('1990000000000000008'), null);
  assert.equal(getDb().prepare('SELECT COUNT(*) FROM news_extractions e WHERE NOT EXISTS (SELECT 1 FROM tweets t WHERE t.id = e.tweet_id)').pluck().get(), 0);
});

test.after(async () => {
  server?.close();
  N.useExtractor(null);
  const { closeDb } = await import('../../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
