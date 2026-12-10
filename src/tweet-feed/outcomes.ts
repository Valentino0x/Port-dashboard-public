/**
 * Phase 6 — what happened after each flow line ("is there alpha?"). One
 * `flow_outcomes` row per `flow_alerts` row, filled by a nightly job after
 * the close and read by performance.ts for the panel.
 *
 * Sessions. Daily bars are all we have for the underlying, so a post maps to
 * two sessions (ET): the ENTRY session — the one in progress or most recently
 * closed when the post landed (a 10 AM Monday post → Monday; 5 PM Monday,
 * 8 AM Monday or Saturday → Friday) — and the NEXT session, the first one
 * that opens after the post. The two entry bases the spec asks for are then
 *   at_post   = the underlying's close of the entry session (within hours of the post),
 *   next_open = the underlying's open of the next session ("I read it overnight"),
 * and both share the horizon closes 1 / 5 / 20 sessions after the entry
 * session and at expiry (the last session on/before expiry_date), so one row
 * serves both bases: the panel just picks the entry column. Returns are
 * direction-adjusted (bearish flows earn when the stock falls); excess is
 * the return minus SPY's return over the same sessions with the same sign.
 *
 * Option marks come from the contract's own daily bars (TradeStation serves
 * them, expired contracts included; cached in flow_option_bars). TradeStation
 * publishes a contract's daily bar for the latest session late — the hourly
 * bars and the quote are there the same evening — so a contract whose daily
 * bars stop short of the last session gets that session from a quote
 * snapshot (OHLCV, 100 contracts per request); the official bar replaces it
 * when it arrives. The at_post
 * entry mark is the fill price the post reported; next_open is the option's
 * open on the next session; a horizon mark is the last close at or before
 * the horizon session (illiquid contracts don't print every day); the expiry
 * mark is the intrinsic value at the expiry close. Option returns are from
 * the buyer's side, sign-flipped for sellers.
 *
 * hedge_flag: a put BUY on a broad index/ETF (config/flow-hedge.json) or any
 * put buy at/above the configured premium — probably protection, not a bet.
 *
 * Idempotent: every write is an upsert keyed on flow_alert_id, so rerunning
 * the job changes nothing once a row is complete. Nothing here may crash the
 * dashboard: a run never throws past runOutcomes, and every network call is
 * per symbol with its failure recorded on the rows that needed it.
 */
import fs from 'fs';
import path from 'path';
import { AxiosError } from 'axios';
import { schedule, ScheduledTask } from 'node-cron';
import { tsGet } from '../brokers/tradestation/client';
import { fetchQuotesDetailed } from '../brokers/tradestation/quotes';
import { withTsBackoff } from '../brokers/tradestation/throttle';
import { getBarsBetween } from '../db/ideas';
import { getDb } from '../db/schema';
import { lastCompletedSession, refreshBars } from '../ideas/bars';
import type { DailyBar } from '../ideas/types';
import { etClock, etDateOf, isTradingDay, nextTradingDay, prevTradingDay } from '../util/market-hours';
import type { FlowRow } from './db';
import { monthlyExpiry } from './parser/expiry';

// ── Sessions ───────────────────────────────────────────────────────────────

const OPEN_MINUTES = 9 * 60 + 30;
export const HORIZONS = [1, 5, 20] as const;
export type Horizon = (typeof HORIZONS)[number];

export interface PostSessions {
  /** The session in progress or most recently closed at post time (YYYY-MM-DD, ET). */
  entry: string;
  /** The first session that opens after the post. */
  next: string;
}

/** Entry and next sessions for a post time; null when the time doesn't parse. */
export function sessionsForPost(postedAt: string): PostSessions | null {
  const t = Date.parse(postedAt);
  if (!Number.isFinite(t)) return null;
  const { ymd, minutes } = etClock(new Date(t));
  const entry = isTradingDay(ymd) && minutes >= OPEN_MINUTES ? ymd : prevTradingDay(ymd);
  return { entry, next: nextTradingDay(entry) };
}

/** The session `n` trading days after `ymd`. */
export function sessionAfter(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < n; i++) d = nextTradingDay(d);
  return d;
}

/** The last session on or before an expiry date (Saturday expiries → Friday, holiday Fridays → Thursday). */
export function expirySession(expiryDate: string | null): string | null {
  if (!expiryDate || !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) return null;
  return isTradingDay(expiryDate) ? expiryDate : prevTradingDay(expiryDate);
}

/** Trading days from one session to another (0 when equal). */
export function sessionsBetween(from: string, to: string): number {
  if (to <= from) return 0;
  let n = 0;
  for (let d = from; d < to && n < 10_000; d = nextTradingDay(d)) n++;
  return n;
}

// ── Symbols ────────────────────────────────────────────────────────────────

