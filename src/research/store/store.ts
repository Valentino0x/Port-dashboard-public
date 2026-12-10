/**
 * Reads and writes of the research store's bar tables (src/research/store/db.ts).
 *
 * Daily: one blob per symbol, always replaced whole from a full download, so
 * a split TradeStation adjusts later, or a corrected print, heals on the next
 * fetch. The replace keeps the idea_bars / stretch-strip guards from
 * src/ideas/series-heal.ts (reused, not copied): a download shorter than
 * MIN_KEEP of the stored bars is refused (the stored series stays), and stored
 * bars past the download's end are kept (mergeDownload), since TradeStation's
 * history sometimes stops a session or two short.
 *
 * 15-minute: one blob per symbol and month of sessions. A fetched page is
 * merged month by month (a bar at the same start replaces the stored one), so
 * overlapping pages are idempotent. A page that disagrees with what is stored
 * (a split, a futures roll) never reaches the merge: the fetch job compares
 * the overlap first and, on a mismatch, drops the symbol's 15-minute rows
 * (resetM15) and fetches them again.
 *
 * Status: the daily and the 15-minute fetch each have their own status and
 * error; `status` is the study's flag and follows the DAILY data only, so a
 * 15-minute failure never marks a symbol with good daily bars as failed. Bars
 * with a price <= 0 are stored as TradeStation sent them and counted
 * (daily_bad, rb_m15.bad); any such bar sets status 'bad-prices', which the
 * study excludes.
 */
import { MIN_KEEP, mergeDownload } from '../../ideas/series-heal';
import { getResearchDb } from './db';
import { RBar, DailyLike, badBarCount, dailyToRBar, packBars, rbarToDaily, unpackBars } from './pack';
import { SessionKind, sessionKindOf, sessionOfBar } from './resample';

export type SymbolKind = 'stock' | 'etf' | 'future' | 'index';
export type Tier = 't1' | 't2';
export type SymbolStatus = 'pending' | 'ok' | 'bad-prices' | 'empty' | 'refused' | 'failed';
export type FetchStatus = 'pending' | 'ok' | 'empty' | 'refused' | 'failed';
export type M15Status = FetchStatus | 'daily-only';

export interface SymbolRow {
  symbol: string;
  wire: string;
  kind: SymbolKind;
  tier: Tier | null;
  reasons: string | null;
  note: string | null;
  daily_first: string | null;
  daily_last: string | null;
  daily_count: number;
  daily_bad: number;
  daily_status: FetchStatus;
  daily_error: string | null;
  daily_fetched_at: string | null;
  daily_gaps: string | null;
  m15_first: number | null;
  m15_last: number | null;
  m15_count: number;
  m15_bad: number;
  m15_floor: number | null;
  m15_done: number;
  m15_status: M15Status;
  m15_error: string | null;
  m15_fetched_at: string | null;
  m15_resets: number;
  status: SymbolStatus;
  error: string | null;
  coverage: string | null;
  fetched_at: string | null;
  updated_at: string | null;
}

const nowIso = () => new Date().toISOString();
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

// ── rb_symbols ──

export function getSymbol(symbol: string): SymbolRow | null {
  return (getResearchDb().prepare('SELECT * FROM rb_symbols WHERE symbol = ?').get(symbol) as SymbolRow | undefined) ?? null;
}

export interface SymbolPlan { symbol: string; wire: string; kind: SymbolKind; tier: Tier | null; reasons: string[]; note?: string | null }

/** Insert symbols or update their wire, kind, tier, reasons and note (fetch state is kept), in one transaction. */
export function upsertSymbols(list: SymbolPlan[]): void {
  const db = getResearchDb();
  const stmt = db.prepare(`
    INSERT INTO rb_symbols (symbol, wire, kind, tier, reasons, note, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol) DO UPDATE SET wire = excluded.wire, kind = excluded.kind, tier = excluded.tier,
      reasons = excluded.reasons, note = excluded.note, updated_at = excluded.updated_at`);
  const at = nowIso();
  db.transaction(() => {
    for (const s of list) stmt.run(s.symbol, s.wire, s.kind, s.tier, s.reasons.join(',') || null, s.note ?? null, at);
  })();
}

export const upsertSymbol = (s: SymbolPlan): void => upsertSymbols([s]);

/**
 * A symbol the current plan no longer holds (it left the universe, a theme,
 * or stopped trading) keeps its bars but loses its tier, so the per-tier
 * counts describe the plan. Symbols added by hand ('requested') keep theirs.
 * Returns how many rows changed.
 */
