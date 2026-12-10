/**
 * Economic-calendar tables (src/calendar/econ.ts). Created lazily on first use
 * (ensureCalendarTables) rather than from src/db/schema.ts, which another
 * module owns. Every statement is IF NOT EXISTS, so running it again is free.
 */
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';

const DDL = `
  -- One row per event Nasdaq lists, on its ET date (the response's date is
  -- calibrated against weekday anchors first; its gmt field is fixed UTC-5).
  CREATE TABLE IF NOT EXISTS econ_events (
    id          INTEGER PRIMARY KEY,
    date        TEXT NOT NULL,              -- ET date of the release
    time_et     TEXT,                       -- 'HH:MM' 24h ET; NULL = all day / tentative
    country     TEXT NOT NULL,
    event       TEXT NOT NULL,
    actual      TEXT,                       -- as Nasdaq prints it ('0.3%', '165K'); NULL = blank
    consensus   TEXT,
    previous    TEXT,
    importance  INTEGER NOT NULL DEFAULT 1, -- 3 = major US release, 2 = notable US, 1 = the rest
    release     TEXT,                       -- major release key (CPI, NFP, FOMC, …) or NULL
    source_date TEXT NOT NULL,              -- the date= that was requested
    src_day     TEXT NOT NULL,              -- the day that response covered (source_date + shift)
    seq         INTEGER NOT NULL DEFAULT 0  -- order within the response
  );
  CREATE INDEX IF NOT EXISTS idx_econ_events_date ON econ_events(date, time_et);
  CREATE INDEX IF NOT EXISTS idx_econ_events_release ON econ_events(release, date);
  CREATE INDEX IF NOT EXISTS idx_econ_events_source ON econ_events(source_date);
  CREATE INDEX IF NOT EXISTS idx_econ_events_src_day ON econ_events(src_day);

  -- One row per requested date. shift_applied is the calibrated day offset
  -- (events_date = date + shift); NULL when the response had events but no
  -- anchor and no calibrated neighbour, which leaves the day to be refetched.
  CREATE TABLE IF NOT EXISTS econ_days (
    date          TEXT PRIMARY KEY,         -- the date= requested
    events_date   TEXT,                     -- the day the response covered
    fetched_at    TEXT NOT NULL,            -- ISO UTC
    shift_applied INTEGER,
    shift_source  TEXT,                     -- 'anchor' | 'anchor2' | 'neighbor' | 'prior' | 'empty' | NULL
    n_events      INTEGER NOT NULL DEFAULT 0,
    n_us          INTEGER NOT NULL DEFAULT 0
  );
`;

let ensured: Database.Database | null = null;

/** Create the tables on this DB handle once; returns the handle. */
export function ensureCalendarTables(db: Database.Database = getDb()): Database.Database {
  if (ensured === db) return db;
  db.exec(DDL);
  // Added 2026-11-20: "No record found" answers in a row for a request. A
  // weekday request that came back empty is retried (it once did, then
  // returned 61 rows) until it has been empty three times.
  const cols = db.prepare('PRAGMA table_info(econ_days)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'empty_tries')) {
    db.exec('ALTER TABLE econ_days ADD COLUMN empty_tries INTEGER NOT NULL DEFAULT 0');
  }
  ensured = db;
  return db;
}

/** getDb() with the calendar tables in place. */
export function calendarDb(): Database.Database {
  return ensureCalendarTables(getDb());
}
