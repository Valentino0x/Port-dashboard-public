import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import express from 'express';

// Scratch database before any src/ import (see schema.test.ts).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-alerts-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

import type { TweetInput } from '../../src/tweet-feed/normalize';
import type { RuleRow } from '../../src/tweet-feed/alerts';
import type { AlertRow } from '../../src/alerts/engine';

const NOW = Date.parse('2026-10-26T15:00:00Z');
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const EWY = '2000 $EWY November 156 put seller $8.03 ($1.6M Premium)';
const IWM = '4000 $IWM November 6th - 275 calls $3.31 ($1.32M Premium)';

function input(id: string, text: string, createdAt: string, author = 'CTLNews'): TweetInput {
  return { id, author, text, createdAt, url: `https://x.com/${author}/status/${id}`, media: [], isRetweet: false, isReply: false, source: 'browser', raw: { id } };
}

const rule = (over: Partial<RuleRow>): RuleRow => ({
  id: 1, name: 'r', enabled: 1, kind: 'watchlist', value: null, source_id: null, push: 1, created_at: '2026-10-26 00:00:00', ...over,
});

let server: http.Server;
let base = '';
async function req(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + p, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
}

test.before(async () => {
  // Guard against a hoisted static import having opened the live database (see outcomes.test.ts).
  {
    const { getDb } = await import('../../src/db/schema');
    assert.ok(getDb().name.startsWith(dir), `tests must run on the scratch database, not ${getDb().name}`);
  }
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  useHighlightProviders({ watchlist: () => ['EWY'], positions: async () => ['QQQ'] });
  const { tweetFeedRouter } = await import('../../src/server/tweet-feed');
  const app = express();
  app.use(express.json());
  app.use('/', tweetFeedRouter);
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

test('alerts: the default rules seed exactly once, and deleting them all is respected across restarts', async () => {
  const a = await import('../../src/tweet-feed/alerts');
  assert.equal(a.seedRulesOnce(), true);
  const rules = a.listRules();
  assert.deepEqual(rules.map((r) => [r.kind, r.value, r.push, r.source_id]), [
    ['watchlist', null, 1, null], ['positions', null, 1, null], ['min_premium', '1000000', 1, null],
  ]);
  assert.equal(a.seedRulesOnce(), false);
  assert.equal(a.listRules().length, 3);
  for (const r of rules) a.deleteRule(r.id);
  assert.equal(a.seedRulesOnce(), false, 'the marker, not the row count, decides');
  assert.equal(a.listRules().length, 0);
});

test('alerts: rule validation and defaults', async () => {
  const a = await import('../../src/tweet-feed/alerts');
  const db = await import('../../src/tweet-feed/db');
  const { SourceError } = await import('../../src/tweet-feed/poller');
  const ctl = db.getSourceByHandle('CTLNews')!;
  const bad = (input: Record<string, unknown>, re: RegExp) =>
    assert.throws(() => a.createRule(input), (e: unknown) => e instanceof SourceError && e.status === 400 && re.test(e.message), JSON.stringify(input));
  bad({ kind: 'bogus' }, /kind must be one of/);
  bad({ kind: 'min_premium' }, /dollar amount/);
  bad({ kind: 'min_premium', value: 'lots' }, /dollar amount/);
  bad({ kind: 'ticker', value: 'not a ticker' }, /symbol/);
  bad({ kind: 'keyword', value: '  ' }, /text/);
  bad({ kind: 'source_all' }, /source_id/);
  bad({ kind: 'watchlist', source_id: 999 }, /no source with id 999/);
  bad({ kind: 'watchlist', push: 'maybe' }, /push must be/);

  const prem = a.createRule({ kind: 'min_premium', value: '$1,000,000' });
  assert.equal(prem.value, '1000000');
  assert.equal(prem.name, 'Premium ≥ $1M');
  const tk = a.createRule({ kind: 'ticker', value: '$amzn', push: false });
  assert.equal(tk.value, 'AMZN');
  assert.equal(tk.name, '$AMZN');
  assert.equal(tk.push, 0);
  const all = a.createRule({ kind: 'source_all', source_id: ctl.id, name: '  CTL everything  ' });
  assert.equal(all.name, 'CTL everything');
  assert.equal(all.source_id, ctl.id);
  const kw = a.createRule({ kind: 'keyword', value: 'sweep', source_id: String(ctl.id) });
  assert.equal(kw.name, '"sweep"');
  assert.equal(kw.source_id, ctl.id);

  const edited = a.updateRule(tk.id, { enabled: false, value: 'nvda' })!;
  assert.equal(edited.enabled, 0);
  assert.equal(edited.value, 'NVDA');
  assert.equal(edited.name, '$AMZN', 'an explicit name is kept when the value changes');
  assert.equal(a.updateRule(999, { enabled: false }), null);
  assert.throws(() => a.updateRule(kw.id, { source_id: 999 }), /no source with id 999/);
  for (const r of a.listRules()) a.deleteRule(r.id);
});

test('alerts: matching is pure and follows each kind', async () => {
  const a = await import('../../src/tweet-feed/alerts');
  const inp = {
    tweet: { id: '1', text: `${EWY}\nwatching $QQQ into the close`, kind: 'flow' as const },
    flows: [{ ticker: 'EWY', premium_usd: 1_600_000, right: 'P' as const, side: 'seller' as const, direction: 'bullish' as const, raw_line: EWY }],
    source: { id: 1, handle: 'CTLNews' },
  };
  const ctx = { watchlist: new Set(['EWY']), positions: new Set(['QQQ']), confirmed: false };
  assert.deepEqual([...a.tweetTickers(inp.tweet.text, inp.flows)].sort(), ['EWY', 'QQQ']);
  assert.equal(a.ruleMatches(rule({ kind: 'watchlist' }), inp, ctx), true);
  assert.equal(a.ruleMatches(rule({ kind: 'positions' }), inp, ctx), true, 'a cashtag in the text counts');
  assert.equal(a.ruleMatches(rule({ kind: 'positions' }), inp, { ...ctx, positions: new Set(['TSLA']) }), false);
  assert.equal(a.ruleMatches(rule({ kind: 'min_premium', value: '1000000' }), inp, ctx), true);
  assert.equal(a.ruleMatches(rule({ kind: 'min_premium', value: '2000000' }), inp, ctx), false);
  assert.equal(a.ruleMatches(rule({ kind: 'ticker', value: 'QQQ' }), inp, ctx), true);
  assert.equal(a.ruleMatches(rule({ kind: 'ticker', value: 'SPY' }), inp, ctx), false);
  assert.equal(a.ruleMatches(rule({ kind: 'keyword', value: 'PUT SELLER' }), inp, ctx), true);
  assert.equal(a.ruleMatches(rule({ kind: 'source_all', source_id: 1 }), inp, ctx), true);
  assert.equal(a.ruleMatches(rule({ kind: 'source_all', source_id: 2 }), inp, ctx), false);
  assert.equal(a.ruleMatches(rule({ kind: 'confirmed' }), inp, ctx), false);
  assert.equal(a.ruleMatches(rule({ kind: 'confirmed' }), inp, { ...ctx, confirmed: true }), true);
  assert.equal(a.ruleMatches(rule({ kind: 'watchlist', enabled: 0 }), inp, ctx), false);
  assert.deepEqual(a.matchRules([rule({ id: 1, kind: 'watchlist' }), rule({ id: 2, kind: 'ticker', value: 'SPY' })], inp, ctx).map((r) => r.id), [1]);
});

test('alerts: the push message — title from the biggest line, lines + rules in the body, tags by direction, priority by size', async () => {
  const a = await import('../../src/tweet-feed/alerts');
  const flows = [
    { ticker: 'IWM', premium_usd: 1_320_000, right: 'C' as const, side: 'buyer' as const, direction: 'bullish' as const, raw_line: IWM },
    { ticker: 'EWY', premium_usd: 1_600_000, right: 'P' as const, side: 'seller' as const, direction: 'bullish' as const, raw_line: EWY },
  ];
  const tweet = { id: '1981000000000000001', text: `${IWM}\n${EWY}`, kind: 'flow' as const, url: 'https://x.com/CTLNews/status/1981000000000000001' };
  const matched = [rule({ id: 1, name: 'Watchlist name' }), rule({ id: 2, name: 'Premium ≥ $1M' })];
  const p = a.buildPush({ tweet, flows, source: { handle: 'CTLNews' } }, matched, false);
  assert.equal(p.title, '@CTLNews flow: $EWY · $1.6M · put seller +1');
  assert.equal(p.body, `${IWM}\n${EWY}\nRules: Watchlist name, Premium ≥ $1M`);
  assert.equal(p.severity, 'info');
  assert.equal(p.tags, 'chart_with_upwards_trend');
  assert.equal(p.url, tweet.url);
  assert.equal(p.dedupeKey, 'tweet-feed:1981000000000000001');

  const big = a.buildPush({ tweet, flows: [{ ...flows[0], premium_usd: 5_000_000, direction: 'bearish', right: 'P', side: 'buyer' }], source: { handle: 'x' } }, matched, true);
  assert.equal(big.severity, 'warn', '≥ $5M is high priority');
  assert.equal(big.tags, 'chart_with_downwards_trend');
  assert.match(big.title, /^@x flow: \$IWM · \$5M · put buyer$/);
  assert.match(big.body, /Confirmed by another source\./);

  const news = a.buildPush({ tweet: { ...tweet, kind: 'news', text: 'Fed speaker at 2pm https://t.co/abc' }, flows: [], source: { handle: 'CTLNews' } }, [rule({ name: 'kw' })], false);
  assert.equal(news.title, '@CTLNews news');
  assert.equal(news.tags, 'newspaper');
  assert.equal(news.body, 'Fed speaker at 2pm\nRules: kw');
  assert.equal(a.fmtPremium(420_000), '$420K');
  assert.equal(a.fmtPremium(1_320_000), '$1.32M');
  assert.equal(a.fmtPremium(9_000_000), '$9M');
  assert.equal(a.fmtPremium(null), '—');
});

test('alerts: evaluation — a fresh match alerts once with every rule logged; stale, unmatched and repeated posts do not', async () => {
  const a = await import('../../src/tweet-feed/alerts');
  const db = await import('../../src/tweet-feed/db');
  const poller = await import('../../src/tweet-feed/poller');
  const { getDb } = await import('../../src/db/schema');
  const ctl = db.getSourceByHandle('CTLNews')!;
  const watch = a.createRule({ kind: 'watchlist', name: 'Watchlist name' });
  const iwm = a.createRule({ kind: 'ticker', value: 'IWM', push: false });

  const emitted: Parameters<typeof import('../../src/alerts/engine').emitAlert>[0][] = [];
  let emitReturns: AlertRow | null = { id: 1, kind: 'tweet-feed', dedupe_key: 'x', severity: 'info', title: 't', body: null, created_at: 'now', acknowledged_at: null };
  const deps = {
    now: () => NOW,
    emit: (input: Parameters<typeof import('../../src/alerts/engine').emitAlert>[0]) => { emitted.push(input); return emitReturns; },
    context: async () => ({ watchlist: new Set(['EWY']), positions: new Set<string>() }),
  };

  const fresh = poller.ingestOne(ctl, input('1981000000000000011', `${EWY}\n${IWM}`, ago(5))).event!;
  let r = await a.evaluateTweet(fresh, deps);
  assert.deepEqual(r.matched, ['Watchlist name', '$IWM']);
  assert.equal(r.channel, 'ntfy', 'one matched rule pushes, so the alert relays');
  assert.equal(r.skipped, null);
  assert.equal(r.error, null);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].kind, 'tweet-feed');
  assert.equal(emitted[0].relay, true);
  assert.equal(emitted[0].url, fresh.tweet.url);
  assert.equal(emitted[0].tags, 'chart_with_upwards_trend');
  assert.equal(emitted[0].dedupeKey, 'tweet-feed:1981000000000000011');
  const log = getDb().prepare('SELECT rule_id, channel, error FROM alert_log WHERE tweet_id = ? ORDER BY rule_id').all(fresh.tweet.id) as any[];
  assert.deepEqual(log, [{ rule_id: watch.id, channel: 'ntfy', error: null }, { rule_id: iwm.id, channel: 'toast', error: null }]);

  r = await a.evaluateTweet(fresh, deps);
  assert.equal(r.skipped, 'already-alerted');
  assert.equal(emitted.length, 1, 'never pushed twice');

  const stale = poller.ingestOne(ctl, input('1981000000000000012', EWY, ago(120))).event!;
  assert.equal((await a.evaluateTweet(stale, deps)).skipped, 'stale');
  const quiet = poller.ingestOne(ctl, input('1981000000000000013', 'Good morning.', ago(1))).event!;
  assert.equal((await a.evaluateTweet(quiet, deps)).skipped, 'no-match');
  assert.equal(emitted.length, 1);

  // Only a no-push rule matches: the alert stays in-app.
  a.updateRule(watch.id, { enabled: false });
  const inApp = poller.ingestOne(ctl, input('1981000000000000014', IWM, ago(2))).event!;
  r = await a.evaluateTweet(inApp, deps);
  assert.equal(r.channel, 'toast');
  assert.equal(emitted[1].relay, false);

  // The engine refusing (dedupe key already used) is recorded, not thrown.
  emitReturns = null;
  const dup = poller.ingestOne(ctl, input('1981000000000000015', IWM, ago(2))).event!;
  r = await a.evaluateTweet(dup, deps);
  assert.equal(r.error, 'alert dedupe key already used');
  assert.equal((getDb().prepare('SELECT error FROM alert_log WHERE tweet_id = ?').get(dup.tweet.id) as any).error, 'alert dedupe key already used');

  const view = a.alertLog(10);
  assert.equal(view[0].tweet_id, dup.tweet.id);
  assert.equal(view[0].handle, 'CTLNews');
  assert.match(view[0].title ?? '', /^@CTLNews flow: \$IWM/);
  assert.equal(view[0].rule_name, '$IWM');
});