/** Cash indexes trade nowhere; TradeStation quotes them under $...X. */
const INDEX_SYMBOLS: Record<string, string> = {
  SPX: '$SPX.X', SPXW: '$SPX.X', XSP: '$XSP.X', NDX: '$NDX.X', NDXP: '$NDX.X',
  RUT: '$RUT.X', RUTW: '$RUT.X', VIX: '$VIX.X', DJX: '$DJX.X', MXEA: '$MXEA.X', MXEF: '$MXEF.X',
};

/** Index options not on the standard monthly date trade under the weekly root (a post says $SPX for both). */
const WEEKLY_ROOTS: Record<string, string> = { SPX: 'SPXW', NDX: 'NDXP', RUT: 'RUTW' };

/** The TradeStation symbol that prices a flow's underlying. */
export function tsUnderlying(ticker: string): string {
  const t = ticker.toUpperCase();
  return INDEX_SYMBOLS[t] ?? t;
}

/**
 * OSI 'AMZN261120C00262500' → TradeStation 'AMZN 261120C262.5'; null when
 * malformed. An index root off the monthly date becomes its weekly root
 * ('SPX261023P…' → 'SPXW 261023P…').
 */
export function tsOptionSymbol(osi: string | null): string | null {
  if (!osi) return null;
  const m = /^([A-Z][A-Z0-9.]{0,9})(\d{6})([CP])(\d{8})$/.exec(osi.trim());
  if (!m) return null;
  const strike = Number(m[4]) / 1000;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  let root = m[1];
  const weekly = WEEKLY_ROOTS[root];
  if (weekly) {
    const expiry = `20${m[2].slice(0, 2)}-${m[2].slice(2, 4)}-${m[2].slice(4, 6)}`;
    if (expiry !== monthlyExpiry(Number(expiry.slice(0, 4)), Number(expiry.slice(5, 7)))) root = weekly;
  }
  return `${root} ${m[2]}${m[3]}${String(strike)}`;
}

// ── Hedge config ───────────────────────────────────────────────────────────

export interface HedgeConfig {
  indexTickers: Set<string>;
  premiumUsd: number;
}

export const DEFAULT_HEDGE_TICKERS = ['SPY', 'QQQ', 'IWM', 'DIA', 'SPX', 'SPXW', 'XSP', 'NDX', 'RUT', 'VIX', 'VXX', 'UVXY', 'TLT', 'HYG', 'EFA', 'EEM'];
export const DEFAULT_HEDGE_PREMIUM_USD = 5_000_000;
export const HEDGE_JSON = path.resolve(__dirname, '../../config/flow-hedge.json');

/** Parse the config file's shape; anything malformed falls back to the default for that field. */
export function parseHedgeConfig(raw: unknown): HedgeConfig {
  const o = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const list = Array.isArray(o.indexTickers)
    ? o.indexTickers.filter((t): t is string => typeof t === 'string' && /^[A-Za-z0-9.]{1,10}$/.test(t)).map((t) => t.toUpperCase())
    : DEFAULT_HEDGE_TICKERS;
  const premium = typeof o.premiumUsd === 'number' && Number.isFinite(o.premiumUsd) && o.premiumUsd > 0 ? o.premiumUsd : DEFAULT_HEDGE_PREMIUM_USD;
  return { indexTickers: new Set(list), premiumUsd: premium };
}

/** config/flow-hedge.json, re-read on every run; defaults when missing or broken (logged once per message). */
let lastHedgeWarning = '';
export function loadHedgeConfig(file = HEDGE_JSON): HedgeConfig {
  try {
    if (!fs.existsSync(file)) return parseHedgeConfig(null);
    return parseHedgeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    const msg = `[tweet-feed] ${path.basename(file)} unreadable, using defaults: ${String(err)}`;
    if (msg !== lastHedgeWarning) { console.warn(msg); lastHedgeWarning = msg; }
    return parseHedgeConfig(null);
  }
}

export type HedgeFlow = Pick<FlowRow, 'ticker' | 'right' | 'side' | 'premium_usd'>;

export function isHedge(f: HedgeFlow, cfg: HedgeConfig): boolean {
  if (f.right !== 'P' || f.side !== 'buyer') return false;
  return cfg.indexTickers.has(f.ticker.toUpperCase()) || ((f.premium_usd ?? 0) >= cfg.premiumUsd);
}

// ── Bar series ─────────────────────────────────────────────────────────────

export interface BarSeries {
  byDate: Map<string, DailyBar>;
  /** Ascending. */
  dates: string[];
}

export function seriesOf(bars: DailyBar[]): BarSeries {
  const byDate = new Map<string, DailyBar>();
  for (const b of bars) byDate.set(b.date, b);
  return { byDate, dates: [...byDate.keys()].sort() };
}

/** Close of the last bar with from ≤ date ≤ to; null when none printed in that window. */
export function lastCloseBetween(s: BarSeries | null, from: string, to: string): number | null {
  if (!s) return null;
  for (let i = s.dates.length - 1; i >= 0; i--) {
    const d = s.dates[i];
    if (d > to) continue;
    if (d < from) break;
    return s.byDate.get(d)!.close;
  }
  return null;
}

