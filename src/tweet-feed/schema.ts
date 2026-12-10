/**
 * Tweet feed tables (see README.md here). Called from initSchema in
 * src/db/schema.ts so getDb() always has them. Every statement is IF NOT
 * EXISTS, and the CTLNews seed runs only when feed_sources is first created —
 * so re-running never duplicates a row, and an account removed from the panel
 * stays removed across restarts.
 *
 * Phase 1 of the spec: tables only, no poller, parser or routes. alert_rules
 * and alert_log (Phase 5) are created now and seeded in Phase 5;
 * flow_outcomes and flow_option_bars are Phase 6 (outcomes.ts).
 */
import type Database from 'better-sqlite3';

const DDL = `
  -- Followed X accounts, added/removed from the panel at runtime. Health is
  -- tracked here per source (last_* / consecutive_fails), not in a global
  -- row, and parser_profile picks how a source's posts are parsed.
  CREATE TABLE IF NOT EXISTS feed_sources (
    id              INTEGER PRIMARY KEY,
    handle          TEXT NOT NULL UNIQUE COLLATE NOCASE,   -- without the @
    display_name    TEXT,
    x_user_id       TEXT,                                  -- cached for the X API fallback
    parser_profile  TEXT NOT NULL DEFAULT 'generic',       -- 'ctl' | 'generic' | future profiles
    enabled         INTEGER NOT NULL DEFAULT 1,
    poll_priority   INTEGER NOT NULL DEFAULT 0,            -- higher polls first within a tick
    created_at      TEXT NOT NULL DEFAULT (datetime('now')),
    last_run_at       TEXT,
    last_success_at   TEXT,
    last_error        TEXT,
    last_source       TEXT,                                -- which discovery path worked
    last_new_count    INTEGER DEFAULT 0,
    consecutive_fails INTEGER DEFAULT 0
  );

  -- Every ingested post. id is the tweet ID as TEXT — too large for a JS
  -- number, never parse it. raw_json keeps the full response for re-parsing.
  CREATE TABLE IF NOT EXISTS tweets (
    id            TEXT PRIMARY KEY,
    source_id     INTEGER NOT NULL REFERENCES feed_sources(id),
    author        TEXT NOT NULL,               -- handle as posted (differs from the source on retweets)
    text          TEXT NOT NULL,
    created_at    TEXT NOT NULL,               -- ISO 8601 UTC
    url           TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('flow','news','chart','other')),
    media_json    TEXT,                        -- JSON array of media URLs
    raw_json      TEXT NOT NULL,
    source        TEXT NOT NULL,               -- 'fxtwitter' | 'xapi' | 'browser' (the desktop X reader)
    ingested_at   TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_tweets_source_created ON tweets(source_id, created_at);

  -- One parsed flow line per (tweet, line). source_id and posted_at are
  -- copied from the tweet so per-account and per-day slices need no join.
  CREATE TABLE IF NOT EXISTS flow_alerts (
    id              INTEGER PRIMARY KEY,
    tweet_id        TEXT NOT NULL REFERENCES tweets(id),
    source_id       INTEGER NOT NULL REFERENCES feed_sources(id),
    line_no         INTEGER NOT NULL,          -- position within the tweet
    raw_line        TEXT NOT NULL,
    ticker          TEXT NOT NULL,
    qty             INTEGER NOT NULL,
    expiry_text     TEXT NOT NULL,             -- as printed: 'November 6th', 'April 2027'
    expiry_date     TEXT,                      -- resolved YYYY-MM-DD
    strike          REAL NOT NULL,
    right           TEXT NOT NULL CHECK (right IN ('C','P')),
    side            TEXT NOT NULL CHECK (side IN ('buyer','seller')),
    direction       TEXT NOT NULL CHECK (direction IN ('bullish','bearish')),
    price           REAL NOT NULL,             -- per-contract fill
    premium_usd     REAL,                      -- normalized: '$1.32M' -> 1320000
    note            TEXT,                      -- trailing text, e.g. 'over $1M Premium now'
    osi_symbol      TEXT,                      -- e.g. AMZN251121C00262500 once expiry_date resolved
    posted_at       TEXT NOT NULL,             -- copy of tweets.created_at
    UNIQUE (tweet_id, line_no)
  );
  CREATE INDEX IF NOT EXISTS idx_flow_alerts_ticker ON flow_alerts(ticker);
  CREATE INDEX IF NOT EXISTS idx_flow_alerts_posted ON flow_alerts(posted_at);
  CREATE INDEX IF NOT EXISTS idx_flow_alerts_source ON flow_alerts(source_id, posted_at);

  -- Phase 5: alert rules and the delivery log, created now so the schema is
  -- complete. Rules are seeded in Phase 5; source_id NULL = every source.
  CREATE TABLE IF NOT EXISTS alert_rules (
    id          INTEGER PRIMARY KEY,
    name        TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    kind        TEXT NOT NULL CHECK (kind IN ('watchlist','positions','min_premium','ticker','keyword','source_all','confirmed')),
    value       TEXT,                 -- premium threshold, ticker, or keyword as applicable
    source_id   INTEGER REFERENCES feed_sources(id),
    push        INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS alert_log (
    id          INTEGER PRIMARY KEY,
    tweet_id    TEXT NOT NULL,
    rule_id     INTEGER,
    channel     TEXT NOT NULL,        -- 'toast' | 'ntfy'
    payload     TEXT,
    sent_at     TEXT NOT NULL DEFAULT (datetime('now')),
    error       TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_alert_log_tweet ON alert_log(tweet_id);

  -- Module bookkeeping that must survive restarts: 'rules_seeded' marks that
  -- the default alert rules were inserted once, so deleting them is respected;
  -- 'outcomes_last_run' / 'outcomes_last_session' are the nightly job's record.
  CREATE TABLE IF NOT EXISTS tweet_feed_meta (
    key         TEXT PRIMARY KEY,
    value       TEXT
  );

  -- Phase 6: what happened after each flow line (outcomes.ts). One row per
  -- flow_alerts row, BOTH entry bases in it: the underlying's close of the
  -- post's session (at_post) and the open of the next session (next_open);
  -- the horizon closes are shared, so the panel toggles bases by picking the
  -- entry column. Returns are direction-adjusted (bearish = -ret); excess is
  -- ret minus the same-direction SPY ret. ret_*/excess_*/opt_ret_* are the
  -- at_post basis; performance.ts recomputes next_open from the prices.
  -- Option marks come from the option's own daily bars; opt_mark_expiry is
  -- the intrinsic value at the expiry close. ON DELETE CASCADE: reparse and
  -- purge rebuild/delete flow_alerts rows, and the next run recomputes.
  CREATE TABLE IF NOT EXISTS flow_outcomes (
    flow_alert_id       INTEGER PRIMARY KEY REFERENCES flow_alerts(id) ON DELETE CASCADE,
    entry_session       TEXT NOT NULL,       -- the session in progress or last closed at post time (YYYY-MM-DD, ET)
    next_session        TEXT NOT NULL,       -- the first session that opens after the post
    expiry_session      TEXT,                -- last session on/before expiry_date
    entry_px            REAL,                -- underlying close of entry_session (at_post)
    entry_px_next_open  REAL,                -- underlying open of next_session (next_open)
    px_1d REAL, px_5d REAL, px_20d REAL, px_expiry REAL,                     -- underlying closes 1/5/20 sessions after entry_session, and at expiry
    ret_1d REAL, ret_5d REAL, ret_20d REAL, ret_expiry REAL,                 -- direction-adjusted, at_post
    spy_entry_px        REAL,
    spy_entry_px_next_open REAL,
    spy_px_1d REAL, spy_px_5d REAL, spy_px_20d REAL, spy_px_expiry REAL,
    spy_ret_1d REAL, spy_ret_5d REAL, spy_ret_20d REAL, spy_ret_expiry REAL, -- direction-adjusted SPY, at_post
    excess_1d REAL, excess_5d REAL, excess_20d REAL, excess_expiry REAL,     -- ret - spy_ret
    opt_entry_mark      REAL,                -- the posted fill price
    opt_entry_mark_next_open REAL,           -- the option's open on next_session
    opt_mark_1d REAL, opt_mark_5d REAL, opt_mark_20d REAL, opt_mark_expiry REAL,
    opt_ret_1d REAL, opt_ret_5d REAL, opt_ret_20d REAL, opt_ret_expiry REAL, -- buyer's view, sign-flipped for sellers, at_post
    opt_bars            INTEGER NOT NULL DEFAULT 0,  -- 1 when the contract's daily bars were available (option returns only mean something then)
    hedge_flag          INTEGER NOT NULL DEFAULT 0,
    next_due            TEXT,                -- earliest session still to come for an unfilled horizon; NULL = complete
    error               TEXT,                -- why a horizon stayed empty (no bars for the ticker, say); retried nightly
    updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_flow_outcomes_due ON flow_outcomes(next_due);

  -- Phase 7: what the model read out of each news / chart post (news.ts):
  -- the tickers it is about, a sentiment and a one-line summary. One row per
  -- post; a failed call keeps its row (status 'failed', attempts) so it is
  -- retried a few times, never forever. ON DELETE CASCADE with the post.
  CREATE TABLE IF NOT EXISTS news_extractions (
    tweet_id      TEXT PRIMARY KEY REFERENCES tweets(id) ON DELETE CASCADE,
    status        TEXT NOT NULL CHECK (status IN ('ok', 'failed')),
    tickers_json  TEXT NOT NULL DEFAULT '[]',   -- JSON array of upper-case symbols
    sentiment     TEXT CHECK (sentiment IN ('bullish', 'bearish', 'neutral', 'mixed')),
    summary       TEXT,
    model         TEXT,
    cost_usd      REAL NOT NULL DEFAULT 0,
    attempts      INTEGER NOT NULL DEFAULT 1,
    error         TEXT,
    extracted_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  -- Daily bars of the option contracts behind flow lines (TradeStation
  -- barcharts serve them, expired ones included), so marks survive a rerun
  -- and a contract is fetched once per session, not once per flow.
  CREATE TABLE IF NOT EXISTS flow_option_bars (
    symbol  TEXT NOT NULL,                   -- TradeStation form: 'AMZN 261120C262.5'
    date    TEXT NOT NULL,
    open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL, close REAL NOT NULL, volume REAL NOT NULL,
    PRIMARY KEY (symbol, date)
  );
`;

