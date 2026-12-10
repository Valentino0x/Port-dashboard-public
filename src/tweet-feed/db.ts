/**
 * Query layer for the tweet feed tables (src/tweet-feed/schema.ts). Rows go in
 * with INSERT OR IGNORE on their natural keys (tweets.id, flow_alerts
 * (tweet_id, line_no)), so re-running any writer never duplicates a row.
 * Multi-row writes run in one transaction.
 */
import { getDb } from '../db/schema';
import type { FlowAlert, TweetKind } from './parser';

/** How an account is read: the backend's public paths, the desktop X reader, or the X API logged in as the owner. */
export type SourceAccess = 'public' | 'browser' | 'xapi';

export interface SourceRow {
  id: number;
  handle: string;
  display_name: string | null;
  x_user_id: string | null;
  parser_profile: string;
  enabled: number;
  poll_priority: number;
  created_at: string;
  last_run_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_source: string | null;
  last_new_count: number;
  consecutive_fails: number;
  access: SourceAccess;
}

export interface TweetRow {
  id: string;
  source_id: number;
  author: string;
  text: string;
  created_at: string;
  url: string;
  kind: TweetKind;
  media_json: string | null;
  raw_json: string;
  source: string;
  ingested_at: string;
}

export interface FlowRow {
  id: number;
  tweet_id: string;
  source_id: number;
  line_no: number;
  raw_line: string;
  ticker: string;
  qty: number;
  expiry_text: string;
  expiry_date: string | null;
  strike: number;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  price: number;
  premium_usd: number | null;
  note: string | null;
  osi_symbol: string | null;
  posted_at: string;
}

/** A tweet about to be stored (every column but ingested_at). */
export type NewTweet = Omit<TweetRow, 'ingested_at'>;

export const SOURCE_PATCH_FIELDS = ['display_name', 'parser_profile', 'enabled', 'poll_priority', 'x_user_id', 'access'] as const;
export type SourcePatch = Partial<Pick<SourceRow, (typeof SOURCE_PATCH_FIELDS)[number]>>;

// ── Sources ────────────────────────────────────────────────────────────────

export function listSources(opts: { enabledOnly?: boolean } = {}): SourceRow[] {
  const where = opts.enabledOnly ? 'WHERE enabled = 1' : '';
  return getDb().prepare(`SELECT * FROM feed_sources ${where} ORDER BY poll_priority DESC, id`).all() as SourceRow[];
}

export function getSource(id: number): SourceRow | null {
  return (getDb().prepare('SELECT * FROM feed_sources WHERE id = ?').get(id) as SourceRow | undefined) ?? null;
}

/** Case-insensitive (the column is COLLATE NOCASE); a leading @ is tolerated. */
export function getSourceByHandle(handle: string): SourceRow | null {
  return (getDb().prepare('SELECT * FROM feed_sources WHERE handle = ?').get(handle.replace(/^@/, '')) as SourceRow | undefined) ?? null;
}

export function insertSource(fields: {
  handle: string;
  display_name?: string | null;
  parser_profile?: string;
  poll_priority?: number;
  x_user_id?: string | null;
  access?: SourceAccess;
}): SourceRow {
  const info = getDb().prepare(`
    INSERT INTO feed_sources (handle, display_name, parser_profile, poll_priority, x_user_id, access)
    VALUES (@handle, @display_name, @parser_profile, @poll_priority, @x_user_id, @access)
  `).run({
    handle: fields.handle,
    display_name: fields.display_name ?? null,
    parser_profile: fields.parser_profile ?? 'generic',
    poll_priority: fields.poll_priority ?? 0,
    x_user_id: fields.x_user_id ?? null,
    access: fields.access ?? 'public',
  });
  return getSource(Number(info.lastInsertRowid))!;
}

export function updateSource(id: number, patch: SourcePatch): SourceRow | null {
  const sets: string[] = [];
  const params: Record<string, unknown> = { id };
  for (const f of SOURCE_PATCH_FIELDS) {
    if (patch[f] === undefined) continue;
    sets.push(`${f} = @${f}`);
    params[f] = patch[f];
  }
  if (sets.length) getDb().prepare(`UPDATE feed_sources SET ${sets.join(', ')} WHERE id = @id`).run(params);
  return getSource(id);
}

