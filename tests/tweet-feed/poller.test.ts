import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// getDb() reads DB_PATH when src/config/env first loads, so point it at a
// scratch database before any src/ module is imported — never the live one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-poller-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { Discovery, FxUser } from '../../src/tweet-feed/discovery';
import type { Transport } from '../../src/tweet-feed/poller';

const FIX = path.join(__dirname, 'fixtures');
const json = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')) as unknown;

const POSTED = Math.floor(Date.parse('2026-10-24T13:31:00Z') / 1000);
const EWY_LINE = '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)';

/** A minimal fxtwitter status response. */
function fx(id: string, text: string, opts: { author?: string; replyTo?: string | null; ts?: number } = {}) {
  const author = opts.author ?? 'CTLNews';
  return {
    code: 200, message: 'OK',
    tweet: {
      id, url: `https://x.com/${author}/status/${id}`, text, created_timestamp: opts.ts ?? POSTED,
      author: { screen_name: author, name: author }, replying_to: opts.replyTo ?? null, replying_to_status: null, media: null,
    },
  };
}

interface Fake {
  discover: Record<string, Discovery | Error>;
  tweets: Record<string, unknown | null | Error>;
  users: Record<string, FxUser | Error>;
  calls: string[];
}

const fake: Fake = { discover: {}, tweets: {}, users: {}, calls: [] };

async function setup() {
  const poller = await import('../../src/tweet-feed/poller');
  const discovery = await import('../../src/tweet-feed/discovery');
  const db = await import('../../src/tweet-feed/db');
  const schema = await import('../../src/db/schema');
  const transport: Transport = {
    async discover(handle) {
      fake.calls.push(`discover:${handle}`);
      const d = fake.discover[handle];
      if (!d) throw new Error(`no discovery fixture for @${handle}`);
      if (d instanceof Error) throw d;
      return d;
    },
    async fetchTweet(_handle, id) {
      fake.calls.push(`fetch:${id}`);
      if (!(id in fake.tweets)) throw new Error(`no tweet fixture for ${id}`);
      const t = fake.tweets[id];
      if (t instanceof Error) throw t;
      return t;
    },
    async lookupUser(handle) {
      fake.calls.push(`user:${handle}`);
      // fxtwitter matches handles case-insensitively; so does the fake.
      const key = Object.keys(fake.users).find((k) => k.toLowerCase() === handle.toLowerCase());
      const u = key ? fake.users[key] : undefined;
      if (!u) throw new discovery.UserNotFoundError(`@${handle}: User not found`);
      if (u instanceof Error) throw u;
      return u;
    },
    async xTimeline() { throw new Error('the X API path is not under test here'); },
    async sleep() { /* no waiting in tests */ },
  };
  poller.useTransport(transport);
  return { poller, discovery, db, schema };
}

