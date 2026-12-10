/**
 * CFTC Commitments of Traders table for the JACK Futures panel's context
 * columns (src/jack/cot.ts). Kept out of src/db/schema.ts: cot.ts runs
 * ensureCotSchema on the connection before its first read or write, and every
 * statement is IF NOT EXISTS, so running it again is a no-op.
 *
 * One row per (Tuesday report date, CFTC market code, report). `long`,
 * `short` and `net` are the headline group — managed money in the
 * Disaggregated report, leveraged funds in Traders in Financial Futures — and
 * the raw group columns keep what the panel reads (asset managers too, for
 * TFF), so a percentile can be recomputed without another download.
 */
import type Database from 'better-sqlite3';

const DDL = `
  CREATE TABLE IF NOT EXISTS cot_weekly (
    report_date   TEXT NOT NULL,                 -- the day the positions are as of (YYYY-MM-DD; Tuesday, Monday in a holiday week)
    market_code   TEXT NOT NULL,                 -- CFTC contract market code, e.g. 088691 (gold)
    market        TEXT NOT NULL,                 -- market_and_exchange_names as published that week
    report        TEXT NOT NULL CHECK (report IN ('disagg', 'tff')),
    long          REAL NOT NULL,                 -- headline group: managed money (disagg) / leveraged funds (tff)
    short         REAL NOT NULL,
    open_interest REAL NOT NULL,                 -- open_interest_all, futures only
    net           REAL NOT NULL,                 -- long − short
    mm_long       REAL,                          -- disagg: m_money_positions_long_all
    mm_short      REAL,                          -- disagg: m_money_positions_short_all
    mm_spread     REAL,                          -- disagg: m_money_positions_spread
    lev_long      REAL,                          -- tff: lev_money_positions_long
    lev_short     REAL,                          -- tff: lev_money_positions_short
    lev_spread    REAL,                          -- tff: lev_money_positions_spread
    am_long       REAL,                          -- tff: asset_mgr_positions_long
    am_short      REAL,                          -- tff: asset_mgr_positions_short
    am_spread     REAL,                          -- tff: asset_mgr_positions_spread
    fetched_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (report_date, market_code, report)
  );
  CREATE INDEX IF NOT EXISTS idx_cot_weekly_market ON cot_weekly(market_code, report, report_date);
`;

const ready = new WeakSet<Database.Database>();

/** Create the COT table on this connection once (idempotent). */
export function ensureCotSchema(db: Database.Database): void {
  if (ready.has(db)) return;
  db.exec(DDL);
  ready.add(db);
}
