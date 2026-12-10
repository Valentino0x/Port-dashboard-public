/**
 * Earnings dates for JACK — the screener's days-to-earnings column and
 * days_to_er formula field, the Profile panel's next report + reaction
 * history, chart markers, and the "held name reports next session" alert.
 *
 * Source: Nasdaq's public earnings calendar (the JSON behind
 * nasdaq.com/market-activity/earnings), one request per calendar day listing
 * every company reporting that day, with the report time (pre-market / after
 * hours / not supplied) and the EPS consensus — past days also carry the
 * actual EPS and the surprise. No key; it's undocumented, so a failed day is
 * retried on the next run and the stored dates stay in place meanwhile.
 *
 * Fetch plan: the next FORWARD_DAYS are refetched daily (companies confirm and
 * move dates), the next week every few hours; past days back to BACKFILL_DAYS
 * once, then once more after they're final (actual EPS lands after the
 * report), newest first so recent quarters' reactions fill in first.
 *
 * data/earnings.json ({ "SEI": "2026-11-02" }, optionally "2026-11-02 amc")
 * — the file Doji & Coil already reads — overrides Nasdaq's next date.
 */
import fs from 'fs';
import path from 'path';
import { getDb } from '../db/schema';
import { getBars } from '../db/ideas';
import { DailyBar } from '../ideas/types';
import { etClock, isTradingDay, prevTradingDay } from '../util/market-hours';
import { nasdaqGet, normalizeNasdaqSymbol } from './meta';

export type ReportTime = 'bmo' | 'amc' | null;

export interface EarningsRow {
  symbol: string;
  date: string;
  time: ReportTime;
  fiscalQuarter: string | null;
  epsForecast: number | null;
  epsActual: number | null;
  surprisePct: number | null;
}

export interface NextEarnings {
  date: string;
  time: ReportTime;
  /** Calendar days from today (ET); 0 = reports today. */
  days: number;
  /** The last session a position can be changed before the report. */
  lastSession: string;
  fiscalQuarter: string | null;
  epsForecast: number | null;
  source: 'nasdaq' | 'manual';
}

export const FORWARD_DAYS = 75;
/** ≈ 8 quarters back, so the reaction history has a real average. */
export const BACKFILL_DAYS = 740;
const NEAR_DAYS = 7;
const NEAR_STALE_MS = 6 * 3_600_000;
const FAR_STALE_MS = 20 * 3_600_000;
/** Spacing between calendar requests — one per day of calendar, so a full backfill is a few hundred. */
const GAP_MS = 1_200;
const MAX_CONSECUTIVE_FAILS = 5;
const RUN_EVERY_MS = 3 * 3_600_000;

const OVERRIDE_JSON = path.resolve(__dirname, '../../data/earnings.json');

// ── Parsing ──────────────────────────────────────────────────────────────────

interface NasdaqEarningsRow {
  symbol?: string;
  time?: string;
  fiscalQuarterEnding?: string;
  epsForecast?: string;
  eps?: string;
  surprise?: string;
}

export function parseReportTime(s: string | undefined): ReportTime {
  const t = (s ?? '').toLowerCase();
  if (t.includes('pre-market')) return 'bmo';
  if (t.includes('after-hours')) return 'amc';
  return null;
}

/** "$4.85" → 4.85, "($0.12)" / "$-0.12" → −0.12, "" / "N/A" → null. */
export function parseEps(s: string | undefined): number | null {
  const raw = (s ?? '').trim();
  if (!raw) return null;
  const neg = /^\(.*\)$/.test(raw);
  const n = Number(raw.replace(/[$,()\s]/g, ''));
  if (!Number.isFinite(n) || raw.replace(/[$,()\s.-]/g, '') === '') return null;
  return neg ? -Math.abs(n) : n;
}