const count = (db: import('better-sqlite3').Database, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

test('poller: a tick stores new tweets with their flow lines, skips retweets without flow, emits once, and is idempotent', async () => {
  const { poller, db, schema } = await setup();
  const source = db.getSourceByHandle('CTLNews')!;
  fake.discover.CTLNews = { ids: ['1981000000000000001', '1981000000000000002', '1981000000000000003'], path: 'syndication', xTimeline: null };
  fake.tweets['1981000000000000001'] = fx('1981000000000000001', EWY_LINE);
  fake.tweets['1981000000000000002'] = fx('1981000000000000002', 'RT @other: a retweet', { author: 'other' });
  fake.tweets['1981000000000000003'] = null; // fxtwitter 404

  const events: import('../../src/tweet-feed/poller').TweetNewEvent[] = [];
  poller.tweetFeedEvents.on('tweet:new', (e) => events.push(e));

  const r = await poller.pollSource(source, { force: true });
  assert.equal(r.ok, true, r.error ?? '');
  assert.equal(r.path, 'syndication');
  assert.deepEqual([r.discovered, r.fetched, r.inserted, r.skipped, r.flows], [3, 2, 1, 2, 1]);
  assert.equal(r.error, null);

  const d = schema.getDb();
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM tweets'), 1);
  const flow = d.prepare('SELECT ticker, expiry_date, osi_symbol, direction, premium_usd, posted_at FROM flow_alerts').get() as Record<string, unknown>;
  assert.deepEqual(flow, { ticker: 'EWY', expiry_date: '2026-11-20', osi_symbol: 'EWY261120P00156000', direction: 'bullish', premium_usd: 1_600_000, posted_at: '2026-10-24T13:31:00.000Z' });
  const health = db.getSourceByHandle('CTLNews')!;
  assert.equal(health.last_source, 'syndication');
  assert.equal(health.last_new_count, 1);
  assert.equal(health.consecutive_fails, 0);
  assert.ok(health.last_success_at);
  assert.equal(health.last_error, null);

  assert.equal(events.length, 1);
  assert.equal(events[0].tweet.id, '1981000000000000001');
  assert.equal(events[0].tweet.kind, 'flow');
  assert.equal(events[0].flows[0].ticker, 'EWY');
  assert.equal(events[0].source.handle, 'CTLNews');

  // Same ids again: nothing fetched (stored, skipped-retweet and 404'd ids are all remembered), nothing inserted.
  fake.calls.length = 0;
  const again = await poller.pollSource(db.getSourceByHandle('CTLNews')!, { force: true });
  assert.deepEqual([again.discovered, again.fetched, again.inserted], [3, 0, 0]);
  assert.deepEqual(fake.calls, ['discover:CTLNews']);
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM tweets'), 1);
  assert.equal(events.length, 1);
});

test('poller: a failed tweet fetch is noted, the tick still counts as a success, and the tweet comes in next time', async () => {
  const { poller, db, schema } = await setup();
  fake.discover.CTLNews = { ids: ['1981000000000000004'], path: 'syndication', xTimeline: null };
  fake.tweets['1981000000000000004'] = new Error('ECONNRESET');
  let r = await poller.pollSource(db.getSourceByHandle('CTLNews')!, { force: true });
  assert.equal(r.ok, true);
  assert.equal(r.inserted, 0);
  assert.match(r.error ?? '', /fetch failed for 1\/1.*ECONNRESET/);
  assert.match(db.getSourceByHandle('CTLNews')!.last_error ?? '', /ECONNRESET/);
  assert.equal(db.getSourceByHandle('CTLNews')!.consecutive_fails, 0);

  fake.tweets['1981000000000000004'] = fx('1981000000000000004', 'Market open. Watching $SPY and $QQQ.');
  r = await poller.pollSource(db.getSourceByHandle('CTLNews')!, { force: true });
  assert.equal(r.inserted, 1);
  assert.equal(r.error, null);
  assert.equal((schema.getDb().prepare("SELECT kind FROM tweets WHERE id = '1981000000000000004'").get() as { kind: string }).kind, 'news');
});

test('poller: a protected account is handed to the desktop reader and the server tick leaves it alone', async () => {
  const { poller, discovery, db } = await setup();
  const src = db.insertSource({ handle: 'PrivateGuy', parser_profile: 'ctl' });
  fake.discover.PrivateGuy = new discovery.DiscoveryError('@PrivateGuy is a protected account', [], true);
  const r = await poller.pollSource(src, { force: true });
  assert.equal(r.ok, false);
  assert.equal(r.access, 'browser');
  const after = db.getSource(src.id)!;
  assert.equal(after.access, 'browser');
  assert.equal(after.consecutive_fails, 1);
  assert.match(after.last_error ?? '', /protected account/);

  fake.calls.length = 0;
  const tick = await poller.pollAll({ force: true });
  assert.ok(tick);
  assert.ok(!tick.results.some((x) => x.handle === 'PrivateGuy'), 'browser sources are not in the server tick');
  assert.ok(!fake.calls.includes('discover:PrivateGuy'));
  const direct = await poller.pollSource(db.getSource(src.id)!, { force: true });
  assert.equal(direct.notPolled, 'browser');
});

test('poller: repeated failures back off, force overrides, success resets', async () => {
  const { poller, db } = await setup();
  const src = db.insertSource({ handle: 'Flaky', parser_profile: 'generic' });
  fake.discover.Flaky = new Error('boom');
  await poller.pollSource(src, { force: true });
  await poller.pollSource(db.getSource(src.id)!, { force: true });
  assert.equal(db.getSource(src.id)!.consecutive_fails, 2);
  assert.equal(db.getSource(src.id)!.last_error, 'boom');

  fake.calls.length = 0;
  const tick = await poller.pollAll();
  const mine = tick!.results.find((x) => x.handle === 'Flaky')!;
  assert.equal(mine.notPolled, 'backoff');
  assert.equal(mine.error, 'boom');
  assert.ok(!fake.calls.includes('discover:Flaky'), 'backed-off source is not polled');

  const forced = await poller.pollAll({ force: true });
  assert.equal(forced!.results.find((x) => x.handle === 'Flaky')!.notPolled, null);
  assert.equal(db.getSource(src.id)!.consecutive_fails, 3);

  fake.discover.Flaky = { ids: ['1981000000000000005'], path: 'fxtwitter', xTimeline: null };
  fake.tweets['1981000000000000005'] = null;
  const ok = await poller.pollSource(db.getSource(src.id)!, { force: true });
  assert.equal(ok.ok, true);
  assert.equal(db.getSource(src.id)!.consecutive_fails, 0);
  assert.equal(db.getSource(src.id)!.last_source, 'fxtwitter');
});

test('poller: the desktop reader\'s timeline is ingested once, health recorded against the source', async () => {
  const { poller, db, schema } = await setup();
  const before = count(schema.getDb(), 'SELECT COUNT(*) AS n FROM tweets');
  const r = poller.ingestBrowserPayload('ctlnews', json('graphql-user-tweets.json'));
  assert.ok(r);
  assert.equal(r.handle, 'CTLNews', 'matched case-insensitively, stored handle returned');
  assert.deepEqual([r.received, r.inserted, r.skipped, r.flows], [4, 3, 1, 2], 'the retweet without flow lines is the one skipped');
  assert.equal(r.error, null);
  const d = schema.getDb();
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM tweets'), before + 3);
  assert.equal(count(d, "SELECT COUNT(*) AS n FROM tweets WHERE source = 'browser'"), 3);
  const kinds = d.prepare("SELECT id, kind FROM tweets WHERE source = 'browser' ORDER BY id").all() as { id: string; kind: string }[];
  assert.deepEqual(kinds, [
    { id: '1980000000000000001', kind: 'flow' },
    { id: '1980000000000000002', kind: 'chart' },
    { id: '1980000000000000004', kind: 'flow' },
  ]);
  const health = db.getSourceByHandle('CTLNews')!;
  assert.equal(health.last_source, 'browser');
  assert.equal(health.last_new_count, 3);

  const again = poller.ingestBrowserPayload('CTLNews', json('graphql-user-tweets.json'));
  assert.deepEqual([again!.inserted, again!.skipped], [0, 4]);
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM tweets'), before + 3);

  assert.equal(poller.ingestBrowserPayload('nobody', {}), null);

  const empty = poller.ingestBrowserPayload('CTLNews', { data: {} });
  assert.match(empty!.error ?? '', /no tweets/);
  assert.equal(db.getSourceByHandle('CTLNews')!.consecutive_fails, 1);

  assert.equal(poller.recordBrowserFailure('CTLNews', 'X login needed'), true);
  assert.equal(db.getSourceByHandle('CTLNews')!.last_error, 'X login needed');
  assert.equal(db.getSourceByHandle('CTLNews')!.consecutive_fails, 2);
  assert.equal(poller.recordBrowserFailure('nobody', 'x'), false);
});

test('poller: reparse rebuilds flow rows under the source\'s current profile, never duplicating', async () => {
  const { db, schema } = await setup();
  const { reparseTweets } = await import('../../src/tweet-feed/reparse');
  const d = schema.getDb();
  const ctl = db.getSourceByHandle('CTLNews')!;
  const flowsBefore = count(d, 'SELECT COUNT(*) AS n FROM flow_alerts WHERE source_id = ?', ctl.id);
  assert.equal(flowsBefore, 3);

  db.updateSource(ctl.id, { parser_profile: 'generic' });
  let r = reparseTweets('CTLNews');
  assert.equal(r.flows, 0);
  assert.equal(r.tweets, 5);
  assert.deepEqual(r.errors, []);
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM flow_alerts WHERE source_id = ?', ctl.id), 0);
  assert.equal(r.kinds.flow, 0, 'generic reads no flow lines');

  db.updateSource(ctl.id, { parser_profile: 'ctl' });
  r = reparseTweets('CTLNews');
  assert.equal(r.flows, 3);
  assert.equal(r.kinds.flow, 3);
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM flow_alerts WHERE source_id = ?', ctl.id), 3);
  reparseTweets();
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM flow_alerts'), 3);
  assert.equal(count(d, 'SELECT COUNT(*) AS n FROM (SELECT tweet_id, line_no FROM flow_alerts GROUP BY tweet_id, line_no HAVING COUNT(*) > 1)'), 0);
});

test('poller: addSource validates, looks the account up, keeps X\'s casing and id, and runs the first poll', async () => {
  const { poller, db } = await setup();
  fake.users.unusual_whales = { id: '1255617516268626000', name: 'unusual_whales', screenName: 'unusual_whales', protected: false };
  fake.discover.unusual_whales = { ids: ['2086422490872713578'], path: 'syndication', xTimeline: null };
  fake.tweets['2086422490872713578'] = json('fxtwitter-media.json');

  const { source, initial } = await poller.addSource({ handle: '@UNUSUAL_WHALES', parser_profile: 'generic', poll_priority: '5' });
  assert.equal(source.handle, 'unusual_whales');
  assert.equal(source.x_user_id, '1255617516268626000');
  assert.equal(source.display_name, 'unusual_whales');
  assert.equal(source.access, 'public');
  assert.equal(source.poll_priority, 5);
  assert.equal(initial!.inserted, 1);
  assert.equal(source.last_source, 'syndication');

  await assert.rejects(poller.addSource({ handle: 'unusual_whales' }), (e: unknown) => e instanceof poller.SourceError && e.status === 409);
  await assert.rejects(poller.addSource({ handle: 'nobody' }), (e: unknown) => e instanceof poller.SourceError && e.status === 404 && /User not found/.test(e.message));
  await assert.rejects(poller.addSource({ handle: 'x', parser_profile: 'bogus' }), (e: unknown) => e instanceof poller.SourceError && e.status === 400);
  await assert.rejects(poller.addSource({ handle: 'bad handle' }), (e: unknown) => e instanceof poller.SourceError && e.status === 400);

  fake.users.PrivOne = { id: '9', name: 'Priv One', screenName: 'PrivOne', protected: true };
  const priv = await poller.addSource({ handle: 'PrivOne', parser_profile: 'ctl' });
  assert.equal(priv.source.access, 'browser');
  assert.equal(priv.initial, null);
  assert.match(priv.source.last_error ?? '', /desktop/);
  assert.equal(db.getSourceByHandle('privone')!.display_name, 'Priv One');
});

test('poller: disabling skips a source; purging removes it with everything keyed to it', async () => {
  const { poller, db, schema } = await setup();
  const uw = db.getSourceByHandle('unusual_whales')!;
  db.updateSource(uw.id, { enabled: 0 });
  fake.calls.length = 0;
  const tick = await poller.pollAll({ force: true });
  assert.ok(!tick!.results.some((r) => r.handle === 'unusual_whales'));
  assert.ok(!fake.calls.includes('discover:unusual_whales'));

  const removed = db.purgeSource(uw.id);
  assert.deepEqual(removed, { tweets: 1, flows: 0 });
  assert.equal(db.getSource(uw.id), null);
  assert.equal(count(schema.getDb(), 'SELECT COUNT(*) AS n FROM tweets WHERE source_id = ?', uw.id), 0);
  assert.equal(db.purgeSource(uw.id), null);
});

test('poller: reader targets list the browser sources and clear the one-shot flags; status rolls up', async () => {
  const { poller } = await setup();
  poller.requestReaderLogin();
  let t = poller.readerTargets();
  assert.deepEqual(t.handles.sort(), ['PrivOne', 'PrivateGuy']);
  assert.equal(t.loginRequested, true);
  assert.equal(t.readNow, true, 'adding PrivOne asked the reader to read');
  assert.equal(t.pollSec, 180);
  t = poller.readerTargets();
  assert.equal(t.loginRequested, false);
  assert.equal(t.readNow, false);

  poller.setReaderStatus({ loggedIn: true, machine: 'Laptop-A' });
  const status = poller.tweetFeedStatus();
  assert.equal(status.reader.loggedIn, true);
  assert.equal(status.reader.machine, 'Laptop-A');
  assert.ok(status.reader.lastSeenAt);
  const ctl = status.sources.find((s) => s.handle === 'CTLNews')!;
  assert.equal(ctl.tweets, 5);
  assert.equal(ctl.flows, 3);
  assert.equal(ctl.status, 'green');
  assert.equal(status.sources.find((s) => s.handle === 'PrivOne')!.status, 'red');
});

test.after(async () => {
  const { useTransport } = await import('../../src/tweet-feed/poller');
  const { closeDb } = await import('../../src/db/schema');
  useTransport(null);
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
