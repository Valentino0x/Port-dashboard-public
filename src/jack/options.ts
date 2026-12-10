/**
 * Options panel: Schwab's chain for one symbol, turned into an IV term
 * structure, 25-delta skew, the move priced into the next report, and the chain.
 *
 * IVs are Black-76 at mid on the forward implied by put-call parity (src/vol/),
 * so dividends and rates come from the market rather than from an assumption.
 * Listed equity options are American; out-of-the-money ones carry little
 * early-exercise premium, which is why the smile uses only that side. Deep
 * in-the-money IVs in the chain table are the least reliable numbers here.
 *
 * Quotes with a very wide spread are dropped before anything is computed. A
 * name with no usable market near the money reads as having no IV, not a wild one.
 *
 * The move priced into a report is the variance the expiry after it holds beyond
 * what the expiry before it would imply over the same time. That is one standard
 * deviation of the report alone, converted to a mean absolute move so it compares
 * directly with the mean absolute reaction of past reports. A straddle can't be
 * compared that way: it also pays for every ordinary day until it expires.
 *
 * jack_iv_daily is the only IV history (Schwab has none to backfill), written by
 * iv-recorder.ts. IV rank stays blank until it holds RANK_MIN_SESSIONS readings.
 */
import { isAuthenticated } from '../brokers/schwab/auth';
import { schwabGet } from '../brokers/schwab/client';
import { schwabChainSymbol } from '../brokers/schwab/options';
import { getBars } from '../db/ideas';
import { getDb } from '../db/schema';
import { etToday, isTradingDay, nextTradingDay } from '../util/market-hours';
import { forwardDelta, impliedVol } from '../vol/black76';
import { ChainQuote, constantMaturity, ExpirySkew, expirySkew } from '../vol/skew';
import { addDays, earningsView, NextEarnings, nextEarnings, ReportTime } from './earnings';

/** Panel request: a tradable range of expiries, enough strikes for the 25-delta wings on $1-strike ETFs. */
const PANEL_CHAIN_DAYS = 200;
const PANEL_STRIKES = 80;
const PANEL_CACHE_MS = 30_000;
const PANEL_CACHE_SYMBOLS = 12;
/** An expiry closer than this is dominated by the last hours' noise. */
const MIN_EXPIRY_DAYS = 1;
/** Quotes wider than this share of mid (or $0.10, for cheap options) are not a market. */
const MAX_SPREAD_OF_MID = 0.6;
const MIN_SPREAD_CAP = 0.1;
const CONSTANT_MATURITY_DAYS = 30;
/** With no expiries on both sides of 30 days, a lone one this near still reads as 30-day IV. */
const NEAREST_EXPIRY_TOLERANCE_DAYS = 7;
const YEAR_DAYS = 365;
const REALIZED_SESSIONS = 20;
const SESSIONS_PER_YEAR = 252;
export const RANK_MIN_SESSIONS = 60;
const RANK_WINDOW = 252;
/** E|x| for a normal with standard deviation 1. */
const MEAN_ABS_OF_SD = Math.sqrt(2 / Math.PI);

export class OptionsUnavailable extends Error {}

/** The chain's own failure: no listed options, or a symbol Schwab doesn't know. */
export class NoChain extends OptionsUnavailable {}

// ── Parsing ──────────────────────────────────────────────────────────────────

export interface Contract extends ChainQuote {
  occ: string;
  last: number | null;
  volume: number;
  oi: number;
}

export interface ParsedChain {
  spot: number | null;
  /** Annualized decimal. */
  rate: number;
  delayed: boolean;
  contracts: Contract[];
}

interface RawContract {
  symbol: string;
  putCall: string;
  strikePrice: number;
  expirationDate: string;
  bid: number;
  ask: number;
  last?: number;
  totalVolume?: number;
  openInterest?: number;
  nonStandard?: boolean;
}

interface RawChain {
  status?: string;
  underlyingPrice?: number;
  interestRate?: number;
  isDelayed?: boolean;
  callExpDateMap?: Record<string, Record<string, RawContract[]>>;
  putExpDateMap?: Record<string, Record<string, RawContract[]>>;
}

const positive = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

