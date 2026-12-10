/**
 * Discipline data: the database readers behind the monitor (monitor.ts) and
 * the rule ledger (ledger.ts). Lots and fills come from closed_trades and
 * fills (both rebuilt by the trade sync), bars from the shared idea_bars
 * cache. The rules themselves stay pure in rules.ts / ledger.ts.
 */
import { getDb } from '../db/schema';
import { fillsSince, type FillRow } from '../db/fills';
import { getFirstSeen } from '../db/position-plans';
import { biasOf, chartAt, prepSeries } from '../db/trip-context';
import { getAllSettings } from '../db/settings';
import type { LotRow } from '../db/round-trips';
import { onBarsRewritten } from '../ideas/bar-events';
import type { DailyBar } from '../ideas/types';
import { etToday, prevTradingDay } from '../util/market-hours';
import { betaOf, entriesFrom, sessionDay, type DLot, type Entry } from './rules';
import { buildLedger, type LedgerAlert, type LedgerLot, type RuleLedger } from './ledger';

const one = (sql: string): string => {
  try { return String(Object.values(getDb().prepare(sql).get() as Record<string, unknown>)[0] ?? ''); } catch { return ''; }
};

/** Closed lots whose (UTC) close date is on or after `from`. */
export function lotsSince(from: string): DLot[] {
  return getDb().prepare(`
    SELECT account_id, account_tag, symbol, asset_type, open_date, close_date, open_time, close_time, cost_basis, realized_pnl
    FROM closed_trades WHERE close_date >= ?`).all(from) as DLot[];
}

/** Daily bars up to `asOf` (inclusive), oldest first. */
export function barsFor(symbol: string, asOf: string, sessions: number): DailyBar[] {
  const rows = getDb().prepare(
    `SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT ?`,
  ).all(symbol, asOf, sessions) as DailyBar[];
  return rows.reverse();
}

// ── Bar caches (beta, prior close, trend), dropped when a split heal rewrites a symbol's bars ──

const betaCache = new Map<string, number | null>();
const priorCache = new Map<string, { date: string; close: number } | null>();
const trendCache = new Map<string, { trend: 'up' | 'down' | 'mixed'; session: string } | null>();

/** Drop one symbol's entries (a heal in this process, src/ideas/bars.ts). Keys: `${today}|${symbol}` (beta), `${symbol}|${date}`. */
function dropBarCaches(symbol: string): void {
  if (symbol === 'QQQ') betaCache.clear();
  for (const k of betaCache.keys()) if (k.endsWith(`|${symbol}`)) betaCache.delete(k);
  for (const m of [priorCache, trendCache] as Map<string, unknown>[]) {
    for (const k of m.keys()) if (k.startsWith(`${symbol}|`)) m.delete(k);
  }
}
onBarsRewritten(dropBarCaches);

/**
 * A heal made by another process (the scan CLI) or before a restart: the
 * persisted heal log's newest id, read at most every 30 s; when it moved,
 * every cached reading goes (the caches don't know which symbol changed).
 */
let healMark: string | null = null;
let healCheckedAt = 0;
function checkHealMark(): void {
  if (Date.now() - healCheckedAt < 30_000) return;
  healCheckedAt = Date.now();
  const m = one('SELECT COALESCE(MAX(id), 0) FROM idea_bar_heals');
  if (healMark !== null && m !== healMark) { betaCache.clear(); priorCache.clear(); trendCache.clear(); }
  healMark = m;
}

/** Beta vs QQQ over the last 120 sessions before today; cached per symbol per day. */
export function betaVsQqq(symbol: string, today: string): number | null {
  checkHealMark();
  const k = `${today}|${symbol}`;
  if (betaCache.has(k)) return betaCache.get(k)!;
  if (betaCache.size > 5000) betaCache.clear();
  const prior = prevTradingDay(today);
  const b = symbol === 'QQQ' ? 1 : betaOf(barsFor(symbol, prior, 121), barsFor('QQQ', prior, 121));
  betaCache.set(k, b);
  return b;
}

/** The close on the last session before `date`: what was known at an entry that day. */
export function priorClose(symbol: string, date: string): { date: string; close: number } | null {
  checkHealMark();
  const k = `${symbol}|${date}`;
  if (!priorCache.has(k)) {
    if (priorCache.size > 5000) priorCache.clear();
    const r = getDb().prepare('SELECT date, close FROM idea_bars WHERE symbol = ? AND date < ? ORDER BY date DESC LIMIT 1').get(symbol, date) as { date: string; close: number } | undefined;
    priorCache.set(k, r ?? null);
  }
  return priorCache.get(k)!;
}

