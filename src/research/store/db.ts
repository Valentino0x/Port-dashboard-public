/**
 * The research bar store: a SQLite file of its own (RESEARCH_DB_PATH, default
 * data/research/bars.db) holding full-history daily bars and 15-minute bars
 * for the 10 EMA study. It is rebuildable from TradeStation, so it never
 * travels: the hand-off and the nightly backup carry only data/portfolio.db
 * and the files collectCarryFiles names (src/transfer/collect.ts), and this
 * file is neither. It never opens the main database.
 *
 * Tables (lazy DDL, once per connection, the src/calendar/schema.ts pattern):
 *  - rb_symbols    one row per symbol: kind, tier, what is stored, the fetch
 *                  state that makes a stopped job resumable, the daily and the
 *                  15-minute status apart, the study's status, the last daily
 *                  gap and coverage summaries. Status reads only this table.
 *  - rb_daily      one packed blob per symbol, its whole daily history.
 *  - rb_m15        one packed blob per symbol and month of sessions (ET date;
 *                  futures by Globex session, dated by the day it ends).
 *  - rb_meta       key/value JSON: the probe's results.
 *  - rb_fetch_log  every TradeStation request attempt, 429s included.
 *  - rb_heal_log   every 15-minute series dropped and refetched (a split, a
 *                  futures roll, a store too stale to top up).
 * The blob is the LAST column of rb_daily and rb_m15, so a query that reads
 * only the columns before it never walks the blob's overflow pages.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import '../../config/env'; // loads .env, so RESEARCH_DB_PATH set there applies

export const DEFAULT_RESEARCH_DB = './data/research/bars.db';

const DDL = `
  CREATE TABLE IF NOT EXISTS rb_symbols (
    symbol TEXT PRIMARY KEY,          -- the dashboard's symbol: 'NVDA', '/NQ', '$SPX.X'
    wire TEXT NOT NULL,               -- what TradeStation is asked for ('@NQ', '@JY')
    kind TEXT NOT NULL CHECK(kind IN ('stock','etf','future','index')),
    tier TEXT CHECK(tier IN ('t1','t2')),  -- NULL = daily only
    reasons TEXT,                     -- why it is in the set ('theme', 'traded', 'benchmark', 'dollar-volume', ...)
    note TEXT,                        -- e.g. why a futures root is daily only
    daily_first TEXT, daily_last TEXT,
    daily_count INTEGER NOT NULL DEFAULT 0,
    daily_bad INTEGER NOT NULL DEFAULT 0,    -- daily bars with a price <= 0 (TradeStation's own data)
    daily_status TEXT NOT NULL DEFAULT 'pending' CHECK(daily_status IN ('pending','ok','empty','refused','failed')),
    daily_error TEXT,
    daily_fetched_at TEXT,
    daily_gaps TEXT,                  -- JSON: gaps vs SPY's calendar, saved when the daily series is written
    m15_first INTEGER, m15_last INTEGER,     -- bar START, epoch ms
    m15_count INTEGER NOT NULL DEFAULT 0,
    m15_bad INTEGER NOT NULL DEFAULT 0,
    m15_floor INTEGER,                -- the depth asked for (epoch ms); NULL = as deep as TradeStation goes
    m15_done INTEGER NOT NULL DEFAULT 0,     -- 1 once the backwards paging reached the floor or ran out
    m15_status TEXT NOT NULL DEFAULT 'pending' CHECK(m15_status IN ('pending','ok','empty','refused','failed','daily-only')),
    m15_error TEXT,
    m15_fetched_at TEXT,
    m15_resets INTEGER NOT NULL DEFAULT 0,   -- times the 15-minute series was dropped and refetched (rb_heal_log)
    status TEXT NOT NULL DEFAULT 'pending'   -- the study's flag, from the daily data: bad-prices = leave it out
      CHECK(status IN ('pending','ok','bad-prices','empty','refused','failed')),
    error TEXT,                       -- what the status means (bad prices, or the daily failure)
    coverage TEXT,                    -- JSON summary of the last coverage check (coverage.ts)
    fetched_at TEXT,
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_rb_symbols_tier ON rb_symbols(tier, kind);

  CREATE TABLE IF NOT EXISTS rb_daily (
    symbol TEXT PRIMARY KEY,
    bar_count INTEGER NOT NULL,
    first TEXT, last TEXT,
    wire TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    blob BLOB NOT NULL                -- packBars(): times are session dates as YYYYMMDD ints. Keep it last.
  );

  CREATE TABLE IF NOT EXISTS rb_m15 (
    symbol TEXT NOT NULL,
    ym TEXT NOT NULL,                 -- 'YYYY-MM' of the bars' session dates
    bar_count INTEGER NOT NULL,
    first INTEGER, last INTEGER,      -- bar START, epoch ms
    bad INTEGER NOT NULL DEFAULT 0,   -- bars with a price <= 0
    fetched_at TEXT NOT NULL,
    blob BLOB NOT NULL,               -- packBars(): times are bar START, epoch ms. Keep it last.
    PRIMARY KEY (symbol, ym)
  );

  CREATE TABLE IF NOT EXISTS rb_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,              -- JSON
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS rb_fetch_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,                 -- ISO UTC, when the attempt started
    job TEXT NOT NULL,                -- 'fetch' | 'probe'
    symbol TEXT NOT NULL,             -- the wire asked for
    interval TEXT NOT NULL,           -- '1d' | '15m' | '60m' | '240m' | '1m'
    params TEXT NOT NULL,             -- JSON of the query parameters
    status TEXT NOT NULL,             -- 'ok' | 'empty' | 'refused' | '429' | 'failed'
    http INTEGER,
    ms INTEGER,
    bars INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_rb_fetch_log_status ON rb_fetch_log(status, id);

  CREATE TABLE IF NOT EXISTS rb_heal_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    symbol TEXT NOT NULL,
    interval TEXT NOT NULL,           -- '15m'
    reason TEXT NOT NULL,             -- 'reshift' (a split, a futures roll, a revised print) | 'stale' (too old to top up)
    detail TEXT,
    months_dropped INTEGER NOT NULL,
    bars_dropped INTEGER NOT NULL
  );
`;

let db: Database.Database | null = null;
let ensured: Database.Database | null = null;

/** Where the research store lives: RESEARCH_DB_PATH, else data/research/bars.db (relative to the working directory, like DB_PATH). */
export function researchDbPath(): string {
  return path.resolve(process.env.RESEARCH_DB_PATH || DEFAULT_RESEARCH_DB);
}