function toContract(c: RawContract): Contract | null {
  // Schwab dates an equity expiry at that day's 4:00 PM close.
  const settleMs = Date.parse(c.expirationDate);
  const strike = Number(c.strikePrice);
  if (!Number.isFinite(settleMs) || !(strike > 0)) return null;
  return {
    occ: c.symbol.trim(),
    expiry: c.expirationDate.slice(0, 10),
    settleMs,
    root: c.symbol.trim().split(/\s+/)[0],
    isCall: c.putCall === 'CALL',
    strike,
    bid: Number(c.bid) || 0,
    ask: Number(c.ask) || 0,
    last: positive(c.last),
    volume: Number(c.totalVolume) || 0,
    oi: Number(c.openInterest) || 0,
  };
}

/**
 * Standard contracts only. After a split or merger, adjusted contracts trade
 * under a second root with a different deliverable, so their prices aren't
 * comparable: keep the root most of the chain uses.
 */
export function parseChain(json: unknown): ParsedChain {
  const data = (json ?? {}) as RawChain;
  if (data.status !== 'SUCCESS') throw new NoChain(`no option chain (status ${data.status ?? 'unknown'})`);
  const all: Contract[] = [];
  for (const map of [data.callExpDateMap, data.putExpDateMap]) {
    for (const byStrike of Object.values(map ?? {})) {
      for (const list of Object.values(byStrike)) {
        for (const raw of list) {
          if (raw.nonStandard) continue;
          const c = toContract(raw);
          if (c) all.push(c);
        }
      }
    }
  }
  const roots = new Map<string, number>();
  for (const c of all) roots.set(c.root, (roots.get(c.root) ?? 0) + 1);
  const root = [...roots.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  return {
    spot: positive(data.underlyingPrice),
    // Schwab quotes the rate in percent.
    rate: (Number(data.interestRate) || 0) / 100,
    delayed: data.isDelayed === true,
    contracts: all.filter((c) => c.root === root),
  };
}

// ── Analysis ─────────────────────────────────────────────────────────────────

const mid = (q: ChainQuote) => (q.bid + q.ask) / 2;

export function usableQuote(q: ChainQuote): boolean {
  if (!(q.bid > 0) || q.ask < q.bid) return false;
  return q.ask - q.bid <= Math.max(mid(q) * MAX_SPREAD_OF_MID, MIN_SPREAD_CAP);
}

export interface OptionExpiry {
  expiry: string;
  days: number;
  forward: number;
  atmIv: number | null;
  put25Iv: number | null;
  call25Iv: number | null;
  /** call25Iv − put25Iv. Usually negative on stocks: puts cost more. */
  rr25: number | null;
  straddle: { strike: number; price: number; pct: number } | null;
  callVolume: number;
  putVolume: number;
  callOi: number;
  putOi: number;
  /** Third Friday. */
  monthly: boolean;
  /** Expires after the next report's reaction session. */
  holdsEarnings: boolean;
}

function isMonthly(ymd: string): boolean {
  const day = Number(ymd.slice(8, 10));
  return day >= 15 && day <= 21 && new Date(`${ymd}T12:00:00Z`).getUTCDay() === 5;
}

function byExpiry(contracts: Contract[]): Map<string, Contract[]> {
  const out = new Map<string, Contract[]>();
  for (const c of contracts) {
    const g = out.get(c.expiry);
    if (g) g.push(c);
    else out.set(c.expiry, [c]);
  }
  return out;
}

function straddleOf(contracts: Contract[], forward: number): OptionExpiry['straddle'] {
  const calls = new Map(contracts.filter((c) => c.isCall && usableQuote(c)).map((c) => [c.strike, c]));
  let best: OptionExpiry['straddle'] = null;
  let gap = Infinity;
  for (const p of contracts) {
    if (p.isCall || !usableQuote(p)) continue;
    const c = calls.get(p.strike);
    if (!c || Math.abs(p.strike - forward) >= gap) continue;
    gap = Math.abs(p.strike - forward);
    const price = mid(c) + mid(p);
    best = { strike: p.strike, price, pct: (price / forward) * 100 };
  }
  return best;
}

/** The session whose close has priced a report in. Unknown time: assume the later one, to be sure. */
export function reactionSession(date: string, time: ReportTime): string {
  if (time === 'bmo' && isTradingDay(date)) return date;
  return nextTradingDay(date);
}

export function analyzeExpiries(chain: ParsedChain, nowMs: number, next: Pick<NextEarnings, 'date' | 'time'> | null): OptionExpiry[] {
  const reaction = next ? reactionSession(next.date, next.time) : null;
  const out: OptionExpiry[] = [];
  for (const [expiry, group] of byExpiry(chain.contracts)) {
    const skew: ExpirySkew | null = expirySkew(group.filter(usableQuote), chain.rate, nowMs, MIN_EXPIRY_DAYS);
    if (!skew) continue;
    const sum = (isCall: boolean, f: (c: Contract) => number) => group.filter((c) => c.isCall === isCall).reduce((a, c) => a + f(c), 0);
    out.push({
      expiry,
      days: skew.days,
      forward: skew.forward,
      atmIv: skew.atmIv,
      put25Iv: skew.put25Iv,
      call25Iv: skew.call25Iv,
      rr25: skew.rr25,
      straddle: straddleOf(group, skew.forward),
      callVolume: sum(true, (c) => c.volume),
      putVolume: sum(false, (c) => c.volume),
      callOi: sum(true, (c) => c.oi),
      putOi: sum(false, (c) => c.oi),
      monthly: isMonthly(expiry),
      holdsEarnings: reaction !== null && expiry >= reaction,
    });
  }
  return out.sort((a, b) => a.days - b.days);
}

export interface EarningsPricing {
  date: string;
  time: ReportTime;
  days: number;
  /** Last expiry that closes before the report; first that closes after it. */
  before: string | null;
  after: string | null;
  /** Mean absolute move priced for the report alone, %. Null when it can't be separated. */
  impliedMove: number | null;
  /** The straddle to `after`, %: the report plus every ordinary day until that expiry. */
  straddleMove: number | null;
  /** Mean absolute reaction of past reports, %. */
  pastMove: number | null;
  pastN: number;
  /** impliedMove / pastMove. */
  ratio: number | null;
}

export function earningsPricing(
  expiries: OptionExpiry[],
  next: NextEarnings,
  past: { mean: number | null; n: number },
): EarningsPricing {
  const reaction = reactionSession(next.date, next.time);
  const priced = expiries.filter((e) => e.atmIv !== null);
  const after = priced.find((e) => e.expiry >= reaction) ?? null;
  const closesBefore = (e: OptionExpiry) => (next.time === 'amc' ? e.expiry <= next.date : e.expiry < next.date);
  const before = [...priced].reverse().find(closesBefore) ?? null;

  let impliedMove: number | null = null;
  if (after && before) {
    const T = after.days / YEAR_DAYS;
    const variance = (after.atmIv! ** 2 - before.atmIv! ** 2) * T;
    if (variance > 0) impliedMove = Math.sqrt(variance) * MEAN_ABS_OF_SD * 100;
  }
  return {
    date: next.date,
    time: next.time,
    days: next.days,
    before: before?.expiry ?? null,
    after: after?.expiry ?? null,
    impliedMove,
    straddleMove: after?.straddle?.pct ?? null,
    pastMove: past.mean,
    pastN: past.n,
    ratio: impliedMove !== null && past.mean ? impliedMove / past.mean : null,
  };
}

export interface ChainSide {
  occ: string;
  bid: number;
  ask: number;
  last: number | null;
  volume: number;
  oi: number;
  iv: number | null;
  delta: number | null;
}

export interface ChainRow {
  strike: number;
  call: ChainSide | null;
  put: ChainSide | null;
}

function sideOf(c: Contract, forward: number, T: number, rate: number): ChainSide {
  const iv = usableQuote(c) ? impliedVol(mid(c), forward, c.strike, T, rate, c.isCall) : null;
  return {
    occ: c.occ,
    bid: c.bid,
    ask: c.ask,
    last: c.last,
    volume: c.volume,
    oi: c.oi,
    iv,
    delta: iv === null ? null : forwardDelta(forward, c.strike, T, iv, c.isCall),
  };
}

export function chainRows(contracts: Contract[], expiry: OptionExpiry, rate: number): ChainRow[] {
  const T = expiry.days / YEAR_DAYS;
  const rows = new Map<number, ChainRow>();
  for (const c of contracts) {
    if (c.expiry !== expiry.expiry) continue;
    const row = rows.get(c.strike) ?? { strike: c.strike, call: null, put: null };
    if (c.isCall) row.call = sideOf(c, expiry.forward, T, rate);
    else row.put = sideOf(c, expiry.forward, T, rate);
    rows.set(c.strike, row);
  }
  return [...rows.values()].sort((a, b) => a.strike - b.strike);
}

/** Close-to-close realized volatility over the last `sessions` returns, annualized. */
export function realizedVol(closes: number[], sessions = REALIZED_SESSIONS): number | null {
  if (closes.length < sessions + 1) return null;
  const tail = closes.slice(-(sessions + 1));
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (!(tail[i] > 0) || !(tail[i - 1] > 0)) return null;
    rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance * SESSIONS_PER_YEAR);
}

