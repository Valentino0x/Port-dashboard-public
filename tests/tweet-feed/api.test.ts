import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-api-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { TweetInput } from '../../src/tweet-feed/normalize';
import { confirmedIds } from '../../src/tweet-feed/confirm';

let server: http.Server;
let base = '';

async function get(p: string): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p);
  return { status: res.status, json: await res.json() };
}

const T0 = Date.parse('2026-10-26T14:30:00Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

function input(id: string, text: string, createdAt: string, author = 'CTLNews', extra: Partial<TweetInput> = {}): TweetInput {
  return { id, author, text, createdAt, url: `https://x.com/${author}/status/${id}`, media: [], isRetweet: false, isReply: false, source: 'fxtwitter', raw: { id }, ...extra };
}

/** An open SSE connection: resolves named events as they arrive. */
function sse(p: string) {
  const waiters = new Map<string, (data: any) => void>();
  let buf = '';
  const req = http.get(base + p, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      const blocks = buf.split('\n\n');
      buf = blocks.pop() ?? '';
      for (const b of blocks) {
        const ev = /^event: (.*)$/m.exec(b)?.[1];
        const data = /^data: (.*)$/m.exec(b)?.[1];
        if (ev && data && waiters.has(ev)) { waiters.get(ev)!(JSON.parse(data)); waiters.delete(ev); }
      }
    });
  });
  return {
    next: (event: string, timeoutMs = 5_000) => new Promise<any>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no ${event} event within ${timeoutMs}ms`)), timeoutMs);
      waiters.set(event, (d) => { clearTimeout(t); resolve(d); });
    }),
    close: () => req.destroy(),
  };
}

test('confirm: same ticker/right/direction from two sources within 30 min marks both; one source or too far apart does not', () => {
  const rows = [
    { id: 1, source_id: 1, ticker: 'AMZN', right: 'C', direction: 'bullish', posted_at: at(0) },
    { id: 2, source_id: 2, ticker: 'amzn', right: 'C', direction: 'bullish', posted_at: at(10) },
    { id: 3, source_id: 1, ticker: 'AMZN', right: 'C', direction: 'bullish', posted_at: at(5) },   // same source as 1
    { id: 4, source_id: 2, ticker: 'AMZN', right: 'P', direction: 'bearish', posted_at: at(10) },  // different right
    { id: 5, source_id: 3, ticker: 'AMZN', right: 'C', direction: 'bullish', posted_at: at(50) },  // 40 min after #2: confirms #2? no — 40 > 30
    { id: 6, source_id: 1, ticker: 'NVDA', right: 'P', direction: 'bearish', posted_at: at(0) },
    { id: 7, source_id: 2, ticker: 'NVDA', right: 'P', direction: 'bearish', posted_at: at(30) },  // exactly 30 min: inclusive
  ];
  assert.deepEqual([...confirmedIds(rows)].sort(), [1, 2, 3, 6, 7]);
  assert.deepEqual([...confirmedIds(rows, 5 * 60_000)].sort(), [2, 3], 'with a 5-minute window only #3 (at +5) and #2 (at +10) are close enough');
  assert.deepEqual([...confirmedIds([])], []);
});

test.before(async () => {
  // Guard against a hoisted static import having opened the live database (see outcomes.test.ts).
  {
    const { getDb } = await import('../../src/db/schema');
    assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  }
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');

  useHighlightProviders({ watchlist: () => ['ewy', 'TSLA'], positions: async () => ['IWM'] });

  const ctl = db.getSourceByHandle('CTLNews')!;
  const other = db.insertSource({ handle: 'OtherFlow', parser_profile: 'ctl', access: 'browser' });
  // Flow posts from both sources, a news post with media, and a chart post.
  poller.ingestOne(ctl, input('1981000000000000001', '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)\n4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)', at(0)));
  poller.ingestOne(other, input('1981000000000000002', '1500 $EWY November 156 put seller $8.10 ($1.2M Premium)', at(12), 'OtherFlow'));
  poller.ingestOne(ctl, input('1981000000000000003', '300 $AMZN November 2nd - 265 call seller $7.95 ($238K Premium)', at(20)));
  poller.ingestOne(ctl, input('1981000000000000004', 'Market open. Watching $SPY.', at(25)));
  poller.ingestOne(ctl, input('1981000000000000005', 'SPY daily https://t.co/x', at(26), 'CTLNews', { media: [{ type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg', thumbnail: null }] }));
  poller.ingestOne(other, input('1981000000000000006', '700 $EWY December 150 puts $4.00 ($280K Premium)', at(200), 'OtherFlow'));

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('flows: newest first, joined to source and tweet, confirmed across sources, watchlist and positions marked', async () => {
  const r = await get('/tweet-feed/api/flows');
  assert.equal(r.status, 200);
  assert.equal(r.json.total, 5);
  assert.equal(r.json.limit, 200);
  const rows = r.json.rows as any[];
  assert.deepEqual(rows.map((x) => x.ticker), ['EWY', 'AMZN', 'EWY', 'EWY', 'IWM']);
  assert.deepEqual(rows.map((x) => x.handle), ['OtherFlow', 'CTLNews', 'OtherFlow', 'CTLNews', 'CTLNews']);
  const first = rows.find((x) => x.tweet_id === '1981000000000000001' && x.ticker === 'EWY');
  assert.equal(first.url, 'https://x.com/CTLNews/status/1981000000000000001');
  assert.equal(first.kind, 'flow');
  assert.equal(first.confirmed, true, 'OtherFlow posted the same EWY put seller 12 min later');
  assert.equal(rows.find((x) => x.tweet_id === '1981000000000000002').confirmed, true);
  assert.equal(rows.find((x) => x.tweet_id === '1981000000000000006').confirmed, false, 'EWY put *buyer*, 3 h later');
  assert.equal(rows.find((x) => x.ticker === 'AMZN').confirmed, false);
  assert.equal(first.on_watchlist, true);
  assert.equal(first.in_position, false);
  const iwm = rows.find((x) => x.ticker === 'IWM');
  assert.equal(iwm.in_position, true);
  assert.equal(iwm.on_watchlist, false);
});

test('flows: every filter, paging, and bad input', async () => {
  assert.deepEqual((await get('/tweet-feed/api/flows?ticker=$ewy')).json.rows.map((x: any) => x.handle), ['OtherFlow', 'OtherFlow', 'CTLNews']);
  assert.equal((await get('/tweet-feed/api/flows?right=calls')).json.total, 2);
  assert.equal((await get('/tweet-feed/api/flows?side=seller')).json.total, 3);
  assert.equal((await get('/tweet-feed/api/flows?min_premium=1,000,000')).json.total, 3);
  assert.equal((await get('/tweet-feed/api/flows?source=otherflow')).json.total, 2);
  assert.equal((await get('/tweet-feed/api/flows?source=CTLNews,OtherFlow')).json.total, 5);
  assert.equal((await get(`/tweet-feed/api/flows?from=${encodeURIComponent(at(15))}`)).json.total, 2);
  assert.equal((await get('/tweet-feed/api/flows?from=2026-10-26&to=2026-10-26')).json.total, 5, 'a bare date spans the whole day');
  assert.equal((await get('/tweet-feed/api/flows?to=2026-10-25')).json.total, 0);
  const page = await get('/tweet-feed/api/flows?limit=2&offset=1');
  assert.equal(page.json.rows.length, 2);
  assert.equal(page.json.offset, 1);
  assert.equal(page.json.total, 5);
  for (const bad of ['right=x', 'side=maker', 'min_premium=lots', 'from=yesterday', 'limit=0', 'offset=-1', 'ticker=not a ticker', 'source=bad%20handle']) {
    assert.equal((await get(`/tweet-feed/api/flows?${bad}`)).status, 400, bad);
  }
});

test('tweets: raw posts with media parsed and flow counts; kind filter', async () => {
  const all = await get('/tweet-feed/api/tweets');
  assert.equal(all.json.total, 6);
  const rows = all.json.rows as any[];
  assert.equal(rows[0].id, '1981000000000000006');
  assert.equal(rows.find((t) => t.id === '1981000000000000001').flow_count, 2);
  const chart = rows.find((t) => t.id === '1981000000000000005');
  assert.equal(chart.kind, 'chart');
  assert.deepEqual(chart.media, [{ type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg', thumbnail: null }]);
  assert.equal(chart.raw_json, undefined, 'raw_json is not sent to the panel');
  assert.deepEqual((await get('/tweet-feed/api/tweets?kind=news')).json.rows.map((t: any) => t.id), ['1981000000000000004']);
  assert.equal((await get('/tweet-feed/api/tweets?source=OtherFlow')).json.total, 2);
  assert.equal((await get('/tweet-feed/api/tweets?kind=spam')).status, 400);
});

test('context: the symbols the panel highlights, the profiles, the reader', async () => {
  const r = await get('/tweet-feed/api/context');
  assert.deepEqual(r.json.watchlist, ['EWY', 'TSLA']);
  assert.deepEqual(r.json.positions, ['IWM']);
  assert.deepEqual(r.json.profiles, ['ctl', 'generic']);
  assert.equal(typeof r.json.alertRelay, 'boolean');
  assert.equal(r.json.pollSec, 180);
  assert.equal(typeof r.json.stream.clients, 'number');
});

test('stream: a connected client gets a hello, then each new tweet with its flows; a source filter applies', async () => {
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');
  const all = sse('/tweet-feed/api/stream');
  const onlyOther = sse('/tweet-feed/api/stream?source=OtherFlow');
  const hello = await all.next('hello');
  assert.equal(hello.type, 'hello');
  await onlyOther.next('hello');

  const nextAll = all.next('tweet');
  const nextOther = onlyOther.next('tweet', 1_500);
  poller.ingestOne(db.getSourceByHandle('CTLNews')!, input('1981000000000000007', '100 $TSLA December 500 calls $12.00 ($120K Premium)', at(300)));
  const ev = await nextAll;
  assert.equal(ev.type, 'tweet');
  assert.equal(ev.handle, 'CTLNews');
  assert.equal(ev.tweet.id, '1981000000000000007');
  assert.equal(ev.tweet.kind, 'flow');
  assert.equal(ev.tweet.flow_count, 1);
  assert.equal(ev.tweet.raw_json, undefined);
  assert.equal(ev.flows[0].ticker, 'TSLA');
  await assert.rejects(nextOther, /no tweet event/, 'the OtherFlow-only client does not see a CTLNews post');

  assert.equal((await get('/tweet-feed/api/context')).json.stream.clients, 2);
  all.close();
  onlyOther.close();
});

test.after(async () => {
  const { stopStream } = await import('../../src/tweet-feed/stream');
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  const { closeDb } = await import('../../src/db/schema');
  stopStream();
  useHighlightProviders(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