/** Soft delete: the poller skips disabled sources; tweets stay. */
export function disableSource(id: number): boolean {
  return getDb().prepare('UPDATE feed_sources SET enabled = 0 WHERE id = ?').run(id).changes > 0;
}

/** Hard delete of the source and everything keyed to it, in one transaction. */
export function purgeSource(id: number): { tweets: number; flows: number } | null {
  const db = getDb();
  return db.transaction(() => {
    if (!getSource(id)) return null;
    db.prepare('DELETE FROM alert_log WHERE tweet_id IN (SELECT id FROM tweets WHERE source_id = ?)').run(id);
    const flows = db.prepare('DELETE FROM flow_alerts WHERE source_id = ?').run(id).changes;
    const tweets = db.prepare('DELETE FROM tweets WHERE source_id = ?').run(id).changes;
    db.prepare('DELETE FROM alert_rules WHERE source_id = ?').run(id);
    db.prepare('DELETE FROM feed_sources WHERE id = ?').run(id);
    return { tweets, flows };
  })();
}

export interface HealthUpdate {
  ok: boolean;
  /** ISO time of the run. */
  at: string;
  /** Discovery path (or 'browser') that worked; only read when ok. */
  path?: string | null;
  newCount?: number;
  /** Set on failure; on success it may still carry a partial-failure note. */
  error?: string | null;
}

export function recordHealth(id: number, h: HealthUpdate): void {
  if (h.ok) {
    getDb().prepare(`
      UPDATE feed_sources SET last_run_at = @at, last_success_at = @at, last_source = @path,
        last_new_count = @newCount, consecutive_fails = 0, last_error = @error
      WHERE id = @id
    `).run({ id, at: h.at, path: h.path ?? null, newCount: h.newCount ?? 0, error: h.error ?? null });
  } else {
    getDb().prepare(`
      UPDATE feed_sources SET last_run_at = @at, last_error = @error, consecutive_fails = consecutive_fails + 1
      WHERE id = @id
    `).run({ id, at: h.at, error: h.error ?? 'failed' });
  }
}

/** Tweet and flow counts per source id. */
export function sourceCounts(): Map<number, { tweets: number; flows: number }> {
  const db = getDb();
  const out = new Map<number, { tweets: number; flows: number }>();
  for (const r of db.prepare('SELECT source_id, COUNT(*) AS n FROM tweets GROUP BY source_id').all() as { source_id: number; n: number }[]) {
    out.set(r.source_id, { tweets: r.n, flows: 0 });
  }
  for (const r of db.prepare('SELECT source_id, COUNT(*) AS n FROM flow_alerts GROUP BY source_id').all() as { source_id: number; n: number }[]) {
    const cur = out.get(r.source_id) ?? { tweets: 0, flows: 0 };
    cur.flows = r.n;
    out.set(r.source_id, cur);
  }
  return out;
}

// ── Tweets and flows ───────────────────────────────────────────────────────

/** Which of these ids are already stored. */
export function existingTweetIds(ids: string[]): Set<string> {
  const out = new Set<string>();
  if (!ids.length) return out;
  const db = getDb();
  const stmt = db.prepare(`SELECT id FROM tweets WHERE id IN (${ids.map(() => '?').join(',')})`);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const q = chunk.length === 500 ? stmt : db.prepare(`SELECT id FROM tweets WHERE id IN (${chunk.map(() => '?').join(',')})`);
    for (const r of q.all(...chunk) as { id: string }[]) out.add(r.id);
  }
  return out;
}

/** The highest tweet id stored for a source (snowflakes grow with time): longer string, then lexicographic. */
export function newestTweetId(sourceId: number): string | null {
  const r = getDb().prepare('SELECT id FROM tweets WHERE source_id = ? ORDER BY length(id) DESC, id DESC LIMIT 1').get(sourceId) as { id: string } | undefined;
  return r?.id ?? null;
}