export interface IvRank {
  /** Readings in the window. */
  n: number;
  from: string | null;
  /** (today − low) / (high − low), 0–100. Null until enough history. */
  rank: number | null;
  /** Share of readings below today, 0–100. Null until enough history. */
  percentile: number | null;
  low: number | null;
  high: number | null;
}

export function ivRank(history: { date: string; atmIv: number | null }[], current: number | null): IvRank {
  const xs = history.filter((h): h is { date: string; atmIv: number } => h.atmIv !== null).slice(-RANK_WINDOW);
  const from = xs[0]?.date ?? null;
  if (xs.length === 0) return { n: 0, from, rank: null, percentile: null, low: null, high: null };
  const values = xs.map((h) => h.atmIv);
  const low = Math.min(...values), high = Math.max(...values);
  if (current === null || xs.length < RANK_MIN_SESSIONS) return { n: xs.length, from, rank: null, percentile: null, low, high };
  return {
    n: xs.length,
    from,
    rank: high > low ? Math.max(0, Math.min(100, ((current - low) / (high - low)) * 100)) : null,
    percentile: (values.filter((v) => v < current).length / values.length) * 100,
    low,
    high,
  };
}

export interface IvReading {
  spot: number | null;
  atmIv: number | null;
  put25Iv: number | null;
  call25Iv: number | null;
  rr25: number | null;
}