test('alerts: the relay request carries the click URL and tags; relay:false and a non-ntfy URL behave', async () => {
  const { webhookRequest } = await import('../../src/alerts/engine');
  const row: AlertRow = { id: 1, kind: 'test', dedupe_key: null, severity: 'warn', title: 'T', body: 'B', created_at: 'now', acknowledged_at: null };
  const ntfy = webhookRequest(row, { url: 'https://x.com/a/status/1', tags: 'chart_with_downwards_trend' }, 'https://ntfy.sh/topic')!;
  assert.deepEqual(ntfy.init.headers, { Title: 'T', Priority: '4', Tags: 'chart_with_downwards_trend', Click: 'https://x.com/a/status/1' });
  assert.equal(ntfy.init.body, 'B');
  const plain = webhookRequest(row, {}, 'https://ntfy.sh/topic')!;
  assert.deepEqual(plain.init.headers, { Title: 'T', Priority: '4', Tags: 'chart_with_upwards_trend' });
  assert.equal(webhookRequest(row, { relay: false }, 'https://ntfy.sh/topic'), null);
  assert.equal(webhookRequest(row, {}, ''), null);
  const json = webhookRequest(row, { url: 'u' }, 'https://hooks.example/relay')!;
  assert.deepEqual(JSON.parse(json.init.body as string), { title: 'T', body: 'B', severity: 'warn', kind: 'test', url: 'u' });
});