export function clearTiersExcept(planned: Set<string>): number {
  const db = getResearchDb();
  const rows = db.prepare('SELECT symbol, reasons FROM rb_symbols WHERE tier IS NOT NULL').all() as { symbol: string; reasons: string | null }[];
  const stale = rows.filter((r) => !planned.has(r.symbol) && !(r.reasons ?? '').split(',').includes('requested'));
  const clear = db.prepare('UPDATE rb_symbols SET tier = NULL, updated_at = ? WHERE symbol = ?');
  db.transaction(() => { for (const r of stale) clear.run(nowIso(), r.symbol); })();
  return stale.length;
}

type Patch = Partial<Omit<SymbolRow, 'symbol'>>;
const PATCHABLE = new Set<keyof Patch>([
  'wire', 'kind', 'tier', 'reasons', 'note', 'daily_first', 'daily_last', 'daily_count', 'daily_bad', 'daily_status', 'daily_error',
  'daily_fetched_at', 'daily_gaps', 'm15_first', 'm15_last', 'm15_count', 'm15_bad', 'm15_floor', 'm15_done', 'm15_status', 'm15_error',
  'm15_fetched_at', 'm15_resets', 'status', 'error', 'coverage', 'fetched_at',
]);

export function patchSymbol(symbol: string, patch: Patch): void {
  const keys = (Object.keys(patch) as (keyof Patch)[]).filter((k) => PATCHABLE.has(k));
  if (!keys.length) return;
  const sets = [...keys.map((k) => `${k} = ?`), 'updated_at = ?'].join(', ');
  getResearchDb().prepare(`UPDATE rb_symbols SET ${sets} WHERE symbol = ?`).run(...keys.map((k) => patch[k] ?? null), nowIso(), symbol);
}

/**
 * The study's status, from the daily data: bad prices first (daily or
 * 15-minute), else ok once daily bars are stored, else the daily fetch's own
 * failure, else pending. A 15-minute problem never changes it.
 */
export function studyStatus(row: Pick<SymbolRow, 'daily_bad' | 'm15_bad' | 'daily_count' | 'daily_status' | 'daily_error'>): { status: SymbolStatus; error: string | null } {
  if (row.daily_bad + row.m15_bad > 0) return { status: 'bad-prices', error: badText(row) };
  if (row.daily_count > 0) return { status: 'ok', error: null };
  if (row.daily_status === 'empty' || row.daily_status === 'refused' || row.daily_status === 'failed') return { status: row.daily_status, error: row.daily_error };
  return { status: 'pending', error: null };
}

function badText(row: Pick<SymbolRow, 'daily_bad' | 'm15_bad'>): string {
  const parts = [row.daily_bad ? `${row.daily_bad} daily` : '', row.m15_bad ? `${row.m15_bad} 15-minute` : ''].filter(Boolean);
  return `TradeStation's history has ${parts.join(' and ')} bar(s) with a price <= 0`;
}

/** Recompute `status` / `error` from the stored data and the daily fetch's status. */
export function refreshStudyStatus(symbol: string): void {
  const row = getSymbol(symbol);
  if (!row) return;
  const s = studyStatus(row);
  patchSymbol(symbol, { status: s.status, error: s.error });
}

export type Outcome = { ok: true } | { ok: false; status: 'empty' | 'refused' | 'failed' | 'daily-only'; error: string };

/** Record a daily or 15-minute attempt's outcome in its own columns, then refresh the study's status. */
export function recordOutcome(symbol: string, interval: '1d' | '15m', outcome: Outcome): void {
  const at = nowIso();
  if (interval === '1d') {
    const status: FetchStatus = outcome.ok ? 'ok' : outcome.status === 'daily-only' ? 'failed' : outcome.status;
    patchSymbol(symbol, { daily_status: status, daily_error: outcome.ok ? null : outcome.error, fetched_at: at });
  } else {
    patchSymbol(symbol, { m15_status: outcome.ok ? 'ok' : outcome.status, m15_error: outcome.ok ? null : outcome.error, fetched_at: at });
  }
  refreshStudyStatus(symbol);
}

// ── rb_daily ──

export function readDaily(symbol: string): DailyLike[] {
  const r = getResearchDb().prepare('SELECT blob FROM rb_daily WHERE symbol = ?').get(symbol) as { blob: Buffer } | undefined;
  return r ? unpackBars(r.blob).map(rbarToDaily) : [];
}

/** The daily row's bar count and fetch time, without reading its blob (columns before it). */
export function dailyStamp(symbol: string): { bar_count: number; fetched_at: string; last: string | null } | null {
  return (getResearchDb().prepare('SELECT bar_count, fetched_at, last FROM rb_daily WHERE symbol = ?').get(symbol) as
    { bar_count: number; fetched_at: string; last: string | null } | undefined) ?? null;
}