/** The 30-day constant-maturity reading, what the daily record keeps. */
export function constantMaturityReading(expiries: OptionExpiry[], spot: number | null): IvReading {
  const at = (pick: (e: OptionExpiry) => number | null) => {
    const bracketed = constantMaturity(expiries, pick, CONSTANT_MATURITY_DAYS);
    if (bracketed !== null) return bracketed;
    const near = expiries
      .filter((e) => pick(e) !== null && Math.abs(e.days - CONSTANT_MATURITY_DAYS) <= NEAREST_EXPIRY_TOLERANCE_DAYS)
      .sort((a, b) => Math.abs(a.days - CONSTANT_MATURITY_DAYS) - Math.abs(b.days - CONSTANT_MATURITY_DAYS))[0];
    return near ? pick(near) : null;
  };
  return {
    spot,
    atmIv: at((e) => e.atmIv),
    put25Iv: at((e) => e.put25Iv),
    call25Iv: at((e) => e.call25Iv),
    rr25: at((e) => e.rr25),
  };
}

// ── IV history ───────────────────────────────────────────────────────────────

export function saveIvReading(symbol: string, date: string, r: IvReading, now = new Date()): void {
  getDb().prepare(`
    INSERT INTO jack_iv_daily (symbol, date, recorded_at, spot, atm_iv_30d, put25_iv_30d, call25_iv_30d, rr25_30d)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(symbol, date) DO UPDATE SET
      recorded_at = excluded.recorded_at, spot = excluded.spot, atm_iv_30d = excluded.atm_iv_30d,
      put25_iv_30d = excluded.put25_iv_30d, call25_iv_30d = excluded.call25_iv_30d, rr25_30d = excluded.rr25_30d
  `).run(symbol, date, now.toISOString(), r.spot, r.atmIv, r.put25Iv, r.call25Iv, r.rr25);
}

/** Readings strictly before `before`, oldest first. */
export function ivHistory(symbol: string, before: string, limit = RANK_WINDOW): { date: string; atmIv: number | null; rr25: number | null }[] {
  const rows = getDb().prepare(`
    SELECT date, atm_iv_30d AS atmIv, rr25_30d AS rr25 FROM jack_iv_daily
    WHERE symbol = ? AND date < ? ORDER BY date DESC LIMIT ?
  `).all(symbol, before, limit) as { date: string; atmIv: number | null; rr25: number | null }[];
  return rows.reverse();
}

