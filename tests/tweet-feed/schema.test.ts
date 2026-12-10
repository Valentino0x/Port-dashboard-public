import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

// getDb() reads DB_PATH when src/config/env first loads, so point it at a
// scratch database before any src/ module is imported (they're loaded below
// with dynamic imports) — never the live one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tweet-feed-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');

// A 19-digit tweet ID — past Number.MAX_SAFE_INTEGER, so any numeric round
// trip would mangle it.
const TWEET_ID = '1981234567890123456';
const POSTED_AT = '2026-10-24T13:31:00.000Z';
const LINE = 'AMZN 2000 November 20th 262.5 Calls bought 6.60 ($1.32M)';

const names = (db: Database.Database, type: 'table' | 'index'): string[] =>
  (db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%'").all(type) as { name: string }[]).map((r) => r.name);
const columns = (db: Database.Database, table: string): string[] =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
const count = (db: Database.Database, table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

/** A valid tweet from the seed source; override one field to break one thing. */
function insertTweet(db: Database.Database, overrides: Record<string, unknown> = {}) {
  return db.prepare(`
    INSERT INTO tweets (id, source_id, author, text, created_at, url, kind, media_json, raw_json, source)
    VALUES (@id, @source_id, @author, @text, @created_at, @url, @kind, @media_json, @raw_json, @source)
  `).run({
    id: TWEET_ID, source_id: 1, author: 'CTLNews', text: LINE, created_at: POSTED_AT,
    url: `https://x.com/CTLNews/status/${TWEET_ID}`, kind: 'flow', media_json: null, raw_json: '{}',
    source: 'fxtwitter', ...overrides,
  });
}

/** A valid parsed flow line for that tweet; override one field to break one thing. */
function insertFlow(db: Database.Database, overrides: Record<string, unknown> = {}) {
  return db.prepare(`
    INSERT INTO flow_alerts (tweet_id, source_id, line_no, raw_line, ticker, qty, expiry_text, expiry_date,
      strike, right, side, direction, price, premium_usd, note, osi_symbol, posted_at)
    VALUES (@tweet_id, @source_id, @line_no, @raw_line, @ticker, @qty, @expiry_text, @expiry_date,
      @strike, @right, @side, @direction, @price, @premium_usd, @note, @osi_symbol, @posted_at)
  `).run({
    tweet_id: TWEET_ID, source_id: 1, line_no: 0, raw_line: LINE, ticker: 'AMZN', qty: 2000,
    expiry_text: 'November 20th', expiry_date: '2026-11-20', strike: 262.5, right: 'C', side: 'buyer',
    direction: 'bullish', price: 6.6, premium_usd: 1_320_000, note: null, osi_symbol: 'AMZN261120C00262500',
    posted_at: POSTED_AT, ...overrides,
  });
}

test('tweet feed schema: getDb() creates the tables, their indexes and the CTLNews seed', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  assert.ok(db.name.startsWith(dir), `tests must run on the scratch database, not ${db.name}`);
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1);

  const tables = names(db, 'table');
  for (const t of ['feed_sources', 'tweets', 'flow_alerts', 'alert_rules', 'alert_log', 'tweet_feed_meta', 'flow_outcomes', 'flow_option_bars']) assert.ok(tables.includes(t), t);
  const indexes = names(db, 'index');
  for (const i of ['idx_tweets_source_created', 'idx_flow_alerts_ticker', 'idx_flow_alerts_posted', 'idx_flow_alerts_source', 'idx_alert_log_tweet', 'idx_flow_outcomes_due']) {
    assert.ok(indexes.includes(i), i);
  }

  assert.deepEqual(columns(db, 'feed_sources'), [
    'id', 'handle', 'display_name', 'x_user_id', 'parser_profile', 'enabled', 'poll_priority', 'created_at',
    'last_run_at', 'last_success_at', 'last_error', 'last_source', 'last_new_count', 'consecutive_fails', 'access',
  ]);
  assert.equal(db.prepare('SELECT access FROM feed_sources').pluck().get(), 'public');
  assert.deepEqual(columns(db, 'tweets'), [
    'id', 'source_id', 'author', 'text', 'created_at', 'url', 'kind', 'media_json', 'raw_json', 'source', 'ingested_at',
  ]);
  assert.deepEqual(columns(db, 'flow_alerts'), [
    'id', 'tweet_id', 'source_id', 'line_no', 'raw_line', 'ticker', 'qty', 'expiry_text', 'expiry_date', 'strike',
    'right', 'side', 'direction', 'price', 'premium_usd', 'note', 'osi_symbol', 'posted_at',
  ]);
  assert.deepEqual(columns(db, 'alert_rules'), ['id', 'name', 'enabled', 'kind', 'value', 'source_id', 'push', 'created_at']);
  assert.deepEqual(columns(db, 'alert_log'), ['id', 'tweet_id', 'rule_id', 'channel', 'payload', 'sent_at', 'error']);
  const oc = columns(db, 'flow_outcomes');
  assert.equal(oc[0], 'flow_alert_id');
  for (const c of ['entry_session', 'next_session', 'expiry_session', 'entry_px', 'entry_px_next_open', 'px_1d', 'px_5d', 'px_20d', 'px_expiry',
    'ret_1d', 'excess_20d', 'spy_entry_px', 'spy_px_expiry', 'opt_entry_mark', 'opt_entry_mark_next_open', 'opt_mark_expiry', 'opt_ret_5d',
    'opt_bars', 'hedge_flag', 'next_due', 'error', 'updated_at']) assert.ok(oc.includes(c), c);
  assert.deepEqual(columns(db, 'flow_option_bars'), ['symbol', 'date', 'open', 'high', 'low', 'close', 'volume']);

  assert.deepEqual(
    db.prepare('SELECT handle, display_name, parser_profile, enabled, poll_priority, consecutive_fails FROM feed_sources').all(),
    [{ handle: 'CTLNews', display_name: 'CTL News and Options', parser_profile: 'ctl', enabled: 1, poll_priority: 10, consecutive_fails: 0 }],
  );
});

