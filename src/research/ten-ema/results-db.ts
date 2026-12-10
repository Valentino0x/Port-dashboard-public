/**
 * The 10 EMA study's results: a SQLite file of its own (STUDY_DB_PATH, default
 * data/research/study.db), never the research bar store (bars.db, read-only
 * here: the download keeps writing to it) and never the main database. Like
 * the bar store it is rebuildable, so it travels in no hand-off or backup.
 *
 * Tables (lazy DDL, once per connection):
 *  - rt_runs          one row per run: mode, the hashes, the git commit, the
 *                     params, a snapshot of what the store held, the pass it
 *                     reached and its counts. A stopped run resumes.
 *  - rt_run_symbols   per run, pass and symbol: done (the checkpoint) with
 *                     what the symbol held and how long it took.
 *  - rt_trades        stocks and ETFs: the family trades (the primary
 *                     detector's ordinal-1, eligible fills) with every flag,
 *                     so any filter combination can be sliced afterwards.
 *  - rt_futures_trades the futures roots, the same columns (results in R =
 *                     ATR units and points: the series are back-adjusted).
 *  - rt_lite          every other trade, compact (the columns the slices
 *                     read): the primary detector's non-family fills, the
 *                     2nd-touch adds, C1 (ordinal 1), and the exploratory
 *                     variants (kept when they pass the primary gate). Full
 *                     rows for all of them would make a full run's file
 *                     several times larger.
 *  - rt_c2            per family trade and match tier, the c2Draws matched random entries
 *                     kept so far (the lowest priorities that filled).
 *  - rt_records       the published per-cell records Phase 2 will read
 *                     (publish mode; a stub for now).
 * Each symbol's rows and its checkpoint are written in one transaction, so a
 * crash loses at most the symbol in progress.
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import '../../config/env';

export const DEFAULT_STUDY_DB = './data/research/study.db';

export const studyDbPath = (): string => path.resolve(process.env.STUDY_DB_PATH || DEFAULT_STUDY_DB);

/**
 * The compact columns of rt_lite: every trade that isn't a family trade
 * (the primary detector's fills that aren't ordinal 1 and eligible, the
 * 2nd-touch adds, C1, the exploratory variants), with the flags the slices
 * and C1's filter-matched comparisons read.
 */
export const LITE_COLUMNS: readonly (readonly [string, string])[] = [
  ['run_id', 'INTEGER NOT NULL'],
  ['set_name', 'TEXT NOT NULL'],
  ['variant', 'TEXT NOT NULL'],
  ['pool', 'TEXT NOT NULL'],
  ['symbol', 'TEXT NOT NULL'],
  ['tf', 'TEXT NOT NULL'],
  ['side', 'TEXT NOT NULL'],
  ['sample', 'TEXT NOT NULL'],
  ['year', 'INTEGER NOT NULL'],
  ['month', 'TEXT NOT NULL'],
  ['entry_date', 'TEXT NOT NULL'],
  ['exit_date', 'TEXT'],
  ['r_net', 'REAL'],
  ['r_gross', 'REAL'],
  ['mfe_r', 'REAL'],
  ['mae_r', 'REAL'],
  ['bars', 'INTEGER'],
  ['streak', 'INTEGER'],
  ['ordinal', 'INTEGER'],
  ['tsf', 'INTEGER'],
  ['htf3', 'INTEGER'],
  ['htf1', 'INTEGER'],
  ['quiet', 'INTEGER'],
  ['rs_leader', 'INTEGER'],
  ['theme_leader', 'INTEGER'],
  ['spy200', 'INTEGER'],
  ['elig', 'INTEGER'],
  ['elig20', 'INTEGER'],
  ['elig_noguard', 'INTEGER'],
  ['exit_reason', 'TEXT'],
];