export function symbolsRecorded(date: string): Set<string> {
  const rows = getDb().prepare('SELECT symbol FROM jack_iv_daily WHERE date = ?').all(date) as { symbol: string }[];
  return new Set(rows.map((r) => r.symbol));
}

// ── Fetch ────────────────────────────────────────────────────────────────────

/** Schwab answers 400 / 404 for a symbol with no chain; anything else is the request failing. */
export async function fetchChain(symbol: string, req: { fromDays?: number; toDays: number; strikes: number; timeoutMs: number }): Promise<ParsedChain> {
  if (!isAuthenticated()) throw new OptionsUnavailable('Schwab is not connected');
  const today = etToday();
  let json: unknown;
  try {
    json = await schwabGet<unknown>('/marketdata/v1/chains', {
      params: {
        symbol: schwabChainSymbol(symbol),
        fromDate: addDays(today, req.fromDays ?? 0),
        toDate: addDays(today, req.toDays),
        strikeCount: req.strikes,
        strategy: 'SINGLE',
      },
      timeout: req.timeoutMs,
    });
  } catch (err) {
    const status = (err as { response?: { status?: number } }).response?.status;
    if (status === 400 || status === 404) throw new NoChain(`no option chain for ${symbol}`);
    throw err;
  }
  return parseChain(json);
}

const cache = new Map<string, { at: number; chain: ParsedChain }>();
const inflight = new Map<string, Promise<ParsedChain>>();

function panelChain(symbol: string): Promise<ParsedChain> {
  const hit = cache.get(symbol);
  if (hit && Date.now() - hit.at < PANEL_CACHE_MS) return Promise.resolve(hit.chain);
  const pending = inflight.get(symbol);
  if (pending) return pending;
  const p = fetchChain(symbol, { toDays: PANEL_CHAIN_DAYS, strikes: PANEL_STRIKES, timeoutMs: 25_000 })
    .then((chain) => {
      cache.delete(symbol);
      cache.set(symbol, { at: Date.now(), chain });
      while (cache.size > PANEL_CACHE_SYMBOLS) cache.delete(cache.keys().next().value as string);
      return chain;
    })
    .finally(() => { inflight.delete(symbol); });
  inflight.set(symbol, p);
  return p;
}

// ── Panel ────────────────────────────────────────────────────────────────────

export interface OptionsView {
  symbol: string;
  spot: number | null;
  delayed: boolean;
  computedAt: string;
  iv30: IvReading;
  /** Realized volatility over the last 20 sessions. */
  hv20: number | null;
  rank: IvRank;
  earnings: EarningsPricing | null;
  term: OptionExpiry[];
  expiry: string | null;
  chain: ChainRow[];
}

/** The chain table's default: the expiry nearest 30 days. */
export function defaultExpiry(term: OptionExpiry[]): string | null {
  let best: OptionExpiry | null = null;
  for (const e of term) if (!best || Math.abs(e.days - CONSTANT_MATURITY_DAYS) < Math.abs(best.days - CONSTANT_MATURITY_DAYS)) best = e;
  return best?.expiry ?? null;
}

export async function optionsView(symbol: string, wanted: string | null): Promise<OptionsView> {
  if (symbol.startsWith('/')) throw new OptionsUnavailable('options on futures are not covered: JACK reads equity option chains from Schwab');
  const chain = await panelChain(symbol);
  const now = Date.now();
  const today = etToday(new Date(now));
  const next = nextEarnings(symbol, today);
  const term = analyzeExpiries(chain, now, next);
  const iv30 = constantMaturityReading(term, chain.spot);
  const closes = getBars(symbol, REALIZED_SESSIONS + 5).map((b) => b.close);
  const expiry = wanted && term.some((e) => e.expiry === wanted) ? wanted : defaultExpiry(term);
  const selected = term.find((e) => e.expiry === expiry) ?? null;
  return {
    symbol,
    spot: chain.spot,
    delayed: chain.delayed,
    computedAt: new Date(now).toISOString(),
    iv30,
    hv20: realizedVol(closes),
    rank: ivRank(ivHistory(symbol, today), iv30.atmIv),
    earnings: next ? earningsPricing(term, next, earningsView(symbol, null, today).avgMove) : null,
    term,
    expiry,
    chain: selected ? chainRows(chain.contracts, selected, chain.rate) : [],
  };
}
