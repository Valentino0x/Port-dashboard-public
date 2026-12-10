import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import {
  discoverTweetIds, DiscoveryError, DiscoveryHttp, fxUserFrom, idsFromSyndicationHtml, idsFromSyndicationJson, lookupFxUser,
  rateLimitPauseMs, resetSyndicationPause, syndicationPausedUntilIso, tweetIdsIn, UserNotFoundError,
} from '../../src/tweet-feed/discovery';
import { HttpError } from '../../src/tweet-feed/http';
import { decodeEntities, normalizeFxTweet, normalizeXTweet, parseXTimeline, tweetsFromGraphql, twitterDateToIso } from '../../src/tweet-feed/normalize';
import { backoffMs, healthStatus, isDue, MAX_BACKOFF_MS, parseHandle, SourceError } from '../../src/tweet-feed/poller';

const FIX = path.join(__dirname, 'fixtures');
const read = (name: string) => fs.readFileSync(path.join(FIX, name), 'utf8');
const json = (name: string) => JSON.parse(read(name)) as unknown;

// ── Syndication ────────────────────────────────────────────────────────────

test('discovery: syndication page → tweet ids in order, no duplicates, non-tweet entries skipped, nested tweets not collected', () => {
  assert.deepEqual(idsFromSyndicationHtml(read('syndication-profile.html')), [
    '2086422490872713578', '2086400000000000001', '2086300000000000002',
  ]);
});

test('discovery: a protected account\'s syndication page (real response) has an empty timeline, not an error', () => {
  assert.deepEqual(idsFromSyndicationHtml(read('syndication-empty.html')), []);
});

test('discovery: a syndication page without the data blob, or with broken JSON, is a format change and throws', () => {
  assert.throws(() => idsFromSyndicationHtml('<html><body>blocked</body></html>'), /no __NEXT_DATA__/);
  assert.throws(() => idsFromSyndicationHtml('<script id="__NEXT_DATA__" type="application/json">{nope</script>'), /not JSON/);
  assert.throws(() => idsFromSyndicationHtml('<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":{}}}</script>'), /no timeline entries/);
});

test('discovery: the CDN body may be empty (it was on 2026-10-25), JSON of tweets, or garbage', () => {
  assert.deepEqual(idsFromSyndicationJson(''), []);
  assert.deepEqual(idsFromSyndicationJson('   '), []);
  assert.deepEqual(idsFromSyndicationJson('{"body":[{"id_str":"123","text":"x"},{"id_str":"999"},{"id":"456","full_text":"y"}]}'), ['123', '456']);
  assert.throws(() => idsFromSyndicationJson('<html>'), /not JSON/);
});

test('discovery: tweetIdsIn only takes ids that sit beside a text field, so user ids are ignored', () => {
  assert.deepEqual(tweetIdsIn(json('fxtwitter-user-protected.json')), []);
  assert.deepEqual(tweetIdsIn({ user: { id: '1', tweets: [{ id: '20', text: 'a' }, { id: 20, text: 'dup as number' }, { id: 'abc', text: 'no' }] } }), ['20']);
});

// ── fxtwitter user ─────────────────────────────────────────────────────────

test('discovery: fxtwitter user record → id, name, protected flag', () => {
  assert.deepEqual(fxUserFrom(json('fxtwitter-user-protected.json')), {
    id: '758652242589253632', name: 'CTL News and Options', screenName: 'CTLNews', protected: true,
  });
  assert.equal(fxUserFrom({ code: 404 }), null);
});

function fakeHttp(routes: Record<string, unknown | Error>, calls: string[] = []): DiscoveryHttp {
  const hit = (url: string): unknown => {
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) throw new HttpError(`HTTP 404 from ${url}`, 404, url, { code: 404, message: 'User not found' });
    const v = routes[key];
    if (v instanceof Error) throw v;
    return v;
  };
  return {
    getText: async (url) => String(hit(url)),
    getJson: async (url) => hit(url),
  };
}

test('discovery: lookupFxUser maps a 404 to UserNotFoundError with fxtwitter\'s reason', async () => {
  const http = fakeHttp({ '/CTLNews': json('fxtwitter-user-protected.json') });
  const user = await lookupFxUser('CTLNews', 'https://fx.test', http);
  assert.equal(user.protected, true);
  await assert.rejects(lookupFxUser('nobody', 'https://fx.test', http), (err: unknown) => err instanceof UserNotFoundError && /User not found/.test(err.message));
  const suspended = fakeHttp({ '/cthelight': new HttpError('HTTP 404', 404, 'u', { code: 404, message: 'User is suspended' }) });
  await assert.rejects(lookupFxUser('cthelight', 'https://fx.test', suspended), /User is suspended/);
});

// ── Full discovery chain ───────────────────────────────────────────────────

