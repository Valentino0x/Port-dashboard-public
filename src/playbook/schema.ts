/**
 * Playbook tables (Phase 1). Called from initSchema in src/db/schema.ts so
 * getDb() always has them; every statement is IF NOT EXISTS, so re-running is
 * free. Setups are the Report Card's rc_setups, extended there; tags reuse
 * rc_tags through playbook_entry_tags.
 *
 * Screenshots live in the database (they travel with a hand-off, and no path
 * ever comes from a URL): playbook_image_data holds each distinct image once,
 * by sha256, and playbook_images places it in a section of an entry or a
 * setup. A blob goes in the same transaction as the last row using it
 * (images.ts). Hand-off comparison is by natural key (src/transfer/
 * containment.ts), which is why the tag join copies the tag's name and kind.
 *
 * Phase 2 adds a trade's review (playbook_reviews, by trade key), its tags
 * (playbook_trade_tags, the same name + kind copy) and hand-made spread
 * groupings (playbook_leg_links). The trades themselves are never stored.
 *
 * Phase 4 adds the nightly job's log (playbook_runs) and the first stop seen
 * on each open leg (playbook_observed_stops).
 */
import type Database from 'better-sqlite3';

const DDL = `
  CREATE TABLE IF NOT EXISTS playbook_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT UNIQUE NOT NULL,                 -- crypto.randomUUID(): the key across computers
    trade_key TEXT UNIQUE,                    -- NULL in Phase 1 (Phase 2 links a computed trade)
    setup_id INTEGER REFERENCES rc_setups(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    timeframe TEXT CHECK(timeframe IN ('intraday','swing') OR timeframe IS NULL),
    session_date TEXT,                        -- YYYY-MM-DD, the ET trading day of the trade
    big_picture TEXT, intraday_fundamentals TEXT, ta_long TEXT, ta_short TEXT, tape TEXT,
    intuition TEXT, trade_management TEXT, trade_review TEXT, trade_idea TEXT,
    grade TEXT CHECK(grade IN ('A','B','C') OR grade IS NULL),   -- process grade, not P&L
    manual_symbol TEXT,
    manual_direction TEXT CHECK(manual_direction IN ('long','short') OR manual_direction IS NULL),
    manual_opened_on TEXT, manual_closed_on TEXT, manual_net_pnl REAL, manual_r REAL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_entries_setup ON playbook_entries(setup_id);
  CREATE INDEX IF NOT EXISTS idx_playbook_entries_session ON playbook_entries(session_date);

  CREATE TABLE IF NOT EXISTS playbook_image_data (
    sha256 TEXT PRIMARY KEY, data BLOB NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS playbook_images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never reused in this database, but another copy has its own ids (so the URL's ETag is sha256)
    uid TEXT UNIQUE NOT NULL,
    sha256 TEXT NOT NULL REFERENCES playbook_image_data(sha256),
    entry_uid TEXT REFERENCES playbook_entries(uid) ON DELETE CASCADE,
    setup_id INTEGER REFERENCES rc_setups(id) ON DELETE CASCADE,
    section TEXT NOT NULL CHECK(section IN ('big_picture','intraday_fundamentals','ta_long','ta_short','tape','intuition','trade_management','trade_review','trade_idea','setup')),
    caption TEXT,
    mime TEXT NOT NULL CHECK(mime IN ('image/png','image/jpeg','image/webp')),
    width INTEGER, height INTEGER, bytes INTEGER NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    CHECK ((entry_uid IS NULL) <> (setup_id IS NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_images_entry ON playbook_images(entry_uid, section, sort_order);
  CREATE INDEX IF NOT EXISTS idx_playbook_images_setup ON playbook_images(setup_id, sort_order);
  CREATE INDEX IF NOT EXISTS idx_playbook_images_sha ON playbook_images(sha256);

  CREATE TABLE IF NOT EXISTS playbook_entry_tags (
    entry_uid TEXT NOT NULL REFERENCES playbook_entries(uid) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES rc_tags(id),   -- no cascade: a tag in use can't be deleted
    tag_name TEXT NOT NULL, tag_kind TEXT NOT NULL,   -- natural key copy for hand-off comparison
    PRIMARY KEY (entry_uid, tag_id)
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_entry_tags_tag ON playbook_entry_tags(tag_id);

  -- Phase 2: trades are computed from the stored fills on read (trades.ts), never
  -- stored; what is stored is the review of one, keyed by its trade key.
  CREATE TABLE IF NOT EXISTS playbook_reviews (
    trade_key TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'inbox' CHECK(status IN ('inbox','reviewed','dismissed','promoted')),
    grade TEXT CHECK(grade IN ('A','B','C') OR grade IS NULL),            -- process grade, not P&L
    setup_id INTEGER REFERENCES rc_setups(id) ON DELETE SET NULL,
    planned_stop REAL, planned_target REAL,                               -- the traded instrument's price (an option's premium)
    planned_risk_usd REAL CHECK(planned_risk_usd IS NULL OR planned_risk_usd > 0),
    stop_source TEXT CHECK(stop_source IN ('sip','review','observed') OR stop_source IS NULL),
    note TEXT,
    session TEXT,                                                         -- the trade's session at the last write: lets an orphan be identified and re-attached
    reviewed_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_reviews_setup ON playbook_reviews(setup_id);
  CREATE INDEX IF NOT EXISTS idx_playbook_reviews_status ON playbook_reviews(status);

  CREATE TABLE IF NOT EXISTS playbook_trade_tags (
    trade_key TEXT NOT NULL REFERENCES playbook_reviews(trade_key) ON DELETE CASCADE ON UPDATE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES rc_tags(id),                       -- no cascade: a tag in use can't be deleted
    tag_name TEXT NOT NULL, tag_kind TEXT NOT NULL,                       -- natural key copy for hand-off comparison
    PRIMARY KEY (trade_key, tag_id)
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_trade_tags_tag ON playbook_trade_tags(tag_id);

  -- Manual overrides of the automatic leg grouping only: anchor_key = an episode key to join, or 'solo'.
  CREATE TABLE IF NOT EXISTS playbook_leg_links (
    episode_key TEXT PRIMARY KEY, anchor_key TEXT NOT NULL, updated_at TEXT NOT NULL
  );

  -- Phase 4: the nightly job's log (src/playbook/nightly.ts). One row per step of a run; a
  -- run's steps share run_uid. summary_json holds the step's result (run-types.ts), the
  -- open trades' marks (C8) and tomorrow's candidates (C16) included.
  CREATE TABLE IF NOT EXISTS playbook_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_uid TEXT NOT NULL,                                                -- crypto.randomUUID(): the key across computers
    job TEXT NOT NULL CHECK(job IN ('post-close','evening')),
    run_date TEXT NOT NULL,                                               -- the session the run is about (the candidates' data session)
    trigger TEXT NOT NULL CHECK(trigger IN ('cron','catch-up','pipeline','manual')),
    step TEXT NOT NULL CHECK(step IN ('sync','bars','inbox','stats','post-close','summary','candidates')),
    status TEXT NOT NULL CHECK(status IN ('running','ok','failed','skipped')),
    started_at TEXT NOT NULL,
    finished_at TEXT,
    summary_json TEXT,
    error TEXT,
    UNIQUE(run_uid, step)
  );
  CREATE INDEX IF NOT EXISTS idx_playbook_runs_job ON playbook_runs(job, run_date, step, status);

  -- Phase 4 (D15): the first stop seen on an open leg (a resting broker stop order, or a
  -- position plan's stop), recorded by the once-a-minute heat pass (observed-stops.ts). First seen only.
  CREATE TABLE IF NOT EXISTS playbook_observed_stops (
    leg_key TEXT PRIMARY KEY,                                             -- the episode key of the open leg ('E|account|symbol|side|fill')
    account_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    stop REAL NOT NULL,                                                   -- the traded instrument's price (an option's premium)
    source TEXT NOT NULL CHECK(source IN ('broker','plan')),
    quantity REAL,                                                        -- the position's quantity when seen
    seen_at TEXT NOT NULL
  );
`;

/** Create the Playbook tables and indexes. Idempotent. */
export function ensurePlaybookSchema(db: Database.Database): void {
  db.exec(DDL);
}
