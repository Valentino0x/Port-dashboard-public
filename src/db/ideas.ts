/**
 * Query layer for the Idea Engine tables (idea_universe, idea_bars,
 * idea_scans, idea_hits). Tables are created centrally in schema.ts.
 */
import { getDb } from './schema';
import { DailyBar, SetupHit, TradeLevels } from '../ideas/types';
import type { VerifyMarker } from '../ideas/series-heal';
import { validBracket } from '../shadow/simulator';

// ── Universe ──

export interface UniverseRow {
  id: number;
  ticker: string;
  note: string | null;
  active: number;
  added_at: string;
}

export function listUniverse(): UniverseRow[] {
  return getDb().prepare('SELECT * FROM idea_universe ORDER BY ticker').all() as UniverseRow[];
}

export function activeUniverseTickers(): string[] {
  const rows = getDb()
    .prepare('SELECT ticker FROM idea_universe WHERE active = 1 ORDER BY ticker')
    .all() as { ticker: string }[];
  return rows.map((r) => r.ticker);
}

/**
 * Add tickers to the universe. A ticker already present — including one
 * paused with active = 0 — is reported as existing and left untouched.
 */
export function addTickers(tickers: string[], note: string | null = null): { added: string[]; existing: string[] } {
  const db = getDb();
  const insert = db.prepare('INSERT OR IGNORE INTO idea_universe (ticker, note) VALUES (?, ?)');
  const added: string[] = [];
  const existing: string[] = [];
  db.transaction((list: string[]) => {
    for (const t of list) {
      if (insert.run(t, note).changes > 0) added.push(t);
      else existing.push(t);
    }
  })(tickers);
  return { added, existing };
}

export function removeTicker(ticker: string): boolean {
  return getDb().prepare('DELETE FROM idea_universe WHERE ticker = ?').run(ticker).changes > 0;
}

export function setTickerActive(ticker: string, active: boolean): boolean {
  return (
    getDb().prepare('UPDATE idea_universe SET active = ? WHERE ticker = ?').run(active ? 1 : 0, ticker)
      .changes > 0
  );
}

/** Wholesale replace (Excel "replace" import). Returns the new universe size. */
export function replaceUniverse(tickers: string[]): { count: number } {
  const db = getDb();
  db.transaction((list: string[]) => {
    db.prepare('DELETE FROM idea_universe').run();
    const insert = db.prepare('INSERT OR IGNORE INTO idea_universe (ticker) VALUES (?)');
    for (const t of list) insert.run(t);
  })(tickers);
  return { count: activeUniverseTickers().length };
}

// ── Bars ──