test('discovery: syndication wins when it has ids and nothing else is called', async () => {
  const calls: string[] = [];
  const http = fakeHttp({ 'syndication.twitter.com': read('syndication-profile.html') }, calls);
  const d = await discoverTweetIds('unusual_whales', { fxBase: 'https://fx.test', xBearerToken: 'tok', sinceId: null, xUserId: null }, http);
  assert.equal(d.path, 'syndication');
  assert.equal(d.ids.length, 3);
  assert.equal(calls.length, 1);
});

test('discovery: a protected account falls through every path and is flagged for the desktop reader', async () => {
  const calls: string[] = [];
  const seen: unknown[] = [];
  const http = fakeHttp({
    'syndication.twitter.com': read('syndication-empty.html'),
    'cdn.syndication.twimg.com': '',
    'fx.test/CTLNews': json('fxtwitter-user-protected.json'),
  }, calls);
  await assert.rejects(
    discoverTweetIds('CTLNews', { fxBase: 'https://fx.test', xBearerToken: '', sinceId: null, xUserId: null, onUser: (u) => seen.push(u) }, http),
    (err: unknown) => {
      assert.ok(err instanceof DiscoveryError);
      assert.equal(err.isProtected, true);
      assert.match(err.message, /protected account/);
      assert.deepEqual(err.attempts.map((a) => a.path), ['syndication', 'syndication-cdn', 'fxtwitter']);
      return true;
    },
  );
  assert.equal(calls.length, 3, 'no X API call without a token');
  assert.equal((seen[0] as { id: string }).id, '758652242589253632', 'the caller learns the X user id');
});

test('discovery: with a bearer token the X API is the last resort and carries the full tweets', async () => {
  const http = fakeHttp({
    'syndication.twitter.com': new HttpError('HTTP 403', 403, 'u'),
    'cdn.syndication.twimg.com': '',
    'fx.test/someone': { code: 200, user: { id: '77', name: 'Some One', screen_name: 'someone', protected: false } },
    '/users/by/username/someone': { data: { id: '77', username: 'someone' } },
    '/users/77/tweets': json('xapi-timeline.json'),
  });
  const d = await discoverTweetIds('someone', { fxBase: 'https://fx.test', xBearerToken: 'tok', sinceId: '1', xUserId: null }, http);
  assert.equal(d.path, 'xapi');
  assert.deepEqual(d.ids, ['1981000000000000002', '1981000000000000001']);
  assert.ok(d.xTimeline?.tweets.has('1981000000000000001'));
});

test('discovery: when every path fails for a public account the error lists each attempt', async () => {
  const http = fakeHttp({
    'syndication.twitter.com': new HttpError('ECONNRESET for syndication', null, 'u'),
    'cdn.syndication.twimg.com': new HttpError('HTTP 500', 500, 'u'),
    'fx.test/x': new HttpError('HTTP 503', 503, 'u'),
  });
  await assert.rejects(
    discoverTweetIds('x', { fxBase: 'https://fx.test', xBearerToken: '', sinceId: null, xUserId: null }, http),
    (err: unknown) => err instanceof DiscoveryError && !err.isProtected && /syndication: ECONNRESET.*syndication-cdn: HTTP 500.*fxtwitter: HTTP 503/.test(err.message),
  );
});