/** A daily download the guards would not let replace the stored series: nothing was written. */
export class ReplaceRefusedError extends Error {}

export interface DailyReplace { stored: number; written: number; keptAfter: number; bad: number }

/**
 * Replace a symbol's daily series with a whole download (already cut at the
 * last settled session `settled`), under series-heal's guards. Throws
 * ReplaceRefusedError, writing nothing, on an empty download or one shorter
 * than MIN_KEEP of what is stored. Synchronous from the read to the write.
 */
export function replaceDaily(symbol: string, wire: string, download: DailyLike[], settled: string, fetchedAt = nowIso()): DailyReplace {
  const db = getResearchDb();
  const stored = readDaily(symbol);
  if (!download.length) throw new ReplaceRefusedError('TradeStation returned no daily bars');
  if (download.length < stored.length * MIN_KEEP) {
    throw new ReplaceRefusedError(`the download has ${download.length} daily bars vs ${stored.length} stored; kept the stored ones`);
  }
  const merged = mergeDownload(download, stored, settled);
  const bars = merged.map(dailyToRBar);
  const bad = badBarCount(bars);
  db.transaction(() => {
    db.prepare(`
      INSERT INTO rb_daily (symbol, bar_count, first, last, wire, fetched_at, blob) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET bar_count = excluded.bar_count, first = excluded.first, last = excluded.last,
        wire = excluded.wire, fetched_at = excluded.fetched_at, blob = excluded.blob`)
      .run(symbol, bars.length, merged[0]?.date ?? null, merged[merged.length - 1]?.date ?? null, wire, fetchedAt, packBars(bars, 'date'));
    patchSymbol(symbol, {
      daily_first: merged[0]?.date ?? null,
      daily_last: merged[merged.length - 1]?.date ?? null,
      daily_count: merged.length,
      daily_bad: bad,
      daily_fetched_at: fetchedAt,
    });
  })();
  return { stored: stored.length, written: merged.length, keptAfter: merged.length - download.length, bad };
}

// ── rb_m15 ──

const ymOf = (session: string) => session.slice(0, 7);

/**
 * 15-minute bars, ascending, within [fromMs, toMs] by bar start. Only the
 * month rows that overlap the range are read (the filter is in SQL, so the
 * other months' blobs stay on disk).
 */
export function readM15(symbol: string, fromMs = -Infinity, toMs = Infinity): RBar[] {
  const lo = Number.isFinite(fromMs) ? fromMs : -8.64e15;
  const hi = Number.isFinite(toMs) ? toMs : 8.64e15;
  const rows = getResearchDb().prepare('SELECT blob FROM rb_m15 WHERE symbol = ? AND last >= ? AND first <= ? ORDER BY ym')
    .all(symbol, lo, hi) as { blob: Buffer }[];
  const out: RBar[] = [];
  for (const r of rows) for (const b of unpackBars(r.blob)) if (b.t >= fromMs && b.t <= toMs) out.push(b);
  return out;
}

/** The month keys (YYYY-MM) stored for a symbol (the primary key's index; no blob is read). */
export function m15Months(symbol: string): string[] {
  return (getResearchDb().prepare('SELECT ym FROM rb_m15 WHERE symbol = ? ORDER BY ym').all(symbol) as { ym: string }[]).map((r) => r.ym);
}

export function readM15Month(symbol: string, ym: string): RBar[] {
  const r = getResearchDb().prepare('SELECT blob FROM rb_m15 WHERE symbol = ? AND ym = ?').get(symbol, ym) as { blob: Buffer } | undefined;
  return r ? unpackBars(r.blob) : [];
}

export interface M15Merge { months: number; added: number; replaced: number; skipped: number }

/** Bars grouped by the month of their session; bars outside the session for the kind are counted, not kept. */
function byMonthOf(kind: SymbolKind | SessionKind, bars: RBar[]): { groups: Map<string, RBar[]>; skipped: number } {
  const sk = sessionKindOf(kind);
  const groups = new Map<string, RBar[]>();
  let skipped = 0;
  for (const b of bars) {
    const s = sessionOfBar(b.t, sk);
    if (!s) { skipped++; continue; }
    const ym = ymOf(s);
    let list = groups.get(ym);
    if (!list) groups.set(ym, (list = []));
    list.push(b);
  }
  return { groups, skipped };
}

