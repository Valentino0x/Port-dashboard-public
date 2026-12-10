/**
 * Futures in JACK: the CME, CBOT and COMEX contracts the trader uses, as
 * continuous series. JACK names a future by its CME/Schwab root ('/NQ',
 * '/ZW', '/6J'), the convention the broker positions use. TradeStation's
 * continuous symbol ('@NQ', '@W', '@JY', via tsMarketSymbol) is only used
 * when requesting data. NYMEX (crude, natural gas, platinum) isn't entitled on
 * this TradeStation account (quotes come back NotEntitled, checked
 * 2026-11-18), so it isn't listed.
 *
 * Daily bars go into idea_bars under the JACK symbol, so the chart, the
 * screener's standalone rows and the shared bar math read them like a
 * stock's. A futures session ends at 5 PM ET; its bar counts as settled from
 * 5:15 PM, and every refresh rewrites the last 15 bars so an early print is
 * corrected (more after a longer absence, so no session goes missing). The
 * continuous series are back-adjusted, so a roll shifts every older bar: when
 * the oldest overlapping stored close no longer matches, the whole series is
 * reloaded (refreshOne), keeping the stored bars in one frame for the trend
 * legs in futures-context.ts. The first refresh of each root in a process
 * re-fetches everything stored, so a step the tail check can't see (one an
 * older build's tail refresh left after a roll) heals at the next start.
 * Quotes are fetched here, apart from JACK's equity quote poller,
 * whose session rules (9:30–4:00, pre-market) don't fit a 23-hour market.
 */
import { tsGet } from '../brokers/tradestation/client';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotesDetailed } from '../brokers/tradestation/quotes';
import { withTsBackoff } from '../brokers/tradestation/throttle';
import { canonicalFuturesRoot, getFuturesRootSymbol, tsMarketSymbol } from '../config/constants';
import { getBars, getBarsBetween, latestBarDate, upsertBars } from '../db/ideas';
import { getSetting } from '../db/settings';
import { COMMODITY_ROOTS } from '../discipline/rules';
import { changedCloses, seriesReshifted } from '../ideas/series-heal';
import type { DailyBar } from '../ideas/types';
import type { PositionHeat } from '../risk/heat';
import { etClock, isTradingDay, nextTradingDay, prevTradingDay } from '../util/market-hours';
import { atr, sma } from './indicators';
import { completedBars, dropSeries } from './series';

export type FuturesGroup = 'Index' | 'Metals' | 'Rates' | 'Grains' | 'FX';

export interface FutureSpec {
  /** JACK symbol: the CME/Schwab root. */
  symbol: string;
  name: string;
  group: FuturesGroup;
  /** Dollars per point in TradeStation's price units (fallback when a quote doesn't say). */
  pointValue: number;
  /**
   * Another listed future with the same price whose series this one uses,
   * when TradeStation has no continuous series of its own (@SIL → 400). Bars
   * are copied under this symbol; quotes are the series' with this point value.
   */
  series?: string;
}

export const FUTURES: FutureSpec[] = [
  { symbol: '/ES', name: 'E-mini S&P 500', group: 'Index', pointValue: 50 },
  { symbol: '/MES', name: 'Micro E-mini S&P 500', group: 'Index', pointValue: 5 },
  { symbol: '/NQ', name: 'E-mini Nasdaq-100', group: 'Index', pointValue: 20 },
  { symbol: '/MNQ', name: 'Micro E-mini Nasdaq-100', group: 'Index', pointValue: 2 },
  { symbol: '/RTY', name: 'E-mini Russell 2000', group: 'Index', pointValue: 50 },
  { symbol: '/GC', name: 'Gold', group: 'Metals', pointValue: 100 },
  { symbol: '/MGC', name: 'Micro Gold', group: 'Metals', pointValue: 10 },
  { symbol: '/SI', name: 'Silver', group: 'Metals', pointValue: 5000 },
  { symbol: '/SIL', name: '1,000 oz Silver', group: 'Metals', pointValue: 1000, series: '/SI' },
  { symbol: '/HG', name: 'Copper', group: 'Metals', pointValue: 25000 },
  { symbol: '/ZN', name: '10-Year T-Note', group: 'Rates', pointValue: 1000 },
  { symbol: '/ZB', name: '30-Year T-Bond', group: 'Rates', pointValue: 1000 },
  { symbol: '/ZC', name: 'Corn', group: 'Grains', pointValue: 50 },
  { symbol: '/ZW', name: 'Wheat', group: 'Grains', pointValue: 50 },
  { symbol: '/ZS', name: 'Soybeans', group: 'Grains', pointValue: 50 },
  { symbol: '/6J', name: 'Japanese Yen', group: 'FX', pointValue: 125_000 },
  { symbol: '/6E', name: 'Euro FX', group: 'FX', pointValue: 125_000 },
];