export function upsertBars(symbol: string, bars: DailyBar[]): void {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO idea_bars (symbol, date, open, high, low, close, volume)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, date) DO UPDATE SET
      open = excluded.open, high = excluded.high, low = excluded.low,
      close = excluded.close, volume = excluded.volume
  `);
  db.transaction((list: DailyBar[]) => {
    for (const b of list) insert.run(symbol, b.date, b.open, b.high, b.low, b.close, b.volume);
  })(bars);
}

/** Ascending by date; latest bar last. */
export function getBars(symbol: string, limit = 400): DailyBar[] {
  const rows = getDb()
    .prepare(
      `SELECT date, open, high, low, close, volume FROM idea_bars
       WHERE symbol = ? ORDER BY date DESC LIMIT ?`,
    )
    .all(symbol, limit) as DailyBar[];
  return rows.reverse();
}

/** Bars strictly after `fromDate` through `toDate` inclusive, ascending. */
export function getBarsBetween(symbol: string, fromDate: string, toDate: string): DailyBar[] {
  return getDb()
    .prepare(
      `SELECT date, open, high, low, close, volume FROM idea_bars
       WHERE symbol = ? AND date > ? AND date <= ? ORDER BY date`,
    )
    .all(symbol, fromDate, toDate) as DailyBar[];
}

export function latestBarDate(symbol: string): string | null {
  const row = getDb().prepare('SELECT MAX(date) AS d FROM idea_bars WHERE symbol = ?').get(symbol) as
    | { d: string | null }
    | undefined;
  return row?.d ?? null;
}

/** Every stored bar of a symbol, ascending. */
export function allBars(symbol: string): DailyBar[] {
  return getBarsBetween(symbol, '', '9999-12-31');
}

export function oldestBarDate(symbol: string): string | null {
  const row = getDb().prepare('SELECT MIN(date) AS d FROM idea_bars WHERE symbol = ?').get(symbol) as { d: string | null } | undefined;
  return row?.d ?? null;
}

/** Stored symbols other than the futures roots (src/jack/futures.ts heals those itself). */
export function storedStockSymbols(): string[] {
  return (getDb().prepare("SELECT DISTINCT symbol FROM idea_bars WHERE symbol NOT LIKE '/%' ORDER BY symbol").all() as { symbol: string }[])
    .map((r) => r.symbol);
}

// ── Bar heals (src/ideas/bars.ts) ──

/** One rewrite of a symbol's stored series: what differed from TradeStation, and when it was fixed. */
export interface BarHealRow {
  id: number;
  symbol: string;
  /** UTC ISO time of the rewrite. */
  healed_at: string;
  /** 'incremental' (a nightly refresh's tail check), 'rolling' / 'first-pass' (the nightly verify), 'verify' (the route). */
  source: string;
  /**
   * From the NEWEST differing bar (a split is never hidden behind an older
   * revised print): 'split' (stored ÷ TradeStation near a split ratio),
   * 'revision', or 'gaps' (only missing / extra dates).
   */
  kind: string;
  /** stored ÷ TradeStation at the newest differing bar when it looks like a split, else null. */
  ratio: number | null;
  label: string;
  /** stored ÷ TradeStation at the oldest differing bar (its split ratio, or null for a revision). */
  first_ratio: number | null;
  first_diff: string | null;
  last_diff: string | null;
  /**
   * The first stored session computed on bad bars: for a plain missed split
   * (every differing bar off by the same split ratio, through last_diff) the
   * session after last_diff, where the frames diverged; otherwise the oldest
   * differing or missing / extra date.
   */
  frames_from: string | null;
  /** At the newest differing bar. */
  stored_close: number | null;
  fetched_close: number | null;
  changed: number;
  missing: number;
  extra: number;
  bars_before: number;
  bars_after: number;
}

export type NewBarHeal = Omit<BarHealRow, 'id' | 'healed_at'> & { healed_at?: string };

const insertHealSql = `
  INSERT INTO idea_bar_heals (symbol, healed_at, source, kind, ratio, label, first_ratio, first_diff, last_diff, frames_from,
    stored_close, fetched_close, changed, missing, extra, bars_before, bars_after)
  VALUES (@symbol, @healed_at, @source, @kind, @ratio, @label, @first_ratio, @first_diff, @last_diff, @frames_from,
    @stored_close, @fetched_close, @changed, @missing, @extra, @bars_before, @bars_after)
`;

export function recordBarHeal(h: NewBarHeal): void {
  getDb().prepare(insertHealSql).run({ ...h, healed_at: h.healed_at ?? new Date().toISOString() });
}

/**
 * Replace a symbol's whole stored series and log the heal, in one transaction
 * (the split heal in src/ideas/bars.ts: the stored bars from before a split
 * are in the old price frame, so they are swapped for TradeStation's adjusted
 * ones, never patched). Returns the heal row's id.
 */
export function replaceBars(symbol: string, bars: DailyBar[], heal?: NewBarHeal): number | null {
  const db = getDb();
  const del = db.prepare('DELETE FROM idea_bars WHERE symbol = ?');
  const insert = db.prepare(`
    INSERT INTO idea_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const log = heal ? db.prepare(insertHealSql) : null;
  return db.transaction((list: DailyBar[]): number | null => {
    del.run(symbol);
    for (const b of list) insert.run(symbol, b.date, b.open, b.high, b.low, b.close, b.volume);
    return log ? Number(log.run({ ...heal!, healed_at: heal!.healed_at ?? new Date().toISOString() }).lastInsertRowid) : null;
  })(bars);
}

export function listBarHeals(symbol?: string): BarHealRow[] {
  const db = getDb();
  return (symbol
    ? db.prepare('SELECT * FROM idea_bar_heals WHERE symbol = ? ORDER BY healed_at, id').all(symbol)
    : db.prepare('SELECT * FROM idea_bar_heals ORDER BY healed_at, id').all()) as BarHealRow[];
}

/**
 * The persisted rewrite counter: the newest heal's id and time (0 / '' when
 * none). Caches over idea_bars key on it, so a heal made in another process
 * (`npm run scan:ideas`) or before a restart is still seen.
 */
export function barHealMark(): { id: number; at: string } {
  const r = getDb().prepare(`SELECT COALESCE(MAX(id), 0) AS id, COALESCE(MAX(healed_at), '') AS at FROM idea_bar_heals`).get() as { id: number; at: string };
  return { id: Number(r.id), at: String(r.at) };
}