function mergeMonth(symbol: string, ym: string, list: RBar[], fetchedAt: string): { added: number; replaced: number } {
  const merged = new Map<number, RBar>(readM15Month(symbol, ym).map((b) => [b.t, b]));
  let added = 0;
  let replaced = 0;
  for (const b of list) {
    if (merged.has(b.t)) replaced++; else added++;
    merged.set(b.t, b);
  }
  const all = [...merged.values()].sort((a, b) => a.t - b.t);
  getResearchDb().prepare(`
    INSERT INTO rb_m15 (symbol, ym, bar_count, first, last, bad, fetched_at, blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, ym) DO UPDATE SET bar_count = excluded.bar_count, first = excluded.first, last = excluded.last,
      bad = excluded.bad, fetched_at = excluded.fetched_at, blob = excluded.blob`)
    .run(symbol, ym, all.length, all[0].t, all[all.length - 1].t, badBarCount(all), fetchedAt, packBars(all, 'ms'));
  return { added, replaced };
}

/** Recompute the symbol's m15_* summary from its month rows (columns before the blob only). */
export function refreshM15Summary(symbol: string, fetchedAt = nowIso()): void {
  const agg = getResearchDb().prepare('SELECT MIN(first) AS first, MAX(last) AS last, COALESCE(SUM(bar_count), 0) AS n, COALESCE(SUM(bad), 0) AS bad FROM rb_m15 WHERE symbol = ?')
    .get(symbol) as { first: number | null; last: number | null; n: number; bad: number };
  patchSymbol(symbol, { m15_first: agg.first, m15_last: agg.last, m15_count: agg.n, m15_bad: agg.bad, m15_fetched_at: fetchedAt });
}

/**
 * Merge 15-minute bars (t = bar start) into the symbol's month rows, all in
 * one transaction: bars outside the session for its kind (a stock's pre/post
 * market) are skipped, a bar at a stored start replaces it. Then the summary
 * is recomputed. For small merges; the fetch job uses mergeM15Async.
 */
export function mergeM15(symbol: string, kind: SymbolKind | SessionKind, bars: RBar[], fetchedAt = nowIso()): M15Merge {
  const db = getResearchDb();
  const { groups, skipped } = byMonthOf(kind, bars);
  let added = 0;
  let replaced = 0;
  db.transaction(() => {
    for (const [ym, list] of groups) {
      const r = mergeMonth(symbol, ym, list, fetchedAt);
      added += r.added;
      replaced += r.replaced;
    }
    refreshM15Summary(symbol, fetchedAt);
  })();
  return { months: groups.size, added, replaced, skipped };
}

/**
 * The same merge a month at a time, yielding to the event loop between
 * months (a 57,600-bar page spans ~100 months), so the backend stays
 * responsive. Each month is its own transaction; the merge is idempotent, so
 * a stop or crash part way leaves nothing a re-run doesn't fix.
 */
export async function mergeM15Async(symbol: string, kind: SymbolKind | SessionKind, bars: RBar[], fetchedAt = nowIso()): Promise<M15Merge> {
  const db = getResearchDb();
  const { groups, skipped } = byMonthOf(kind, bars);
  let added = 0;
  let replaced = 0;
  for (const [ym, list] of groups) {
    const r = db.transaction(() => mergeMonth(symbol, ym, list, fetchedAt))();
    added += r.added;
    replaced += r.replaced;
    await yieldNow();
  }
  refreshM15Summary(symbol, fetchedAt);
  return { months: groups.size, added, replaced, skipped };
}

export interface M15Reset { months: number; bars: number }

/**
 * Drop a symbol's 15-minute rows and fetch state so the next pages start from
 * scratch, and log it (rb_heal_log, the console). Used when a page disagrees
 * with the stored overlap (a split; every roll of a back-adjusted futures
 * series) or a top-up would leave a hole.
 */
export function resetM15(symbol: string, reason: 'reshift' | 'stale', detail: string): M15Reset {
  const db = getResearchDb();
  const r = db.transaction(() => {
    const c = db.prepare('SELECT COUNT(*) AS months, COALESCE(SUM(bar_count), 0) AS bars FROM rb_m15 WHERE symbol = ?').get(symbol) as M15Reset;
    db.prepare('DELETE FROM rb_m15 WHERE symbol = ?').run(symbol);
    db.prepare(`UPDATE rb_symbols SET m15_first = NULL, m15_last = NULL, m15_count = 0, m15_bad = 0, m15_done = 0,
      m15_fetched_at = NULL, coverage = NULL, m15_resets = m15_resets + 1, updated_at = ? WHERE symbol = ?`).run(nowIso(), symbol);
    db.prepare('INSERT INTO rb_heal_log (at, symbol, interval, reason, detail, months_dropped, bars_dropped) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(nowIso(), symbol, '15m', reason, detail, c.months, c.bars);
    return c;
  })();
  refreshStudyStatus(symbol);
  console.warn(`[research] ${symbol}: dropped ${r.bars} 15-minute bars in ${r.months} months to refetch them (${reason}: ${detail})`);
  return r;
}