// ── The pure computation ───────────────────────────────────────────────────

export type OutcomeFlow = Pick<FlowRow, 'id' | 'ticker' | 'right' | 'side' | 'direction' | 'strike' | 'price' | 'premium_usd' | 'expiry_date' | 'posted_at'>;

export interface OutcomeInput {
  flow: OutcomeFlow;
  /** Daily bars for the underlying; null when none could be fetched. */
  underlying: BarSeries | null;
  spy: BarSeries | null;
  /** Daily bars for the contract; null when unavailable. */
  option: BarSeries | null;
  /** The last session whose bar is final. */
  lastSession: string;
  hedge: HedgeConfig;
}

export interface OutcomeRow {
  flow_alert_id: number;
  entry_session: string;
  next_session: string;
  expiry_session: string | null;
  entry_px: number | null;
  entry_px_next_open: number | null;
  px_1d: number | null; px_5d: number | null; px_20d: number | null; px_expiry: number | null;
  ret_1d: number | null; ret_5d: number | null; ret_20d: number | null; ret_expiry: number | null;
  spy_entry_px: number | null;
  spy_entry_px_next_open: number | null;
  spy_px_1d: number | null; spy_px_5d: number | null; spy_px_20d: number | null; spy_px_expiry: number | null;
  spy_ret_1d: number | null; spy_ret_5d: number | null; spy_ret_20d: number | null; spy_ret_expiry: number | null;
  excess_1d: number | null; excess_5d: number | null; excess_20d: number | null; excess_expiry: number | null;
  opt_entry_mark: number | null;
  opt_entry_mark_next_open: number | null;
  opt_mark_1d: number | null; opt_mark_5d: number | null; opt_mark_20d: number | null; opt_mark_expiry: number | null;
  opt_ret_1d: number | null; opt_ret_5d: number | null; opt_ret_20d: number | null; opt_ret_expiry: number | null;
  /** 1 when the contract's daily bars were available: option returns only mean something then. */
  opt_bars: number;
  hedge_flag: number;
  next_due: string | null;
  error: string | null;
}

export type HorizonKey = '1d' | '5d' | '20d' | 'expiry';
export const HORIZON_KEYS: HorizonKey[] = ['1d', '5d', '20d', 'expiry'];

/** Direction-adjusted simple return, null when either price is missing or the entry is 0. */
export function adjReturn(entry: number | null, px: number | null, sign: 1 | -1): number | null {
  if (entry === null || px === null || !(entry > 0) || !Number.isFinite(px)) return null;
  return sign * (px / entry - 1);
}

/** Intrinsic value of a contract at an underlying price. */
export function intrinsic(right: 'C' | 'P', strike: number, px: number): number {
  return Math.max(0, right === 'C' ? px - strike : strike - px);
}

/** The sessions each horizon resolves to for a post. `expiry` is null without a usable expiry. */
export function horizonSessions(entry: string, expiryDate: string | null): Record<HorizonKey, string | null> {
  const exp = expirySession(expiryDate);
  return {
    '1d': sessionAfter(entry, 1),
    '5d': sessionAfter(entry, 5),
    '20d': sessionAfter(entry, 20),
    expiry: exp !== null && exp >= entry ? exp : null,
  };
}

/**
 * Everything the row holds, from the bars at hand. Pure. Horizons whose
 * session hasn't completed stay null and are listed in next_due; a reachable
 * horizon with no bar sets `error` when the series is behind (retry), not
 * when the series covers the date and simply has no bar (a halted name).
 */