test('tweet feed schema: re-running the init never duplicates the seed, and a removed seed stays removed', async () => {
  const { getDb } = await import('../../src/db/schema');
  const { ensureTweetFeedSchema } = await import('../../src/tweet-feed/schema');
  const db = getDb();
  ensureTweetFeedSchema(db);
  ensureTweetFeedSchema(db);
  assert.equal(count(db, 'feed_sources'), 1);

  // Removing an account from the panel must survive a restart: the seed runs
  // only when the table is first created.
  const fresh = new Database(path.join(dir, 'fresh.db'));
  try {
    ensureTweetFeedSchema(fresh);
    assert.equal(count(fresh, 'feed_sources'), 1);
    fresh.prepare("DELETE FROM feed_sources WHERE handle = 'CTLNews'").run();
    ensureTweetFeedSchema(fresh);
    assert.equal(count(fresh, 'feed_sources'), 0, 'a deleted seed is not resurrected');
  } finally {
    fresh.close();
  }
});

test('tweet feed schema: handles are unique regardless of case; a new source gets the generic defaults', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  assert.throws(() => db.prepare("INSERT INTO feed_sources (handle) VALUES ('ctlnews')").run(), /UNIQUE constraint failed: feed_sources\.handle/);
  assert.equal(db.prepare("INSERT OR IGNORE INTO feed_sources (handle) VALUES ('CTLNEWS')").run().changes, 0);

  db.prepare("INSERT INTO feed_sources (handle) VALUES ('unusual_whales')").run();
  // NOCASE also applies to lookups, so the panel can match a handle however it was typed.
  const row = db.prepare(`
    SELECT parser_profile, enabled, poll_priority, last_new_count, consecutive_fails, created_at
    FROM feed_sources WHERE handle = 'UNUSUAL_WHALES'
  `).get() as Record<string, unknown>;
  assert.equal(row.parser_profile, 'generic');
  assert.equal(row.enabled, 1);
  assert.equal(row.poll_priority, 0);
  assert.equal(row.last_new_count, 0);
  assert.equal(row.consecutive_fails, 0);
  assert.match(String(row.created_at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.equal(count(db, 'feed_sources'), 2);
});

test('tweet feed schema: tweet IDs stay text, kind is checked, and the source must exist', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  insertTweet(db);
  assert.deepEqual(db.prepare('SELECT id, typeof(id) AS type FROM tweets').all(), [{ id: TWEET_ID, type: 'text' }]);
  assert.throws(() => insertTweet(db), /UNIQUE constraint failed: tweets\.id/);
  assert.throws(() => insertTweet(db, { id: `${TWEET_ID}1`, kind: 'spam' }), /CHECK constraint failed/);
  assert.throws(() => insertTweet(db, { id: `${TWEET_ID}2`, source_id: 999 }), /FOREIGN KEY constraint failed/);
  assert.equal(count(db, 'tweets'), 1);
});