export function lastClose(symbol: string, today: string): number | null {
  const r = getDb().prepare('SELECT close FROM idea_bars WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT 1').get(symbol, today) as { close: number } | undefined;
  return r?.close ?? null;
}

/** The daily 50/200 trend at the last close before `date` (trip-context's chartAt); cached per name and date. */
export function trendAt(underlying: string, date: string, minutes: number | null, bias: ReturnType<typeof biasOf>) {
  checkHealMark();
  const k = `${underlying}|${date}`;
  if (!trendCache.has(k)) {
    if (trendCache.size > 2000) trendCache.clear();
    const bars = barsFor(underlying, prevTradingDay(date), 260);
    const c = bars.length >= 50 ? chartAt(prepSeries(bars), null, date, minutes, bias) : null;
    trendCache.set(k, c ? { trend: c.trend, session: c.session } : null);
  }
  return trendCache.get(k)!;
}

/** "Was this position already open the day before?" from the position ledger (position_first_seen). */
export function heldBeforeFn(): (accountId: string, symbol: string, date: string) => boolean {
  const firstSeen = getFirstSeen();
  return (accountId, symbol, date) => {
    const seen = firstSeen.get(`${accountId}-${symbol}`);
    return seen != null && seen.firstSeen < date;
  };
}

/** Fills from `from` (ET) on and the entries they make (rules.ts entriesFrom). */
export function entriesSince(from: string): { fills: FillRow[]; entries: Entry[]; heldBefore: (accountId: string, symbol: string, date: string) => boolean } {
  const fills = fillsSince(from);
  const heldBefore = heldBeforeFn();
  return { fills, entries: entriesFrom(fills, heldBefore), heldBefore };
}

/** Fills dated `from` to `to` (ET, inclusive) and the entries they make. */
function entriesBetween(from: string, to: string): ReturnType<typeof entriesSince> {
  const fills = fillsSince(from).filter((f) => f.et_date != null && f.et_date <= to);
  const heldBefore = heldBeforeFn();
  return { fills, entries: entriesFrom(fills, heldBefore), heldBefore };
}

const daysBefore = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/** Changes whenever the trade sync adds or rewrites fills (count, last seq, last fill time). */
export function fillsFingerprint(): string {
  return one(`SELECT COUNT(*) || ':' || COALESCE(MAX(seq), 0) || ':' || COALESCE(MAX(time), '') FROM fills`);
}

// ── The rule ledger ──

/** Alerts the discipline rules raise; the ledger checks which flags actually pushed. */
const LEDGER_ALERT_KINDS = ['discipline', 'daily-loss-cap', 'daily-loss-warn'];
/** The first day the discipline alerts ran (2026-11-09). */
export const LEDGER_ALERTS_FROM = '2026-11-09';

