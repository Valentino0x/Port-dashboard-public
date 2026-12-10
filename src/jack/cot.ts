/**
 * CFTC Commitments of Traders for the JACK Futures panel: managed money in
 * the metals (the reports' nearest thing to speculator crowding), leveraged
 * funds and asset managers in the index futures and the 10-year — where much
 * of both sides is cash–futures basis, hedging and equitization rather than a
 * directional bet (each market's `caveat` says so in the panel). Context
 * only — published tests give COT positioning little forecasting power, and
 * nothing here alerts.
 *
 * Source: CFTC Public Reporting (Socrata), futures-only reports, checked
 * 2026-11-20 against the live API:
 *   - Disaggregated `72hh-3qpy`: managed money (m_money_positions_long_all /
 *     _short_all / m_money_positions_spread), open_interest_all — gold
 *     088691, silver 084691, copper 085692.
 *   - Traders in Financial Futures `gpe5-46if`: leveraged funds
 *     (lev_money_positions_long / _short / _spread) and asset managers
 *     (asset_mgr_positions_long / _short / _spread), open_interest_all —
 *     Nasdaq-100 E-mini 209742, E-mini S&P 500 13874A, 10-year note 043602.
 * Both go back before 2016 (567 weekly rows per market 2016-01-05 → 2026-11-10);
 * market_and_exchange_names changed spelling on 2022-02-08, the code didn't.
 *
 * Reading: net (long − short) as % of open interest, its percentile among the
 * previous 155 reports (a 156-report ≈ 3-year window, ties counted half), and
 * the change from the report before, in percentage points.
 *
 * Schedule: positions are as of Tuesday and published Friday 3:30 PM ET; in a
 * holiday week the release slips (the 2026-11-10 report came out Monday
 * 11-16) and the as-of day can move — Monday when Tuesday is a holiday
 * (2017-07-03, 2018-12-24, 2020-12-21, 2023-07-03, 2025-11-10), once a
 * Wednesday (2007-01-03) — so a report dated in the expected Tuesday's week
 * counts as that report (`cotCurrent`). `cotRefreshDue` fetches once the
 * newest stored report is older than that week, at most every 30 minutes, only between
 * 3:30 and 7 PM ET on weekdays — Friday, then Monday and on for a late
 * release — plus once at startup whenever behind. The first fetch backfills
 * from 2016; later ones re-read the last four weeks (revisions are rare but
 * cheap to take). Two requests per refresh (one per report).
 */
import axios from 'axios';
import { getDb } from '../db/schema';
import { etClock } from '../util/market-hours';
import { ensureCotSchema } from './cot-schema';

export type CotReport = 'disagg' | 'tff';
export type CotGroup = 'mm' | 'lev' | 'am';

export const COT_BASE = 'https://publicreporting.cftc.gov/resource';
export const COT_DATASETS: Record<CotReport, { id: string; name: string }> = {
  disagg: { id: '72hh-3qpy', name: 'Disaggregated, futures only' },
  tff: { id: 'gpe5-46if', name: 'Traders in Financial Futures, futures only' },
};

export interface CotMarket {
  code: string;
  report: CotReport;
  name: string;
  /** The JACK futures root it describes. */
  root: string;
  /** Groups read, the headline first. */
  groups: CotGroup[];
  /** What the groups' positions mostly are in this market, when it isn't a directional bet. */
  caveat?: string;
}

const INDEX_CAVEAT = 'Index futures: leveraged-fund shorts are often hedges of long stock books or basis / relative-value trades, and asset-manager longs often equitize cash — an extreme reading is not purely a directional crowd.';
const TREASURY_CAVEAT = "Treasury futures: leveraged funds' net short is mostly the cash–futures basis trade (short futures against long cash Treasuries, financed in repo), and asset managers hold much of the matching long — an extreme LF or AM reading measures the basis trade's size, not speculators' directional crowding.";