const INSERT_TWEET = `
  INSERT OR IGNORE INTO tweets (id, source_id, author, text, created_at, url, kind, media_json, raw_json, source)
  VALUES (@id, @source_id, @author, @text, @created_at, @url, @kind, @media_json, @raw_json, @source)
`;

const INSERT_FLOW = `
  INSERT OR IGNORE INTO flow_alerts (tweet_id, source_id, line_no, raw_line, ticker, qty, expiry_text, expiry_date,
    strike, right, side, direction, price, premium_usd, note, osi_symbol, posted_at)
  VALUES (@tweet_id, @source_id, @line_no, @raw_line, @ticker, @qty, @expiry_text, @expiry_date,
    @strike, @right, @side, @direction, @price, @premium_usd, @note, @osi_symbol, @posted_at)
`;

function flowParams(a: FlowAlert, tweetId: string, sourceId: number, postedAt: string): Record<string, unknown> {
  return {
    tweet_id: tweetId, source_id: sourceId, line_no: a.lineNo, raw_line: a.rawLine, ticker: a.ticker, qty: a.qty,
    expiry_text: a.expiryText, expiry_date: a.expiryDate, strike: a.strike, right: a.right, side: a.side,
    direction: a.direction, price: a.price, premium_usd: a.premiumUsd, note: a.note, osi_symbol: a.osiSymbol,
    posted_at: postedAt,
  };
}

export function flowsForTweet(tweetId: string): FlowRow[] {
  return getDb().prepare('SELECT * FROM flow_alerts WHERE tweet_id = ? ORDER BY line_no').all(tweetId) as FlowRow[];
}

export function getTweet(id: string): TweetRow | null {
  return (getDb().prepare('SELECT * FROM tweets WHERE id = ?').get(id) as TweetRow | undefined) ?? null;
}

/**
 * Store a tweet with its parsed flow lines in one transaction. `inserted` is
 * false when the id was already there — nothing is touched then, so a second
 * poll over the same ids is a no-op.
 */
export function insertTweetWithFlows(tweet: NewTweet, flows: FlowAlert[]): { inserted: boolean; tweet: TweetRow; flows: FlowRow[] } {
  const db = getDb();
  return db.transaction(() => {
    const inserted = db.prepare(INSERT_TWEET).run(tweet).changes > 0;
    if (inserted) {
      const stmt = db.prepare(INSERT_FLOW);
      for (const a of flows) stmt.run(flowParams(a, tweet.id, tweet.source_id, tweet.created_at));
    }
    return { inserted, tweet: getTweet(tweet.id)!, flows: inserted ? flowsForTweet(tweet.id) : [] };
  })();
}

/**
 * Rebuild one tweet's flow rows from a fresh parse and set its kind. Meant to
 * be called inside a caller's transaction (reparse). Returns the new row count.
 */
export function replaceFlows(tweet: Pick<TweetRow, 'id' | 'source_id' | 'created_at'>, kind: TweetKind, flows: FlowAlert[]): number {
  const db = getDb();
  db.prepare('DELETE FROM flow_alerts WHERE tweet_id = ?').run(tweet.id);
  const stmt = db.prepare(INSERT_FLOW);
  let n = 0;
  for (const a of flows) n += stmt.run(flowParams(a, tweet.id, tweet.source_id, tweet.created_at)).changes;
  db.prepare('UPDATE tweets SET kind = ? WHERE id = ?').run(kind, tweet.id);
  return n;
}

/** Every stored tweet (optionally one source's) with its source's *current* parser profile. */
export function tweetsForReparse(handle?: string): (TweetRow & { parser_profile: string; handle: string })[] {
  const where = handle ? 'WHERE s.handle = ?' : '';
  const args = handle ? [handle.replace(/^@/, '')] : [];
  return getDb().prepare(`
    SELECT t.*, s.parser_profile, s.handle FROM tweets t JOIN feed_sources s ON s.id = t.source_id ${where}
    ORDER BY t.created_at, t.id
  `).all(...args) as (TweetRow & { parser_profile: string; handle: string })[];
}