const SEED = `
  INSERT OR IGNORE INTO feed_sources (handle, display_name, parser_profile, poll_priority)
    VALUES ('CTLNews', 'CTL News and Options', 'ctl', 10);
`;

/**
 * Columns added after Phase 1 shipped, so a database created then gains them
 * on the next start (the same pattern as addColumnIfMissing in src/db/schema.ts).
 *
 * access — how the account's posts are read (Phase 3):
 *   'public'  the backend poller: syndication → fxtwitter → X API.
 *   'browser' the desktop app's X reader, logged in as the owner, for the
 *             protected accounts the owner follows; the backend only ingests.
 *   'xapi'    the X API with the owner's OAuth login (xauth.ts), the paid
 *             server-side alternative for protected accounts.
 *   The poller flips a source to 'xapi' (when the X API is connected) or
 *   'browser' by itself when the public path finds the account is protected.
 */
const LATER_COLUMNS: { table: string; column: string; decl: string }[] = [
  { table: 'feed_sources', column: 'access', decl: "TEXT NOT NULL DEFAULT 'public'" },
];

function addColumnIfMissing(db: Database.Database, table: string, column: string, decl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

/** Create the tweet feed tables and indexes; seed CTLNews the first time only. Idempotent. */
export function ensureTweetFeedSchema(db: Database.Database): void {
  const existed = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'feed_sources'")
    .get() !== undefined;
  db.exec(DDL);
  for (const c of LATER_COLUMNS) addColumnIfMissing(db, c.table, c.column, c.decl);
  if (!existed) db.exec(SEED);
}
