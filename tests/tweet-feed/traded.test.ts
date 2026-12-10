import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts); every src/
// module is loaded with a dynamic import in `before`.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-traded-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { TweetInput } from '../../src/tweet-feed/normalize';

let RT: typeof import('../../src/db/round-trips');
let server: http.Server;
let base = '';
async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}

const YEAR = new Date().getFullYear();
const D = (md: string) => `${YEAR}-${md}`;
function input(id: string, text: string, createdAt: string): TweetInput {
  return { id, author: 'CTLNews', text, createdAt, url: `https://x.com/CTLNews/status/${id}`, media: [], isRetweet: false, isReply: false, source: 'browser', raw: { id } };
}

test.before(async () => {
  const { getDb } = await import('../../src/db/schema');
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  RT = await import('../../src/db/round-trips');
  const poller = await import('../../src/tweet-feed/poller');
  const db = await import('../../src/tweet-feed/db');
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const { actionableRouter } = await import('../../src/server/actionable');
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  useHighlightProviders({ watchlist: () => [], positions: async () => [] });

  const ctl = db.getSourceByHandle('CTLNews')!;
  // Two AMZN flow lines in one post (Monday), one NVDA line; the trade opens Tuesday.
  poller.ingestOne(ctl, input('1995000000000000001', '3000 $AMZN November 20th 240 calls $5.10 ($1.53M Premium)\n1000 $AMZN December 18th 250 calls $6.00 ($600K Premium)', `${D('03-02')}T15:00:00Z`));
  poller.ingestOne(ctl, input('1995000000000000002', '500 $NVDA November 20th 200 puts $4.00 ($200K Premium)', `${D('03-02')}T15:30:00Z`));

  const ins = getDb().prepare(`
    INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, description, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, side)
    VALUES (@trade_id, @account_id, @account_tag, @broker, @symbol, @description, @asset_type, @quantity, @open_date, @close_date, @proceeds, @cost_basis, @realized_pnl, @side)
  `);
  ins.run({ trade_id: 't1', account_id: 'A1', account_tag: 'TS-T', broker: 'tradestation', symbol: 'AMZN', description: null, asset_type: 'equity', quantity: 100, open_date: D('03-03'), close_date: D('03-05'), proceeds: 26_000, cost_basis: 25_000, realized_pnl: 1_000, side: 'long' });
  ins.run({ trade_id: 't2', account_id: 'A1', account_tag: 'TS-T', broker: 'tradestation', symbol: 'NVDA', description: null, asset_type: 'equity', quantity: 50, open_date: D('03-03'), close_date: D('03-04'), proceeds: 9_500, cost_basis: 10_000, realized_pnl: -500, side: 'long' });
  ins.run({ trade_id: 't3', account_id: 'A1', account_tag: 'TS-T', broker: 'tradestation', symbol: 'TSLA', description: null, asset_type: 'equity', quantity: 10, open_date: D('03-10'), close_date: D('03-11'), proceeds: 4_100, cost_basis: 4_000, realized_pnl: 100, side: 'long' });

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  app.use('/', actionableRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('traded: a journal entry links a round trip to a flow line by post + line; the trip carries the line; R comes from the risk', () => {
  const j = RT.upsertJournal({ tripKey: `A1|AMZN|${D('03-03')}`, flowRef: { tweetId: '1995000000000000001', lineNo: 2 }, riskUsd: 500 });
  assert.deepEqual(j.flowRef, { tweetId: '1995000000000000001', lineNo: 2 });
  const trips = RT.getRoundTrips({ year: YEAR, pageSize: 100 }).trips;
  const amzn = trips.find((t) => t.symbol === 'AMZN')!;
  assert.equal(amzn.flow?.ticker, 'AMZN');
  assert.equal(amzn.flow?.strike, 250, 'line 2 is the December 250 call (lines are 1-based)');
  assert.equal(amzn.flow?.handle, 'CTLNews');
  assert.equal(amzn.flow?.url, 'https://x.com/CTLNews/status/1995000000000000001');
  assert.equal(amzn.rMultiple, 2);
  assert.equal(trips.find((t) => t.symbol === 'NVDA')!.flow, null);

  // Other journal fields survive a flow-only update, and vice versa.
  RT.upsertJournal({ tripKey: `A1|AMZN|${D('03-03')}`, setup: 'flow follow' });
  const again = RT.getRoundTrips({ year: YEAR, pageSize: 100 }).trips.find((t) => t.symbol === 'AMZN')!;
  assert.equal(again.journal?.setup, 'flow follow');
  assert.deepEqual(again.journal?.flowRef, { tweetId: '1995000000000000001', lineNo: 2 });

  assert.throws(() => RT.upsertJournal({ tripKey: 'x', flowRef: { tweetId: '1995000000000000001', lineNo: 7 } }), /no flow line 7/);
  assert.throws(() => RT.upsertJournal({ tripKey: 'x', flowRef: { tweetId: 'abc', lineNo: 0 } }), /flowRef must be/);
  assert.throws(() => RT.upsertJournal({ tripKey: 'x', flowRef: { tweetId: '1', lineNo: 1.5 } }), /flowRef must be/);
});

test('traded: the tally over linked trips, the "taken" mark on flow rows, and unlinking', async () => {
  RT.upsertJournal({ tripKey: `A1|NVDA|${D('03-03')}`, flowRef: { tweetId: '1995000000000000002', lineNo: 1 } });
  const out = RT.flowTrades(new Date(`${YEAR}-06-01T12:00:00Z`));
  assert.equal(out.summary.n, 2, 'TSLA is not linked');
  assert.equal(out.summary.pnl, 500);
  assert.equal(out.summary.wins, 1);
  assert.equal(out.summary.winRate, 0.5);
  assert.equal(out.summary.avgR, 2, 'only AMZN has a risk entered');
  assert.equal(out.summary.rCount, 1);
  assert.deepEqual(out.trades.map((t) => t.symbol), ['AMZN', 'NVDA'], 'newest close first');

  const flows = await req('GET', '/tweet-feed/api/flows');
  const byLine = (id: string, line: number) => flows.json.rows.find((r: any) => r.tweet_id === id && r.line_no === line);
  assert.equal(byLine('1995000000000000001', 2).traded, true);
  assert.equal(byLine('1995000000000000001', 1).traded, false, 'the other line of the same post is not');
  assert.equal(byLine('1995000000000000002', 1).traded, true);

  const api = await req('GET', '/tweet-feed/api/traded');
  assert.equal(api.status, 200);
  assert.equal(api.json.summary.n, 2);
  assert.equal(api.json.trades[0].flow.ticker, 'AMZN');

  // Unlink through the journal route, as the panel does; a bad ref is a 400.
  const put = await req('PUT', '/api/trades/journal', { tripKey: `A1|NVDA|${D('03-03')}`, flowRef: null });
  assert.equal(put.status, 200);
  assert.equal(put.json.flowRef, null);
  assert.equal(RT.flowTrades(new Date(`${YEAR}-06-01T12:00:00Z`)).summary.n, 1);
  const bad = await req('PUT', '/api/trades/journal', { tripKey: `A1|NVDA|${D('03-03')}`, flowRef: { tweetId: '1995000000000000002', lineNo: 9 } });
  assert.equal(bad.status, 400);
  const link = await req('PUT', '/api/trades/journal', { tripKey: `A1|TSLA|${D('03-10')}`, flowRef: { tweetId: '1995000000000000002', lineNo: 1 } });
  assert.equal(link.status, 200);
  assert.deepEqual(link.json.flowRef, { tweetId: '1995000000000000002', lineNo: 1 });
});

test('traded: a reparse keeps the link (it is keyed to the post + line, not the row id)', async () => {
  const { reparseTweets } = await import('../../src/tweet-feed/reparse');
  reparseTweets('CTLNews');
  const trips = RT.getRoundTrips({ year: YEAR, pageSize: 100 }).trips;
  assert.equal(trips.find((t) => t.symbol === 'AMZN')!.flow?.strike, 250);
  assert.equal(trips.find((t) => t.symbol === 'TSLA')!.flow?.ticker, 'NVDA');
});

test.after(async () => {
  server?.close();
  const { closeDb } = await import('../../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
