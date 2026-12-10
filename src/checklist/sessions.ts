/**
 * Morning checklist sessions (Playbook Phase 3): creating a daily or weekly
 * session from its template, the auto read (B's readers behind a seam the
 * tests replace), the view, the trader's edits, the soft lock and the Stocks
 * in Play rows. A read gathers everything first and writes once, in one
 * transaction, and only the auto columns: it never writes a trader's value,
 * and a read that finds the session locked when it ends writes nothing. Past
 * sessions are read-only for morning fields (the record Phase 5's accuracy
 * stats read); the post-close review stays editable. Research and journaling
 * only; nothing here places, changes or cancels an order.
 */
import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import { getAllSettings, getSetting } from '../db/settings';
import { disciplineDayState } from '../discipline/day-state';
import { bodyObject, cleanEnum, cleanLine, cleanMarkdown, cleanNumber, cleanId } from '../playbook/fields';
import type { PostCloseAuto } from '../playbook/run-types';
import { setupExists } from '../playbook/setups';
import { PlaybookError } from '../playbook/types';
import { broadcastMessage } from '../server/ws';
import { etWallToUtcIso } from '../util/et-wall';
import { etClock, etToday, isTradingDay, nextTradingDay } from '../util/market-hours';
import { levelsOf, targetsOf } from './read';
import { readSources } from './sources';
import { sipAuto, suggestNotes, suggestRows } from './suggest';
import { ensureChecklistSeeded, optionsOf, setOpenSessionsSource, templateOf, type OpenSession } from './templates';
import {
  BIASES, CATALYST_KINDS, isAutoError, REVIEW_CALLS, SECTION_TITLES, SECTIONS, SIP_SOURCES,
  type AutoReading, type Bias, type CatalystKind, type ChecklistKind, type ChecklistReaders, type ChecklistRun,
  type ChecklistSection, type ChecklistWsMessage, type InputKind, type ItemType, type ItemView, type ReviewCall, type SessionCreatedBy,
  type SessionSummary, type SessionView, type SipAuto, type SipDirection, type SipLevelsAuto, type SipRow, type SipSource,
  type SipStatus, type SipSuggestion, type SourceContext, type TodayResponse,
} from './types';

const DIRECTIONS: readonly SipDirection[] = ['long', 'short', 'either'];
const TICKER = /^\/?[A-Z0-9][A-Z0-9.]{0,11}$/;
const MAX_SUGGESTIONS = 25;
const MAX_TARGETS = 5;

// ── Seams: readers, read caps and the clock (tests replace them) ──

const REAL_READERS: ChecklistReaders = { sources: readSources, suggest: suggestRows, sipAuto };
let readers: ChecklistReaders = { ...REAL_READERS };

/** Tests: replace some readers (merged over the current ones); null restores B's real readers. */
export function setChecklistReaders(r: Partial<ChecklistReaders> | null): void {
  readers = r ? { ...readers, ...r } : { ...REAL_READERS };
}

/**
 * suggest and sipAuto are capped at 25 s each (contract §4.2). The sources
 * keep their own 20 s cap per source; sourcesMs only backstops a reader that
 * never answers, which would otherwise leave the session "reading" for good.
 */
const DEFAULT_CAPS = { suggestMs: 25_000, sipAutoMs: 25_000, sourcesMs: 45_000 };
let caps = { ...DEFAULT_CAPS };

/** Tests: lower the read caps; null restores 25 000 / 25 000. */
export function setReadCapsForTests(c: { suggestMs?: number; sipAutoMs?: number; sourcesMs?: number } | null): void {
  caps = c ? { ...DEFAULT_CAPS, ...c } : { ...DEFAULT_CAPS };
}

let clock: () => Date = () => new Date();

/** Tests: a fixed time for everything that asks "today's" or stamps a write; null restores the real clock. */
export function setChecklistClock(fn: (() => Date) | null): void {
  clock = fn ?? (() => new Date());
}
export const checklistNow = (): Date => clock();