/** The trade columns, in order (both trade tables). */
export const TRADE_COLUMNS: readonly (readonly [string, string])[] = [
  ['run_id', 'INTEGER NOT NULL'],
  ['set_name', 'TEXT NOT NULL'], // primary | variant | C1 | add
  ['variant', 'TEXT NOT NULL'], // 'primary', or the exploratory variant's name
  ['pool', 'TEXT NOT NULL'], // stock | etf | future
  ['symbol', 'TEXT NOT NULL'],
  ['tf', 'TEXT NOT NULL'],
  ['side', 'TEXT NOT NULL'],
  ['sample', 'TEXT NOT NULL'], // discovery | confirm | holdout (by the touch bar's first session)
  ['year', 'INTEGER NOT NULL'],
  ['month', 'TEXT NOT NULL'], // YYYY-MM of entry_date
  ['decision', 'TEXT'], // the decision session (eligibility, RS, baskets, regime)
  ['entry_date', 'TEXT NOT NULL'],
  ['entry_time', 'TEXT NOT NULL'], // the bar's time: date, period id, or ISO instant (intraday)
  ['exit_date', 'TEXT'],
  ['exit_time', 'TEXT'],
  ['t', 'INTEGER'],
  ['exit_bar', 'INTEGER'],
  ['limit_px', 'REAL'],
  ['entry_px', 'REAL'],
  ['exit_px', 'REAL'],
  ['stop_px', 'REAL'],
  ['risk', 'REAL'], // 1R a unit, price units
  ['r_net', 'REAL'],
  ['r_gross', 'REAL'],
  ['cost_r', 'REAL'],
  ['mfe_r', 'REAL'],
  ['mae_r', 'REAL'],
  ['bars', 'INTEGER'],
  ['exit_reason', 'TEXT'],
  ['gap', 'INTEGER'],
  ['streak', 'INTEGER'],
  ['ordinal', 'INTEGER'],
  ['tsf', 'INTEGER'], // touchesSinceFlip
  ['htf3', 'INTEGER'], // 1 pass, 0 fail, NULL untestable
  ['htf1', 'INTEGER'],
  ['quiet', 'INTEGER'],
  ['pullback_bars', 'INTEGER'],
  ['rs_pct', 'REAL'],
  ['rs_leader', 'INTEGER'],
  ['theme_leader', 'INTEGER'],
  ['baskets', 'TEXT'], // the working baskets the symbol is in, ' · '-joined
  ['spy200', 'INTEGER'], // SPY over its 200-day at the decision session: 1 / 0 / NULL
  ['atr_decile', 'INTEGER'],
  ['dv20', 'REAL'],
  ['close_px', 'REAL'], // adjusted close at the decision session
  ['elig', 'INTEGER'], // the v4 gate for the timeframe
  ['elig20', 'INTEGER'], // the $20M sensitivity (intraday; equal to elig on D+)
  ['elig_noguard', 'INTEGER'], // liquid by the timeframe's gate, the quantization guard ignored (a slice)
  ['slope_atr', 'REAL'],
  ['finer_used', 'INTEGER'],
  ['shares', 'INTEGER'],
  ['pnl_usd', 'REAL'],
  ['points', 'REAL'], // gross move in price units, signed in the trade's favour
  ['c2_cell', 'TEXT'], // family trades: the C2 session cell (pool|tf|side|session[|hour]); the tiers read atr_decile
  ['c2_dist', 'REAL'], // family trades: the limit's distance below C(t-1) in ATR14(t-1)
  ['c2_key', 'TEXT'], // family trades: symbol|tf|side|entry time (the priority's primary key)
];

const tradeTable = (name: string) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ${TRADE_COLUMNS.map(([c, t]) => `${c} ${t}`).join(',\n    ')}
  );
  CREATE INDEX IF NOT EXISTS idx_${name}_cell ON ${name}(run_id, pool, tf, side, set_name, variant);
  CREATE INDEX IF NOT EXISTS idx_${name}_sym ON ${name}(run_id, symbol);