export const NOT_ENTITLED = ['/CL crude', '/NG natural gas', '/PL platinum', '/MCL micro crude'];

const BY_CANON = new Map(FUTURES.map((f) => [canonicalFuturesRoot(f.symbol), f]));

export const isFuturesSymbol = (s: string | null | undefined): boolean => !!s && s.trim().startsWith('/');

/** The listed future for a root or a contract ('/NQ', '/NQZ26', '/JY', '/6JZ26'), else null. */
export function futureSpec(symbol: string): FutureSpec | null {
  const s = symbol.trim().toUpperCase();
  if (!s.startsWith('/')) return null;
  return BY_CANON.get(canonicalFuturesRoot(getFuturesRootSymbol(s))) ?? null;
}

export const isCommodity = (symbol: string): boolean => COMMODITY_ROOTS.has(getFuturesRootSymbol(symbol.toUpperCase()).replace(/^\//, ''));

/**
 * The symbol to request from TradeStation for a JACK futures symbol: a root's
 * continuous series (via its `series` stand-in when it has none), a contract as itself.
 */
export function futuresWireSymbol(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  const spec = futureSpec(s);
  if (spec && spec.symbol === s && spec.series) return tsMarketSymbol(spec.series);
  return tsMarketSymbol(s);
}

// ── Sessions ─────────────────────────────────────────────────────────────────

const dayOfWeek = (ymd: string) => new Date(`${ymd}T12:00:00Z`).getUTCDay();

/** Sunday 6 PM to Friday 5 PM ET, less the daily 5–6 PM break. */
export function futuresMarketOpen(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  const dow = dayOfWeek(ymd);
  if (dow === 6) return false;
  if (dow === 0) return minutes >= 18 * 60;
  if (minutes >= 17 * 60 && minutes < 18 * 60) return false;
  return dow !== 5 || minutes < 17 * 60;
}

/** The session trading now (a session is dated by the day it ends), or null when closed for the weekend. */
export function futuresSessionDate(now = new Date()): string | null {
  const { ymd, minutes } = etClock(now);
  const dow = dayOfWeek(ymd);
  if (minutes >= 18 * 60) return dow === 5 || dow === 6 ? null : nextTradingDay(ymd);
  if (dow === 0 || dow === 6) return null;
  return ymd;
}

/** The newest session whose daily bar is final. */
export function lastSettledSession(now = new Date()): string {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= 17 * 60 + 15 ? ymd : prevTradingDay(ymd);
}

// ── Quotes ───────────────────────────────────────────────────────────────────

export interface FuturesQuote {
  symbol: string;
  /** The contract TradeStation's continuous series points at now, e.g. NQZ26. */
  contract: string | null;
  description: string | null;
  last: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  volume: number | null;
  pointValue: number;
  tradeTime: string | null;
  error: string | null;
}

const QUOTE_TTL_MS = 10_000;
let quoteCache: { at: number; map: Map<string, FuturesQuote> } | null = null;
let quoteInflight: Promise<Map<string, FuturesQuote>> | null = null;

const posNum = (v: unknown): number | null => {
  const x = Number(v);
  return Number.isFinite(x) && x > 0 ? x : null;
};

/** Quotes for every listed future in one request (cached ~10 s). */
export async function futuresQuotes(maxAgeMs = QUOTE_TTL_MS): Promise<Map<string, FuturesQuote>> {
  if (quoteCache && Date.now() - quoteCache.at < maxAgeMs) return quoteCache.map;
  if (quoteInflight) return quoteInflight;
  quoteInflight = (async () => {
    const wire = new Map(FUTURES.filter((f) => !f.series).map((f) => [tsMarketSymbol(f.symbol), f]));
    const { quotes, errors } = await fetchQuotesDetailed([...wire.keys()]);
    const map = new Map<string, FuturesQuote>();
    for (const raw of quotes as unknown as Record<string, unknown>[]) {
      const spec = wire.get(String(raw.Symbol ?? '').toUpperCase());
      if (!spec) continue;
      map.set(spec.symbol, {
        symbol: spec.symbol,
        contract: typeof raw.TradableSymbol === 'string' ? raw.TradableSymbol : null,
        description: typeof raw.Description === 'string' ? raw.Description : null,
        last: posNum(raw.Last),
        open: posNum(raw.Open),
        high: posNum(raw.High),
        low: posNum(raw.Low),
        prevClose: posNum(raw.PreviousClose),
        volume: Number.isFinite(Number(raw.Volume)) ? Number(raw.Volume) : null,
        pointValue: posNum(raw.PointValue) ?? spec.pointValue,
        tradeTime: typeof raw.TradeTime === 'string' && !raw.TradeTime.startsWith('0001') ? raw.TradeTime : null,
        error: typeof raw.Error === 'string' && raw.Error ? raw.Error : null,
      });
    }
    for (const e of errors) {
      const spec = wire.get(String(e.Symbol ?? '').toUpperCase());
      if (spec && !map.has(spec.symbol)) {
        map.set(spec.symbol, { symbol: spec.symbol, contract: null, description: null, last: null, open: null, high: null, low: null, prevClose: null, volume: null, pointValue: spec.pointValue, tradeTime: null, error: e.Error });
      }
    }
    // Stand-ins: the series' prices, this contract's size.
    for (const f of FUTURES) {
      const src = f.series ? map.get(f.series) : undefined;
      if (src) map.set(f.symbol, { ...src, symbol: f.symbol, contract: null, description: null, pointValue: f.pointValue });
    }
    quoteCache = { at: Date.now(), map };
    return map;
  })().finally(() => { quoteInflight = null; });
  return quoteInflight;
}

export async function futuresQuote(symbol: string): Promise<FuturesQuote | null> {
  const spec = futureSpec(symbol);
  if (!spec || !tsAuthed()) return null;
  return (await futuresQuotes()).get(spec.symbol) ?? null;
}

// ── Daily bars ───────────────────────────────────────────────────────────────

interface TSBarRaw { TimeStamp: string; Open: string | number; High: string | number; Low: string | number; Close: string | number; TotalVolume: string | number }

const FULL_BARS = 800;
const addDaysYmd = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const TAIL_BARS = 15;
/** Stored sessions a tail refresh reaches back into, however long the absence. */
const OVERLAP = 5;
const RETRY_OK_MS = 15 * 60_000;
const RETRY_FAIL_MS = 10 * 60_000;
const refreshState = new Map<string, { at: number; ok: boolean; error: string | null }>();
const refreshInflight = new Map<string, Promise<void>>();
/** Roots whose whole stored series this process has fetched (refreshOne's first pass per root). */
const verifiedRoots = new Set<string>();
/** Rewrites per root in this process; a copy (/SIL ← /SI) re-copies after its series is rewritten. */
const seriesWrites = new Map<string, number>();
const copiedWrites = new Map<string, number>();

/** Weekdays after `from` through `to`: an upper bound on the futures sessions between them. */
function weekdaysAfter(from: string, to: string): number {
  let n = 0;
  for (let d = addDaysYmd(from, 1); d <= to; d = addDaysYmd(d, 1)) {
    const w = dayOfWeek(d);
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

/**
 * Bars to request on a refresh: the whole history on a first load, else the
 * last 15 — or, after a longer absence, enough to reach a few sessions back
 * into what's stored, so a gap never leaves a hole of missing sessions.
 */
export function refreshBarsback(have: number, lastStored: string | null, settled: string): number {
  if (have < 250 || !lastStored) return FULL_BARS;
  return Math.max(TAIL_BARS, weekdaysAfter(lastStored, settled) + OVERLAP);
}

// The tail checks live in src/ideas/series-heal.ts (shared with the idea_bars
// split heal); re-exported so existing imports keep working. Their default
// tolerance is this module's (1e-9), unchanged.
export { changedCloses, seriesReshifted } from '../ideas/series-heal';

type DailyFetch = (wireSymbol: string, barsback: number) => Promise<TSBarRaw[]>;
const tsDailyBars: DailyFetch = async (wireSymbol, barsback) =>
  (await withTsBackoff(() => tsGet<{ Bars?: TSBarRaw[] }>(`/marketdata/barcharts/${encodeURIComponent(wireSymbol)}`, {
    params: { interval: '1', unit: 'Daily', barsback },
  }))).Bars ?? [];

/** Settled daily bars from TradeStation's continuous series (pure filter over the raw response). */
export function settledBars(raw: TSBarRaw[], settled: string): DailyBar[] {
  return raw
    .map((r) => ({
      date: String(r.TimeStamp).slice(0, 10),
      open: Number(r.Open), high: Number(r.High), low: Number(r.Low), close: Number(r.Close), volume: Number(r.TotalVolume ?? 0),
    }))
    .filter((b) => b.date.length === 10 && b.date <= settled && [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0));
}

/**
 * One root's refresh (ensureFuturesBars is the entry point; the fetch is
 * injectable for tests). The first refresh of a root in a process fetches
 * everything stored, which rewrites any step the tail check can't see; after
 * that a tail, reloading it all when the tail shows a re-shift.
 */
export async function refreshOne(spec: FutureSpec, now: Date, fetchDaily: DailyFetch = tsDailyBars): Promise<void> {
  const stored = getBars(spec.symbol, FULL_BARS);
  const have = stored.length;
  const settled = lastSettledSession(now);
  const wire = tsMarketSymbol(spec.symbol);
  // Back to the oldest stored bar (the table can hold more than FULL_BARS).
  const wholeSeries = () => Math.max(FULL_BARS, weekdaysAfter(getBarsBetween(spec.symbol, '', settled)[0]?.date ?? stored[0].date, settled) + OVERLAP);
  try {
    let bars: DailyBar[];
    if (have >= 250 && !verifiedRoots.has(spec.symbol)) {
      bars = settledBars(await fetchDaily(wire, wholeSeries()), settled);
      const changed = changedCloses(stored, bars);
      if (changed) console.log(`[futures] ${spec.symbol}: first refresh this run rewrote ${changed} stored closes (${wire} re-shifted since they were stored)`);
    } else {
      bars = settledBars(await fetchDaily(wire, refreshBarsback(have, have ? stored[have - 1].date : null, settled)), settled);
      if (have >= 250 && seriesReshifted(stored, bars)) {
        // A roll re-shifted the series: rewrite every stored bar in today's frame.
        bars = settledBars(await fetchDaily(wire, wholeSeries()), settled);
        console.log(`[futures] ${spec.symbol}: ${wire} re-shifted (a roll); reloaded ${bars.length} bars`);
      }
    }
    if (bars.length) {
      upsertBars(spec.symbol, bars);
      seriesWrites.set(spec.symbol, (seriesWrites.get(spec.symbol) ?? 0) + 1);
      verifiedRoots.add(spec.symbol);
    }
    dropSeries(spec.symbol);
    refreshState.set(spec.symbol, { at: Date.now(), ok: true, error: bars.length ? null : 'no bars returned' });
  } catch (err) {
    refreshState.set(spec.symbol, { at: Date.now(), ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Bring a listed future's daily bars current (no-op when fresh, rate-limited when failing). */
export async function ensureFuturesBars(symbol: string, now = new Date()): Promise<void> {
  const spec = futureSpec(symbol);
  if (!spec || !tsAuthed()) return;
  if (spec.series) {
    // Same prices as the series: refresh it, then copy what this symbol lacks.
    await ensureFuturesBars(spec.series, now);
    const mine = latestBarDate(spec.symbol);
    const theirs = latestBarDate(spec.series);
    const writes = seriesWrites.get(spec.series) ?? 0;
    if (theirs && (!mine || mine < theirs || copiedWrites.get(spec.symbol) !== writes)) {
      // The whole series, not just the new bars: a roll re-shifts its history
      // (refreshOne reloads it), so copy again whenever it was rewritten — and once per run.
      upsertBars(spec.symbol, getBarsBetween(spec.series, '', theirs));
      copiedWrites.set(spec.symbol, writes);
      dropSeries(spec.symbol);
    }
    return;
  }
  const last = latestBarDate(spec.symbol);
  // Current bars still get one whole-series fetch per run (refreshOne), so a stale step heals at start.
  if (last && last >= lastSettledSession(now) && verifiedRoots.has(spec.symbol)) return;
  const st = refreshState.get(spec.symbol);
  if (st && Date.now() - st.at < (st.ok ? RETRY_OK_MS : RETRY_FAIL_MS)) return;
  let p = refreshInflight.get(spec.symbol);
  if (!p) {
    p = refreshOne(spec, now).finally(() => refreshInflight.delete(spec.symbol));
    refreshInflight.set(spec.symbol, p);
  }
  await p;
}

/** Today's bar so far from a quote, when the session in progress is newer than the last settled bar. */
export function futuresDevelopingBar(last: DailyBar | undefined, q: FuturesQuote | null, now = new Date()): DailyBar | null {
  const session = futuresSessionDate(now);
  if (!q || !session || q.last === null || q.open === null) return null;
  if (last && session <= last.date) return null;
  return {
    date: session,
    open: q.open,
    high: Math.max(q.high ?? q.last, q.last),
    low: Math.min(q.low ?? q.last, q.last),
    close: q.last,
    volume: q.volume ?? 0,
  };
}

/** Settled bars (the newest `limit`) plus the session in progress, for a listed future. */
export async function futuresBars(symbol: string, now = new Date(), limit?: number): Promise<{ bars: DailyBar[]; live: boolean; quote: FuturesQuote | null }> {
  const spec = futureSpec(symbol);
  if (!spec) return { bars: [], live: false, quote: null };
  await ensureFuturesBars(spec.symbol, now);
  const bars = limit ? getBars(spec.symbol, limit) : completedBars(spec.symbol);
  const quote = await futuresQuote(spec.symbol).catch(() => null);
  const dev = futuresDevelopingBar(bars[bars.length - 1], quote, now);
  return dev ? { bars: [...bars, dev], live: true, quote } : { bars, live: false, quote };
}

// ── The panel's view ─────────────────────────────────────────────────────────

export interface FutureRow {
  symbol: string;
  name: string;
  group: FuturesGroup;
  contract: string | null;
  last: number | null;
  chgPct: number | null;
  chg1w: number | null;
  chg1m: number | null;
  /** ATR14 in points and as % of price; atrDollars = one contract's ATR in dollars. */
  atr: number | null;
  atrPct: number | null;
  atrDollars: number | null;
  pointValue: number;
  /** One contract's notional. */
  notional: number | null;
  /** Contracts whose notional equals 1× net worth. */
  contractsPerNw: number | null;
  /** Price vs the 50- and 200-day averages: both above and 50 > 200 = up, the mirror = down. */
  trend: 'up' | 'down' | 'mixed' | null;
  distHigh52: number | null;
  commodity: boolean;
  held: { contracts: number; notional: number; nwMultiple: number | null; openPnl: number; accounts: string[]; legs: string[] } | null;
  barDate: string | null;
  error: string | null;
}

export interface FuturesView {
  asOf: string;
  open: boolean;
  session: string | null;
  nav: number | null;
  rows: FutureRow[];
  commodities: { notional: number; pct: number | null; limit: number | null };
  notEntitled: string[];
}

const pctChange = (a: number | null | undefined, b: number | null | undefined) => (a && b ? (a / b - 1) * 100 : null);

/** One row's numbers from bars and a quote (pure). */
export function futureRow(spec: FutureSpec, bars: DailyBar[], q: FuturesQuote | null, nav: number | null, held: FutureRow['held']): FutureRow {
  const closes = bars.map((b) => b.close);
  const n = closes.length;
  const last = q?.last ?? (n ? closes[n - 1] : null);
  const pv = q?.pointValue ?? spec.pointValue;
  const a = n >= 15 ? atr(bars, 14)[n - 1] : NaN;
  const s50 = n >= 50 ? sma(closes, 50)[n - 1] : NaN;
  const s200 = n >= 200 ? sma(closes, 200)[n - 1] : NaN;
  const ref = n ? closes[n - 1] : null;
  let trend: FutureRow['trend'] = null;
  if (ref !== null && Number.isFinite(s50) && Number.isFinite(s200)) {
    trend = ref > s50 && ref > s200 && s50 > s200 ? 'up' : ref < s50 && ref < s200 && s50 < s200 ? 'down' : 'mixed';
  }
  const hi52 = n ? Math.max(...bars.slice(-252).map((b) => b.high)) : null;
  const notional = last !== null ? last * pv : null;
  return {
    symbol: spec.symbol,
    name: spec.name,
    group: spec.group,
    contract: q?.contract ?? null,
    last,
    chgPct: pctChange(last, q?.prevClose ?? (n >= 2 ? closes[n - 2] : null)),
    chg1w: n > 5 ? pctChange(last, closes[n - 6]) : null,
    chg1m: n > 21 ? pctChange(last, closes[n - 22]) : null,
    atr: Number.isFinite(a) ? a : null,
    atrPct: Number.isFinite(a) && last ? (a / last) * 100 : null,
    atrDollars: Number.isFinite(a) ? a * pv : null,
    pointValue: pv,
    notional,
    contractsPerNw: notional && nav ? nav / notional : null,
    trend,
    distHigh52: hi52 && last ? (last / hi52 - 1) * 100 : null,
    commodity: isCommodity(spec.symbol),
    held,
    barDate: n ? bars[n - 1].date : null,
    error: q?.error ?? null,
  };
}

/** Held futures grouped by listed root (signed contracts, notional, open P&L). */
export function heldFutures(positions: PositionHeat[], nav: number | null): Map<string, NonNullable<FutureRow['held']>> {
  const out = new Map<string, NonNullable<FutureRow['held']>>();
  for (const p of positions) {
    if (p.assetType !== 'future') continue;
    const spec = futureSpec(p.symbol);
    const key = spec?.symbol ?? getFuturesRootSymbol(p.symbol.toUpperCase());
    const h = out.get(key) ?? { contracts: 0, notional: 0, nwMultiple: null, openPnl: 0, accounts: [], legs: [] };
    h.contracts += p.side === 'short' ? -Math.abs(p.quantity) : Math.abs(p.quantity);
    h.notional += Math.abs(p.exposure);
    h.openPnl += p.openPnL;
    if (!h.accounts.includes(p.accountTag)) h.accounts.push(p.accountTag);
    if (!h.legs.includes(p.symbol)) h.legs.push(p.symbol);
    h.nwMultiple = nav ? h.notional / nav : null;
    out.set(key, h);
  }
  return out;
}

export async function futuresView(heat: { nav: number; positions: PositionHeat[] } | null, now = new Date()): Promise<FuturesView> {
  const nav = heat?.nav ?? null;
  const held = heldFutures(heat?.positions ?? [], nav);
  const quotes = tsAuthed() ? await futuresQuotes().catch(() => new Map<string, FuturesQuote>()) : new Map<string, FuturesQuote>();
  const rows: FutureRow[] = [];
  for (const spec of FUTURES) {
    await ensureFuturesBars(spec.symbol, now);
    const q = quotes.get(spec.symbol) ?? null;
    const settled = completedBars(spec.symbol);
    const dev = futuresDevelopingBar(settled[settled.length - 1], q, now);
    rows.push(futureRow(spec, dev ? [...settled, dev] : settled, q, nav, held.get(spec.symbol) ?? null));
  }
  let commodityNotional = 0;
  for (const [root, h] of held) if (isCommodity(root)) commodityNotional += h.notional;
  return {
    asOf: now.toISOString(),
    open: futuresMarketOpen(now),
    session: futuresSessionDate(now),
    nav,
    rows,
    commodities: { notional: commodityNotional, pct: nav ? (commodityNotional / nav) * 100 : null, limit: getSetting('maxCommodityFuturesPct') },
    notEntitled: NOT_ENTITLED,
  };
}