test('discovery: a 429 from the syndication endpoint pauses that path for every handle until the window resets', async () => {
  const now = Date.now();
  const resetAt = Math.floor(now / 1000) + 120;
  assert.ok(Math.abs(rateLimitPauseMs({ 'x-rate-limit-reset': String(resetAt) }, now) - 121_000) < 1_500);
  assert.equal(rateLimitPauseMs({ 'retry-after': '30' }, now), 30_000);
  assert.equal(rateLimitPauseMs({}, now), 15 * 60_000);

  const calls: string[] = [];
  const http = fakeHttp({
    'syndication.twitter.com': new HttpError('HTTP 429', 429, 'u', '', { 'x-rate-limit-limit': '30', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': String(resetAt) }),
    'cdn.syndication.twimg.com': '',
    'fx.test/': { code: 200, user: { id: '1', name: 'Pub', screen_name: 'pub', protected: false } },
  }, calls);
  const opts = { fxBase: 'https://fx.test', xBearerToken: '', sinceId: null, xUserId: null };
  assert.equal(syndicationPausedUntilIso(), null);
  await assert.rejects(discoverTweetIds('pub', opts, http), /syndication: HTTP 429/);
  const until = syndicationPausedUntilIso();
  assert.ok(until && Date.parse(until) > now + 100_000, 'paused until the reset time');

  calls.length = 0;
  await assert.rejects(discoverTweetIds('other', opts, http), /syndication: rate limited until .*syndication-cdn: rate limited until/);
  assert.deepEqual(calls.map((u) => new URL(u).host), ['fx.test'], 'neither syndication host is called while paused');

  resetSyndicationPause();
  assert.equal(syndicationPausedUntilIso(), null);
});

// ── Normalisation ──────────────────────────────────────────────────────────

test('normalize: Twitter\'s legacy timestamp and ISO strings become UTC ISO; garbage is null', () => {
  assert.equal(twitterDateToIso('Fri Oct 24 13:05:12 +0000 2025'), '2025-10-24T13:05:12.000Z');
  assert.equal(twitterDateToIso('Fri Oct 24 08:05:12 -0500 2025'), '2025-10-24T13:05:12.000Z');
  assert.equal(twitterDateToIso('Tue Mar 21 20:50:14 +0000 2006'), '2006-03-21T20:50:14.000Z');
  assert.equal(twitterDateToIso('2026-10-24T13:31:00.000Z'), '2026-10-24T13:31:00.000Z');
  assert.equal(twitterDateToIso('yesterday'), null);
});

test('normalize: a real fxtwitter status response', () => {
  const t = normalizeFxTweet(json('fxtwitter-tweet.json'), 'jack', '20');
  assert.equal(t.id, '20');
  assert.equal(t.author, 'jack');
  assert.equal(t.text, 'just setting up my twttr');
  assert.equal(t.createdAt, '2006-03-21T20:50:14.000Z');
  assert.equal(t.url, 'https://x.com/jack/status/20');
  assert.deepEqual(t.media, []);
  assert.equal(t.isReply, false);
  assert.equal(t.isRetweet, false);
  assert.equal(t.source, 'fxtwitter');
  // The same post seen from another account's timeline is a retweet of it.
  assert.equal(normalizeFxTweet(json('fxtwitter-tweet.json'), 'someoneelse', '20').isRetweet, true);
});

test('normalize: fxtwitter media becomes typed items; the id we asked for is the one stored', () => {
  const t = normalizeFxTweet(json('fxtwitter-media.json'), 'unusual_whales', '2086422490872713578');
  assert.deepEqual(t.media, [{ type: 'photo', url: 'https://pbs.twimg.com/media/HPE_2noaUAAyIKA.jpg?name=orig', thumbnail: null }]);
  assert.throws(() => normalizeFxTweet(json('fxtwitter-media.json'), 'unusual_whales', '1'), /expected 1/);
  assert.throws(() => normalizeFxTweet({ code: 404, tweet: null }, 'x', '1'), /no tweet object/);
});

test('normalize: the X API timeline with expansions', () => {
  const tl = parseXTimeline(json('xapi-timeline.json'));
  assert.deepEqual(tl.ids, ['1981000000000000002', '1981000000000000001']);
  const flow = normalizeXTweet(tl.tweets.get('1981000000000000001')!, tl, 'CTLNews');
  assert.equal(flow.author, 'CTLNews');
  assert.equal(flow.createdAt, '2026-10-24T13:31:00.000Z');
  assert.deepEqual(flow.media, [{ type: 'photo', url: 'https://pbs.twimg.com/media/x.jpg', thumbnail: null }]);
  assert.equal(flow.isRetweet, false);
  assert.equal(flow.source, 'xapi');
  const rt = normalizeXTweet(tl.tweets.get('1981000000000000002')!, tl, 'CTLNews');
  assert.equal(rt.isRetweet, true);
  assert.deepEqual(parseXTimeline({ errors: [{ title: 'Unauthorized' }] }).ids, []);
});

test('normalize: X\'s own UserTweets GraphQL response — pinned entry, visibility wrapper, retweet, long post, video', () => {
  const tweets = tweetsFromGraphql(json('graphql-user-tweets.json'), 'CTLNews');
  assert.deepEqual(tweets.map((t) => t.id), ['1980000000000000001', '1980000000000000002', '1980000000000000003', '1980000000000000004'],
    'the original inside the retweet is not its own row');

  const [pinned, chart, rt, long] = tweets;
  assert.equal(pinned.author, 'CTLNews');
  assert.equal(pinned.text, '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)');
  assert.equal(pinned.createdAt, '2025-10-24T13:05:12.000Z');
  assert.equal(pinned.url, 'https://x.com/CTLNews/status/1980000000000000001');
  assert.equal(pinned.isRetweet, false);
  assert.equal(pinned.isReply, false);
  assert.equal(pinned.source, 'browser');

  assert.equal(chart.author, 'CTLNews', 'screen name read from core.screen_name on the newer shape');
  assert.deepEqual(chart.media, [{ type: 'photo', url: 'https://pbs.twimg.com/media/abc.jpg', thumbnail: null }]);

  assert.equal(rt.isRetweet, true);
  assert.match(rt.text, /^RT @other/);

  assert.match(long.text, /4000 \$IWM November 6th - 275 calls \$3\.31 \(\$1\.32M Premium\)$/, 'note_tweet text replaces the truncated legacy text');
  assert.equal(long.isReply, true);
  assert.deepEqual(long.media, [{
    type: 'video', url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/high.mp4', thumbnail: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/thumb.jpg',
  }]);

  assert.deepEqual(tweetsFromGraphql({ data: { user: { result: { timeline_v2: { timeline: { instructions: [] } } } } } }, 'CTLNews'), []);
  assert.deepEqual(tweetsFromGraphql(null, 'CTLNews'), []);
});

test('normalize: X escapes &, < and > in post text; every reader decodes them (seen live: "S&amp;P")', () => {
  assert.equal(decodeEntities('*US S&amp;P PMI 56 &lt;3 &#39;x&#39; &#x41; &quot;q&quot; &unknown; &'), '*US S&P PMI 56 <3 \'x\' A "q" &unknown; &');
  const [t] = tweetsFromGraphql({ __typename: 'Tweet', rest_id: '5', legacy: { full_text: 'S&amp;P &gt; 6000', created_at: 'Fri Oct 24 13:05:12 +0000 2025' } }, 'h');
  assert.equal(t.text, 'S&P > 6000');
  const tl = parseXTimeline({ data: [{ id: '6', text: 'A &amp; B', created_at: '2026-10-24T13:31:00.000Z' }] });
  assert.equal(normalizeXTweet(tl.tweets.get('6')!, tl, 'h').text, 'A & B');
  assert.equal(normalizeFxTweet({ tweet: { id: '7', text: 'x &lt; y', created_timestamp: 1, author: { screen_name: 'h' } } }, 'h', '7').text, 'x < y');
});

// ── Poller arithmetic ──────────────────────────────────────────────────────

test('poller: backoff is nothing after one failure, then doubles from 2× the interval, capped at 15 min', () => {
  const poll = 180_000;
  assert.deepEqual([0, 1, 2, 3, 4, 9].map((n) => backoffMs(n, poll)), [0, 0, 360_000, 720_000, 900_000, 900_000]);
  assert.equal(MAX_BACKOFF_MS, 900_000);
  const now = Date.parse('2026-10-25T15:00:00Z');
  const ran = (secondsAgo: number) => new Date(now - secondsAgo * 1000).toISOString();
  assert.equal(isDue({ consecutive_fails: 0, last_run_at: ran(1) }, poll, now), true);
  assert.equal(isDue({ consecutive_fails: 1, last_run_at: ran(1) }, poll, now), true, 'first failure retries next tick');
  assert.equal(isDue({ consecutive_fails: 2, last_run_at: ran(100) }, poll, now), false);
  assert.equal(isDue({ consecutive_fails: 2, last_run_at: ran(356) }, poll, now), true, 'a few seconds of timer jitter are tolerated');
  assert.equal(isDue({ consecutive_fails: 5, last_run_at: ran(899) }, poll, now), true);
  assert.equal(isDue({ consecutive_fails: 5, last_run_at: ran(800) }, poll, now), false);
  assert.equal(isDue({ consecutive_fails: 3, last_run_at: null }, poll, now), true);
});

test('poller: the health badge thresholds', () => {
  const now = Date.parse('2026-10-25T15:00:00Z');
  const ago = (sec: number) => new Date(now - sec * 1000).toISOString();
  assert.equal(healthStatus({ enabled: 1, last_success_at: ago(60) }, 180, now), 'green');
  assert.equal(healthStatus({ enabled: 1, last_success_at: ago(359) }, 180, now), 'green');
  assert.equal(healthStatus({ enabled: 1, last_success_at: ago(361) }, 180, now), 'amber');
  assert.equal(healthStatus({ enabled: 1, last_success_at: ago(1799) }, 180, now), 'amber');
  assert.equal(healthStatus({ enabled: 1, last_success_at: ago(1801) }, 180, now), 'red');
  assert.equal(healthStatus({ enabled: 1, last_success_at: null }, 180, now), 'red');
  assert.equal(healthStatus({ enabled: 0, last_success_at: ago(1) }, 180, now), 'disabled');
});

test('poller: handles are 1–15 word characters, with or without the @', () => {
  assert.equal(parseHandle('@CTLNews'), 'CTLNews');
  assert.equal(parseHandle(' unusual_whales '), 'unusual_whales');
  for (const bad of ['', '@', 'has space', 'way_too_long_handle_x', 'dot.ted', null, undefined, 42.5]) {
    assert.throws(() => parseHandle(bad), (err: unknown) => err instanceof SourceError && err.status === 400, JSON.stringify(bad));
  }
});