export function computeOutcome(i: OutcomeInput): OutcomeRow | null {
  const s = sessionsForPost(i.flow.posted_at);
  if (!s) return null;
  const { entry, next } = s;
  const sign: 1 | -1 = i.flow.direction === 'bearish' ? -1 : 1;
  const buyerSign: 1 | -1 = i.flow.side === 'seller' ? -1 : 1;
  const hs = horizonSessions(entry, i.flow.expiry_date);
  const reachable = (session: string | null): boolean => session !== null && session <= i.lastSession;
  const errors: string[] = [];
  const due: string[] = [];

  const closeOn = (series: BarSeries | null, session: string | null, what: string): number | null => {
    if (!reachable(session)) { if (session) due.push(session); return null; }
    const bar = series?.byDate.get(session!);
    if (bar) return bar.close;
    if (!series) errors.push(`${what}: no bars`);
    else if ((series.dates[series.dates.length - 1] ?? '') < session!) errors.push(`${what}: bars end before ${session}`);
    return null;
  };
  const openOn = (series: BarSeries | null, session: string, what: string): number | null => {
    if (!reachable(session)) { due.push(session); return null; }
    const bar = series?.byDate.get(session);
    if (bar) return bar.open;
    if (!series) errors.push(`${what}: no bars`);
    else if ((series.dates[series.dates.length - 1] ?? '') < session) errors.push(`${what}: bars end before ${session}`);
    return null;
  };

  const entry_px = closeOn(i.underlying, entry, i.flow.ticker);
  const entry_px_next_open = openOn(i.underlying, next, i.flow.ticker);
  const spy_entry_px = closeOn(i.spy, entry, 'SPY');
  const spy_entry_px_next_open = openOn(i.spy, next, 'SPY');

  const px: Record<HorizonKey, number | null> = { '1d': null, '5d': null, '20d': null, expiry: null };
  const spy: Record<HorizonKey, number | null> = { ...px };
  const ret: Record<HorizonKey, number | null> = { ...px };
  const spyRet: Record<HorizonKey, number | null> = { ...px };
  const excess: Record<HorizonKey, number | null> = { ...px };
  const optMark: Record<HorizonKey, number | null> = { ...px };
  const optRet: Record<HorizonKey, number | null> = { ...px };
  const optEntry = i.flow.price > 0 ? i.flow.price : null;

  for (const k of HORIZON_KEYS) {
    const session = hs[k];
    if (session === null) continue; // no usable expiry: those columns stay null for good
    px[k] = closeOn(i.underlying, session, i.flow.ticker);
    spy[k] = closeOn(i.spy, session, 'SPY');
    ret[k] = adjReturn(entry_px, px[k], sign);
    spyRet[k] = adjReturn(spy_entry_px, spy[k], sign);
    excess[k] = ret[k] !== null && spyRet[k] !== null ? ret[k]! - spyRet[k]! : null;
    if (k === 'expiry') {
      optMark[k] = px[k] !== null ? intrinsic(i.flow.right, i.flow.strike, px[k]!) : null;
    } else if (reachable(session)) {
      // The last print at or before the horizon; the entry session's own close counts.
      optMark[k] = lastCloseBetween(i.option, entry, session);
    }
    optRet[k] = adjReturn(optEntry, optMark[k], buyerSign);
  }
  const opt_entry_mark_next_open = reachable(next) ? (i.option?.byDate.get(next)?.open ?? null) : null;

  const pending = [...new Set(due)].sort();
  return {
    flow_alert_id: i.flow.id,
    entry_session: entry,
    next_session: next,
    expiry_session: hs.expiry,
    entry_px, entry_px_next_open,
    px_1d: px['1d'], px_5d: px['5d'], px_20d: px['20d'], px_expiry: px.expiry,
    ret_1d: ret['1d'], ret_5d: ret['5d'], ret_20d: ret['20d'], ret_expiry: ret.expiry,
    spy_entry_px, spy_entry_px_next_open,
    spy_px_1d: spy['1d'], spy_px_5d: spy['5d'], spy_px_20d: spy['20d'], spy_px_expiry: spy.expiry,
    spy_ret_1d: spyRet['1d'], spy_ret_5d: spyRet['5d'], spy_ret_20d: spyRet['20d'], spy_ret_expiry: spyRet.expiry,
    excess_1d: excess['1d'], excess_5d: excess['5d'], excess_20d: excess['20d'], excess_expiry: excess.expiry,
    opt_entry_mark: optEntry,
    opt_entry_mark_next_open,
    opt_mark_1d: optMark['1d'], opt_mark_5d: optMark['5d'], opt_mark_20d: optMark['20d'], opt_mark_expiry: optMark.expiry,
    opt_ret_1d: optRet['1d'], opt_ret_5d: optRet['5d'], opt_ret_20d: optRet['20d'], opt_ret_expiry: optRet.expiry,
    opt_bars: i.option !== null ? 1 : 0,
    hedge_flag: isHedge(i.flow, i.hedge) ? 1 : 0,
    next_due: pending[0] ?? null,
    error: errors.length ? [...new Set(errors)].join('; ') : null,
  };
}

// ── Storage ────────────────────────────────────────────────────────────────

const COLUMNS: (keyof OutcomeRow)[] = [
  'flow_alert_id', 'entry_session', 'next_session', 'expiry_session', 'entry_px', 'entry_px_next_open',
  'px_1d', 'px_5d', 'px_20d', 'px_expiry', 'ret_1d', 'ret_5d', 'ret_20d', 'ret_expiry',
  'spy_entry_px', 'spy_entry_px_next_open', 'spy_px_1d', 'spy_px_5d', 'spy_px_20d', 'spy_px_expiry',
  'spy_ret_1d', 'spy_ret_5d', 'spy_ret_20d', 'spy_ret_expiry', 'excess_1d', 'excess_5d', 'excess_20d', 'excess_expiry',
  'opt_entry_mark', 'opt_entry_mark_next_open', 'opt_mark_1d', 'opt_mark_5d', 'opt_mark_20d', 'opt_mark_expiry',
  'opt_ret_1d', 'opt_ret_5d', 'opt_ret_20d', 'opt_ret_expiry', 'opt_bars', 'hedge_flag', 'next_due', 'error',
];

