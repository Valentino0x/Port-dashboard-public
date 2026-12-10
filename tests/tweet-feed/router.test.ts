import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-router-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { Transport } from '../../src/tweet-feed/poller';

const FIX = path.join(__dirname, 'fixtures');
const json = (name: string) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8')) as unknown;

let server: http.Server;
let base = '';

async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test.before(async () => {
  // Guard against a hoisted static import having opened the live database (see outcomes.test.ts).
  {
    const { getDb } = await import('../../src/db/schema');
    assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  }
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const poller = await import('../../src/tweet-feed/poller');
  const discovery = await import('../../src/tweet-feed/discovery');
  const transport: Transport = {
    async discover(handle) {
      if (handle === 'unusual_whales') return { ids: ['2086422490872713578'], path: 'syndication', xTimeline: null };
      throw new discovery.DiscoveryError(`@${handle} is a protected account`, [], true);
    },
    async fetchTweet(_handle, id) {
      return id === '2086422490872713578' ? json('fxtwitter-media.json') : null;
    },
    async lookupUser(handle) {
      if (handle === 'unusual_whales') return { id: '1255617516268626000', name: 'unusual_whales', screenName: 'unusual_whales', protected: false };
      throw new discovery.UserNotFoundError(`@${handle}: User not found`);
    },
    async xTimeline() { throw new Error('the X API path is not under test here'); },
    async sleep() { /* none */ },
  };
  poller.useTransport(transport);

  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

test('router: parser profiles and the health envelope', async () => {
  assert.deepEqual((await req('GET', '/tweet-feed/api/parser-profiles')).json, { profiles: ['ctl', 'generic'] });
  const h = await req('GET', '/tweet-feed/health');
  assert.equal(h.status, 200);
  assert.equal(h.json.pollSec, 180);
  assert.equal(h.json.running, false);
  assert.deepEqual(h.json.reader, { loggedIn: null, lastSeenAt: null, lastError: null, machine: null });
  assert.equal(h.json.sources.length, 1);
  assert.equal(h.json.sources[0].handle, 'CTLNews');
  assert.equal(h.json.sources[0].status, 'red', 'never succeeded yet');
});

test('router: adding a source validates, 404s on unknown accounts, 201s with its first poll, 409s on repeats', async () => {
  assert.equal((await req('POST', '/tweet-feed/api/sources', {})).status, 400);
  assert.equal((await req('POST', '/tweet-feed/api/sources', { handle: 'nobody' })).status, 404);
  assert.match((await req('POST', '/tweet-feed/api/sources', { handle: 'nobody' })).json.error, /User not found/);
  assert.equal((await req('POST', '/tweet-feed/api/sources', { handle: 'x', parser_profile: 'bogus' })).status, 400);

  const created = await req('POST', '/tweet-feed/api/sources', { handle: '@unusual_whales', parser_profile: 'generic' });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.source.handle, 'unusual_whales');
  assert.equal(created.json.source.tweets, 1);
  assert.equal(created.json.source.status, 'green');
  assert.equal(created.json.initial.inserted, 1);

  assert.equal((await req('POST', '/tweet-feed/api/sources', { handle: 'UNUSUAL_WHALES' })).status, 409);
  const list = await req('GET', '/tweet-feed/api/sources');
  assert.equal(list.json.sources.length, 2);
});

test('router: editing a source', async () => {
  const id = (await req('GET', '/tweet-feed/api/sources')).json.sources.find((s: any) => s.handle === 'unusual_whales').id;
  assert.equal((await req('PUT', '/tweet-feed/api/sources/999')).status, 404);
  assert.equal((await req('PUT', `/tweet-feed/api/sources/${id}`, {})).status, 400);
  assert.equal((await req('PUT', `/tweet-feed/api/sources/${id}`, { poll_priority: 'x' })).status, 400);
  assert.equal((await req('PUT', `/tweet-feed/api/sources/${id}`, { access: 'carrier pigeon' })).status, 400);
  const edited = await req('PUT', `/tweet-feed/api/sources/${id}`, { enabled: false, display_name: 'UW', poll_priority: 3 });
  assert.equal(edited.status, 200);
  assert.equal(edited.json.source.enabled, 0);
  assert.equal(edited.json.source.display_name, 'UW');
  assert.equal(edited.json.source.poll_priority, 3);
  assert.equal(edited.json.source.status, 'disabled');
});

test('router: the desktop reader protocol — targets, one-shot login flag, status, ingest', async () => {
  assert.equal((await req('POST', '/tweet-feed/api/reader/login')).json.requested, true);
  let t = await req('GET', '/tweet-feed/api/reader/targets');
  assert.deepEqual(t.json, { pollSec: 180, handles: [], loginRequested: true, readNow: false });
  t = await req('GET', '/tweet-feed/api/reader/targets');
  assert.equal(t.json.loginRequested, false);

  const st = await req('POST', '/tweet-feed/api/reader/status', { loggedIn: true, machine: 'Laptop-A', error: null });
  assert.equal(st.json.reader.loggedIn, true);
  assert.equal(st.json.reader.machine, 'Laptop-A');
  assert.ok(st.json.reader.lastSeenAt);

  assert.equal((await req('POST', '/tweet-feed/api/ingest', { handle: 'nobody', payload: {} })).status, 404);
  assert.equal((await req('POST', '/tweet-feed/api/ingest', { handle: 'CTLNews' })).status, 400);
  assert.equal((await req('POST', '/tweet-feed/api/ingest', { handle: 'CTLNews', error: 'X login needed' })).json.recorded, 'error');
  let ctl = (await req('GET', '/tweet-feed/health')).json.sources.find((s: any) => s.handle === 'CTLNews');
  assert.equal(ctl.last_error, 'X login needed');
  assert.equal(ctl.consecutive_fails, 1);

  const ingested = await req('POST', '/tweet-feed/api/ingest', { handle: 'CTLNews', reader: 'browser', payload: json('graphql-user-tweets.json') });
  assert.equal(ingested.status, 200);
  assert.deepEqual([ingested.json.received, ingested.json.inserted, ingested.json.flows], [4, 3, 2]);
  ctl = (await req('GET', '/tweet-feed/health')).json.sources.find((s: any) => s.handle === 'CTLNews');
  assert.equal(ctl.last_source, 'browser');
  assert.equal(ctl.consecutive_fails, 0);
  assert.equal(ctl.tweets, 3);
  assert.equal(ctl.status, 'green');
});

test('router: reparse', async () => {
  assert.equal((await req('POST', '/tweet-feed/reparse?handle=nobody')).status, 404);
  const r = await req('POST', '/tweet-feed/reparse?handle=CTLNews');
  assert.equal(r.status, 200);
  assert.equal(r.json.tweets, 3);
  assert.equal(r.json.flows, 2);
  assert.deepEqual(r.json.errors, []);
  const all = await req('POST', '/tweet-feed/reparse');
  assert.equal(all.json.tweets, 4);
});

test('router: polling — a protected public source flips to the desktop reader; single-source poll routes accordingly', async () => {
  const tick = await req('POST', '/tweet-feed/poll');
  assert.equal(tick.status, 200);
  const ctl = tick.json.results.find((r: any) => r.handle === 'CTLNews');
  assert.equal(ctl.ok, false);
  assert.equal(ctl.access, 'browser');
  assert.match(ctl.error, /protected/);
  assert.ok(!tick.json.results.some((r: any) => r.handle === 'unusual_whales'), 'disabled source not polled');

  const targets = await req('GET', '/tweet-feed/api/reader/targets');
  assert.deepEqual(targets.json.handles, ['CTLNews']);

  const one = await req('POST', '/tweet-feed/poll/ctlnews');
  assert.equal(one.status, 200);
  assert.equal(one.json.requested, 'desktop reader');
  assert.equal((await req('GET', '/tweet-feed/api/reader/targets')).json.readNow, true);
  assert.equal((await req('POST', '/tweet-feed/poll/nobody')).status, 404);
  assert.equal((await req('POST', '/tweet-feed/poll/bad handle')).status, 400);
});

test('router: deleting disables by default and purges on request', async () => {
  const id = (await req('GET', '/tweet-feed/api/sources')).json.sources.find((s: any) => s.handle === 'unusual_whales').id;
  const soft = await req('DELETE', `/tweet-feed/api/sources/${id}`);
  assert.deepEqual(soft.json, { handle: 'unusual_whales', purged: false, enabled: 0 });
  const hard = await req('DELETE', `/tweet-feed/api/sources/${id}?purge=1`);
  assert.deepEqual(hard.json, { handle: 'unusual_whales', purged: true, tweets: 1, flows: 0 });
  assert.equal((await req('DELETE', `/tweet-feed/api/sources/${id}`)).status, 404);
  assert.equal((await req('GET', '/tweet-feed/api/sources')).json.sources.length, 1);
});

test.after(async () => {
  const { useTransport } = await import('../../src/tweet-feed/poller');
  const { closeDb } = await import('../../src/db/schema');
  useTransport(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