/** One calendar day's response → rows (deduplicated by symbol). */
export function parseCalendarDay(date: string, json: unknown): EarningsRow[] {
  const rows = (json as { data?: { rows?: NasdaqEarningsRow[] | null } } | null)?.data?.rows ?? [];
  const out = new Map<string, EarningsRow>();
  for (const r of rows) {
    if (!r?.symbol) continue;
    const symbol = normalizeNasdaqSymbol(r.symbol);
    if (!symbol || out.has(symbol)) continue;
    const surprise = Number(String(r.surprise ?? '').replace(/[%,\s]/g, ''));
    out.set(symbol, {
      symbol,
      date,
      time: parseReportTime(r.time),
      fiscalQuarter: r.fiscalQuarterEnding?.trim() || null,
      epsForecast: parseEps(r.epsForecast),
      epsActual: parseEps(r.eps),
      surprisePct: r.surprise !== undefined && r.surprise.trim() !== '' && Number.isFinite(surprise) ? surprise : null,
    });
  }
  return [...out.values()];
}

// ── Dates ────────────────────────────────────────────────────────────────────

export const addDays = (ymd: string, n: number): string =>
  new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);

/**
 * The last session a position can be changed before a report: the report
 * day itself for an after-the-close report on a session day, otherwise the
 * session before it (pre-market, time not supplied — assume the earlier —
 * or a report on a weekend / holiday).
 */
export function lastSessionBefore(date: string, time: ReportTime): string {
  if (time === 'amc' && isTradingDay(date)) return date;
  return prevTradingDay(date);
}

/**
 * Which calendar days to (re)fetch, in order: the forward window earliest
 * first (so a company that moved later is cleared from its old day first),
 * then past days newest first. A past day is final once fetched two days
 * after it; one fetched earlier (while it was ahead) gets one more fetch.
 */
export function daysToFetch(today: string, fetched: Map<string, string>, nowMs: number): string[] {
  const out: string[] = [];
  for (let i = 0; i <= FORWARD_DAYS; i++) {
    const d = addDays(today, i);
    const at = fetched.get(d);
    const stale = i <= NEAR_DAYS ? NEAR_STALE_MS : FAR_STALE_MS;
    if (!at || nowMs - Date.parse(at) > stale) out.push(d);
  }
  for (let i = 1; i <= BACKFILL_DAYS; i++) {
    const d = addDays(today, -i);
    const at = fetched.get(d);
    if (!at || at.slice(0, 10) < addDays(d, 2)) out.push(d);
  }
  return out;
}

// ── Store ────────────────────────────────────────────────────────────────────

interface DbRow {
  symbol: string;
  date: string;
  time: string | null;
  fiscal_quarter: string | null;
  eps_forecast: number | null;
  eps_actual: number | null;
  surprise_pct: number | null;
}

const fromDb = (r: DbRow): EarningsRow => ({
  symbol: r.symbol,
  date: r.date,
  time: r.time === 'bmo' || r.time === 'amc' ? r.time : null,
  fiscalQuarter: r.fiscal_quarter,
  epsForecast: r.eps_forecast,
  epsActual: r.eps_actual,
  surprisePct: r.surprise_pct,
});

/**
 * Replace one calendar day's rows (a company that moved off the day drops
 * out). Nasdaq lists past days mostly as "time not supplied" even when it
 * gave the time while the day was ahead, so a known time survives a refetch
 * that drops it.
 */