`;

const DDL = `
  CREATE TABLE IF NOT EXISTS rt_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    mode TEXT NOT NULL CHECK(mode IN ('dev','confirm','holdout','synthetic','dryrun')),
    status TEXT NOT NULL CHECK(status IN ('running','done','stopped','failed')),
    pass TEXT NOT NULL DEFAULT 'context',     -- context | trades | c2 | done
    started_at TEXT NOT NULL,
    finished_at TEXT,
    git_commit TEXT,
    spec_version INTEGER NOT NULL,
    spec_hash TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    harness_hash TEXT,
    params TEXT NOT NULL,                     -- JSON: timeframes, symbols filter, limit, last date
    params_key TEXT NOT NULL,                 -- what a resume must match
    store TEXT,                               -- JSON: what the bar store held when the run started
    counts TEXT,                              -- JSON
    error TEXT,
    symbols TEXT,                             -- JSON: the run's symbols, pinned at its start (a resume reads the same list)
    as_of TEXT                                -- no bar after this session is read, whatever the store gains meanwhile
  );
  CREATE TABLE IF NOT EXISTS rt_run_symbols (
    run_id INTEGER NOT NULL,
    pass TEXT NOT NULL,
    symbol TEXT NOT NULL,
    kind TEXT NOT NULL,
    done_at TEXT NOT NULL,
    ms INTEGER NOT NULL,
    info TEXT,                                -- JSON: bars per timeframe, m15 span, trades, skips
    PRIMARY KEY (run_id, pass, symbol)
  );
  ${tradeTable('rt_trades')}
  ${tradeTable('rt_futures_trades')}
  CREATE TABLE IF NOT EXISTS rt_lite (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ${LITE_COLUMNS.map(([c, t]) => `${c} ${t}`).join(',\n    ')}
  );
  CREATE INDEX IF NOT EXISTS idx_rt_lite_cell ON rt_lite(run_id, pool, tf, side, set_name, variant);
  CREATE TABLE IF NOT EXISTS rt_c2 (
    run_id INTEGER NOT NULL,
    tbl TEXT NOT NULL,                        -- 'trades' | 'futures'
    trade_id INTEGER NOT NULL,
    tier INTEGER NOT NULL,                    -- 1 same ATR decile, 2 an adjacent decile, 3 any decile (same session, side, trend)
    slot INTEGER NOT NULL,                    -- 0 = the lowest priority in its tier
    priority REAL NOT NULL,
    symbol TEXT NOT NULL,
    entry_time TEXT NOT NULL,
    limit_px REAL NOT NULL,
    r_net REAL NOT NULL,
    r_gross REAL NOT NULL,
    mfe_r REAL NOT NULL,
    mae_r REAL NOT NULL,
    bars INTEGER NOT NULL,
    exit_reason TEXT NOT NULL,
    ema_dist REAL,                            -- the control's limit vs its own E(t-1), in ATR, + = on the far side of its EMA from the trade (extended)
    exit_date TEXT,                           -- the session the control exited on (walk-forward: known once both exited)
    PRIMARY KEY (run_id, tbl, trade_id, tier, slot)
  );
  CREATE TABLE IF NOT EXISTS rt_records (
    pool TEXT NOT NULL, tf TEXT NOT NULL, side TEXT NOT NULL, set_name TEXT NOT NULL, sample TEXT NOT NULL,
    run_id INTEGER NOT NULL,
    spec_hash TEXT NOT NULL,
    verdict TEXT NOT NULL,
    record TEXT NOT NULL,                     -- JSON: the cell's stats
    published_at TEXT NOT NULL,
    PRIMARY KEY (pool, tf, side, set_name, sample)
  );
`;

let db: Database.Database | null = null;
let dbFile: string | null = null;

/** Why a path can't hold the study's results, or null: the main database or the research bar store. */
export function studyPathProblem(file: string): string | null {
  const main = path.resolve(process.env.DB_PATH || './data/portfolio.db');
  const bars = path.resolve(process.env.RESEARCH_DB_PATH || './data/research/bars.db');
  if (file.toLowerCase() === main.toLowerCase()) return `it is the main database (${main})`;
  if (file.toLowerCase() === bars.toLowerCase()) return `it is the research bar store (${bars}), which this study only reads`;
  return null;
}

/** A handle of its own on a study file (WAL, the tables created); the caller closes it. */
export function openStudyDb(file: string): Database.Database {
  const f = path.resolve(file);
  const problem = studyPathProblem(f);
  if (problem) throw new Error(`STUDY_DB_PATH can't be ${f}: ${problem}`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const h = new Database(f);
  h.pragma('journal_mode = WAL');
  h.pragma('synchronous = NORMAL');
  h.exec(DDL);
  // Columns added after a file was first created (a study.db from an earlier build).
  for (const [table, col, type] of [['rt_c2', 'exit_date', 'TEXT']] as const) {
    const has = (h.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);
    if (!has) h.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  return h;
}