// ── idea_meta: the Idea Engine's own markers (not settings; outside hand-off containment) ──

export function getIdeaMeta(key: string): string | null {
  const row = getDb().prepare('SELECT value FROM idea_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setIdeaMeta(key: string, value: string): void {
  getDb().prepare(`
    INSERT INTO idea_meta (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value);
}

const VERIFY_MARKER_KEY = 'bars_verify';

/** The rolling verify's marker (src/ideas/series-heal.ts rollingVerifyPlan). */
export function getBarVerifyMarker(): VerifyMarker | null {
  const raw = getIdeaMeta(VERIFY_MARKER_KEY);
  if (!raw) return null;
  try {
    const m = JSON.parse(raw) as VerifyMarker;
    return m && m.v === 1 && typeof m.session === 'string' && Number.isInteger(m.bucket) ? m : null;
  } catch {
    return null;
  }
}

export function setBarVerifyMarker(m: VerifyMarker): void {
  setIdeaMeta(VERIFY_MARKER_KEY, JSON.stringify(m));
}

// ── Scans ──

export interface ScanRow {
  id: number;
  scan_date: string;
  trigger_source: string;
  started_at: string;
  finished_at: string | null;
  status: string; // running | done | error
  universe_count: number;
  hit_count: number;
  cost_usd: number;
  error: string | null;
}

export function createScan(scanDate: string, trigger: string): number {
  return Number(
    getDb()
      .prepare('INSERT INTO idea_scans (scan_date, trigger_source) VALUES (?, ?)')
      .run(scanDate, trigger).lastInsertRowid,
  );
}

export function finishScan(
  id: number,
  patch: { status: 'done' | 'error'; universeCount?: number; hitCount?: number; error?: string | null },
): void {
  getDb()
    .prepare(
      `UPDATE idea_scans SET status = ?,
         universe_count = COALESCE(?, universe_count),
         hit_count = COALESCE(?, hit_count),
         error = ?, finished_at = datetime('now')
       WHERE id = ?`,
    )
    .run(patch.status, patch.universeCount ?? null, patch.hitCount ?? null, patch.error ?? null, id);
}

/** Accumulate estimated LLM spend (nightly memos, on-demand memos, workups)
 *  against the scan night the hit belongs to. */
export function addScanCost(scanId: number, usd: number | undefined): void {
  if (!usd) return;
  getDb().prepare('UPDATE idea_scans SET cost_usd = cost_usd + ? WHERE id = ?').run(usd, scanId);
}

export function listScans(limit = 20): ScanRow[] {
  return getDb().prepare('SELECT * FROM idea_scans ORDER BY id DESC LIMIT ?').all(limit) as ScanRow[];
}

export function latestFinishedScan(): ScanRow | null {
  return (getDb()
    .prepare("SELECT * FROM idea_scans WHERE status = 'done' ORDER BY id DESC LIMIT 1")
    .get() ?? null) as ScanRow | null;
}

/** Most recent completed scan date — used by the startup catch-up check. */
export function lastCompletedScanDate(): string | null {
  const row = getDb()
    .prepare("SELECT MAX(scan_date) AS d FROM idea_scans WHERE status = 'done'")
    .get() as { d: string | null } | undefined;
  return row?.d ?? null;
}

// ── Hits ──

export interface HitRow {
  id: number;
  scan_id: number;
  scan_date: string;
  ticker: string;
  setup_key: string;
  setup_name: string;
  score: number;
  stats_json: string; // { stats, levels, levelsConfirm? }
  memo_md: string | null;
  thread_md: string | null;
  memo_model: string | null;
  workup_md: string | null;
  workup_json: string | null;
  workup_at: string | null;
  published: number;
  taken: number;
  taken_at: string | null;
  created_at: string;
}

const NO_LEVELS: TradeLevels = { entry: null, stop: null, target: null, riskReward: null };

/**
 * A stored hit's stats and plans, for display, memos and the sizer. Hits
 * stored before 2026-10-20 can carry a weekly/monthly limit plan whose stop
 * the close had already breached (the scanner now emits no plan there, and
 * the shadow engine never armed one); shown, or sent to the sizer, it would
 * be a stop above the market, so it reads as no plan. Watch hits (entry
 * only) pass through.
 */
export function parseHitPlans(statsJson: string): {
  stats: SetupHit['stats'];
  levels: TradeLevels | null;
  levelsConfirm: TradeLevels | null;
} {
  const parsed = JSON.parse(statsJson) as { stats?: SetupHit['stats']; levels?: TradeLevels; levelsConfirm?: TradeLevels | null };
  const stats = parsed.stats ?? {};
  let levels = parsed.levels ?? null;
  const d = stats['direction'];
  const dir = d === 'long' || d === 'short' ? d : stats['side'] === 'above' ? 'long' : 'short';
  const close = typeof stats['close'] === 'number' ? stats['close'] : null;
  if (levels && levels.entry !== null && levels.stop !== null && levels.target !== null && !validBracket(levels, dir, close)) {
    levels = NO_LEVELS;
  }
  return { stats, levels, levelsConfirm: parsed.levelsConfirm ?? null };
}

/**
 * Insert or refresh a hit. Re-scans the same night update score/stats but keep
 * any memo already generated (memos cost API tokens). Returns the hit id.
 */
export function upsertHit(scanId: number, scanDate: string, hit: SetupHit): number {
  const db = getDb();
  db.prepare(
    `INSERT INTO idea_hits (scan_id, scan_date, ticker, setup_key, setup_name, score, stats_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(scan_date, ticker, setup_key) DO UPDATE SET
       scan_id = excluded.scan_id, setup_name = excluded.setup_name,
       score = excluded.score, stats_json = excluded.stats_json`,
  ).run(
    scanId,
    scanDate,
    hit.ticker,
    hit.setupKey,
    hit.setupName,
    hit.score,
    JSON.stringify({ stats: hit.stats, levels: hit.levels, levelsConfirm: hit.levelsConfirm ?? null }),
  );
  const row = db
    .prepare('SELECT id FROM idea_hits WHERE scan_date = ? AND ticker = ? AND setup_key = ?')
    .get(scanDate, hit.ticker, hit.setupKey) as { id: number };
  return row.id;
}

export function saveMemo(hitId: number, memoMd: string, threadMd: string, model: string): void {
  getDb()
    .prepare('UPDATE idea_hits SET memo_md = ?, thread_md = ?, memo_model = ? WHERE id = ?')
    .run(memoMd, threadMd, model, hitId);
}

export function saveWorkup(hitId: number, workupMd: string, workupJson: string): void {
  getDb()
    .prepare("UPDATE idea_hits SET workup_md = ?, workup_json = ?, workup_at = datetime('now') WHERE id = ?")
    .run(workupMd, workupJson, hitId);
}

export function setPublished(hitId: number, published: boolean): boolean {
  return getDb().prepare('UPDATE idea_hits SET published = ? WHERE id = ?').run(published ? 1 : 0, hitId)
    .changes > 0;
}

export function getHit(id: number): HitRow | null {
  return (getDb().prepare('SELECT * FROM idea_hits WHERE id = ?').get(id) ?? null) as HitRow | null;
}

/** Hits belonging to one scan run, best first. */
export function hitsForScan(scanId: number): HitRow[] {
  return getDb()
    .prepare('SELECT * FROM idea_hits WHERE scan_id = ? ORDER BY score DESC, ticker')
    .all(scanId) as HitRow[];
}

/** All hits for a scan night, best first — robust to same-night re-scans
 *  reassigning scan_id (including to a later errored run). */
export function hitsForDate(scanDate: string): HitRow[] {
  return getDb()
    .prepare('SELECT * FROM idea_hits WHERE scan_date = ? ORDER BY score DESC, ticker')
    .all(scanDate) as HitRow[];
}

/** Recent hits across nights (idea history browser). */
export function recentHits(limit = 200): HitRow[] {
  return getDb()
    .prepare('SELECT * FROM idea_hits ORDER BY scan_date DESC, score DESC LIMIT ?')
    .all(limit) as HitRow[];
}

// ── "Took this" ──

export interface TakenHit { id: number; ticker: string; setup_key: string; setup_name: string; scan_date: string; taken_at: string | null; }

export function setTaken(id: number, taken: boolean): boolean {
  const db = getDb();
  return db.prepare(
    `UPDATE idea_hits SET taken = ?, taken_at = CASE WHEN ? THEN datetime('now') ELSE NULL END WHERE id = ?`,
  ).run(taken ? 1 : 0, taken ? 1 : 0, id).changes > 0;
}

export function takenHits(): TakenHit[] {
  const db = getDb();
  return db.prepare(
    `SELECT id, ticker, setup_key, setup_name, scan_date, taken_at FROM idea_hits WHERE taken = 1 ORDER BY scan_date DESC`,
  ).all() as TakenHit[];
}