export function storeDay(date: string, rows: EarningsRow[], now = new Date()): void {
  const db = getDb();
  const ins = db.prepare(`
    INSERT OR REPLACE INTO jack_earnings (symbol, date, time, fiscal_quarter, eps_forecast, eps_actual, surprise_pct)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    const known = new Map((db.prepare('SELECT symbol, time FROM jack_earnings WHERE date = ? AND time IS NOT NULL').all(date) as { symbol: string; time: string }[])
      .map((r) => [r.symbol, r.time]));
    db.prepare('DELETE FROM jack_earnings WHERE date = ?').run(date);
    for (const r of rows) ins.run(r.symbol, date, r.time ?? known.get(r.symbol) ?? null, r.fiscalQuarter, r.epsForecast, r.epsActual, r.surprisePct);
    db.prepare('INSERT OR REPLACE INTO jack_earnings_days (date, rows, fetched_at) VALUES (?, ?, ?)').run(date, rows.length, now.toISOString());
  })();
  nextCache = null;
}

function fetchedDays(): Map<string, string> {
  const rows = getDb().prepare('SELECT date, fetched_at FROM jack_earnings_days').all() as { date: string; fetched_at: string }[];
  return new Map(rows.map((r) => [r.date, r.fetched_at]));
}

/** Reports on/before `before` (exclusive), newest first. */
export function pastReports(symbol: string, before: string, limit = 12): EarningsRow[] {
  return (getDb().prepare('SELECT * FROM jack_earnings WHERE symbol = ? AND date < ? ORDER BY date DESC LIMIT ?')
    .all(symbol, before, limit) as DbRow[]).map(fromDb);
}

// ── Manual overrides (data/earnings.json) ────────────────────────────────────

let overrides: { mtimeMs: number; checkedAt: number; map: Map<string, { date: string; time: ReportTime }> } | null = null;
/** Rows look up every tracked symbol per build — stat the file at most this often. */
const OVERRIDE_CHECK_MS = 30_000;

export function parseOverrides(json: unknown): Map<string, { date: string; time: ReportTime }> {
  const out = new Map<string, { date: string; time: ReportTime }>();
  if (!json || typeof json !== 'object' || Array.isArray(json)) return out;
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    const m = typeof v === 'string' ? /^(\d{4}-\d{2}-\d{2})(?:\s+(bmo|amc))?$/i.exec(v.trim()) : null;
    if (m) out.set(k.toUpperCase(), { date: m[1], time: (m[2]?.toLowerCase() as ReportTime) ?? null });
  }
  return out;
}

function overrideMap(): Map<string, { date: string; time: ReportTime }> {
  if (overrides && Date.now() - overrides.checkedAt < OVERRIDE_CHECK_MS) return overrides.map;
  try {
    const st = fs.statSync(OVERRIDE_JSON);
    if (!overrides || overrides.mtimeMs !== st.mtimeMs) {
      overrides = { mtimeMs: st.mtimeMs, checkedAt: Date.now(), map: parseOverrides(JSON.parse(fs.readFileSync(OVERRIDE_JSON, 'utf8'))) };
    }
    overrides.checkedAt = Date.now();
  } catch {
    // Absent or malformed: no overrides.
    overrides = { mtimeMs: -1, checkedAt: Date.now(), map: new Map() };
  }
  return overrides.map;
}

// ── Lookups ──────────────────────────────────────────────────────────────────

let nextCache: { at: number; today: string; map: Map<string, EarningsRow> } | null = null;
const NEXT_TTL_MS = 10 * 60_000;

function nextReports(today: string): Map<string, EarningsRow> {
  if (nextCache && nextCache.today === today && Date.now() - nextCache.at < NEXT_TTL_MS) return nextCache.map;
  const rows = getDb().prepare(`
    SELECT e.* FROM jack_earnings e
    JOIN (SELECT symbol, MIN(date) AS d FROM jack_earnings WHERE date >= ? GROUP BY symbol) m
      ON m.symbol = e.symbol AND m.d = e.date
  `).all(today) as DbRow[];
  const map = new Map(rows.map((r) => [r.symbol, fromDb(r)]));
  nextCache = { at: Date.now(), today, map };
  return map;
}

/** The next report on/after today (ET), the manual file winning over Nasdaq. */
export function nextEarnings(symbol: string, today = etClock().ymd): NextEarnings | null {
  const sym = symbol.toUpperCase();
  const manual = overrideMap().get(sym);
  if (manual && manual.date >= today) {
    const n = nextReports(today).get(sym);
    const same = n && n.date === manual.date;
    return {
      date: manual.date,
      time: manual.time ?? (same ? n.time : null),
      days: daysBetween(today, manual.date),
      lastSession: lastSessionBefore(manual.date, manual.time ?? (same ? n.time : null)),
      fiscalQuarter: same ? n.fiscalQuarter : null,
      epsForecast: same ? n.epsForecast : null,
      source: 'manual',
    };
  }
  const n = nextReports(today).get(sym);
  if (!n) return null;
  return {
    date: n.date,
    time: n.time,
    days: daysBetween(today, n.date),
    lastSession: lastSessionBefore(n.date, n.time),
    fiscalQuarter: n.fiscalQuarter,
    epsForecast: n.epsForecast,
    source: 'nasdaq',
  };
}

/** Symbols (from `among`) reporting within `days` calendar days. */
export function reportingWithin(among: string[], days: number, today = etClock().ymd): string[] {
  return among.filter((s) => {
    const n = nextEarnings(s, today);
    return n !== null && n.days <= days;
  }).sort((a, b) => (nextEarnings(a, today)!.date < nextEarnings(b, today)!.date ? -1 : 1));
}

// ── Reactions ────────────────────────────────────────────────────────────────

export interface EarningsReaction {
  date: string;
  time: ReportTime;
  /** The session the market reacted in (the gap). */
  session: string;
  /** True when the report time wasn't supplied and the session was picked by the larger gap. */
  inferred: boolean;
  /** Open vs the prior close, %. */
  gapPct: number;
  /** Close vs the prior close, %. */
  movePct: number;
  fiscalQuarter: string | null;
  epsActual: number | null;
  epsForecast: number | null;
  surprisePct: number | null;
}

/** First bar index with date ≥ d (or > d when strict); −1 when none. */
function barAt(bars: DailyBar[], d: string, strict: boolean): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (strict ? bars[mid].date > d : bars[mid].date >= d) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

/**
 * The bar the market reacted in: the report day for a pre-market report,
 * the next session for after-the-close; with no time supplied, whichever of
 * the two gapped more. Null when the bars don't cover it (or it's > 5
 * calendar days out — a hole in the bar history, not a reaction).
 */
export function reactionIndex(bars: DailyBar[], date: string, time: ReportTime): { i: number; inferred: boolean } | null {
  const ok = (i: number) => i >= 1 && i < bars.length && daysBetween(date, bars[i].date) <= 5;
  if (time === 'bmo') { const i = barAt(bars, date, false); return ok(i) ? { i, inferred: false } : null; }
  if (time === 'amc') { const i = barAt(bars, date, true); return ok(i) ? { i, inferred: false } : null; }
  const a = barAt(bars, date, false);
  if (!ok(a)) return null;
  // A report on a non-session day reacts in the next session, whatever its time.
  if (bars[a].date !== date || !ok(a + 1)) return { i: a, inferred: bars[a].date === date };
  const gap = (i: number) => Math.abs(bars[i].open / bars[i - 1].close - 1);
  return { i: gap(a + 1) > gap(a) ? a + 1 : a, inferred: true };
}

export function earningsReactions(bars: DailyBar[], reports: EarningsRow[]): EarningsReaction[] {
  const out: EarningsReaction[] = [];
  for (const r of reports) {
    const hit = reactionIndex(bars, r.date, r.time);
    if (!hit) continue;
    const b = bars[hit.i], prev = bars[hit.i - 1].close;
    if (!(prev > 0)) continue;
    out.push({
      date: r.date,
      time: r.time,
      session: b.date,
      inferred: hit.inferred,
      gapPct: (b.open / prev - 1) * 100,
      movePct: (b.close / prev - 1) * 100,
      fiscalQuarter: r.fiscalQuarter,
      epsActual: r.epsActual,
      epsForecast: r.epsForecast,
      surprisePct: r.surprisePct,
    });
  }
  return out;
}

/** Mean absolute reaction-day move over the newest `n` reactions. */
export function avgAbsMove(reactions: EarningsReaction[], n = 8): { mean: number | null; n: number } {
  const xs = reactions.slice(0, n).map((r) => Math.abs(r.movePct));
  return { mean: xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null, n: xs.length };
}

export interface EarningsView {
  symbol: string;
  next: NextEarnings | null;
  /** Newest first. */
  reactions: EarningsReaction[];
  avgMove: { mean: number | null; n: number };
  /** Reports in the store with no reaction (bars missing). */
  unmatched: number;
  coverage: { from: string | null; days: number };
}

/** Bars for reaction history: 2+ years of completed sessions, plus today's developing bar when given. */
function reactionBars(symbol: string, developing: DailyBar | null): DailyBar[] {
  const bars = getBars(symbol, 560);
  if (developing && (!bars.length || developing.date > bars[bars.length - 1].date)) bars.push(developing);
  return bars;
}

export function earningsView(symbol: string, developing: DailyBar | null = null, today = etClock().ymd): EarningsView {
  const sym = symbol.toUpperCase();
  // Today's report counts as history once its reaction session has a bar.
  const reports = pastReports(sym, addDays(today, 1), 12);
  const reactions = earningsReactions(reactionBars(sym, developing), reports);
  const cov = getDb().prepare('SELECT MIN(date) AS d, COUNT(*) AS n FROM jack_earnings_days WHERE date < ?').get(today) as { d: string | null; n: number };
  return {
    symbol: sym,
    next: nextEarnings(sym, today),
    reactions,
    avgMove: avgAbsMove(reactions),
    unmatched: reports.filter((r) => r.date < today).length - reactions.filter((r) => r.date < today).length,
    coverage: { from: cov.d, days: cov.n },
  };
}

/** Report sessions to mark on a chart: the reaction bar's date per report since `from`. */
export function chartEarnings(symbol: string, bars: DailyBar[], from: string, today = etClock().ymd): (EarningsReaction & { label: string })[] {
  const reports = (getDb().prepare('SELECT * FROM jack_earnings WHERE symbol = ? AND date >= ? AND date <= ? ORDER BY date DESC')
    .all(symbol.toUpperCase(), from, today) as DbRow[]).map(fromDb);
  return earningsReactions(bars, reports).map((r) => ({ ...r, label: reportLabel(r.date, r.time) }));
}

// ── Labels ───────────────────────────────────────────────────────────────────

const weekday = (ymd: string) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const md = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const timeText = (t: ReportTime) => (t === 'bmo' ? 'before the open' : t === 'amc' ? 'after the close' : 'time not supplied');

export function reportLabel(date: string, time: ReportTime): string {
  return `${weekday(date)} ${md(date)} ${timeText(time)}`;
}

/** "today after the close", "tomorrow before the open", "Mon 11/9 before the open". */
export function whenText(date: string, time: ReportTime, today: string): string {
  const d = daysBetween(today, date);
  const day = d === 0 ? 'today' : d === 1 ? 'tomorrow' : `${weekday(date)} ${md(date)}`;
  return `${day} ${timeText(time)}`;
}

// ── Fetch loop ───────────────────────────────────────────────────────────────

export interface EarningsStatus {
  running: boolean;
  lastRunAt: string | null;
  lastDoneAt: string | null;
  fetchedThisRun: number;
  pending: number;
  daysStored: number;
  lastError: string | null;
}

const status: EarningsStatus = { running: false, lastRunAt: null, lastDoneAt: null, fetchedThisRun: 0, pending: 0, daysStored: 0, lastError: null };

export function earningsStatus(): EarningsStatus {
  try {
    status.daysStored = (getDb().prepare('SELECT COUNT(*) AS n FROM jack_earnings_days').get() as { n: number }).n;
  } catch { /* DB not ready */ }
  return { ...status };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function fetchCalendarDay(date: string): Promise<EarningsRow[]> {
  return parseCalendarDay(date, await nasdaqGet<unknown>(`/calendar/earnings?date=${date}`, 30_000));
}

/** Fetch every planned day, paced; stops early after repeated failures (the next run retries). */
export async function refreshEarnings(): Promise<{ fetched: number; failed: number } | null> {
  if (status.running) return null;
  status.running = true;
  status.lastRunAt = new Date().toISOString();
  status.fetchedThisRun = 0;
  let fetched = 0, failed = 0, streak = 0;
  try {
    const plan = daysToFetch(etClock().ymd, fetchedDays(), Date.now());
    status.pending = plan.length;
    for (const d of plan) {
      try {
        storeDay(d, await fetchCalendarDay(d));
        fetched++;
        streak = 0;
        status.fetchedThisRun = fetched;
      } catch (err) {
        failed++;
        status.lastError = `${d}: ${String(err)}`;
        if (++streak >= MAX_CONSECUTIVE_FAILS) {
          console.warn(`[jack] earnings calendar: ${streak} failures in a row, stopping until the next run (${status.lastError})`);
          break;
        }
      }
      status.pending--;
      await sleep(GAP_MS);
    }
    status.lastDoneAt = new Date().toISOString();
    if (fetched) console.log(`[jack] earnings calendar: ${fetched} day(s) fetched${failed ? `, ${failed} failed` : ''}`);
    return { fetched, failed };
  } finally {
    status.running = false;
  }
}

// ── Held-name alert ──────────────────────────────────────────────────────────

/** Not before 8:00 AM ET, so the alert lands with the morning prep, not overnight. */
const ALERT_FROM_MIN = 8 * 60;

/** True on the morning of the last session before a report. */
export function earningsAlertDue(next: NextEarnings, today: string, minutes: number): boolean {
  return isTradingDay(today) && minutes >= ALERT_FROM_MIN && next.lastSession === today;
}

type Emit = (a: { kind: string; title: string; body?: string; severity?: 'info' | 'warn' | 'critical'; dedupeKey?: string }) => unknown;

export function checkHeldEarnings(held: string[], emit: Emit, now = new Date()): string[] {
  const { ymd, minutes } = etClock(now);
  const fired: string[] = [];
  for (const sym of [...new Set(held.map((s) => s.toUpperCase()))]) {
    const next = nextEarnings(sym, ymd);
    if (!next || !earningsAlertDue(next, ymd, minutes)) continue;
    const avg = avgAbsMove(earningsReactions(getBars(sym, 560), pastReports(sym, ymd, 8)));
    const r = emit({
      kind: 'earnings-soon',
      severity: 'warn',
      title: `${sym} reports ${whenText(next.date, next.time, ymd)}`,
      body: [
        'Today is the last session before the report.',
        avg.mean !== null ? `Average reaction-day move ±${avg.mean.toFixed(1)}% over the last ${avg.n}.` : '',
        next.epsForecast !== null ? `EPS consensus ${next.epsForecast}.` : '',
      ].filter(Boolean).join(' '),
      dedupeKey: `earnings-soon:${sym}:${next.date}`,
    });
    if (r) fired.push(sym);
  }
  return fired;
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

let runTimer: NodeJS.Timeout | null = null;
let alertTimer: NodeJS.Timeout | null = null;
const ALERT_EVERY_MS = 10 * 60_000;

export function startEarnings(heldSymbols: () => Promise<string[]>, emit: Emit): void {
  const loop = (ms: number) => {
    runTimer = setTimeout(() => {
      void refreshEarnings()
        .catch((err) => console.warn('[jack] earnings refresh failed:', String(err)))
        .finally(() => loop(RUN_EVERY_MS));
    }, ms);
  };
  loop(45_000);
  const alerts = (ms: number) => {
    alertTimer = setTimeout(() => {
      void heldSymbols()
        .then((held) => { checkHeldEarnings(held, emit); })
        .catch((err) => console.warn('[jack] earnings alert check failed:', String(err)))
        .finally(() => alerts(ALERT_EVERY_MS));
    }, ms);
  };
  alerts(90_000);
}

export function stopEarnings(): void {
  if (runTimer) clearTimeout(runTimer);
  if (alertTimer) clearTimeout(alertTimer);
  runTimer = alertTimer = null;
}