export const COT_MARKETS: CotMarket[] = [
  { code: '088691', report: 'disagg', name: 'Gold (COMEX)', root: '/GC', groups: ['mm'] },
  { code: '084691', report: 'disagg', name: 'Silver (COMEX)', root: '/SI', groups: ['mm'] },
  { code: '085692', report: 'disagg', name: 'Copper (COMEX)', root: '/HG', groups: ['mm'] },
  { code: '209742', report: 'tff', name: 'Nasdaq-100 E-mini (CME)', root: '/NQ', groups: ['lev', 'am'], caveat: INDEX_CAVEAT },
  { code: '13874A', report: 'tff', name: 'E-mini S&P 500 (CME)', root: '/ES', groups: ['lev', 'am'], caveat: INDEX_CAVEAT },
  { code: '043602', report: 'tff', name: '10-Year T-Note (CBOT)', root: '/ZN', groups: ['lev', 'am'], caveat: TREASURY_CAVEAT },
];

/** Smaller contracts read their big sibling's report (it holds nearly all the open interest). */
export const COT_ALIASES: Record<string, string> = { '/MGC': '/GC', '/SIL': '/SI', '/MNQ': '/NQ', '/MES': '/ES' };

export const GROUP_LABEL: Record<CotGroup, { short: string; long: string }> = {
  mm: { short: 'MM', long: 'managed money' },
  lev: { short: 'LF', long: 'leveraged funds' },
  am: { short: 'AM', long: 'asset managers' },
};

/** Reports in the percentile window (≈ 3 years), and the fewest earlier ones a percentile needs. */
export const COT_WINDOW = 156;
export const COT_MIN_HISTORY = 52;
export const BACKFILL_FROM = '2016-01-01';
/** Friday 3:30 PM ET release; retry window closes at 7 PM ET; retries 30 minutes apart. */
export const RELEASE_MIN = 15 * 60 + 30;
export const WINDOW_END_MIN = 19 * 60;
export const RETRY_MS = 30 * 60_000;
const REFETCH_DAYS = 28;
const PAGE = 5000;
const MAX_PAGES = 10;

// ── Rows ─────────────────────────────────────────────────────────────────────

export interface CotRow {
  reportDate: string;
  marketCode: string;
  market: string;
  report: CotReport;
  /** Headline group: managed money (disagg) / leveraged funds (tff). */
  long: number;
  short: number;
  openInterest: number;
  net: number;
  mmLong: number | null;
  mmShort: number | null;
  mmSpread: number | null;
  levLong: number | null;
  levShort: number | null;
  levSpread: number | null;
  amLong: number | null;
  amShort: number | null;
  amSpread: number | null;
}

const COMMON_FIELDS = ['report_date_as_yyyy_mm_dd', 'cftc_contract_market_code', 'market_and_exchange_names', 'open_interest_all'];
const GROUP_FIELDS: Record<CotReport, Partial<Record<keyof CotRow, string>>> = {
  disagg: { mmLong: 'm_money_positions_long_all', mmShort: 'm_money_positions_short_all', mmSpread: 'm_money_positions_spread' },
  tff: {
    levLong: 'lev_money_positions_long', levShort: 'lev_money_positions_short', levSpread: 'lev_money_positions_spread',
    amLong: 'asset_mgr_positions_long', amShort: 'asset_mgr_positions_short', amSpread: 'asset_mgr_positions_spread',
  },
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

/** One Socrata record → a row, or null when it lacks a date, code, open interest or the headline group. */
export function parseCotRow(report: CotReport, raw: Record<string, unknown>): CotRow | null {
  const reportDate = String(raw.report_date_as_yyyy_mm_dd ?? '').slice(0, 10);
  const marketCode = String(raw.cftc_contract_market_code ?? '').trim().toUpperCase();
  const oi = num(raw.open_interest_all);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate) || !marketCode || oi === null || oi <= 0) return null;
  const f = GROUP_FIELDS[report];
  const g = (k: keyof CotRow) => (f[k] ? num(raw[f[k]!]) : null);
  const row: CotRow = {
    reportDate, marketCode, report,
    market: String(raw.market_and_exchange_names ?? marketCode).trim(),
    long: 0, short: 0, openInterest: oi, net: 0,
    mmLong: g('mmLong'), mmShort: g('mmShort'), mmSpread: g('mmSpread'),
    levLong: g('levLong'), levShort: g('levShort'), levSpread: g('levSpread'),
    amLong: g('amLong'), amShort: g('amShort'), amSpread: g('amSpread'),
  };
  const head = groupPositions(row, report === 'disagg' ? 'mm' : 'lev');
  if (!head) return null;
  row.long = head.long;
  row.short = head.short;
  row.net = head.long - head.short;
  return row;
}

