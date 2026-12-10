import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_FXTWITTER_BASE_URL, DEFAULT_POLL_SEC, parseBaseUrl, parseEnabled, parsePollSec, tweetFeedConfig,
} from '../../src/tweet-feed/config';

test('tweet feed config: poll seconds must be a positive whole number, anything else is the default', () => {
  assert.equal(DEFAULT_POLL_SEC, 180);
  assert.equal(parsePollSec('60'), 60);
  assert.equal(parsePollSec(' 300 '), 300);
  for (const bad of [undefined, '', '0', '-5', '1.5', '1e3', 'abc', 'NaN']) {
    assert.equal(parsePollSec(bad), DEFAULT_POLL_SEC, JSON.stringify(bad));
  }
});

test('tweet feed config: the kill switch reads 0/false/no/off in any case; everything else is on', () => {
  for (const off of ['0', 'false', 'FALSE', 'No', 'off', ' Off ']) assert.equal(parseEnabled(off), false, off);
  for (const on of [undefined, '', 'true', '1', 'yes', 'maybe']) assert.equal(parseEnabled(on), true, String(on));
});

test('tweet feed config: the FixTweet base URL defaults when blank and loses trailing slashes', () => {
  assert.equal(DEFAULT_FXTWITTER_BASE_URL, 'https://api.fxtwitter.com');
  assert.equal(parseBaseUrl(undefined), DEFAULT_FXTWITTER_BASE_URL);
  assert.equal(parseBaseUrl('  '), DEFAULT_FXTWITTER_BASE_URL);
  assert.equal(parseBaseUrl('https://api.fxtwitter.com/'), 'https://api.fxtwitter.com');
  assert.equal(parseBaseUrl('http://localhost:8787//'), 'http://localhost:8787');
  assert.equal(parseBaseUrl('http://localhost:8787'), 'http://localhost:8787');
});

test('tweet feed config: the loaded config is well-formed whatever the environment holds', () => {
  assert.equal(typeof tweetFeedConfig.enabled, 'boolean');
  assert.ok(Number.isInteger(tweetFeedConfig.pollSec) && tweetFeedConfig.pollSec > 0);
  assert.ok(!tweetFeedConfig.fxtwitterBaseUrl.endsWith('/'));
  assert.equal(typeof tweetFeedConfig.xBearerToken, 'string');
  assert.equal(typeof tweetFeedConfig.alertWebhookUrl, 'string');
});