/** The process's study handle (STUDY_DB_PATH unless another file is named). */
export function getStudyDb(file: string = studyDbPath()): Database.Database {
  const f = path.resolve(file);
  if (db && dbFile === f) return db;
  if (db) db.close();
  db = openStudyDb(f);
  dbFile = f;
  return db;
}

export function closeStudyDb(): void {
  if (db) db.close();
  db = null;
  dbFile = null;
}

export type TradeTable = 'rt_trades' | 'rt_futures_trades' | 'rt_lite';
export const tableOfPool = (pool: string): TradeTable => (pool === 'future' ? 'rt_futures_trades' : 'rt_trades');
export const tblOfPool = (pool: string): 'trades' | 'futures' => (pool === 'future' ? 'futures' : 'trades');

export type TradeRow = Record<string, string | number | null>;

const inserts = new WeakMap<Database.Database, Map<TradeTable, Database.Statement>>();

/** Insert trade rows; returns their ids in order. Call inside a transaction. */
export function insertTrades(handle: Database.Database, table: TradeTable, rows: TradeRow[]): number[] {
  let m = inserts.get(handle);
  if (!m) inserts.set(handle, (m = new Map()));
  let st = m.get(table);
  if (!st) {
    const cols = (table === 'rt_lite' ? LITE_COLUMNS : TRADE_COLUMNS).map(([c]) => c);
    st = handle.prepare(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`);
    m.set(table, st);
  }
  const ids: number[] = [];
  for (const r of rows) {
    const full: TradeRow = {};
    for (const [c] of table === 'rt_lite' ? LITE_COLUMNS : TRADE_COLUMNS) full[c] = r[c] ?? null;
    ids.push(Number(st.run(full).lastInsertRowid));
  }
  return ids;
}

export interface RunRow {
  id: number;
  mode: string;
  status: string;
  pass: string;
  started_at: string;
  finished_at: string | null;
  git_commit: string | null;
  spec_version: number;
  spec_hash: string;
  code_hash: string;
  harness_hash: string | null;
  params: string;
  params_key: string;
  store: string | null;
  counts: string | null;
  error: string | null;
  symbols: string | null;
  as_of: string | null;
}

export const getRun = (handle: Database.Database, id: number): RunRow | null =>
  (handle.prepare('SELECT * FROM rt_runs WHERE id = ?').get(id) as RunRow | undefined) ?? null;

/** The latest finished run of these modes (failed, stopped and running runs are never picked). */
export const latestRun = (handle: Database.Database, modes: string[]): RunRow | null =>
  (handle.prepare(`SELECT * FROM rt_runs WHERE status = 'done' AND mode IN (${modes.map(() => '?').join(',')}) ORDER BY id DESC LIMIT 1`).get(...modes) as RunRow | undefined) ?? null;

export function doneSymbols(handle: Database.Database, runId: number, pass: string): Set<string> {
  return new Set((handle.prepare('SELECT symbol FROM rt_run_symbols WHERE run_id = ? AND pass = ?').all(runId, pass) as { symbol: string }[]).map((r) => r.symbol));
}

export function markSymbolDone(handle: Database.Database, runId: number, pass: string, symbol: string, kind: string, ms: number, info: unknown): void {
  handle.prepare(`INSERT INTO rt_run_symbols (run_id, pass, symbol, kind, done_at, ms, info) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id, pass, symbol) DO UPDATE SET done_at = excluded.done_at, ms = excluded.ms, info = excluded.info`)
    .run(runId, pass, symbol, kind, new Date().toISOString(), Math.round(ms), JSON.stringify(info ?? null));
}
