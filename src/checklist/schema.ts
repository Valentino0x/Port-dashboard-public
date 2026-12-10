/**
 * Morning checklist tables (Playbook Phase 3). Called from initSchema in
 * src/db/schema.ts right after the Playbook's, so getDb() always has them;
 * every statement is IF NOT EXISTS. Nothing is seeded here: the v1 templates
 * and the default theme baskets are written on the checklist's first use
 * (ensureChecklistSeeded, src/checklist/templates.ts), so a database that
 * never ran the checklist holds no checklist rows to compare in a hand-off.
 * Child rows carry their parents' natural keys (template_kind; session_kind +
 * session_date + item_key) for the single-table hand-off checks (amendment A2).
 * Times are UTC ISO; dates are ET.
 */
import type Database from 'better-sqlite3';

const DDL = `
  CREATE TABLE IF NOT EXISTS checklist_templates (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL UNIQUE CHECK(kind IN ('daily','weekly')),
    version INTEGER NOT NULL DEFAULT 1,      -- bumped by every saved template edit
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS checklist_items (
    id INTEGER PRIMARY KEY,
    template_id INTEGER NOT NULL REFERENCES checklist_templates(id),
    template_kind TEXT NOT NULL CHECK(template_kind IN ('daily','weekly')),
    item_key TEXT NOT NULL,                  -- stable: never renamed
    section TEXT NOT NULL CHECK(section IN ('A','B','C','D','E','F','G','H')),
    label TEXT NOT NULL,
    help TEXT,
    item_type TEXT NOT NULL CHECK(item_type IN ('auto','manual','hybrid')),
    source_key TEXT,                         -- a SOURCE_INFO key; NULL exactly for manual items
    input_kind TEXT NOT NULL CHECK(input_kind IN ('none','text','choice','number')),
    options_json TEXT,                       -- JSON string[] for 'choice', else NULL
    sort_order INTEGER NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    origin TEXT NOT NULL CHECK(origin IN ('seed','user')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(template_id, item_key),
    UNIQUE(template_kind, item_key),
    CHECK((item_type = 'manual') = (source_key IS NULL))
  );

  CREATE TABLE IF NOT EXISTS checklist_sessions (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('daily','weekly')),
    session_date TEXT NOT NULL,              -- daily: the ET trading day; weekly: the week's Monday
    template_id INTEGER NOT NULL REFERENCES checklist_templates(id),
    template_version INTEGER NOT NULL,
    user_bias TEXT CHECK(user_bias IN ('risk_on','neutral','risk_off')),
    user_conviction INTEGER CHECK(user_conviction BETWEEN 1 AND 5),
    game_plan TEXT,
    ai_bias TEXT CHECK(ai_bias IN ('risk_on','neutral','risk_off')),
    ai_conviction INTEGER CHECK(ai_conviction BETWEEN 1 AND 5),
    ai_rationale_json TEXT,                  -- JSON string[3]
    ai_model TEXT,
    ai_at TEXT,
    ai_cost_usd REAL,
    locked_at TEXT,
    unlocked_at TEXT,
    review_bias_correct TEXT CHECK(review_bias_correct IN ('yes','partly','no')),
    review_ai_correct TEXT CHECK(review_ai_correct IN ('yes','partly','no')),
    review_lesson TEXT,
    review_auto_json TEXT,                   -- Phase 4's nightly step writes it; NULL until then
    created_by TEXT NOT NULL CHECK(created_by IN ('cron','catch-up','manual')),
    refreshed_at TEXT,                       -- auto readings; never bumps updated_at
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,                -- the trader's edits, the AI suggestion, lock / unlock
    UNIQUE(kind, session_date)
  );

  CREATE TABLE IF NOT EXISTS checklist_responses (
    id INTEGER PRIMARY KEY,
    session_id INTEGER NOT NULL REFERENCES checklist_sessions(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES checklist_items(id),
    session_kind TEXT NOT NULL CHECK(session_kind IN ('daily','weekly')),
    session_date TEXT NOT NULL,
    item_key TEXT NOT NULL,
    auto_value_json TEXT,                    -- an AutoReading
    auto_at TEXT,
    user_value TEXT,
    note TEXT,
    checked_at TEXT,
    updated_at TEXT,                         -- the trader's edits only; NULL until the first one
    UNIQUE(session_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS idx_checklist_responses_key ON checklist_responses(session_kind, session_date, item_key);

  CREATE TABLE IF NOT EXISTS stocks_in_play (
    id INTEGER PRIMARY KEY,
    uid TEXT NOT NULL UNIQUE,                -- crypto.randomUUID(): the key across computers
    session_id INTEGER NOT NULL REFERENCES checklist_sessions(id) ON DELETE CASCADE,
    session_kind TEXT NOT NULL CHECK(session_kind IN ('daily','weekly')),
    session_date TEXT NOT NULL,
    ticker TEXT NOT NULL,                    -- upper case; a future as its root with slash ('/ES')
    status TEXT NOT NULL CHECK(status IN ('suggested','active','dismissed')),
    source TEXT NOT NULL CHECK(source IN ('user','daily_five','idea','earnings','flow','gap','watchlist','candidate','setup_screen')),
    source_detail_json TEXT,                 -- JSON [{source, reason}]
    direction TEXT CHECK(direction IN ('long','short','either')),
    catalyst TEXT,
    catalyst_kind TEXT CHECK(catalyst_kind IN ('earnings','news','upgrade','sector','volume','flow','technical','other')),
    last REAL,
    gap_pct REAL,
    rvol REAL,
    auto_note TEXT,
    auto_at TEXT,
    levels_auto_json TEXT,                   -- SipLevelsAuto
    levels_json TEXT,                        -- the trader's SipLevels; NULL = use the auto copy
    playbook_entry_uid TEXT,                 -- no foreign key: an entry deleted later reads as gone
    setup_id INTEGER REFERENCES rc_setups(id) ON DELETE SET NULL,
    resembles_text TEXT,
    entry_plan TEXT,
    stop REAL,
    stop_set_at TEXT,                        -- when the current stop became the plan (set by a write of stop, or by turning active with one); NULL while suggested or without a stop
    targets_json TEXT,                       -- JSON number[]
    size TEXT,
    invalidation TEXT,
    a_list INTEGER NOT NULL DEFAULT 0 CHECK(a_list IN (0,1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,                -- the trader's edits (accept / dismiss included); auto columns never bump it
    UNIQUE(session_id, ticker)
  );
  CREATE INDEX IF NOT EXISTS idx_sip_session ON stocks_in_play(session_kind, session_date, status);
`;

/** Create the checklist tables and indexes. Idempotent. */
export function ensureChecklistSchema(db: Database.Database): void {
  db.exec(DDL);
}