test('alerts: rules CRUD and the log over HTTP', async () => {
  const list = await req('GET', '/tweet-feed/api/rules');
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.kinds, ['watchlist', 'positions', 'min_premium', 'ticker', 'keyword', 'source_all', 'confirmed']);
  assert.equal(typeof list.json.help.confirmed, 'string');
  assert.equal(typeof list.json.relayed, 'boolean');
  const before = list.json.rules.length;

  assert.equal((await req('POST', '/tweet-feed/api/rules', { kind: 'min_premium' })).status, 400);
  const created = await req('POST', '/tweet-feed/api/rules', { kind: 'keyword', value: 'sweep', push: false });
  assert.equal(created.status, 201);
  assert.equal(created.json.rule.name, '"sweep"');
  const id = created.json.rule.id;
  assert.equal((await req('PUT', `/tweet-feed/api/rules/${id}`, { push: true })).json.rule.push, 1);
  assert.equal((await req('PUT', '/tweet-feed/api/rules/999', { push: true })).status, 404);
  assert.equal((await req('GET', '/tweet-feed/api/rules')).json.rules.length, before + 1);
  assert.deepEqual((await req('DELETE', `/tweet-feed/api/rules/${id}`)).json, { deleted: id });
  assert.equal((await req('DELETE', `/tweet-feed/api/rules/${id}`)).status, 404);

  const log = await req('GET', '/tweet-feed/api/alerts?limit=5');
  assert.equal(log.status, 200);
  assert.ok(log.json.alerts.length >= 1);
  assert.equal((await req('GET', '/tweet-feed/api/alerts?limit=0')).status, 400);
});

test.after(async () => {
  const { useHighlightProviders } = await import('../../src/tweet-feed/context');
  const { closeDb } = await import('../../src/db/schema');
  useHighlightProviders(null);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