/** Create the tables on this handle once; returns the handle. */
export function ensureResearchTables(handle: Database.Database): Database.Database {
  if (ensured === handle) return handle;
  handle.exec(DDL);
  ensured = handle;
  return handle;
}

const under = (file: string, dir: string) => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * Why a path can't hold the research store, or null: the main database's
 * file, or anything under config/ (which travels in every hand-off and backup).
 */
export function researchPathProblem(file: string): string | null {
  const main = path.resolve(process.env.DB_PATH || './data/portfolio.db');
  if (file.toLowerCase() === main.toLowerCase()) return `it is the main database (${main}); the research store must be a file of its own`;
  const configDirs = [path.resolve('config'), path.resolve(__dirname, '../../../config')];
  for (const c of configDirs) {
    if (under(file.toLowerCase(), c.toLowerCase())) return `it is under ${c}, which travels in every hand-off and backup`;
  }
  return null;
}

/**
 * The research store's connection (opened on first use, WAL). Refuses the
 * main database's path and config/, so a mistyped RESEARCH_DB_PATH can't put
 * research tables in what travels.
 */
export function getResearchDb(): Database.Database {
  if (!db) {
    const file = researchDbPath();
    const problem = researchPathProblem(file);
    if (problem) throw new Error(`RESEARCH_DB_PATH can't be ${file}: ${problem}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    ensureResearchTables(db);
  }
  return db;
}

/** Bytes on disk: the file plus its -wal and -shm. 0 when it doesn't exist yet. */
export function researchDbBytes(): number {
  const file = researchDbPath();
  let n = 0;
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try { n += fs.statSync(f).size; } catch { /* not there */ }
  }
  return n;
}

/** Tests: close the connection (the next getResearchDb() opens RESEARCH_DB_PATH again). */
export function closeResearchDb(): void {
  if (db) db.close();
  db = null;
  ensured = null;
}

// ── rb_meta ──

export function getMeta<T>(key: string): T | null {
  const r = getResearchDb().prepare('SELECT value FROM rb_meta WHERE key = ?').get(key) as { value: string } | undefined;
  if (!r) return null;
  try { return JSON.parse(r.value) as T; } catch { return null; }
}

export function setMeta(key: string, value: unknown): void {
  getResearchDb().prepare(`
    INSERT INTO rb_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, JSON.stringify(value), new Date().toISOString());
}