// ── Dates ──

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const weekday = (ymd: string): number => new Date(`${ymd}T12:00:00Z`).getUTCDay();
const isYmd = (v: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T12:00:00Z`).toISOString().slice(0, 10) === v;

/**
 * "This week's weekly" (contract §4.2): Monday–Friday the week's Monday;
 * Saturday and Sunday before 18:00 ET the week just ended (not due); from
 * Sunday 18:00 ET, when Globex opens, the coming week's (due).
 */
export function weekOf(now: Date): { monday: string; due: boolean } {
  const { ymd, minutes } = etClock(now);
  const dow = weekday(ymd);
  if (dow === 0) return minutes >= 18 * 60 ? { monday: addDays(ymd, 1), due: true } : { monday: addDays(ymd, -6), due: false };
  if (dow === 6) return { monday: addDays(ymd, -5), due: false };
  return { monday: addDays(ymd, 1 - dow), due: true };
}

/** The sessions that should exist at `now` and don't: today's daily on a trading day from 07:30 to 20:00 ET, then this week's weekly. */
export function dueSessions(now: Date, has: (kind: ChecklistKind, date: string) => boolean): { kind: ChecklistKind; date: string }[] {
  const { ymd, minutes } = etClock(now);
  const out: { kind: ChecklistKind; date: string }[] = [];
  if (isTradingDay(ymd) && minutes >= 450 && minutes < 1200 && !has('daily', ymd)) out.push({ kind: 'daily', date: ymd });
  const w = weekOf(now);
  if (w.due && !has('weekly', w.monday)) out.push({ kind: 'weekly', date: w.monday });
  return out;
}

/** Today's (daily) or this week's (weekly) session, locked or not. */
export function isCurrentSession(kind: ChecklistKind, date: string, now: Date): boolean {
  return kind === 'daily' ? date === etToday(now) : date === weekOf(now).monday;
}

/** Morning fields can change: not locked, and the current session. */
export function isEditable(s: { kind: ChecklistKind; session_date: string; locked_at: string | null }, now: Date): boolean {
  return s.locked_at == null && isCurrentSession(s.kind, s.session_date, now);
}

// ── Rows ──

export interface SessionRow {
  id: number; kind: ChecklistKind; session_date: string; template_id: number; template_version: number;
  user_bias: Bias | null; user_conviction: number | null; game_plan: string | null;
  ai_bias: Bias | null; ai_conviction: number | null; ai_rationale_json: string | null; ai_model: string | null; ai_at: string | null; ai_cost_usd: number | null;
  locked_at: string | null; unlocked_at: string | null;
  review_bias_correct: ReviewCall | null; review_ai_correct: ReviewCall | null; review_lesson: string | null; review_auto_json: string | null;
  created_by: SessionCreatedBy; refreshed_at: string | null; created_at: string; updated_at: string;
}

export function sessionRow(id: number): SessionRow | null {
  return (getDb().prepare('SELECT * FROM checklist_sessions WHERE id = ?').get(id) as SessionRow | undefined) ?? null;
}

export function findSessionRow(kind: ChecklistKind, date: string): SessionRow | null {
  return (getDb().prepare('SELECT * FROM checklist_sessions WHERE kind = ? AND session_date = ?').get(kind, date) as SessionRow | undefined) ?? null;
}

function mustSession(id: number): SessionRow {
  const s = sessionRow(id);
  if (!s) throw new PlaybookError(404, 'session not found');
  return s;
}

interface SipDbRow {
  id: number; uid: string; session_id: number; session_kind: ChecklistKind; session_date: string; ticker: string; status: SipStatus;
  source: SipSource; source_detail_json: string | null; direction: SipDirection | null; catalyst: string | null; catalyst_kind: CatalystKind | null;
  last: number | null; gap_pct: number | null; rvol: number | null; auto_note: string | null; auto_at: string | null;
  levels_auto_json: string | null; levels_json: string | null; playbook_entry_uid: string | null; setup_id: number | null;
  resembles_text: string | null; entry_plan: string | null; stop: number | null; stop_set_at: string | null; targets_json: string | null;
  size: string | null; invalidation: string | null; a_list: number; sort_order: number; created_at: string; updated_at: string;
  setup_name?: string | null; playbook_entry_title?: string | null;
}

const SIP_SELECT = `
  SELECT p.*, st.name AS setup_name, e.title AS playbook_entry_title
  FROM stocks_in_play p
  LEFT JOIN rc_setups st ON st.id = p.setup_id
  LEFT JOIN playbook_entries e ON e.uid = p.playbook_entry_uid`;
const SIP_ORDER = `ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'suggested' THEN 1 ELSE 2 END, p.sort_order, p.id`;

function parseJson<T>(s: string | null): T | null {
  if (!s) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}

function sourcesOf(json: string | null): { source: SipSource; reason: string }[] {
  const a = parseJson<unknown>(json);
  if (!Array.isArray(a)) return [];
  return a.filter((x): x is { source: SipSource; reason: string } => !!x && typeof x === 'object'
    && (SIP_SOURCES as readonly string[]).includes((x as { source?: string }).source ?? '') && typeof (x as { reason?: unknown }).reason === 'string');
}

function levelsAutoOf(json: string | null): SipLevelsAuto | null {
  const lv = levelsOf(json);
  if (!lv) return null;
  const o = parseJson<Record<string, unknown>>(json) ?? {};
  return {
    ...lv,
    basis: typeof o.basis === 'string' ? o.basis : '',
    asOf: typeof o.asOf === 'string' ? o.asOf : '',
    notes: Array.isArray(o.notes) ? o.notes.filter((n): n is string => typeof n === 'string') : [],
  };
}

const toSipRow = (r: SipDbRow): SipRow => ({
  uid: r.uid, session_id: r.session_id, ticker: r.ticker, status: r.status, source: r.source, sources: sourcesOf(r.source_detail_json),
  direction: r.direction, catalyst: r.catalyst, catalyst_kind: r.catalyst_kind,
  last: r.last, gap_pct: r.gap_pct, rvol: r.rvol, auto_note: r.auto_note, auto_at: r.auto_at, levels_auto: levelsAutoOf(r.levels_auto_json),
  levels: levelsOf(r.levels_json), playbook_entry_uid: r.playbook_entry_uid, playbook_entry_title: r.playbook_entry_title ?? null,
  setup_id: r.setup_id, setup_name: r.setup_name ?? null, resembles_text: r.resembles_text, entry_plan: r.entry_plan,
  stop: r.stop, stop_set_at: r.stop_set_at, targets: targetsOf(r.targets_json), size: r.size, invalidation: r.invalidation,
  a_list: r.a_list === 1, sort_order: r.sort_order, created_at: r.created_at, updated_at: r.updated_at,
});

function sipRowsOf(sessionId: number, status?: SipStatus): SipRow[] {
  const rows = getDb().prepare(`${SIP_SELECT} WHERE p.session_id = ? ${status ? 'AND p.status = ?' : ''} ${SIP_ORDER}`)
    .all(...(status ? [sessionId, status] : [sessionId])) as SipDbRow[];
  return rows.map(toSipRow);
}

function sipByUid(sessionId: number, uid: string): SipRow {
  const r = getDb().prepare(`${SIP_SELECT} WHERE p.session_id = ? AND p.uid = ?`).get(sessionId, uid) as SipDbRow | undefined;
  if (!r) throw new PlaybookError(404, 'Stocks in Play row not found');
  return toSipRow(r);
}

// ── WS, runs and background work ──

export function broadcastChecklist(s: { id: number; kind: ChecklistKind; session_date: string }, reason: ChecklistWsMessage['reason']): void {
  const msg: ChecklistWsMessage = { type: 'checklist', session_id: s.id, kind: s.kind, session_date: s.session_date, reason };
  broadcastMessage({ ...msg });
}

const runs: ChecklistRun[] = [];
/** Newest first, at most 20, since the backend started. */
export function recordRun(run: ChecklistRun): void {
  runs.unshift(run);
  if (runs.length > 20) runs.length = 20;
}
export const recentRuns = (): ChecklistRun[] => runs.slice();

const refreshing = new Set<number>();
const reads = new Map<number, Promise<void>>();
const creating = new Map<string, Promise<{ view: SessionView; created: boolean }>>();
export const refreshingIds = (): number[] => [...refreshing];

const pending = new Set<Promise<unknown>>();
function track<T>(p: Promise<T>): Promise<T> {
  pending.add(p);
  p.finally(() => pending.delete(p)).catch(() => {});
  return p;
}
/** Resolves once every read and activation read started so far has finished (tests; a clean stop). */
export async function checklistSettled(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const secs = (ms: number): string => `${+(ms / 1000).toFixed(3)} s`;

class ReadTimeout extends Error {}

/** The reader's answer, or a ReadTimeout after `ms`; a later answer is ignored (readers write nothing themselves). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new ReadTimeout(`timed out after ${secs(ms)}`)), ms);
  });
  return Promise.race([Promise.resolve(p), late]).finally(() => clearTimeout(timer));
}

const partError = (part: string, err: unknown): string =>
  err instanceof ReadTimeout ? `${part} ${err.message}` : `${part} failed: ${errText(err)}`;

// ── Cleaning what readers return (a bad value must never fail the one write transaction on a CHECK) ──

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/** At most `limit` (MAX_SUGGESTIONS less the session's rows still 'suggested', so the untriaged list never grows past 25 across reads). */
function cleanSuggestions(list: unknown, have: Set<string>, errors: string[], limit: number): SipSuggestion[] {
  if (!Array.isArray(list) || limit <= 0) return [];
  const out: SipSuggestion[] = [];
  let bad = 0;
  // A setup-screen candidate's setup (Phase 4) is kept only while it names an active setup.
  const activeSetup = getDb().prepare('SELECT 1 FROM rc_setups WHERE id = ? AND active = 1');
  const setupOf = (v: unknown): number | null =>
    typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && activeSetup.get(v) ? v : null;
  for (const x of list as Partial<SipSuggestion>[]) {
    const ticker = typeof x?.ticker === 'string' ? x.ticker.trim().toUpperCase() : '';
    if (!TICKER.test(ticker) || !(SIP_SOURCES as readonly string[]).includes(x.source ?? '')) { bad++; continue; }
    if (have.has(ticker)) continue;
    have.add(ticker);
    out.push({
      ticker,
      source: x.source as SipSource,
      reason: text(x.reason, 300) ?? '',
      direction: (DIRECTIONS as readonly string[]).includes(x.direction ?? '') ? x.direction! : null,
      catalyst: text(x.catalyst, 300),
      catalyst_kind: (CATALYST_KINDS as readonly string[]).includes(x.catalyst_kind ?? '') ? x.catalyst_kind! : null,
      entry_plan: text(x.entry_plan, 500),
      stop: num(x.stop),
      targets: Array.isArray(x.targets) ? x.targets.filter((t): t is number => num(t) != null).slice(0, MAX_TARGETS) : [],
      setup_id: setupOf(x.setup_id),
    });
    if (out.length >= limit) break;
  }
  if (bad) errors.push(`suggest: ${bad} unreadable suggestion${bad === 1 ? '' : 's'} dropped`);
  return out;
}

function cleanAutos(m: unknown, at: string): Map<string, SipAuto> {
  const out = new Map<string, SipAuto>();
  if (!(m instanceof Map)) return out;
  for (const [k, v] of m as Map<unknown, Partial<SipAuto>>) {
    if (typeof k !== 'string' || !v || typeof v !== 'object') continue;
    const lv = v.levels && typeof v.levels === 'object' ? v.levels : null;
    out.set(k.trim().toUpperCase(), {
      last: num(v.last), gap_pct: num(v.gap_pct), rvol: num(v.rvol), note: text(v.note, 500),
      levels: lv ? {
        pdh: num(lv.pdh), pdl: num(lv.pdl), pdc: num(lv.pdc), pmh: num(lv.pmh), pml: num(lv.pml),
        basis: typeof lv.basis === 'string' ? lv.basis.slice(0, 300) : '',
        asOf: typeof lv.asOf === 'string' ? lv.asOf : at,
        notes: Array.isArray(lv.notes) ? lv.notes.filter((n): n is string => typeof n === 'string').slice(0, 10) : [],
      } : null,
      at: typeof v.at === 'string' && Number.isFinite(Date.parse(v.at)) ? v.at : at,
    });
  }
  return out;
}

/**
 * The six auto columns of one row (levels only when read). Returns the rows changed.
 * A read that comes back without a value (quotes unavailable, no print yet) keeps the
 * stored one: last, gap, RVOL and levels each COALESCE, and while the stored gap stands
 * its note and time stay with it — a re-read with no quote once blanked the gap of a row
 * whose catalyst still said "Gap +32.8% pre-market". Never a trader column.
 */
function writeAuto(db: Database.Database, where: { sessionId: number; ticker?: string; uid?: string }, a: SipAuto): number {
  const sql = `UPDATE stocks_in_play SET last = COALESCE(?, last), gap_pct = COALESCE(?, gap_pct), rvol = COALESCE(?, rvol),
                 auto_note = CASE WHEN ? IS NULL AND gap_pct IS NOT NULL THEN auto_note ELSE ? END,
                 auto_at = CASE WHEN ? IS NULL AND gap_pct IS NOT NULL THEN auto_at ELSE ? END,
                 levels_auto_json = COALESCE(?, levels_auto_json)
               WHERE session_id = ? AND ${where.uid ? 'uid = ?' : 'ticker = ?'}`;
  return db.prepare(sql).run(a.last, a.gap_pct, a.rvol, a.gap_pct, a.note, a.gap_pct, a.at, a.levels ? JSON.stringify(a.levels) : null,
    where.sessionId, where.uid ?? where.ticker).changes;
}

// ── The read (create and refresh) ──

interface ReadRow { id: number; source_key: string }

function startRead(id: number, reason: 'create' | 'refresh', now: Date, by: string): Promise<void> {
  const running = reads.get(id);
  if (running) return running;
  refreshing.add(id);
  const p = track(doRead(id, reason, now, by)
    .catch((err) => console.warn(`[checklist] read of session ${id} failed:`, errText(err)))
    .finally(() => { refreshing.delete(id); reads.delete(id); }));
  reads.set(id, p);
  return p;
}

/** Read every source of the session (and, daily, the suggestions and SIP auto columns), then write once. */
async function doRead(id: number, reason: 'create' | 'refresh', now: Date, by: string): Promise<void> {
  const t0 = Date.now();
  const db = getDb();
  const s = sessionRow(id);
  if (!s) return;
  const errors: string[] = [];
  const at = now.toISOString();
  const rows = db.prepare(`
    SELECT r.id, i.source_key FROM checklist_responses r JOIN checklist_items i ON i.id = r.item_id
    WHERE r.session_id = ? AND i.source_key IS NOT NULL`).all(id) as ReadRow[];
  const keys = [...new Set(rows.map((r) => r.source_key))];
  const ctx: SourceContext = { kind: s.kind, sessionDate: s.session_date, now, reason };

  const sourcesPart = (async (): Promise<Map<string, AutoReading>> => {
    if (!keys.length) return new Map();
    try {
      const got = await withTimeout(readers.sources(keys, ctx), caps.sourcesMs);
      const out = new Map<string, AutoReading>();
      for (const k of keys) {
        const v = got instanceof Map ? got.get(k) : undefined;
        if (!v || typeof v !== 'object') { out.set(k, { asOf: at, error: 'no reading returned' }); errors.push(`${k}: no reading returned`); continue; }
        out.set(k, v);
        if (isAutoError(v)) errors.push(`${k}: ${v.error}`);
      }
      return out;
    } catch (err) {
      const msg = err instanceof ReadTimeout ? `readings ${err.message}` : `readings failed: ${errText(err)}`;
      errors.push(msg);
      return new Map(keys.map((k): [string, AutoReading] => [k, { asOf: at, error: msg }]));
    }
  })();

  // Daily only: suggestions first (they add tickers), then the SIP auto columns of every live row.
  const sipPart = (async (): Promise<{ suggestions: SipSuggestion[]; autos: Map<string, SipAuto> }> => {
    if (s.kind !== 'daily') return { suggestions: [], autos: new Map() };
    const existing = db.prepare('SELECT ticker, status, source FROM stocks_in_play WHERE session_id = ?').all(id) as { ticker: string; status: SipStatus; source: SipSource }[];
    const have = new Set(existing.map((r) => r.ticker.toUpperCase()));
    // The earlier reads' suggestions not yet accepted or dismissed, by source: this read's caps count them.
    const pending: Partial<Record<SipSource, number>> = {};
    for (const r of existing) if (r.status === 'suggested') pending[r.source] = (pending[r.source] ?? 0) + 1;
    const untriaged = existing.filter((r) => r.status === 'suggested').length;
    let suggestions: SipSuggestion[] = [];
    try {
      suggestions = cleanSuggestions(await withTimeout(readers.suggest(ctx, [...have], pending), caps.suggestMs), new Set(have), errors,
        MAX_SUGGESTIONS - untriaged);
    } catch (err) {
      errors.push(partError('suggest', err));
    }
    // What the suggestions cut short (a quote refresh still loading, sources not read in time), for the run's record.
    for (const n of suggestNotes(ctx)) errors.push(`suggest: ${n}`);
    const ask = [
      ...existing.filter((r) => r.status !== 'dismissed').map((r) => ({ ticker: r.ticker, levels: r.status === 'active' })),
      ...suggestions.map((x) => ({ ticker: x.ticker, levels: false })),
    ];
    let autos = new Map<string, SipAuto>();
    if (ask.length) {
      try {
        autos = cleanAutos(await withTimeout(readers.sipAuto(ask, ctx), caps.sipAutoMs), at);
      } catch (err) {
        errors.push(partError('sipAuto', err));
      }
    }
    return { suggestions, autos };
  })();

  const [readings, sip] = await Promise.all([sourcesPart, sipPart]);

  // Set inside the transaction callback (a cast keeps TypeScript from narrowing it to the initial value).
  let outcome = 'gone' as 'written' | 'locked' | 'gone';
  let added = 0;
  db.transaction(() => {
    const cur = db.prepare('SELECT locked_at FROM checklist_sessions WHERE id = ?').get(id) as { locked_at: string | null } | undefined;
    if (!cur) return;
    // Locked while the read ran: the readings stay as they were at the lock.
    if (cur.locked_at) { outcome = 'locked'; return; }
    const upd = db.prepare('UPDATE checklist_responses SET auto_value_json = ?, auto_at = ? WHERE id = ?');
    for (const r of rows) {
      const reading = readings.get(r.source_key);
      if (reading) upd.run(JSON.stringify(reading), at, r.id);
    }
    const ins = db.prepare(`
      INSERT OR IGNORE INTO stocks_in_play (uid, session_id, session_kind, session_date, ticker, status, source, source_detail_json,
                                            direction, catalyst, catalyst_kind, entry_plan, stop, stop_set_at, targets_json, setup_id, a_list,
                                            sort_order, created_at, updated_at)
      VALUES (?, ?, 'daily', ?, ?, 'suggested', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, ?, ?)`);
    sip.suggestions.forEach((x, i) => {
      added += ins.run(crypto.randomUUID(), id, s.session_date, x.ticker, x.source, JSON.stringify([{ source: x.source, reason: x.reason }]),
        x.direction, x.catalyst, x.catalyst_kind, x.entry_plan, x.stop, x.targets.length ? JSON.stringify(x.targets) : null,
        x.setup_id ?? null, 1000 + i, at, at).changes;
    });
    for (const [ticker, a] of sip.autos) writeAuto(db, { sessionId: id, ticker }, a);
    db.prepare('UPDATE checklist_sessions SET refreshed_at = ? WHERE id = ?').run(at, id);
    outcome = 'written';
  })();

  const n = keys.length;
  const e = keys.filter((k) => isAutoError(readings.get(k))).length;
  if (outcome === 'locked') {
    console.log(`[checklist] ${s.kind} ${s.session_date} read discarded: locked during the read`);
    errors.unshift('read discarded: locked during the read');
  } else if (outcome === 'written') {
    console.log(`[checklist] ${s.kind} ${s.session_date} read (${reason}): ${n} readings, ${e} errors, ${added} new suggestions in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  }
  recordRun({ kind: s.kind, date: s.session_date, action: reason, by, at: new Date().toISOString(), ms: Date.now() - t0, errors: errors.slice(0, 40) });
  if (outcome === 'gone') return;
  // Cleared before the message, so a client reloading on it sees the read finished.
  refreshing.delete(id);
  broadcastChecklist(s, 'refreshed');
}