export function groupPositions(row: CotRow, group: CotGroup): { long: number; short: number } | null {
  const [l, s] = group === 'mm' ? [row.mmLong, row.mmShort] : group === 'lev' ? [row.levLong, row.levShort] : [row.amLong, row.amShort];
  return l === null || s === null ? null : { long: l, short: s };
}

/** The SoQL request for some markets of one report since a date (codes are our own constants). */
export function cotUrl(report: CotReport, codes: string[], since: string, offset = 0): string {
  const fields = [...COMMON_FIELDS, ...Object.values(GROUP_FIELDS[report])];
  const params: [string, string][] = [
    ['$select', fields.join(',')],
    ['$where', `cftc_contract_market_code in(${codes.map((c) => `'${c.replace(/[^0-9A-Z]/gi, '')}'`).join(',')}) AND report_date_as_yyyy_mm_dd >= '${since}T00:00:00'`],
    ['$order', 'report_date_as_yyyy_mm_dd ASC, cftc_contract_market_code ASC'],
    ['$limit', String(PAGE)],
    ['$offset', String(offset)],
  ];
  // %20 for spaces (encodeURIComponent), not URLSearchParams' '+'.
  return `${COT_BASE}/${COT_DATASETS[report].id}.json?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
}

export type JsonFetcher = (url: string) => Promise<unknown>;

const httpGetJson: JsonFetcher = async (url) => {
  const res = await axios.get(url, { headers: { 'User-Agent': 'pcc-cot-reader/1.0', Accept: 'application/json' }, timeout: 45_000 });
  return res.data;
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Every row for these markets since `since`, paging politely (≥ 1 s apart). */
export async function fetchCotRows(report: CotReport, codes: string[], since: string, fetcher: JsonFetcher = httpGetJson, pageGapMs = 1100): Promise<CotRow[]> {
  const want = new Set(codes.map((c) => c.toUpperCase()));
  const out: CotRow[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    if (page > 0 && pageGapMs > 0) await pause(pageGapMs);
    const data = await fetcher(cotUrl(report, codes, since, page * PAGE));
    if (!Array.isArray(data)) {
      const msg = data && typeof data === 'object' && 'message' in data ? String((data as { message: unknown }).message) : 'not a JSON array';
      throw new Error(`CFTC ${COT_DATASETS[report].id}: ${msg}`);
    }
    for (const raw of data) {
      const row = raw && typeof raw === 'object' ? parseCotRow(report, raw as Record<string, unknown>) : null;
      if (row && want.has(row.marketCode)) out.push(row);
    }
    if (data.length < PAGE) break;
  }
  return out;
}

// ── Storage ──────────────────────────────────────────────────────────────────

function db() {
  const d = getDb();
  ensureCotSchema(d);
  return d;
}

export function upsertCotRows(rows: CotRow[]): number {
  if (!rows.length) return 0;
  const d = db();
  const stmt = d.prepare(`
    INSERT INTO cot_weekly (report_date, market_code, market, report, long, short, open_interest, net,
      mm_long, mm_short, mm_spread, lev_long, lev_short, lev_spread, am_long, am_short, am_spread, fetched_at)
    VALUES (@reportDate, @marketCode, @market, @report, @long, @short, @openInterest, @net,
      @mmLong, @mmShort, @mmSpread, @levLong, @levShort, @levSpread, @amLong, @amShort, @amSpread, datetime('now'))
    ON CONFLICT (report_date, market_code, report) DO UPDATE SET
      market = excluded.market, long = excluded.long, short = excluded.short, open_interest = excluded.open_interest,
      net = excluded.net, mm_long = excluded.mm_long, mm_short = excluded.mm_short, mm_spread = excluded.mm_spread,
      lev_long = excluded.lev_long, lev_short = excluded.lev_short, lev_spread = excluded.lev_spread,
      am_long = excluded.am_long, am_short = excluded.am_short, am_spread = excluded.am_spread, fetched_at = excluded.fetched_at
  `);
  d.transaction((rs: CotRow[]) => { for (const r of rs) stmt.run(r); })(rows);
  return rows.length;
}

/** One market's reports, oldest first (the newest `limit` of them). */
export function loadCotRows(code: string, report: CotReport, limit = 100_000): CotRow[] {
  return (db().prepare(`
    SELECT report_date AS reportDate, market_code AS marketCode, market, report, long, short,
      open_interest AS openInterest, net, mm_long AS mmLong, mm_short AS mmShort, mm_spread AS mmSpread,
      lev_long AS levLong, lev_short AS levShort, lev_spread AS levSpread,
      am_long AS amLong, am_short AS amShort, am_spread AS amSpread
    FROM cot_weekly WHERE market_code = ? AND report = ? ORDER BY report_date DESC LIMIT ?
  `).all(code, report, limit) as CotRow[]).reverse();
}

function marketSpan(m: CotMarket): { first: string | null; last: string | null } {
  const r = db().prepare('SELECT MIN(report_date) AS first, MAX(report_date) AS last FROM cot_weekly WHERE market_code = ? AND report = ?')
    .get(m.code, m.report) as { first: string | null; last: string | null } | undefined;
  return { first: r?.first ?? null, last: r?.last ?? null };
}

/** The oldest "newest report" across the markets; null while any market has none. */
export function newestCommon(): string | null {
  let newest: string | null = null;
  for (const m of COT_MARKETS) {
    const { last } = marketSpan(m);
    if (!last) return null;
    if (newest === null || last < newest) newest = last;
  }
  return newest;
}

// ── Readings (pure) ──────────────────────────────────────────────────────────

/** Percent of `history` below x, ties counted half (0 = below every one, 100 = above every one). */
export function percentileRank(history: number[], x: number): number | null {
  const v = history.filter((h) => Number.isFinite(h));
  if (!v.length || !Number.isFinite(x)) return null;
  let below = 0;
  let equal = 0;
  for (const h of v) {
    if (h < x) below++;
    else if (h === x) equal++;
  }
  return ((below + 0.5 * equal) / v.length) * 100;
}

export interface CotGroupReading {
  group: CotGroup;
  /** MM / LF / AM. */
  label: string;
  name: string;
  long: number;
  short: number;
  net: number;
  /** Net as % of open interest. */
  netPctOi: number;
  /** Percentile of netPctOi among the previous reports in the window; null with fewer than COT_MIN_HISTORY. */
  pct: number | null;
  /** Reports in the window, this one included. */
  weeks: number;
  /** netPctOi change from the previous report, percentage points. */
  chgWw: number | null;
  /** Net contracts change from the previous report. */
  netChg: number | null;
}

export interface CotReading {
  reportDate: string;
  prevDate: string | null;
  openInterest: number;
  market: string;
  groups: CotGroupReading[];
}

/** Net % of OI, its percentile over the last `window` reports, and the week-over-week change (rows oldest first). */
export function cotReading(rows: CotRow[], groups: CotGroup[], window = COT_WINDOW, minHistory = COT_MIN_HISTORY): CotReading | null {
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  const prev = rows.length >= 2 ? rows[rows.length - 2] : null;
  const out: CotGroupReading[] = [];
  for (const group of groups) {
    const series: { pct: number; net: number }[] = [];
    for (const r of rows.slice(-window)) {
      const p = groupPositions(r, group);
      if (p && r.openInterest > 0) series.push({ pct: ((p.long - p.short) / r.openInterest) * 100, net: p.long - p.short });
    }
    const cur = groupPositions(last, group);
    if (!cur || !series.length) continue;
    const netPctOi = ((cur.long - cur.short) / last.openInterest) * 100;
    const history = series.slice(0, -1).map((s) => s.pct);
    const before = prev ? groupPositions(prev, group) : null;
    const prevPct = before && prev ? ((before.long - before.short) / prev.openInterest) * 100 : null;
    out.push({
      group,
      label: GROUP_LABEL[group].short,
      name: GROUP_LABEL[group].long,
      long: cur.long,
      short: cur.short,
      net: cur.long - cur.short,
      netPctOi,
      pct: history.length >= minHistory ? percentileRank(history, netPctOi) : null,
      weeks: series.length,
      chgWw: prevPct === null ? null : netPctOi - prevPct,
      netChg: before ? cur.long - cur.short - (before.long - before.short) : null,
    });
  }
  return { reportDate: last.reportDate, prevDate: prev?.reportDate ?? null, openInterest: last.openInterest, market: last.market, groups: out };
}

// ── When to fetch (pure) ─────────────────────────────────────────────────────

const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dow = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

/** The newest Tuesday whose normal release (that Friday, 3:30 PM ET) has passed. */
export function expectedCotReport(now = new Date()): string {
  const { ymd, minutes } = etClock(now);
  let tue = addDays(ymd, -((dow(ymd) - 2 + 7) % 7));
  const fri = addDays(tue, 3);
  if (ymd < fri || (ymd === fri && minutes < RELEASE_MIN)) tue = addDays(tue, -7);
  return tue;
}

/**
 * Whether the newest stored report is the expected one: dated in the expected
 * Tuesday's week, since a holiday moves the as-of day (Monday 2025-11-10 for
 * Tuesday 11-11; Wednesday 2007-01-03). The report before is a week earlier.
 */
export function cotCurrent(newest: string | null, expected: string): boolean {
  return !!newest && newest >= addDays(expected, -3);
}

export interface CotDue { due: boolean; expected: string; reason: string }

/**
 * Whether to fetch now. Behind = the newest stored report is older than the
 * one that should be out. Behind and never tried since startup → fetch (the
 * catch-up). Otherwise only on a weekday between 3:30 and 7 PM ET, 30 minutes
 * after the last try: Friday's release, and Monday on for a holiday week.
 */
export function cotRefreshDue(now: Date, newest: string | null, lastAttempt: Date | null): CotDue {
  const expected = expectedCotReport(now);
  const since = lastAttempt ? now.getTime() - lastAttempt.getTime() : Infinity;
  if (!newest) return { due: since >= RETRY_MS, expected, reason: since >= RETRY_MS ? 'backfill' : 'backfill retry in 30 min' };
  if (cotCurrent(newest, expected)) return { due: false, expected, reason: 'current' };
  if (!lastAttempt) return { due: true, expected, reason: 'catch-up' };
  const { ymd, minutes } = etClock(now);
  const d = dow(ymd);
  if (d === 0 || d === 6 || minutes < RELEASE_MIN || minutes >= WINDOW_END_MIN) return { due: false, expected, reason: 'waiting for the next weekday 3:30 PM ET' };
  if (since < RETRY_MS) return { due: false, expected, reason: 'retry in 30 min' };
  return { due: true, expected, reason: d === 5 ? 'release' : 'late release' };
}

// ── Refresh ──────────────────────────────────────────────────────────────────

export interface CotStatus {
  running: boolean;
  newest: string | null;
  expected: string;
  /** The newest stored report is older than the expected one's week (waiting on CFTC). */
  behind: boolean;
  lastAttempt: string | null;
  lastOk: string | null;
  lastError: string | null;
  lastTrigger: string | null;
  lastRows: number;
}

const state = {
  running: null as Promise<void> | null,
  lastAttempt: null as Date | null,
  lastOk: null as Date | null,
  lastError: null as string | null,
  lastTrigger: null as string | null,
  lastRows: 0,
};

export function cotStatus(now = new Date()): CotStatus {
  let newest: string | null = null;
  try { newest = newestCommon(); } catch { /* DB unavailable */ }
  const expected = expectedCotReport(now);
  return {
    running: !!state.running,
    newest,
    expected,
    behind: !cotCurrent(newest, expected),
    lastAttempt: state.lastAttempt?.toISOString() ?? null,
    lastOk: state.lastOk?.toISOString() ?? null,
    lastError: state.lastError,
    lastTrigger: state.lastTrigger,
    lastRows: state.lastRows,
  };
}

/** Fetch both reports (backfill from 2016 for a market with none, else the last four weeks) and store them. */
export async function refreshCot(opts: { trigger?: string; fetcher?: JsonFetcher; pageGapMs?: number; now?: Date } = {}): Promise<{ rows: number; error: string | null }> {
  if (state.running) {
    await state.running;
    return { rows: 0, error: null };
  }
  const now = opts.now ?? new Date();
  let rows = 0;
  let error: string | null = null;
  state.running = (async () => {
    state.lastAttempt = now;
    state.lastTrigger = opts.trigger ?? 'manual';
    const errors: string[] = [];
    for (const report of ['disagg', 'tff'] as CotReport[]) {
      const markets = COT_MARKETS.filter((m) => m.report === report);
      const spans = markets.map(marketSpan);
      const backfill = spans.some((s) => !s.first || s.first > addDays(BACKFILL_FROM, 31));
      const oldestLast = spans.reduce<string | null>((a, s) => (s.last && (!a || s.last < a) ? s.last : a), null);
      const since = backfill || !oldestLast ? BACKFILL_FROM : addDays(oldestLast, -REFETCH_DAYS);
      try {
        const got = await fetchCotRows(report, markets.map((m) => m.code), since, opts.fetcher, opts.pageGapMs);
        rows += upsertCotRows(got);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
      if (report === 'disagg' && (opts.pageGapMs ?? 1100) > 0) await pause(opts.pageGapMs ?? 1100);
    }
    error = errors.length ? errors.join('; ') : null;
    state.lastError = error;
    state.lastRows = rows;
    if (!error) state.lastOk = new Date();
    if (error) console.warn(`[cot] refresh (${state.lastTrigger}) failed: ${error}`);
    else console.log(`[cot] ${rows} report rows stored (${state.lastTrigger}); newest ${newestCommon() ?? '—'}`);
  })().finally(() => { state.running = null; });
  await state.running;
  return { rows, error };
}

/** Fetch if due (see cotRefreshDue); never throws. */
export async function cotTick(trigger: string, now = new Date()): Promise<void> {
  try {
    if (state.running) return;
    const due = cotRefreshDue(now, newestCommon(), state.lastAttempt);
    if (!due.due) return;
    await refreshCot({ trigger: `${trigger}: ${due.reason}`, now });
  } catch (err) {
    console.warn('[cot] refresh check failed:', String(err));
  }
}

let startTimer: NodeJS.Timeout | null = null;
let tickTimer: NodeJS.Timeout | null = null;
const STARTUP_DELAY_MS = 90_000;
const TICK_MS = 5 * 60_000;

/**
 * Start the weekly refresh: a startup catch-up after 90 s, then a check every
 * 5 minutes (cotRefreshDue decides; most checks do nothing). Timers are
 * unref'd so they never hold a process open, and nothing starts under
 * node:test.
 */
export function startCotRefresh(): void {
  if (startTimer || tickTimer || process.env.NODE_TEST_CONTEXT) return;
  startTimer = setTimeout(() => { startTimer = null; void cotTick('startup'); }, STARTUP_DELAY_MS);
  startTimer.unref();
  tickTimer = setInterval(() => { void cotTick('schedule'); }, TICK_MS);
  tickTimer.unref();
}

export function stopCotRefresh(): void {
  if (startTimer) clearTimeout(startTimer);
  if (tickTimer) clearInterval(tickTimer);
  startTimer = tickTimer = null;
}

// ── Per-root view ────────────────────────────────────────────────────────────

export interface CotView extends CotReading {
  root: string;
  /** The root whose report this is, when it isn't the row's own ('/MNQ' reads '/NQ'). */
  via: string | null;
  code: string;
  name: string;
  report: CotReport;
  dataset: string;
  /** The Tuesday report that should be out by now; behind = reportDate is older than its week (waiting on CFTC). */
  expected: string;
  behind: boolean;
  /** What the groups' positions mostly are here, when not a directional bet (index and Treasury futures). */
  caveat: string | null;
}

export function cotMarketFor(root: string): CotMarket | null {
  const r = root.trim().toUpperCase();
  return COT_MARKETS.find((m) => m.root === (COT_ALIASES[r] ?? r)) ?? null;
}

/** The COT reading for a JACK futures root, or null when it has no mapped market or no rows yet. */
export function cotForRoot(root: string, now = new Date()): CotView | null {
  const m = cotMarketFor(root);
  if (!m) return null;
  const reading = cotReading(loadCotRows(m.code, m.report, COT_WINDOW + 1), m.groups);
  if (!reading) return null;
  const expected = expectedCotReport(now);
  return {
    ...reading,
    root: root.toUpperCase(),
    via: m.root === root.toUpperCase() ? null : m.root,
    code: m.code,
    name: m.name,
    report: m.report,
    dataset: `${COT_DATASETS[m.report].id} (${COT_DATASETS[m.report].name})`,
    expected,
    behind: !cotCurrent(reading.reportDate, expected),
    caveat: m.caveat ?? null,
  };
}