const UPSERT = `
  INSERT INTO flow_outcomes (${COLUMNS.join(', ')}, updated_at)
  VALUES (${COLUMNS.map((c) => `@${c}`).join(', ')}, @updated_at)
  ON CONFLICT(flow_alert_id) DO UPDATE SET
    ${COLUMNS.filter((c) => c !== 'flow_alert_id').map((c) => `${c} = excluded.${c}`).join(', ')},
    updated_at = excluded.updated_at
`;

export function upsertOutcome(row: OutcomeRow, now = new Date()): void {
  getDb().prepare(UPSERT).run({ ...row, updated_at: now.toISOString() });
}

export function getOutcome(flowAlertId: number): (OutcomeRow & { updated_at: string }) | null {
  return (getDb().prepare('SELECT * FROM flow_outcomes WHERE flow_alert_id = ?').get(flowAlertId) as (OutcomeRow & { updated_at: string }) | undefined) ?? null;
}

/** Flow rows that need (re)computing: no row yet, a horizon now reachable, or a recorded error. */
export function flowsDue(lastSession: string, force = false): FlowRow[] {
  const sql = 'SELECT f.* FROM flow_alerts f LEFT JOIN flow_outcomes o ON o.flow_alert_id = f.id';
  const order = 'ORDER BY f.posted_at, f.id';
  if (force) return getDb().prepare(`${sql} ${order}`).all() as FlowRow[];
  return getDb().prepare(`
    ${sql} WHERE o.flow_alert_id IS NULL OR (o.next_due IS NOT NULL AND o.next_due <= ?) OR o.error IS NOT NULL ${order}
  `).all(lastSession) as FlowRow[];
}

/** Re-apply the hedge rule to every row (the config may have changed). Returns rows changed. */
export function refreshHedgeFlags(cfg: HedgeConfig): number {
  const db = getDb();
  const rows = db.prepare(`
    SELECT f.id, f.ticker, f.right, f.side, f.premium_usd, o.hedge_flag
    FROM flow_outcomes o JOIN flow_alerts f ON f.id = o.flow_alert_id
  `).all() as (HedgeFlow & { id: number; hedge_flag: number })[];
  const upd = db.prepare('UPDATE flow_outcomes SET hedge_flag = ? WHERE flow_alert_id = ?');
  let changed = 0;
  db.transaction(() => {
    for (const r of rows) {
      const flag = isHedge(r, cfg) ? 1 : 0;
      if (flag !== r.hedge_flag) { upd.run(flag, r.id); changed++; }
    }
  })();
  return changed;
}

function cachedOptionBars(symbol: string): DailyBar[] {
  return getDb().prepare('SELECT date, open, high, low, close, volume FROM flow_option_bars WHERE symbol = ? ORDER BY date').all(symbol) as DailyBar[];
}