test('tweet feed schema: flow lines are unique per (tweet, line) and their enums are checked', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  insertFlow(db);
  insertFlow(db, { line_no: 1, ticker: 'NVDA', right: 'P', side: 'seller', direction: 'bearish' });
  assert.throws(() => insertFlow(db, { line_no: 0 }), /UNIQUE constraint failed: flow_alerts\.tweet_id, flow_alerts\.line_no/);
  assert.throws(() => insertFlow(db, { line_no: 2, right: 'X' }), /CHECK constraint failed/);
  assert.throws(() => insertFlow(db, { line_no: 2, side: 'maker' }), /CHECK constraint failed/);
  assert.throws(() => insertFlow(db, { line_no: 2, direction: 'sideways' }), /CHECK constraint failed/);
  assert.throws(() => insertFlow(db, { line_no: 2, tweet_id: '42' }), /FOREIGN KEY constraint failed/);
  assert.equal(count(db, 'flow_alerts'), 2);
});

test('tweet feed schema: an outcome row goes with its flow row (ON DELETE CASCADE) and never duplicates', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  const flowId = db.prepare('SELECT id FROM flow_alerts WHERE line_no = 1').pluck().get() as number;
  const ins = db.prepare("INSERT INTO flow_outcomes (flow_alert_id, entry_session, next_session) VALUES (?, '2026-10-26', '2026-10-27')");
  ins.run(flowId);
  assert.throws(() => ins.run(flowId), /UNIQUE constraint failed|PRIMARY KEY/);
  assert.throws(() => ins.run(999_999), /FOREIGN KEY constraint failed/);
  assert.equal(count(db, 'flow_outcomes'), 1);
  db.prepare('DELETE FROM flow_alerts WHERE id = ?').run(flowId);
  assert.equal(count(db, 'flow_outcomes'), 0, 'cascaded');
  assert.equal(count(db, 'flow_alerts'), 1);
});

test('tweet feed schema: alert rules check their kind and apply to every source when source_id is NULL', async () => {
  const { getDb } = await import('../../src/db/schema');
  const db = getDb();
  const rule = db.prepare('INSERT INTO alert_rules (name, kind, value, source_id) VALUES (?, ?, ?, ?)');
  rule.run('Premium over $1M', 'min_premium', '1000000', null);
  rule.run('Everything from CTL', 'source_all', null, 1);
  assert.throws(() => rule.run('bad', 'bogus', null, null), /CHECK constraint failed/);
  assert.throws(() => rule.run('orphan', 'ticker', 'AMZN', 999), /FOREIGN KEY constraint failed/);
  assert.equal(count(db, 'alert_rules'), 2);

  db.prepare('INSERT INTO alert_log (tweet_id, rule_id, channel, payload) VALUES (?, ?, ?, ?)').run(TWEET_ID, 1, 'toast', '{}');
  const log = db.prepare('SELECT tweet_id, channel, sent_at, error FROM alert_log').get() as Record<string, unknown>;
  assert.equal(log.tweet_id, TWEET_ID);
  assert.equal(log.channel, 'toast');
  assert.ok(log.sent_at, 'sent_at defaults to now');
  assert.equal(log.error, null);
});

test.after(async () => {
  const { closeDb } = await import('../../src/db/schema');
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});
