/**
 * Query layer for the JACK tables (jack_symbols, jack_lists, jack_screens,
 * jack_screen_members, jack_events, jack_runs). Schema: src/db/schema.ts.
 */
import { getDb } from '../db/schema';
import { JackEvent, NewEvent, ScreenDef, SymbolMeta } from './types';

// ── Symbol metadata ──────────────────────────────────────────────────────────

interface SymbolRow {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  market_cap: number | null;
  country: string | null;
  ipo_year: number | null;
  kind: string;
}

function toMeta(r: SymbolRow): SymbolMeta {
  return {
    symbol: r.symbol,
    name: r.name,
    sector: r.sector,
    industry: r.industry,
    marketCap: r.market_cap,
    country: r.country,
    ipoYear: r.ipo_year,
    kind: r.kind === 'etf' ? 'etf' : 'stock',
  };
}

export function upsertSymbolMeta(rows: SymbolMeta[]): void {
  const db = getDb();
  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO jack_symbols (symbol, name, sector, industry, market_cap, country, ipo_year, kind, updated_at)
    VALUES (@symbol, @name, @sector, @industry, @marketCap, @country, @ipoYear, @kind, @now)
    ON CONFLICT(symbol) DO UPDATE SET
      name = excluded.name, sector = excluded.sector, industry = excluded.industry,
      market_cap = excluded.market_cap, country = excluded.country, ipo_year = excluded.ipo_year,
      kind = excluded.kind, updated_at = excluded.updated_at
  `);
  db.transaction(() => { for (const r of rows) stmt.run({ ...r, now }); })();
}

export function getSymbolMeta(symbol: string): SymbolMeta | null {
  const r = getDb().prepare('SELECT * FROM jack_symbols WHERE symbol = ?').get(symbol) as SymbolRow | undefined;
  return r ? toMeta(r) : null;
}

export function allSymbolMeta(): Map<string, SymbolMeta> {
  const rows = getDb().prepare('SELECT * FROM jack_symbols').all() as SymbolRow[];
  return new Map(rows.map((r) => [r.symbol, toMeta(r)]));
}

export function symbolMetaUpdatedAt(): string | null {
  const r = getDb().prepare('SELECT MAX(updated_at) AS t FROM jack_symbols').get() as { t: string | null };
  return r.t;
}

// ── Lists ────────────────────────────────────────────────────────────────────

export function replaceList(list: string, symbols: string[]): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM jack_lists WHERE list = ?').run(list);
    const ins = db.prepare('INSERT OR IGNORE INTO jack_lists (list, symbol) VALUES (?, ?)');
    for (const s of symbols) ins.run(list, s);
  })();
}

/** symbol → lists it belongs to. */
export function listMemberships(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const rows = getDb().prepare('SELECT list, symbol FROM jack_lists ORDER BY list').all() as { list: string; symbol: string }[];
  for (const r of rows) {
    const cur = out.get(r.symbol);
    if (cur) cur.push(r.list); else out.set(r.symbol, [r.list]);
  }
  return out;
}

// ── Screens ──────────────────────────────────────────────────────────────────

interface ScreenRow {
  name: string;
  description: string;
  formula: string;
  rank_by: string | null;
  rank_desc: number;
  top_n: number | null;
  builtin: number;
  enabled: number;
}

const toScreen = (r: ScreenRow): ScreenDef => ({
  name: r.name,
  description: r.description,
  formula: r.formula,
  rankBy: r.rank_by,
  rankDesc: r.rank_desc === 1,
  topN: r.top_n,
  builtin: r.builtin === 1,
  enabled: r.enabled === 1,
});

export function listScreens(): ScreenDef[] {
  return (getDb().prepare('SELECT * FROM jack_screens ORDER BY name').all() as ScreenRow[]).map(toScreen);
}

export function upsertScreen(s: ScreenDef): void {
  getDb().prepare(`
    INSERT INTO jack_screens (name, description, formula, rank_by, rank_desc, top_n, builtin, enabled, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(name) DO UPDATE SET
      description = excluded.description, formula = excluded.formula, rank_by = excluded.rank_by,
      rank_desc = excluded.rank_desc, top_n = excluded.top_n, enabled = excluded.enabled,
      updated_at = excluded.updated_at
  `).run(s.name, s.description, s.formula, s.rankBy, s.rankDesc ? 1 : 0, s.topN, s.builtin ? 1 : 0, s.enabled ? 1 : 0);
}

/** Insert builtin screens that don't exist yet (never overwrites user edits). */
export function seedScreens(defs: ScreenDef[]): void {
  const db = getDb();
  const ins = db.prepare(`
    INSERT OR IGNORE INTO jack_screens (name, description, formula, rank_by, rank_desc, top_n, builtin, enabled)
    VALUES (?, ?, ?, ?, ?, ?, 1, 1)
  `);
  db.transaction(() => {
    for (const s of defs) ins.run(s.name, s.description, s.formula, s.rankBy, s.rankDesc ? 1 : 0, s.topN);
  })();
}

export function deleteScreen(name: string): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM jack_screens WHERE name = ?').run(name);
    db.prepare('DELETE FROM jack_screen_members WHERE screen = ?').run(name);
  })();
}

export interface MemberRow { symbol: string; rank: number | null; universeSize: number | null }

export function recordMembers(screen: string, date: string, members: MemberRow[]): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM jack_screen_members WHERE screen = ? AND date = ?').run(screen, date);
    const ins = db.prepare('INSERT INTO jack_screen_members (screen, date, symbol, rank, universe_size) VALUES (?, ?, ?, ?, ?)');
    for (const m of members) ins.run(screen, date, m.symbol, m.rank, m.universeSize);
  })();
}

/** Dates (ascending) with recorded membership for a screen. */
export function memberDates(screen: string): string[] {
  return (getDb().prepare('SELECT DISTINCT date FROM jack_screen_members WHERE screen = ? ORDER BY date').all(screen) as { date: string }[])
    .map((r) => r.date);
}

export function membersOn(screen: string, date: string): Set<string> {
  const rows = getDb().prepare('SELECT symbol FROM jack_screen_members WHERE screen = ? AND date = ?').all(screen, date) as { symbol: string }[];
  return new Set(rows.map((r) => r.symbol));
}

/** symbol → screens it is in on each screen's newest recorded date. */
export function currentScreenMemberships(): Map<string, string[]> {
  const rows = getDb().prepare(`
    SELECT m.screen, m.symbol FROM jack_screen_members m
    JOIN (SELECT screen, MAX(date) AS d FROM jack_screen_members GROUP BY screen) x
      ON x.screen = m.screen AND x.d = m.date
    JOIN jack_screens s ON s.name = m.screen AND s.enabled = 1
    ORDER BY m.screen
  `).all() as { screen: string; symbol: string }[];
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const cur = out.get(r.symbol);
    if (cur) cur.push(r.screen); else out.set(r.symbol, [r.screen]);
  }
  return out;
}

export function screenMemberCounts(): Map<string, { date: string; count: number }> {
  const rows = getDb().prepare(`
    SELECT m.screen, m.date, COUNT(*) AS c FROM jack_screen_members m
    JOIN (SELECT screen, MAX(date) AS d FROM jack_screen_members GROUP BY screen) x
      ON x.screen = m.screen AND x.d = m.date
    GROUP BY m.screen
  `).all() as { screen: string; date: string; c: number }[];
  return new Map(rows.map((r) => [r.screen, { date: r.date, count: r.c }]));
}

// ── Events ───────────────────────────────────────────────────────────────────

interface EventRow {
  id: number;
  symbol: string;
  date: string;
  type: string;
  severity: number;
  title: string;
  data_json: string | null;
}

const toEvent = (r: EventRow): JackEvent => ({
  id: r.id,
  symbol: r.symbol,
  date: r.date,
  type: r.type,
  severity: r.severity,
  title: r.title,
  data: r.data_json ? (JSON.parse(r.data_json) as Record<string, unknown>) : null,
});

/**
 * Insert events, skipping (symbol, date, type, key) duplicates — key is the
 * screen name for screen events, '' otherwise. Returns the inserted count.
 */
export function insertEvents(events: NewEvent[]): number {
  const db = getDb();
  const ins = db.prepare(`
    INSERT OR IGNORE INTO jack_events (symbol, date, type, key, severity, title, data_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  let n = 0;
  db.transaction(() => {
    for (const e of events) {
      // Screen events key on the screen; filing events on the accession (or `dedupe`
      // to collapse several into one); the rest on (symbol, date, type).
      const d = e.data;
      const key = typeof d?.screen === 'string' ? d.screen : typeof d?.dedupe === 'string' ? d.dedupe : typeof d?.accession === 'string' ? d.accession : '';
      n += ins.run(e.symbol, e.date, e.type, key, e.severity, e.title, e.data ? JSON.stringify(e.data) : null).changes;
    }
  })();
  return n;
}

export function queryEvents(opts: {
  symbol?: string | null;
  minSeverity?: number;
  since?: string | null;
  limit?: number;
}): JackEvent[] {
  const where: string[] = ['severity >= @minSeverity'];
  if (opts.symbol) where.push('symbol = @symbol');
  if (opts.since) where.push('date >= @since');
  const rows = getDb().prepare(`
    SELECT id, symbol, date, type, severity, title, data_json FROM jack_events
    WHERE ${where.join(' AND ')}
    ORDER BY date DESC, severity DESC, id DESC
    LIMIT @limit
  `).all({
    symbol: opts.symbol ?? null,
    minSeverity: opts.minSeverity ?? 0,
    since: opts.since ?? null,
    limit: Math.min(Math.max(opts.limit ?? 200, 1), 2000),
  }) as EventRow[];
  return rows.map(toEvent);
}

/** Events per symbol since a date — feeds the heat score. */
export function eventsSince(since: string): { symbol: string; date: string; severity: number }[] {
  return getDb().prepare('SELECT symbol, date, severity FROM jack_events WHERE date >= ?').all(since) as {
    symbol: string; date: string; severity: number;
  }[];
}

export function eventCount(): number {
  return (getDb().prepare('SELECT COUNT(*) AS c FROM jack_events').get() as { c: number }).c;
}

export function latestEventDate(): string | null {
  return (getDb().prepare('SELECT MAX(date) AS d FROM jack_events').get() as { d: string | null }).d;
}

// ── Runs ─────────────────────────────────────────────────────────────────────

export function startRun(trigger: string): number {
  return Number(getDb().prepare(`INSERT INTO jack_runs (trigger, started_at) VALUES (?, ?)`)
    .run(trigger, new Date().toISOString()).lastInsertRowid);
}

export function finishRun(id: number, r: { status: 'done' | 'error'; barDate: string | null; barsUpdated: number; eventsAdded: number; detail: string }): void {
  getDb().prepare(`
    UPDATE jack_runs SET finished_at = ?, status = ?, bar_date = ?, bars_updated = ?, events_added = ?, detail = ?
    WHERE id = ?
  `).run(new Date().toISOString(), r.status, r.barDate, r.barsUpdated, r.eventsAdded, r.detail, id);
}

export interface RunRow {
  id: number;
  trigger: string;
  startedAt: string;
  finishedAt: string | null;
  status: string;
  barDate: string | null;
  barsUpdated: number;
  eventsAdded: number;
  detail: string | null;
}

export function lastRun(status?: 'done'): RunRow | null {
  const r = getDb().prepare(`
    SELECT id, trigger, started_at AS startedAt, finished_at AS finishedAt, status, bar_date AS barDate,
           bars_updated AS barsUpdated, events_added AS eventsAdded, detail
    FROM jack_runs ${status ? "WHERE status = 'done'" : ''} ORDER BY id DESC LIMIT 1
  `).get() as RunRow | undefined;
  return r ?? null;
}

/** Symbols in idea_bars and how many have any bars (status bar). */
export function barCoverage(): { symbols: number; latest: string | null } {
  const r = getDb().prepare('SELECT COUNT(DISTINCT symbol) AS n, MAX(date) AS d FROM idea_bars').get() as { n: number; d: string | null };
  return { symbols: r.n, latest: r.d };
}

/** symbol → score of its newest AI brief (the screener's AI column). */
export function latestBriefScores(): Map<string, number> {
  const rows = getDb().prepare(`
    SELECT b.symbol, b.score FROM jack_briefs b
    JOIN (SELECT symbol, MAX(created_at) AS t FROM jack_briefs GROUP BY symbol) x ON x.symbol = b.symbol AND x.t = b.created_at
    WHERE b.score IS NOT NULL
  `).all() as { symbol: string; score: number }[];
  return new Map(rows.map((r) => [r.symbol, r.score]));
}