function upsertOptionBars(symbol: string, bars: DailyBar[]): void {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO flow_option_bars (symbol, date, open, high, low, close, volume) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, date) DO UPDATE SET open = excluded.open, high = excluded.high, low = excluded.low, close = excluded.close, volume = excluded.volume
  `);
  db.transaction(() => { for (const b of bars) stmt.run(symbol, b.date, b.open, b.high, b.low, b.close, b.volume); })();
}

function metaGet(key: string): string | null {
  return (getDb().prepare('SELECT value FROM tweet_feed_meta WHERE key = ?').pluck().get(key) as string | undefined) ?? null;
}
function metaSet(key: string, value: string): void {
  getDb().prepare('INSERT INTO tweet_feed_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/**
 * A contract TradeStation doesn't serve (an index weekly under the wrong
 * root, a long-purged expiry) must not be asked for every night: after this
 * many failed fetches the contract is left with whatever marks it has.
 */
export const OPTION_MAX_FAILS = 3;
const optionFailKey = (symbol: string) => `option_fail:${symbol}`;
export function optionFailCount(symbol: string): number {
  return Number(metaGet(optionFailKey(symbol)) ?? 0) || 0;
}
function noteOptionFailure(symbol: string): number {
  const n = optionFailCount(symbol) + 1;
  metaSet(optionFailKey(symbol), String(n));
  return n;
}
function clearOptionFailure(symbol: string): void {
  getDb().prepare('DELETE FROM tweet_feed_meta WHERE key = ?').run(optionFailKey(symbol));
}

// ── Providers (the network, swappable in tests) ────────────────────────────

export interface OutcomeProviders {
  /** Bring the shared daily-bar cache current for these TradeStation symbols. */
  refreshUnderlying(symbols: string[]): Promise<{ failed: { symbol: string; error: string }[] }>;
  /** Cached daily bars for a symbol, from ≤ date ≤ to, ascending. */
  underlyingBars(symbol: string, from: string, to: string): DailyBar[];
  /** The last `barsback` daily bars of an option contract (TradeStation symbol). Throws on failure. */
  fetchOptionBars(symbol: string, barsback: number): Promise<DailyBar[]>;
  /**
   * The session each contract last traded, as a daily bar, from a quote
   * snapshot (≤ 100 symbols per call). Contracts without a quote are left out.
   */
  fetchOptionQuotes(symbols: string[]): Promise<(DailyBar & { symbol: string })[]>;
  now(): Date;
}

interface TSBarRaw { TimeStamp: string; Open: string | number; High: string | number; Low: string | number; Close: string | number; TotalVolume: string | number }

const OPTION_GAP_MS = 150;
/** Contracts fetched per run at most; the rest wait for the next run (TS throttles bursts of bar requests). */
export const OPTION_FETCH_CAP = 300;
const QUOTE_BATCH = 100;

export const defaultProviders: OutcomeProviders = {
  refreshUnderlying: async (symbols) => ({ failed: (await refreshBars(symbols)).failed }),
  underlyingBars: (symbol, from, to) => getBarsBetween(symbol, prevTradingDay(from), to),
  fetchOptionBars: async (symbol, barsback) => {
    const data = await withTsBackoff(() => tsGet<{ Bars?: TSBarRaw[] }>(
      `/marketdata/barcharts/${encodeURIComponent(symbol)}`,
      { params: { interval: '1', unit: 'Daily', barsback } },
    ));
    return (data.Bars ?? [])
      .map((b) => ({ date: b.TimeStamp.slice(0, 10), open: Number(b.Open), high: Number(b.High), low: Number(b.Low), close: Number(b.Close), volume: Number(b.TotalVolume) }))
      .filter((b) => b.date.length === 10 && Number.isFinite(b.close) && Number.isFinite(b.open));
  },
  fetchOptionQuotes: async (symbols) => {
    const { quotes } = await withTsBackoff(() => fetchQuotesDetailed(symbols));
    const out: (DailyBar & { symbol: string })[] = [];
    for (const q of quotes) {
      const date = q.TradeTime ? etDateOf(q.TradeTime) : null;
      const [o, h, l, c] = [Number(q.Open), Number(q.High), Number(q.Low), Number(q.Close)];
      if (!date || !(c > 0) || !Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l)) continue;
      out.push({ symbol: q.Symbol, date, open: o > 0 ? o : c, high: h > 0 ? h : c, low: l > 0 ? l : c, close: c, volume: Number(q.Volume) || 0 });
    }
    return out;
  },
  now: () => new Date(),
};

let providers: OutcomeProviders = defaultProviders;

/** Tests: swap the network out (null restores the real one). */
export function useOutcomeProviders(p: Partial<OutcomeProviders> | null): void {
  providers = { ...defaultProviders, ...(p ?? {}) };
}

// ── The run ────────────────────────────────────────────────────────────────

export type RunTrigger = 'cron' | 'startup' | 'manual' | 'reparse';

export interface RunSummary {
  at: string;
  trigger: RunTrigger;
  /** The last completed session the run filled through. */
  lastSession: string;
  /** Flow rows considered (new, due or in error). */
  considered: number;
  updated: number;
  /** Rows complete after this run (every horizon's session has passed). */
  complete: number;
  /** Rows still waiting on a future session. */
  pending: number;
  /** Rows with an unfilled reachable horizon (symbol failures), retried next run. */
  errored: number;
  /** Contract bar requests made (successful or not). */
  optionContractsFetched: number;
  /** Contracts whose last session came from a quote snapshot (the daily bar wasn't published yet). */
  optionContractsQuoted: number;
  /** Per-symbol failures, first 25. */
  failures: { symbol: string; error: string }[];
  durationMs: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let running = false;

function errorText(err: unknown): string {
  const ax = err as AxiosError;
  if (ax?.isAxiosError) return ax.response?.status ? `HTTP ${ax.response.status}` : ax.message;
  return err instanceof Error ? err.message : String(err);
}

/**
 * One pass: find the flows due, bring their bars current, compute and upsert.
 * Returns null while another run is in progress. Never throws.
 */
export async function runOutcomes(opts: { trigger: RunTrigger; force?: boolean }): Promise<RunSummary | null> {
  if (running) return null;
  running = true;
  const started = providers.now();
  const t0 = Date.now();
  const failures = new Map<string, string>();
  let updated = 0;
  let optionContractsFetched = 0;
  let optionContractsQuoted = 0;
  let lastSession = '';
  let considered = 0;
  try {
    lastSession = lastCompletedSession(started);
    const hedge = loadHedgeConfig();
    const flows = flowsDue(lastSession, opts.force === true);
    considered = flows.length;
    if (flows.length) {
      // Underlyings + SPY through the last completed session, in the shared cache.
      const symbols = [...new Set(flows.map((f) => tsUnderlying(f.ticker)).concat('SPY'))];
      try {
        for (const f of (await providers.refreshUnderlying(symbols)).failed) failures.set(f.symbol, f.error);
      } catch (err) {
        for (const s of symbols) failures.set(s, errorText(err));
      }
      const earliest = flows.reduce((min, f) => (f.posted_at < min ? f.posted_at : min), flows[0].posted_at);
      const from = sessionsForPost(earliest)?.entry ?? lastSession;
      const series = new Map<string, BarSeries | null>();
      const seriesFor = (symbol: string): BarSeries | null => {
        if (!series.has(symbol)) {
          const bars = providers.underlyingBars(symbol, from, lastSession);
          series.set(symbol, bars.length ? seriesOf(bars) : null);
        }
        return series.get(symbol)!;
      };
      const spy = seriesFor('SPY');

      // Option bars: once per contract, only when the cache stops short of what is needed.
      const optionSeries = new Map<string, BarSeries | null>();
      /** Contracts still live on the last session whose daily bars stop short of it: topped up from a quote. */
      const topUp = new Set<string>();
      let fetched = 0;
      const latestCached = (sym: string): string => cachedOptionBars(sym).at(-1)?.date ?? '';
      for (const f of flows) {
        const sym = tsOptionSymbol(f.osi_symbol);
        if (!sym || optionSeries.has(sym)) continue;
        const s = sessionsForPost(f.posted_at);
        if (!s) { optionSeries.set(sym, null); continue; }
        const cached = cachedOptionBars(sym);
        const hs = horizonSessions(s.entry, f.expiry_date);
        const lastNeeded = [hs['20d'], hs.expiry].filter((d): d is string => d !== null).reduce((a, b) => (a > b ? a : b));
        const needThrough = lastNeeded < lastSession ? lastNeeded : lastSession;
        const have = cached[cached.length - 1]?.date ?? '';
        if (have >= needThrough || s.entry > lastSession) {
          optionSeries.set(sym, cached.length ? seriesOf(cached) : null);
          continue;
        }
        if (needThrough === lastSession) topUp.add(sym);
        if (fetched >= OPTION_FETCH_CAP || optionFailCount(sym) >= OPTION_MAX_FAILS) {
          optionSeries.set(sym, cached.length ? seriesOf(cached) : null);
          continue;
        }
        fetched++; // attempts count against the cap, failures included
        try {
          const barsback = Math.min(400, sessionsBetween(have || s.entry, lastSession) + 5);
          const bars = (await providers.fetchOptionBars(sym, barsback)).filter((b) => b.date <= lastSession);
          if (bars.length === 0 && !cached.length) throw new Error('no bars');
          if (bars.length) upsertOptionBars(sym, bars);
          clearOptionFailure(sym);
          const all = cachedOptionBars(sym);
          optionSeries.set(sym, all.length ? seriesOf(all) : null);
        } catch (err) {
          const n = noteOptionFailure(sym);
          // Recorded on the rows (and so retried) until the contract is given up on.
          if (n < OPTION_MAX_FAILS) failures.set(sym, errorText(err));
          optionSeries.set(sym, cached.length ? seriesOf(cached) : null);
          topUp.delete(sym);
        }
        await sleep(OPTION_GAP_MS);
      }
      optionContractsFetched = fetched;

      // The last session's bar, from a quote, for contracts whose daily bars still stop short of it.
      const pending = [...topUp].filter((sym) => latestCached(sym) < lastSession);
      for (let i = 0; i < pending.length; i += QUOTE_BATCH) {
        const batch = pending.slice(i, i + QUOTE_BATCH);
        try {
          for (const q of await providers.fetchOptionQuotes(batch)) {
            if (q.date !== lastSession || !batch.includes(q.symbol)) continue;
            upsertOptionBars(q.symbol, [q]);
            optionSeries.set(q.symbol, seriesOf(cachedOptionBars(q.symbol)));
            optionContractsQuoted++;
          }
        } catch (err) {
          console.warn('[tweet-feed] option quote top-up failed:', errorText(err));
        }
        if (i + QUOTE_BATCH < pending.length) await sleep(OPTION_GAP_MS);
      }

      const now = providers.now();
      getDb().transaction(() => {
        for (const f of flows) {
          const row = computeOutcome({
            flow: f,
            underlying: seriesFor(tsUnderlying(f.ticker)),
            spy,
            option: optionSeries.get(tsOptionSymbol(f.osi_symbol) ?? '') ?? null,
            lastSession,
            hedge,
          });
          if (!row) continue;
          const sym = tsOptionSymbol(f.osi_symbol);
          const optFail = sym ? failures.get(sym) : undefined;
          if (optFail) row.error = [row.error, `${sym}: ${optFail}`].filter(Boolean).join('; ');
          upsertOutcome(row, now);
          updated++;
        }
      })();
    }
    refreshHedgeFlags(hedge);
  } catch (err) {
    console.error('[tweet-feed] outcomes run failed:', String(err));
    failures.set('run', errorText(err));
  }

  let complete = 0;
  let pending = 0;
  let errored = 0;
  try {
    const c = getDb().prepare(`
      SELECT SUM(next_due IS NULL AND error IS NULL) AS complete, SUM(next_due IS NOT NULL) AS pending, SUM(error IS NOT NULL) AS errored
      FROM flow_outcomes
    `).get() as { complete: number | null; pending: number | null; errored: number | null };
    complete = c.complete ?? 0; pending = c.pending ?? 0; errored = c.errored ?? 0;
  } catch { /* counts are informational */ }

  const summary: RunSummary = {
    at: started.toISOString(), trigger: opts.trigger, lastSession, considered, updated, complete, pending, errored,
    optionContractsFetched, optionContractsQuoted, failures: [...failures].slice(0, 25).map(([symbol, error]) => ({ symbol, error })),
    durationMs: Date.now() - t0,
  };
  try {
    metaSet('outcomes_last_run', JSON.stringify(summary));
    if (lastSession) metaSet('outcomes_last_session', lastSession);
  } catch (err) {
    console.warn('[tweet-feed] outcomes meta not saved:', String(err));
  }
  running = false;
  if (considered || failures.size) {
    console.log(`[tweet-feed] outcomes (${opts.trigger}) through ${lastSession}: ${updated}/${considered} rows, ${optionContractsFetched} contracts fetched, ${optionContractsQuoted} quoted, ${failures.size} failures, ${summary.durationMs} ms`);
  }
  return summary;
}

export function isOutcomesRunning(): boolean {
  return running;
}

// ── Status and scheduling ──────────────────────────────────────────────────

export interface OutcomesStatus {
  running: boolean;
  lastRun: RunSummary | null;
  /** Last completed session the job filled through. */
  lastSession: string | null;
  nextRunAt: string | null;
  flows: number;
  rows: number;
  complete: number;
  pending: number;
  errored: number;
  /** Rows whose contract has daily bars (the option view's reach). */
  optionMarked: number;
  withEntry: number;
  hedge: { indexTickers: string[]; premiumUsd: number; file: string };
}

export function outcomesStatus(): OutcomesStatus {
  const db = getDb();
  const c = db.prepare(`
    SELECT (SELECT COUNT(*) FROM flow_alerts) AS flows, COUNT(*) AS rows,
      SUM(next_due IS NULL AND error IS NULL) AS complete, SUM(next_due IS NOT NULL) AS pending, SUM(error IS NOT NULL) AS errored,
      SUM(opt_bars = 1) AS optionMarked, SUM(entry_px IS NOT NULL) AS withEntry
    FROM flow_outcomes
  `).get() as { flows: number; rows: number; complete: number | null; pending: number | null; errored: number | null; optionMarked: number | null; withEntry: number | null };
  let lastRun: RunSummary | null = null;
  try { const raw = metaGet('outcomes_last_run'); lastRun = raw ? (JSON.parse(raw) as RunSummary) : null; } catch { lastRun = null; }
  const hedge = loadHedgeConfig();
  return {
    running,
    lastRun,
    lastSession: metaGet('outcomes_last_session'),
    nextRunAt: task?.getNextRun()?.toISOString() ?? null,
    flows: c.flows, rows: c.rows, complete: c.complete ?? 0, pending: c.pending ?? 0, errored: c.errored ?? 0,
    optionMarked: c.optionMarked ?? 0, withEntry: c.withEntry ?? 0,
    hedge: { indexTickers: [...hedge.indexTickers].sort(), premiumUsd: hedge.premiumUsd, file: path.relative(process.cwd(), HEDGE_JSON) },
  };
}

/** 5:30 PM ET Mon–Fri: after the 4:10 PM bar-final point and the 4:15 snapshot, before the 8 PM idea scan. */
export const OUTCOMES_CRON = '30 17 * * 1-5';
const STARTUP_DELAY_MS = 90_000;

let task: ScheduledTask | null = null;
let startupTimer: NodeJS.Timeout | null = null;

/** Run at boot when the last completed session was never filled (the machine was off at 5:30). */
export async function catchUpOutcomes(): Promise<RunSummary | null> {
  try {
    const expected = lastCompletedSession(providers.now());
    const last = metaGet('outcomes_last_session');
    if (last && last >= expected) return null;
    const n = (getDb().prepare('SELECT COUNT(*) AS n FROM flow_alerts').get() as { n: number }).n;
    if (n === 0) return null;
    console.log(`[tweet-feed] outcomes catch-up: ${expected} not filled yet (last ${last ?? 'never'})`);
    return await runOutcomes({ trigger: 'startup' });
  } catch (err) {
    console.error('[tweet-feed] outcomes catch-up failed:', String(err));
    return null;
  }
}

export function startOutcomes(): void {
  if (task) return;
  task = schedule(OUTCOMES_CRON, () => { void runOutcomes({ trigger: 'cron' }); }, { timezone: 'America/New_York' });
  startupTimer = setTimeout(() => { startupTimer = null; void catchUpOutcomes(); }, STARTUP_DELAY_MS);
  startupTimer.unref();
  console.log('[tweet-feed] outcomes job scheduled for 5:30 PM ET Mon-Fri');
}

export function stopOutcomes(): void {
  task?.stop();
  task = null;
  if (startupTimer) { clearTimeout(startupTimer); startupTimer = null; }
}
