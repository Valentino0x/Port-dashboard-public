import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database and an X app config before any src/ import (every src/
// module is loaded with a dynamic import in `before`).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-xauth-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.X_CLIENT_ID = 'cid';
process.env.X_CLIENT_SECRET = 'csecret';
process.env.X_REDIRECT_URI = 'http://localhost:8080/tweet-feed/x/callback';

import type { Transport } from '../../src/tweet-feed/poller';
import type { TweetInput } from '../../src/tweet-feed/normalize';

let X: typeof import('../../src/tweet-feed/xauth');
let P: typeof import('../../src/tweet-feed/poller');
let D: typeof import('../../src/tweet-feed/db');
let tokens: typeof import('../../src/db/tokens');
let server: http.Server;
let base = '';

/** Every HTTP call the module made. */
const calls: { url: string; form?: Record<string, string>; headers: Record<string, string> }[] = [];
let loginUrl = '';
let refreshCount = 0;

const EXPECTED_CHALLENGE = () => new URL(loginUrl).searchParams.get('code_challenge');

test.before(async () => {
  const { getDb } = await import('../../src/db/schema');
  assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  X = await import('../../src/tweet-feed/xauth');
  P = await import('../../src/tweet-feed/poller');
  D = await import('../../src/tweet-feed/db');
  tokens = await import('../../src/db/tokens');
  const discovery = await import('../../src/tweet-feed/discovery');
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');

  X.useXHttp({
    async postForm(url, form, headers) {
      calls.push({ url, form, headers });
      if (url === X.X_TOKEN_URL && form.grant_type === 'authorization_code') {
        if (form.code !== 'the-code') throw new Error('HTTP 400: invalid_grant');
        if (X.pkceChallenge(form.code_verifier) !== EXPECTED_CHALLENGE()) throw new Error('HTTP 400: code_verifier does not match the challenge');
        return { token_type: 'bearer', access_token: 'at1', refresh_token: 'rt1', expires_in: 7200, scope: 'tweet.read users.read offline.access' };
      }
      if (url === X.X_TOKEN_URL && form.grant_type === 'refresh_token') {
        refreshCount++;
        if (form.refresh_token !== 'rt1') throw new Error('HTTP 400: invalid refresh token');
        await new Promise((r) => setTimeout(r, 20));
        return { token_type: 'bearer', access_token: 'at2', refresh_token: 'rt2', expires_in: 7200 };
      }
      if (url === X.X_REVOKE_URL) return { revoked: true };
      throw new Error(`unexpected POST ${url}`);
    },
    async getJson(url, headers) {
      calls.push({ url, headers });
      if (url.startsWith(X.X_ME_URL)) return { data: { id: '42', username: 'trader', name: 'Trader' } };
      throw new Error(`unexpected GET ${url}`);
    },
  });

  // The poller's network: only the X API path matters here.
  const timeline: Record<string, TweetInput[]> = {};
  const transport: Transport = {
    async discover(handle) { throw new discovery.DiscoveryError(`@${handle} is a protected account`, [], true); },
    async fetchTweet() { return null; },
    async lookupUser(handle) { return { id: '999', name: handle, screenName: handle, protected: true }; },
    async xTimeline(handle, _xUserId, sinceId) {
      calls.push({ url: `xTimeline:${handle}:${sinceId ?? ''}`, headers: {} });
      if (!X.xUserConnected()) throw new X.XNotConnectedError();
      return { userId: '777', inputs: sinceId ? [] : (timeline[handle] ?? []) };
    },
    async sleep() { /* none */ },
  };
  P.useTransport(transport);
  timeline.CTLNews = [{
    id: '1997000000000000001', author: 'CTLNews', text: '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)', createdAt: '2026-10-26T14:30:00Z',
    url: 'https://x.com/CTLNews/status/1997000000000000001', media: [], isRetweet: false, isReply: false, source: 'xapi', raw: {},
  }];

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('xauth: PKCE per RFC 7636, and the authorize URL carries the challenge, scopes and callback', () => {
  assert.equal(X.pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', 'the RFC example');
  const v = X.pkceVerifier();
  assert.equal(v.length, 43);
  assert.match(v, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(X.pkceVerifier(), v);

  assert.equal(X.xAuthConfigured(), true);
  const { url, state } = X.beginLogin();
  const u = new URL(url);
  assert.equal(`${u.origin}${u.pathname}`, X.X_AUTH_URL);
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), 'cid');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:8080/tweet-feed/x/callback');
  assert.equal(u.searchParams.get('scope'), 'tweet.read users.read offline.access tweet.write media.write');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('state'), state);
  assert.match(u.searchParams.get('code_challenge')!, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(X.xUserStatus().connected, false);
  X.resetPendingLogins();
});

test('xauth: the callback checks the state, trades the code with the verifier and client auth, and remembers who logged in', async () => {
  await assert.rejects(X.completeLogin('the-code', 'nope'), /state unknown or expired/);
  const { url, state } = X.beginLogin();
  loginUrl = url;
  await assert.rejects(X.completeLogin('wrong-code', state), /invalid_grant/);
  assert.equal(X.xUserStatus().connected, false, 'nothing stored after a failed exchange');

  const again = X.beginLogin();
  loginUrl = again.url;
  const user = await X.completeLogin('the-code', again.state);
  assert.deepEqual(user, { id: '42', username: 'trader', name: 'Trader' });
  const exchange = calls.find((c) => c.form?.grant_type === 'authorization_code' && c.form.code === 'the-code')!;
  assert.equal(exchange.form!.redirect_uri, 'http://localhost:8080/tweet-feed/x/callback');
  assert.equal(exchange.form!.client_id, 'cid');
  assert.equal(exchange.headers.Authorization, `Basic ${Buffer.from('cid:csecret').toString('base64')}`, 'a confidential client sends basic auth');
  const me = calls.find((c) => c.url.startsWith(X.X_ME_URL))!;
  assert.equal(me.headers.Authorization, 'Bearer at1');

  const stored = tokens.loadToken('x')!;
  assert.equal(stored.access_token, 'at1');
  assert.equal(stored.refresh_token, 'rt1');
  assert.ok(stored.expires_at > Date.now() + 7000 * 1000);
  const st = X.xUserStatus();
  assert.equal(st.connected, true);
  assert.equal(st.user?.username, 'trader');
  assert.equal(st.hasRefreshToken, true);
  assert.equal(X.xUserConnected(), true);
  await assert.rejects(X.completeLogin('the-code', again.state), /state unknown/, 'a state is single-use');
});

test('xauth: the token is handed out as is until a minute before expiry, then refreshed once even under concurrent asks', async () => {
  assert.equal(await X.getXUserToken(), 'at1');
  const stored = tokens.loadToken('x')!;
  const nearExpiry = stored.expires_at - 30_000;
  const [a, b] = await Promise.all([X.getXUserToken(nearExpiry), X.getXUserToken(nearExpiry)]);
  assert.equal(a, 'at2');
  assert.equal(b, 'at2');
  assert.equal(refreshCount, 1, 'one refresh for two concurrent callers');
  const rotated = tokens.loadToken('x')!;
  assert.equal(rotated.refresh_token, 'rt2', 'X rotates the refresh token; the new one is kept');
  assert.ok(rotated.expires_at > nearExpiry + 7000 * 1000);
});

test('poller: an xapi source is read through the owner\'s login; the protected flip now picks xapi; access validation follows the connection', async () => {
  const ctl = D.getSourceByHandle('CTLNews')!;
  D.updateSource(ctl.id, { access: 'xapi' });
  const r = await P.pollSource(D.getSource(ctl.id)!, { force: true });
  assert.equal(r.ok, true, r.error ?? '');
  assert.equal(r.path, 'xapi');
  assert.equal(r.inserted, 1);
  assert.equal(r.flows, 1);
  const after = D.getSource(ctl.id)!;
  assert.equal(after.last_source, 'xapi');
  assert.equal(after.x_user_id, '777', 'the user id from the timeline is cached');
  assert.equal(after.consecutive_fails, 0);
  const r2 = await P.pollSource(after, { force: true });
  assert.equal(r2.inserted, 0);
  assert.ok(calls.some((c) => c.url === 'xTimeline:CTLNews:1997000000000000001'), 'the second read asks since the newest stored id');
  assert.equal(P.tweetFeedStatus().xapi.connected, true);

  // A public source that turns out protected now goes to the X API, not the desktop reader.
  const other = D.insertSource({ handle: 'OtherFlow', parser_profile: 'ctl', access: 'public' });
  const flip = await P.pollSource(other, { force: true });
  assert.equal(flip.ok, false);
  assert.equal(flip.access, 'xapi');
  assert.equal(D.getSource(other.id)!.access, 'xapi');

  assert.deepEqual(P.parseSourcePatch({ access: 'xapi' }), { access: 'xapi' });
  assert.throws(() => P.parseSourcePatch({ access: 'telnet' }), /access must be/);

  // The tick polls xapi sources like public ones (the desktop reader's list stays browser-only).
  assert.deepEqual(P.readerTargets().handles, []);
});

test('routes: status, the login redirect, the callback, disconnect; after disconnect an xapi source reports the missing login', async () => {
  const st = await fetch(`${base}/tweet-feed/api/x/status`).then((r) => r.json());
  assert.equal(st.configured, true);
  assert.equal(st.connected, true);
  assert.equal(st.redirectUri, 'http://localhost:8080/tweet-feed/x/callback');

  const login = await fetch(`${base}/tweet-feed/x/login`, { redirect: 'manual' });
  assert.equal(login.status, 302);
  const loc = login.headers.get('location')!;
  assert.ok(loc.startsWith(X.X_AUTH_URL), loc);
  loginUrl = loc;
  const state = new URL(loc).searchParams.get('state')!;
  const denied = await fetch(`${base}/tweet-feed/x/callback?error=access_denied&error_description=user+said+no`);
  assert.equal(denied.status, 400);
  assert.match(await denied.text(), /access_denied — user said no/);
  const badState = await fetch(`${base}/tweet-feed/x/callback?code=the-code&state=bogus`);
  assert.equal(badState.status, 400);
  const ok = await fetch(`${base}/tweet-feed/x/callback?code=the-code&state=${state}`);
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /connected as @trader/);

  const dis = await fetch(`${base}/tweet-feed/api/x/disconnect`, { method: 'POST' }).then((r) => r.json());
  assert.equal(dis.disconnected, true);
  assert.equal(dis.status.connected, false);
  assert.ok(calls.some((c) => c.url === X.X_REVOKE_URL), 'revoke was attempted');
  assert.equal(tokens.loadToken('x'), null);
  assert.equal(X.xUser(), null);
  await assert.rejects(X.getXUserToken(), X.XNotConnectedError);

  const ctl = D.getSourceByHandle('CTLNews')!;
  const r = await P.pollSource(ctl, { force: true });
  assert.equal(r.ok, false);
  assert.match(r.error!, /X API is not connected/);
  assert.match(D.getSource(ctl.id)!.last_error!, /not connected/);
  assert.throws(() => P.parseSourcePatch({ access: 'xapi' }), /needs the X API connected/);
  const put = await fetch(`${base}/tweet-feed/api/sources/${ctl.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ access: 'browser' }) });
  assert.equal(put.status, 200, 'switching back to the desktop reader is always allowed');
});

test.after(async () => {
  server?.close();
  X.useXHttp(null);
  P.useTransport(null);
  const { closeDb } = await import('../../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