// ── Create and refresh ──

const ADD_ROWS_SQL = `
  INSERT OR IGNORE INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key)
  SELECT ?, i.id, i.template_kind, ?, i.item_key FROM checklist_items i WHERE i.template_id = ? AND i.enabled = 1`;

/**
 * Create a session from its template (a response row per enabled item) and
 * read it: awaited with `wait` (cron, catch-up, tests), else in the
 * background (the view says `refreshing`). An existing session comes back as
 * it is, with no read. Concurrent calls for one kind and date share one call.
 */
export async function createSession(
  kind: ChecklistKind, date: string, opts: { createdBy: SessionCreatedBy; now?: Date; wait?: boolean },
): Promise<{ view: SessionView; created: boolean }> {
  const key = `${kind}|${date}`;
  const running = creating.get(key);
  if (running) return running;
  const p = (async () => {
    try { return await createOnce(kind, date, opts); } finally { creating.delete(key); }
  })();
  creating.set(key, p);
  return p;
}

async function createOnce(
  kind: ChecklistKind, date: string, opts: { createdBy: SessionCreatedBy; now?: Date; wait?: boolean },
): Promise<{ view: SessionView; created: boolean }> {
  const now = opts.now ?? clock();
  ensureChecklistSeeded();
  if (!isYmd(date)) throw new PlaybookError(400, 'session_date: must be YYYY-MM-DD');
  if (kind === 'daily' && !isTradingDay(date)) throw new PlaybookError(400, `${date} is not a trading day: no daily checklist`);
  if (kind === 'weekly' && weekday(date) !== 1) throw new PlaybookError(400, `a weekly checklist is dated its Monday (${date} isn't one)`);
  const tpl = templateOf(kind);
  const db = getDb();
  const at = now.toISOString();
  let id = 0;
  let created = false as boolean;
  db.transaction(() => {
    const info = db.prepare(`
      INSERT OR IGNORE INTO checklist_sessions (kind, session_date, template_id, template_version, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(kind, date, tpl.id, tpl.version, opts.createdBy, at, at);
    if (info.changes === 0) {
      id = (db.prepare('SELECT id FROM checklist_sessions WHERE kind = ? AND session_date = ?').get(kind, date) as { id: number }).id;
      return;
    }
    id = Number(info.lastInsertRowid);
    created = true;
    db.prepare(ADD_ROWS_SQL).run(id, date, tpl.id);
  })();
  if (!created) return { view: getSessionView(id, { now })!, created: false };
  console.log(`[checklist] ${kind} ${date} created (${opts.createdBy})`);
  broadcastChecklist({ id, kind, session_date: date }, 'created');
  const read = startRead(id, 'create', now, opts.createdBy);
  if (opts.wait) await read;
  return { view: getSessionView(id, { now })!, created: true };
}

/**
 * Re-read an editable session (409 when locked or past). Items enabled since
 * it was created get their rows first. A second call while a read runs gets
 * that read's view.
 */
export async function refreshSession(id: number, opts: { now?: Date; wait?: boolean; by?: string } = {}): Promise<SessionView> {
  const now = opts.now ?? clock();
  const s = mustSession(id);
  if (!isEditable(s, now)) throw new PlaybookError(409, 'session is locked or past: its readings stay as they were');
  const running = reads.get(id);
  if (running) {
    if (opts.wait) await running;
    return getSessionView(id, { now })!;
  }
  getDb().prepare(ADD_ROWS_SQL).run(id, s.session_date, s.template_id);
  const read = startRead(id, 'refresh', now, opts.by ?? 'manual');
  if (opts.wait) await read;
  return getSessionView(id, { now })!;
}

// ── The view ──

interface ViewRow {
  rid: number; item_id: number; item_key: string; auto_value_json: string | null; auto_at: string | null; user_value: string | null;
  note: string | null; checked_at: string | null; updated_at: string | null;
  section: ChecklistSection; label: string; help: string | null; item_type: ItemType; source_key: string | null; input_kind: InputKind;
  options_json: string | null; sort_order: number; enabled: number;
}

const VIEW_ROWS = `
  SELECT r.id AS rid, r.item_id, r.item_key, r.auto_value_json, r.auto_at, r.user_value, r.note, r.checked_at, r.updated_at,
         i.section, i.label, i.help, i.item_type, i.source_key, i.input_kind, i.options_json, i.sort_order, i.enabled
  FROM checklist_responses r JOIN checklist_items i ON i.id = r.item_id`;

const toItemView = (r: ViewRow): ItemView => ({
  item_key: r.item_key, section: r.section, label: r.label, help: r.help, item_type: r.item_type, source_key: r.source_key,
  input_kind: r.input_kind, options: optionsOf(r.options_json), sort_order: r.sort_order, enabled: r.enabled === 1,
  auto: parseJson<AutoReading>(r.auto_value_json), auto_at: r.auto_at, user_value: r.user_value, note: r.note,
  checked_at: r.checked_at, updated_at: r.updated_at,
});

const hasContent = (r: { user_value: string | null; note: string | null; checked_at: string | null }): boolean =>
  r.user_value != null || r.note != null || r.checked_at != null;

export function getSessionView(id: number, opts: { compact?: boolean; now?: Date } = {}): SessionView | null {
  const s = sessionRow(id);
  if (!s) return null;
  const now = opts.now ?? clock();
  const editable = isEditable(s, now);
  const rows = (getDb().prepare(`${VIEW_ROWS} WHERE r.session_id = ? ORDER BY i.section, i.sort_order, i.id`).all(id) as ViewRow[])
    .filter((r) => r.enabled === 1 || hasContent(r) || !editable);
  const items = rows.map(toItemView);
  const sip = s.kind === 'daily' ? sipRowsOf(id, opts.compact ? 'active' : undefined) : [];
  const aList = s.kind === 'daily'
    ? (getDb().prepare("SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ? AND status = 'active' AND a_list = 1").get(id) as { n: number }).n
    : 0;
  const aListMax = getSetting('aListMax');
  const rationale = parseJson<unknown>(s.ai_rationale_json);
  return {
    id: s.id,
    kind: s.kind,
    session_date: s.session_date,
    template_version: s.template_version,
    created_by: s.created_by,
    created_at: s.created_at,
    updated_at: s.updated_at,
    refreshed_at: s.refreshed_at,
    refreshing: refreshing.has(id),
    locked_at: s.locked_at,
    unlocked_at: s.unlocked_at,
    editable,
    user_bias: s.user_bias,
    user_conviction: s.user_conviction,
    game_plan: s.game_plan,
    ai: s.ai_bias && s.ai_at ? {
      bias: s.ai_bias,
      conviction: s.ai_conviction ?? 1,
      rationale: Array.isArray(rationale) ? rationale.filter((x): x is string => typeof x === 'string') : [],
      model: s.ai_model ?? '',
      at: s.ai_at,
      cost_usd: s.ai_cost_usd,
    } : null,
    review: {
      bias_correct: s.review_bias_correct,
      ai_correct: s.review_ai_correct,
      lesson: s.review_lesson,
      auto: (() => { const a = parseJson<unknown>(s.review_auto_json); return a && typeof a === 'object' && !Array.isArray(a) && (a as { v?: unknown }).v === 1 ? a as PostCloseAuto : null; })(),
    },
    sections: opts.compact ? [] : SECTIONS.map((section) => ({ section, title: SECTION_TITLES[section], items: items.filter((i) => i.section === section) })),
    sip,
    sip_warning: aList > aListMax ? `${aList} names on the A-list; your limit is ${aListMax}. A soft limit: nothing is refused.` : null,
    progress: { checked: items.filter((i) => i.checked_at != null).length, total: items.length },
  };
}

export function findSession(kind: ChecklistKind, date: string): SessionView | null {
  const s = findSessionRow(kind, date);
  return s ? getSessionView(s.id) : null;
}

/** Newest first. */
export function listSessions(q: { kind?: ChecklistKind; from?: string; to?: string; limit?: number }): SessionSummary[] {
  const limit = Math.min(Math.max(Math.trunc(q.limit ?? 60), 1), 400);
  return getDb().prepare(`
    SELECT id, kind, session_date, user_bias, user_conviction, ai_bias, locked_at, review_bias_correct, review_ai_correct
    FROM checklist_sessions
    WHERE (? IS NULL OR kind = ?) AND (? IS NULL OR session_date >= ?) AND (? IS NULL OR session_date <= ?)
    ORDER BY session_date DESC, kind LIMIT ?`)
    .all(q.kind ?? null, q.kind ?? null, q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null, limit) as SessionSummary[];
}

// ── Edits ──

function cleanConviction(v: unknown): number | null {
  const n = cleanNumber('user_conviction', v);
  if (n == null) return null;
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new PlaybookError(400, 'user_conviction: a whole number from 1 to 5');
  return n;
}

/** Bias, conviction and game plan (editable sessions only), and the post-close review (always). */
export function updateSession(id: number, raw: unknown): SessionView {
  const body = bodyObject(raw);
  const now = clock();
  const s = mustSession(id);
  const set: Record<string, unknown> = {};
  if ('user_bias' in body) set.user_bias = cleanEnum('user_bias', body.user_bias, BIASES);
  if ('user_conviction' in body) set.user_conviction = cleanConviction(body.user_conviction);
  if ('game_plan' in body) set.game_plan = cleanMarkdown('game_plan', body.game_plan);
  const morning = Object.keys(set).length > 0;
  if ('review_bias_correct' in body) set.review_bias_correct = cleanEnum('review_bias_correct', body.review_bias_correct, REVIEW_CALLS);
  if ('review_ai_correct' in body) set.review_ai_correct = cleanEnum('review_ai_correct', body.review_ai_correct, REVIEW_CALLS);
  if ('review_lesson' in body) set.review_lesson = cleanMarkdown('review_lesson', body.review_lesson);
  if (morning && !isEditable(s, now)) throw new PlaybookError(409, 'session is locked or past');
  const cols = Object.keys(set);
  if (!cols.length) return getSessionView(id, { now })!;
  // Column names are the constants above.
  getDb().prepare(`UPDATE checklist_sessions SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...cols.map((c) => set[c]), now.toISOString(), id);
  broadcastChecklist(s, 'updated');
  return getSessionView(id, { now })!;
}

interface ItemDef { id: number; template_id: number; section: ChecklistSection; input_kind: InputKind; options_json: string | null; enabled: number }

function cleanValue(item: ItemDef, v: unknown): string | null {
  switch (item.input_kind) {
    case 'none':
      if (v === null || v === undefined) return null;
      throw new PlaybookError(400, 'user_value: this item takes no input');
    case 'text':
      return cleanMarkdown('user_value', v);
    case 'choice':
      return cleanEnum('user_value', v, optionsOf(item.options_json) ?? []);
    case 'number': {
      const n = cleanNumber('user_value', v);
      return n == null ? null : String(n);
    }
  }
}

/** An item's value, note and mark. Morning sections need an editable session; section H (post-close) never does. */
export function updateItem(id: number, itemKey: string, raw: unknown): ItemView {
  const body = bodyObject(raw);
  const now = clock();
  const at = now.toISOString();
  const db = getDb();
  const s = mustSession(id);
  const item = db.prepare('SELECT id, template_id, section, input_kind, options_json, enabled FROM checklist_items WHERE template_kind = ? AND item_key = ?')
    .get(s.kind, itemKey) as ItemDef | undefined;
  if (!item) throw new PlaybookError(404, 'item not found');
  const editable = isEditable(s, now);
  if (!editable && item.section !== 'H') throw new PlaybookError(409, 'session is locked or past');
  const set: Record<string, unknown> = {};
  if ('user_value' in body) set.user_value = cleanValue(item, body.user_value);
  if ('note' in body) set.note = cleanMarkdown('note', body.note);
  if ('checked' in body) {
    if (typeof body.checked !== 'boolean') throw new PlaybookError(400, 'checked: true or false');
    set.checked_at = body.checked ? at : null;
  }
  db.transaction(() => {
    let row = db.prepare('SELECT id FROM checklist_responses WHERE session_id = ? AND item_id = ?').get(id, item.id) as { id: number } | undefined;
    if (!row) {
      // An item added to the template today: its row comes with the first edit. A post-close item's comes on
      // today's session after the lock too (the template save gives it one already); a past session takes no new items.
      const open = editable || (item.section === 'H' && isCurrentSession(s.kind, s.session_date, now));
      if (item.enabled !== 1 || !open) throw new PlaybookError(404, 'this session has no row for that item');
      db.prepare(`INSERT INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key) VALUES (?, ?, ?, ?, ?)`)
        .run(id, item.id, s.kind, s.session_date, itemKey);
      row = db.prepare('SELECT id FROM checklist_responses WHERE session_id = ? AND item_id = ?').get(id, item.id) as { id: number };
    }
    const cols = Object.keys(set);
    if (!cols.length) return;
    db.prepare(`UPDATE checklist_responses SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...cols.map((c) => set[c]), at, row.id);
    db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, id);
  })();
  const r = db.prepare(`${VIEW_ROWS} WHERE r.session_id = ? AND r.item_id = ?`).get(id, item.id) as ViewRow;
  return toItemView(r);
}

export function lockSession(id: number): SessionView {
  const now = clock();
  const s = mustSession(id);
  if (s.locked_at) throw new PlaybookError(409, 'session is already locked');
  if (!isEditable(s, now)) throw new PlaybookError(409, 'session is locked or past');
  const at = now.toISOString();
  getDb().prepare('UPDATE checklist_sessions SET locked_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
  broadcastChecklist(s, 'locked');
  return getSessionView(id, { now })!;
}

/**
 * Needs { confirm: true }, and today's or this week's session: a past one
 * stays as it was. Items enabled in the template while it was locked get
 * their rows now (a template save skips a locked session); their readings
 * come with the next read.
 */
export function unlockSession(id: number, raw: unknown): SessionView {
  const now = clock();
  const s = mustSession(id);
  if (bodyObject(raw).confirm !== true) throw new PlaybookError(400, 'confirm: send { confirm: true } to unlock');
  if (!isCurrentSession(s.kind, s.session_date, now)) throw new PlaybookError(409, 'past session: it stays as it was');
  if (!s.locked_at) throw new PlaybookError(409, 'session is not locked');
  const at = now.toISOString();
  const db = getDb();
  db.transaction(() => {
    db.prepare('UPDATE checklist_sessions SET locked_at = NULL, unlocked_at = ?, updated_at = ? WHERE id = ?').run(at, at, id);
    db.prepare(ADD_ROWS_SQL).run(id, s.session_date, s.template_id);
  })();
  broadcastChecklist(s, 'unlocked');
  return getSessionView(id, { now })!;
}

// ── Stocks in Play (daily sessions only) ──

function sipSession(id: number, now: Date): SessionRow {
  const s = mustSession(id);
  if (s.kind !== 'daily') throw new PlaybookError(404, 'no Stocks in Play on a weekly session');
  if (!isEditable(s, now)) throw new PlaybookError(409, 'session is locked or past');
  return s;
}

function cleanTicker(v: unknown): string {
  const t = typeof v === 'string' ? v.trim().toUpperCase() : '';
  if (!TICKER.test(t)) throw new PlaybookError(400, 'ticker: a symbol such as NVDA, BRK.B or /ES');
  return t;
}

/** The SipPatch fields present in `body`, as column values. A key present with null clears it. */
function cleanSipPatch(body: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const has = (k: string) => k in body;
  if (has('direction')) out.direction = cleanEnum('direction', body.direction, DIRECTIONS);
  if (has('catalyst')) out.catalyst = cleanLine('catalyst', body.catalyst, 300);
  if (has('catalyst_kind')) out.catalyst_kind = cleanEnum('catalyst_kind', body.catalyst_kind, CATALYST_KINDS);
  if (has('levels')) {
    const v = body.levels;
    if (v === null || v === undefined) out.levels_json = null;
    else {
      if (typeof v !== 'object' || Array.isArray(v)) throw new PlaybookError(400, 'levels: null, or { pdh, pdl, pdc, pmh, pml }');
      const o = v as Record<string, unknown>;
      const lv = Object.fromEntries((['pdh', 'pdl', 'pdc', 'pmh', 'pml'] as const).map((k) => [k, cleanNumber(`levels.${k}`, o[k])]));
      out.levels_json = JSON.stringify(lv);
    }
  }
  if (has('playbook_entry_uid')) {
    const uid = cleanLine('playbook_entry_uid', body.playbook_entry_uid, 100);
    if (uid && !getDb().prepare('SELECT 1 FROM playbook_entries WHERE uid = ?').get(uid)) throw new PlaybookError(400, 'playbook_entry_uid: no such entry');
    out.playbook_entry_uid = uid;
  }
  if (has('setup_id')) {
    const v = body.setup_id;
    if (v === null || v === undefined || v === '') out.setup_id = null;
    else {
      const sid = cleanId('setup_id', v);
      if (!setupExists(sid)) throw new PlaybookError(400, 'setup_id: no such setup');
      out.setup_id = sid;
    }
  }
  if (has('resembles_text')) out.resembles_text = cleanLine('resembles_text', body.resembles_text, 200);
  if (has('entry_plan')) out.entry_plan = cleanLine('entry_plan', body.entry_plan, 500);
  if (has('stop')) out.stop = cleanNumber('stop', body.stop);
  if (has('targets')) {
    const v = body.targets;
    if (v === null || v === undefined) out.targets_json = null;
    else {
      if (!Array.isArray(v) || v.length > MAX_TARGETS) throw new PlaybookError(400, `targets: a list of at most ${MAX_TARGETS} prices`);
      const t = v.map((x, i) => {
        const n = cleanNumber(`targets[${i}]`, x);
        if (n == null) throw new PlaybookError(400, `targets[${i}]: must be a number`);
        return n;
      });
      out.targets_json = t.length ? JSON.stringify(t) : null;
    }
  }
  if (has('size')) out.size = cleanLine('size', body.size, 60);
  if (has('invalidation')) out.invalidation = cleanLine('invalidation', body.invalidation, 500);
  if (has('a_list')) {
    const v = body.a_list;
    if (v !== null && typeof v !== 'boolean') throw new PlaybookError(400, 'a_list: true or false');
    out.a_list = v ? 1 : 0;
  }
  return out;
}

const nextActiveOrder = (db: Database.Database, sessionId: number): number =>
  (db.prepare("SELECT COALESCE(MAX(sort_order), 0) + 10 AS n FROM stocks_in_play WHERE session_id = ? AND status = 'active'").get(sessionId) as { n: number }).n;

/**
 * Apply a patch to a row, turning it active when `activate` (an accept, or an
 * edit of a suggestion). stop_set_at is the server's: a changed stop, or a row
 * turning active, sets it to now when the row then has a stop, else NULL.
 * Returns whether the row turned active.
 */
function writeSip(db: Database.Database, sessionId: number, row: SipDbRow, patch: Record<string, unknown>, activate: boolean, at: string): boolean {
  const cols: Record<string, unknown> = { ...patch };
  const turnsActive = activate && row.status !== 'active';
  const stop = 'stop' in patch ? (patch.stop as number | null) : row.stop;
  if (turnsActive) {
    cols.status = 'active';
    cols.sort_order = nextActiveOrder(db, sessionId);
    cols.stop_set_at = stop != null ? at : null;
  } else if ('stop' in patch && stop !== row.stop) {
    cols.stop_set_at = stop != null ? at : null;
  }
  cols.updated_at = at;
  const names = Object.keys(cols);
  db.prepare(`UPDATE stocks_in_play SET ${names.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...names.map((c) => cols[c]), row.id);
  db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, sessionId);
  return turnsActive;
}

const rawSip = (db: Database.Database, sessionId: number, where: { uid?: string; ticker?: string }): SipDbRow | undefined =>
  db.prepare(`SELECT * FROM stocks_in_play WHERE session_id = ? AND ${where.uid ? 'uid' : 'ticker'} = ?`).get(sessionId, where.uid ?? where.ticker) as SipDbRow | undefined;

/**
 * A row turned active gets its auto columns and levels read now, in the
 * background, rather than at the next refresh: written only while the session
 * is unlocked and the row still exists.
 */
function activationRead(s: SessionRow, uid: string, ticker: string): void {
  const now = clock();
  const ctx: SourceContext = { kind: 'daily', sessionDate: s.session_date, now, reason: 'refresh' };
  track((async () => {
    try {
      const got = cleanAutos(await withTimeout(readers.sipAuto([{ ticker, levels: true }], ctx), caps.sipAutoMs), now.toISOString());
      const a = got.get(ticker);
      if (!a) return;
      const db = getDb();
      let wrote = false as boolean;
      db.transaction(() => {
        const cur = db.prepare('SELECT locked_at FROM checklist_sessions WHERE id = ?').get(s.id) as { locked_at: string | null } | undefined;
        if (!cur || cur.locked_at) return;
        wrote = writeAuto(db, { sessionId: s.id, uid }, a) > 0;
      })();
      if (wrote) broadcastChecklist(s, 'sip');
    } catch (err) {
      console.warn(`[checklist] ${s.session_date} ${ticker}: levels not read: ${partError('sipAuto', err)}`);
    }
  })());
}

/** Add a ticker by hand, or turn its suggested or dismissed row active with the patch (created: false). 409 { uid } when already active. */
export function addSip(id: number, raw: unknown): { row: SipRow; created: boolean } {
  const now = clock();
  const at = now.toISOString();
  const body = bodyObject(raw);
  const s = sipSession(id, now);
  const ticker = cleanTicker(body.ticker);
  const { ticker: _ticker, ...rest } = body;
  const patch = cleanSipPatch(rest);
  const db = getDb();
  let uid = '';
  let created = false as boolean;
  db.transaction(() => {
    const old = rawSip(db, id, { ticker });
    if (old?.status === 'active') throw new PlaybookError(409, `${ticker} is already in play`, { uid: old.uid });
    if (old) { uid = old.uid; writeSip(db, id, old, patch, true, at); return; }
    uid = crypto.randomUUID();
    const cols: Record<string, unknown> = {
      uid, session_id: id, session_kind: 'daily', session_date: s.session_date, ticker, status: 'active', source: 'user',
      source_detail_json: JSON.stringify([{ source: 'user', reason: 'added by hand' }]),
      a_list: 0, ...patch,
      stop_set_at: patch.stop != null ? at : null,
      sort_order: nextActiveOrder(db, id), created_at: at, updated_at: at,
    };
    const names = Object.keys(cols);
    db.prepare(`INSERT INTO stocks_in_play (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((c) => cols[c]));
    db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, id);
    created = true;
  })();
  broadcastChecklist(s, 'sip');
  activationRead(s, uid, ticker);
  return { row: sipByUid(id, uid), created };
}

/** Edit a row's plan; editing a suggestion accepts it. */
export function updateSip(id: number, uid: string, raw: unknown): SipRow {
  const now = clock();
  const body = bodyObject(raw);
  const s = sipSession(id, now);
  const patch = cleanSipPatch(body);
  const db = getDb();
  let activated = false as boolean;
  let ticker = '';
  db.transaction(() => {
    const row = rawSip(db, id, { uid });
    if (!row) throw new PlaybookError(404, 'Stocks in Play row not found');
    ticker = row.ticker;
    activated = writeSip(db, id, row, patch, true, now.toISOString());
  })();
  broadcastChecklist(s, 'sip');
  if (activated) activationRead(s, uid, ticker);
  return sipByUid(id, uid);
}

/** Accept (active) or dismiss a row. */
export function setSipStatus(id: number, uid: string, status: 'active' | 'dismissed'): SipRow {
  const now = clock();
  const at = now.toISOString();
  const s = sipSession(id, now);
  const db = getDb();
  let activated = false as boolean;
  let ticker = '';
  let changed = false as boolean;
  db.transaction(() => {
    const row = rawSip(db, id, { uid });
    if (!row) throw new PlaybookError(404, 'Stocks in Play row not found');
    ticker = row.ticker;
    if (row.status === status) return;
    changed = true;
    if (status === 'active') { activated = writeSip(db, id, row, {}, true, at); return; }
    db.prepare("UPDATE stocks_in_play SET status = 'dismissed', updated_at = ? WHERE id = ?").run(at, row.id);
    db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, id);
  })();
  if (changed) broadcastChecklist(s, 'sip');
  if (activated) activationRead(s, uid, ticker);
  return sipByUid(id, uid);
}

/** Delete a row added by hand; any other row (a suggestion's) is dismissed instead, so it isn't suggested again. */
export function removeSip(id: number, uid: string): { ok: true; dismissed: boolean } {
  const now = clock();
  const at = now.toISOString();
  const s = sipSession(id, now);
  const db = getDb();
  let dismissed = false as boolean;
  db.transaction(() => {
    const row = rawSip(db, id, { uid });
    if (!row) throw new PlaybookError(404, 'Stocks in Play row not found');
    if (row.source === 'user') db.prepare('DELETE FROM stocks_in_play WHERE id = ?').run(row.id);
    else {
      dismissed = true;
      if (row.status !== 'dismissed') db.prepare("UPDATE stocks_in_play SET status = 'dismissed', updated_at = ? WHERE id = ?").run(at, row.id);
    }
    db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, id);
  })();
  broadcastChecklist(s, 'sip');
  return { ok: true, dismissed };
}

/** Put the active rows in the order given (10, 20, …); active rows left out keep their order after them. */
export function reorderSip(id: number, raw: unknown): SipRow[] {
  const now = clock();
  const at = now.toISOString();
  const s = sipSession(id, now);
  const uids = bodyObject(raw).uids;
  if (!Array.isArray(uids) || uids.some((u) => typeof u !== 'string' || !u)) throw new PlaybookError(400, 'uids: the active rows\' uids, in order');
  if (new Set(uids).size !== uids.length) throw new PlaybookError(400, 'uids: a row listed twice');
  const db = getDb();
  db.transaction(() => {
    const active = db.prepare("SELECT id, uid, sort_order FROM stocks_in_play WHERE session_id = ? AND status = 'active' ORDER BY sort_order, id")
      .all(id) as { id: number; uid: string; sort_order: number }[];
    const byUid = new Map(active.map((r) => [r.uid, r]));
    for (const u of uids as string[]) if (!byUid.has(u)) throw new PlaybookError(400, `uids: ${u} is not an active row of this session`);
    const listed = new Set(uids as string[]);
    const ordered = [...(uids as string[]).map((u) => byUid.get(u)!), ...active.filter((r) => !listed.has(r.uid))];
    const upd = db.prepare('UPDATE stocks_in_play SET sort_order = ?, updated_at = ? WHERE id = ?');
    let changed = 0;
    ordered.forEach((r, i) => {
      if (r.sort_order === (i + 1) * 10) return;
      upd.run((i + 1) * 10, at, r.id);
      changed++;
    });
    if (changed) db.prepare('UPDATE checklist_sessions SET updated_at = ? WHERE id = ?').run(at, id);
  })();
  broadcastChecklist(s, 'sip');
  return sipRowsOf(id, 'active');
}

// ── Today ──

export async function todayResponse(opts: { now?: Date; compact?: boolean } = {}): Promise<TodayResponse> {
  const now = opts.now ?? clock();
  const { ymd: today, minutes } = etClock(now);
  const tradingDay = isTradingDay(today);
  const daily = findSessionRow('daily', today);
  const weekly = findSessionRow('weekly', weekOf(now).monday);
  const view = { compact: opts.compact, now };
  const st = getAllSettings();
  let discipline: TodayResponse['discipline'] = null;
  try {
    discipline = disciplineDayState(now);
  } catch (err) {
    console.warn('[checklist] discipline day state unavailable:', errText(err));
  }
  return {
    today,
    trading_day: tradingDay,
    now: now.toISOString(),
    daily: daily ? getSessionView(daily.id, view) : null,
    weekly: weekly ? getSessionView(weekly.id, view) : null,
    next_daily: daily ? null : etWallToUtcIso(tradingDay && minutes < 450 ? today : nextTradingDay(today), '07:30'),
    daily_due: dueSessions(now, (k, d) => findSessionRow(k, d) != null).some((d) => d.kind === 'daily' && d.date === today),
    limits: {
      dailyLossCap: st.dailyLossCap, riskUnitUsd: st.riskUnitUsd, maxTradesPerDay: st.maxTradesPerDay, givebackPct: st.givebackPct,
      givebackMinPeak: st.givebackMinPeak, aListMax: st.aListMax, nearStopPct: st.nearStopPct, checklistAutoAiBias: st.checklistAutoAiBias,
    },
    discipline,
  };
}

// A template save adds rows to today's (this week's) session, locked or not: a locked one takes only section H's
// (templates.ts; it can't import this file back).
setOpenSessionsSource((kind: ChecklistKind, db: Database.Database): OpenSession[] => {
  const now = clock();
  const date = kind === 'daily' ? etToday(now) : weekOf(now).monday;
  const r = db.prepare('SELECT id, kind, session_date, locked_at FROM checklist_sessions WHERE kind = ? AND session_date = ?')
    .get(kind, date) as { id: number; kind: ChecklistKind; session_date: string; locked_at: string | null } | undefined;
  return r ? [{ id: r.id, kind: r.kind, session_date: r.session_date, locked: r.locked_at != null }] : [];
});