/** Everything the ledger reads: fills, lots, alerts, the bars it prices against, the settings it applies. */
function ledgerFingerprint(year: number, today: string): string {
  const s = getAllSettings();
  return [
    year,
    fillsFingerprint(),
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM closed_trades`),
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM alerts`),
    one(`SELECT MAX(date) FROM idea_bars WHERE symbol = 'SPY'`),
    // A split heal rewrites old bars (src/ideas/bars.ts); the persisted log sees one from any process.
    one(`SELECT COALESCE(MAX(id), 0) FROM idea_bar_heals`),
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(date), '') FROM portfolio_snapshots`),
    JSON.stringify([s.sameDayAllowed, s.maxFirstFill, s.maxFuturesNotionalNw]),
    today,
  ].join('|');
}

const ledgerCache = new Map<number, { fp: string; ledger: RuleLedger }>();

/** The session a lot closed in (rules.ts sessionDay: ET date; futures, the Globex session). */
const closeSession = (l: DLot): string | null => sessionDay(l.asset_type, l.close_date, l.close_time)?.slice(0, 10) ?? null;

/**
 * One ET year replayed through every rule (ledger.ts), joined to round trips
 * by fill id. The year defaults to the current ET year. Its lots are the ones
 * whose close falls in the year by session (an evening futures close on
 * December 31 belongs to the next year's first session). The fills are
 * replayed flat from the first stored fill (FILL_HISTORY_START), not from
 * the year's lots: a position held over New Year whose original lot is still
 * open (under LIFO the add closes first) needs its opening fill for the add's
 * average (rule 2), the futures replays (adds, size) and `first`. About 5k
 * fills a year. Flags are kept only for the year's entries; lots that closed
 * in the ten days before the year are passed as lookback only (a re-entry
 * after a loss on December 31, a losing week that spans New Year), and lots
 * the year's entries opened that closed after it are passed as `later` (a
 * flagged December add sold in January shows its P&L beside the flag), never
 * counted in the year's money. Memoized per year on a data fingerprint:
 * fills, lots, alerts, bars, NAV snapshots and the settings it applies.
 */
export function ruleLedger(opts: { year?: number; now?: Date } | Date = {}): RuleLedger {
  const o = opts instanceof Date ? { now: opts } : opts;
  const now = o.now ?? new Date();
  const today = etToday(now);
  const year = o.year ?? Number(today.slice(0, 4));
  if (!Number.isInteger(year) || year < 2000 || year > Number(today.slice(0, 4))) {
    throw new RangeError(`no ledger for ${year}: a year from 2000 to ${today.slice(0, 4)}`);
  }
  const fp = ledgerFingerprint(year, today);
  const hit = ledgerCache.get(year);
  if (hit && hit.fp === fp) return hit.ledger;
  const db = getDb();
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // closed_trades dates are UTC: read a few days either side, then keep lots by the session of their close.
  const near = db.prepare(`SELECT * FROM closed_trades WHERE close_date >= ? AND close_date <= ?`)
    .all(daysBefore(yearStart, 3), daysBefore(yearEnd, -3)) as (LotRow & DLot)[];
  const lots = near.filter((l) => { const s = closeSession(l); return s != null && s >= yearStart && s <= yearEnd; });
  // Flat from the first stored fill: a lot closed this year can be an add to a position opened in an earlier year.
  const firstFill = (db.prepare('SELECT MIN(et_date) FROM fills').pluck().get() as string | null) ?? yearStart;
  // Nothing after the year bears on its flags or lots (a lot's closing fill is dated on or before its session).
  const { fills, entries, heldBefore } = entriesBetween(firstFill, daysBefore(yearEnd, -3));
  // Lots opened by then that closed after the year: a flagged December entry sold in January (ledger.ts `later`).
  const later = (db.prepare(`SELECT * FROM closed_trades WHERE close_date >= ? AND open_date <= ?`)
    .all(daysBefore(yearEnd, 3), daysBefore(yearEnd, -3)) as (LotRow & DLot)[])
    .filter((l) => { const s = closeSession(l); return s != null && s > yearEnd; });
  // The rules that look back (same day, same week) need at most the week before January 1.
  const lookFrom = daysBefore(yearStart, 10);
  const lookback = (db.prepare(`SELECT * FROM closed_trades WHERE close_date >= ? AND close_date < ?`)
    .all(daysBefore(lookFrom, 3), daysBefore(yearStart, -3)) as (LotRow & DLot)[])
    .filter((l) => { const s = closeSession(l); return s != null && s >= lookFrom && s < yearStart; });
  const alerts = db.prepare(`SELECT dedupe_key, created_at FROM alerts WHERE kind IN (${LEDGER_ALERT_KINDS.map(() => '?').join(',')}) AND dedupe_key IS NOT NULL`)
    .all(...LEDGER_ALERT_KINDS) as LedgerAlert[];
  const navs = db.prepare(`SELECT date, total_value FROM portfolio_snapshots WHERE total_value > 0 ORDER BY date`).all() as { date: string; total_value: number }[];
  const navBefore = (date: string): number | null => {
    let lo = 0, hi = navs.length - 1, ans = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (navs[mid].date < date) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
    return ans >= 0 ? navs[ans].total_value : null;
  };
  const s = getAllSettings();
  const ledger = buildLedger({
    year, today, from: firstFill, alertsFrom: LEDGER_ALERTS_FROM,
    fills, entries, heldBefore, lots: lots as LedgerLot[], lookback: lookback as LedgerLot[], later: later as LedgerLot[], alerts,
    priorClose, trendAt, navBefore,
    settings: { sameDayAllowed: s.sameDayAllowed ?? [], maxFirstFill: s.maxFirstFill, maxFuturesNotionalNw: s.maxFuturesNotionalNw },
  });
  ledger.asOf = now.toISOString();
  ledgerCache.set(year, { fp, ledger });
  return ledger;
}
