/**
 * The checklist's source registry (Playbook Phase 3): each source_key reads
 * one existing function's output into an AutoValue. FROZEN exports:
 * SOURCE_INFO, SOURCE_KEYS, readSources (contract §3.5, §5.1).
 *
 * Every reading is labelled with what it describes (`basis`: the settled
 * close, a live quote, the last settle) and the data's own time (`asOf`).
 * A value that isn't there is never a 0, nor a line: lines are data (they
 * become a Playbook entry's Big Picture, src/playbook/prefill.ts), so a
 * missing part is a note, and a source with nothing to show is an AutoError
 * (thrown, readOne labels it). An empty answer that is data ("No notable US
 * releases", "No open positions") stays a line. Each
 * source runs under its own 20 s cap; one call shares its inputs (the
 * dashboard snapshot, heat, futures quotes, the universe rows, the /ES and
 * /NQ overnight bars) through a memo, so each is read once per call. Every
 * data call goes through `deps` (setSourceDeps), so tests make none.
 * Research only: nothing here places, changes or cancels an order.
 */
import type { DashboardSnapshot } from '../brokers/types';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { getWorkingOrders, getWorkingOrdersAsOf } from '../brokers/working-orders';
import { fetchQuotesDetailed, type TSQuote, type TSQuoteError } from '../brokers/tradestation/quotes';
import { withTsBackoff } from '../brokers/tradestation/throttle';
import { businessDaysUntil, mechanicsEvents } from '../calendar/mechanics';
import { econEvents, type EconEventRow } from '../calendar/econ';
import { uncoveredDays } from '../calendar/overview';
import { env } from '../config/env';
import { getCrashRiskSnapshot, type CrashRiskSnapshot } from '../crash-risk/monitor';
import type { Band } from '../crash-risk/math';
import { getBars } from '../db/ideas';
import { getWatchlist } from '../db/watchlist';
import { getDb } from '../db/schema';
import { getAllSettings, getSetting } from '../db/settings';
import { missingAccounts } from '../discipline/monitor';
import { getDashboardSnapshot } from '../engine/portfolio';
import type { DailyBar } from '../ideas/types';
import { nextEarnings, reportingWithin, type NextEarnings } from '../jack/earnings';
import { factorBaskets, listThemes, type Basket, type Theme } from '../jack/factors';
import { futureSpec, futuresMarketOpen, futuresQuotes, futuresSessionDate, type FuturesQuote } from '../jack/futures';
import { macroStrip, type MacroStrip } from '../jack/macro';
import { breadthFromRows, MONITOR_GROUPS, toMonitorQuote } from '../jack/market';
import { sessionPhase } from '../jack/quotes';
import { buildRows, symbolMeta, type BuiltRows } from '../jack/rows';
import type { SymbolMeta } from '../jack/types';
import { heldSymbolsOf, trackedSymbols } from '../jack/universe';
import { fetchFredSeries, type FredObservation } from '../macro/fred-client';
import { scalePx, sessionMinutes, type MinuteResult } from '../playbook/bars';
import { computeHeat, type HeatData } from '../risk/heat';
import { settledSession } from '../stretch/math';
import { etWallOf } from '../util/et-wall';
import { futuresSessionOf, isTradingDay, prevTradingDay } from '../util/market-hours';
import {
  addDays, bp, capReading, cashFresh, closeIso, crashComponentsText, creditReading, dayLabel, earningsWhenDaily, econName, etHm, etTime,
  exposureGroups, futuresFresh, indexLine, indexRowFromBars, leadersOf, mmdd, mondayOf, nearStopRows, num, oasChange, overnightRange, pct,
  positionLabel, px, reportTimeText, signed, smaOf, usd, weekday, whenEt, priorBarOf, type IndexRow,
} from './readings';
import type { AutoError, AutoLine, AutoReading, AutoValue, SourceContext, SourceInfo, SourceReader } from './types';

export const SOURCE_INFO: readonly SourceInfo[] = [
  { key: 'index_vs_dma', label: 'Indexes vs 20 / 50 / 200-day', sections: ['A'], kinds: ['daily', 'weekly'], description: 'SPY, QQQ, IWM and $SPX.X: distance from each simple moving average at the last close (live in the session). No stored $NDX.X / $RUT.X bars: QQQ and IWM stand in.' },
  { key: 'vol', label: 'VIX, VIX/VIX3M, VVIX', sections: ['A'], kinds: ['daily', 'weekly'], description: 'The Vol monitor: VIX and its change, VIX/VIX3M, VVIX and the 25-delta VIX skew.' },
  { key: 'crash_risk', label: 'Crash Risk Index', sections: ['A'], kinds: ['daily', 'weekly'], description: "The Macro tab's index: score, band, components and crash triggers; live in the session, else the last settled close." },
  { key: 'breadth', label: 'Breadth', sections: ['A'], kinds: ['daily', 'weekly'], description: 'The tracked universe above its 20 / 50 / 200-day and up vs down (not the S&P 500), and NYSE advancers minus decliners.' },
  { key: 'credit', label: 'Credit', sections: ['A'], kinds: ['daily', 'weekly'], description: 'HYG / LQD against its 20-day, and the HY OAS (FRED, a day behind).' },
  { key: 'cross_asset', label: '10Y, dollar, crude, gold, bitcoin', sections: ['A'], kinds: ['daily', 'weekly'], description: '10-year yield and /ZN, UUP, USO, /GC and CME bitcoin, since the last settle or close. UUP and USO stand in for DXY and WTI.' },
  { key: 'es_nq_overnight', label: 'ES / NQ overnight', sections: ['A'], kinds: ['daily', 'weekly'], description: "/ES and /NQ: gap against the last settle, and the overnight high and low since 6 PM ET." },
  { key: 'key_levels', label: 'Key SPY / ES levels', sections: ['A'], kinds: ['daily', 'weekly'], description: "SPY's prior high, low and close and its 50 / 200-day; /ES's overnight range and settle." },
  { key: 'econ_today', label: 'Economic releases today', sections: ['B'], kinds: ['daily'], description: "Notable US releases today from the stored Nasdaq calendar, majors marked." },
  { key: 'econ_week', label: 'Economic releases this week', sections: ['B'], kinds: ['weekly'], description: 'Notable US releases Monday to Friday in time order, majors marked.' },
  { key: 'fed_speakers', label: 'Fed speakers and FOMC', sections: ['B'], kinds: ['daily', 'weekly'], description: 'Fed speakers, FOMC decisions, minutes and press conferences: today (weekly: this week).' },
  { key: 'mechanics', label: 'OPEX, witching, rebalances, holidays', sections: ['B'], kinds: ['daily', 'weekly'], description: 'Monthly OPEX, quad witching, VIX expiry, S&P / Nasdaq-100 rebalances, Russell reconstitution and market holidays, today and ahead.' },
  { key: 'earnings', label: 'Earnings: holdings and watchlist', sections: ['B'], kinds: ['daily', 'weekly'], description: "Holdings and watchlist names reporting today, before or after the close, and last night's (weekly: this week)." },
  { key: 'themes', label: 'Theme baskets vs SPY', sections: ['C'], kinds: ['daily', 'weekly'], description: "Each JACK theme basket's 1D / 5D / 21D return minus SPY's in points, with its 5-day leader and laggard; a line is green or red by its 5D spread." },
  { key: 'positions_near_stop', label: 'Positions near stop or target', sections: ['E'], kinds: ['daily', 'weekly'], description: 'Open positions within nearStopPct of a stop or target, and those with no stop.' },
  { key: 'earnings_holdings', label: 'Holdings reporting soon', sections: ['E'], kinds: ['daily', 'weekly'], description: 'Held names reporting in the next 5 days (weekly: 7).' },
  { key: 'exposure_by_theme', label: 'Largest exposures by theme', sections: ['E'], kinds: ['daily', 'weekly'], description: 'Exposure as % of NAV by JACK theme, else sector or futures group.' },
  { key: 'risk_limits', label: 'Risk limits', sections: ['F'], kinds: ['daily', 'weekly'], description: 'The daily stop (dailyLossCap) in $ and R, max trades, the giveback rule and the daytrade cap, from Settings.' },
];

export const SOURCE_KEYS: readonly string[] = SOURCE_INFO.map((s) => s.key);

// ── The data seam ──

/** Every data call the sources make (the defaults are the cited functions); tests replace any of them. */
export interface SourceDeps {
  /** Each source's cap. */
  timeoutMs: number;
  tsAuthed(): boolean;
  snapshot(): Promise<DashboardSnapshot>;
  /**
   * Resolves once the brokers' resting orders are loaded (true), or after
   * `ms` without them (false). computeHeat reads stops from them, and on a
   * cold start their cache answers empty after 3 s (src/brokers/working-orders.ts).
   */
  workingOrdersReady(ms: number): Promise<boolean>;
  heat(s: DashboardSnapshot): Promise<HeatData>;
  missingAccounts(s: DashboardSnapshot): string[];
  /** The snapshot's held equities and option underlyings (heldSymbolsOf, src/jack/universe.ts): read off the memo's snapshot, never a second one. */
  heldSymbols(s: DashboardSnapshot): string[];
  trackedSymbols(): string[];
  buildRows(symbols: string[]): BuiltRows;
  futuresQuotes(): Promise<Map<string, FuturesQuote>>;
  sessionMinutes(symbol: string, session: string, now: Date): Promise<MinuteResult>;
  quotesDetailed(symbols: string[]): Promise<{ quotes: TSQuote[]; errors: TSQuoteError[] }>;
  macroStrip(): Promise<MacroStrip>;
  crashRisk(now: Date): Promise<CrashRiskSnapshot>;
  fred(series: string, limit: number): Promise<FredObservation[]>;
  fredKey(): boolean;
  factorBaskets(): { asOf: string | null; baskets: Basket[] };
  listThemes(): Theme[];
  symbolMeta(symbol: string): SymbolMeta | null;
  nextEarnings(symbol: string, today: string): NextEarnings | null;
  reportingWithin(among: string[], days: number, today: string): string[];
  watchlist(): string[];
  getBars(symbol: string, limit: number): DailyBar[];
}

export const DEFAULT_SOURCE_DEPS: SourceDeps = {
  timeoutMs: 20_000,
  tsAuthed: () => tsAuthed(),
  snapshot: () => getDashboardSnapshot(),
  workingOrdersReady: (ms) => workingOrdersReady(ms),
  heat: (s) => computeHeat(s),
  missingAccounts: (s) => missingAccounts(s),
  heldSymbols: (s) => heldSymbolsOf(s),
  trackedSymbols: () => trackedSymbols(),
  buildRows: (symbols) => buildRows(symbols),
  futuresQuotes: () => futuresQuotes(),
  // The Phase 2 bar module: two requests in flight, withTsBackoff; an unsettled session is fetched live and never stored.
  sessionMinutes: (symbol, session, now) => sessionMinutes(symbol, session, { now }),
  // The shared 429 pause, with short retries so a throttled read stays inside its 20 s cap.
  quotesDetailed: (symbols) => withTsBackoff(() => fetchQuotesDetailed(symbols), [2_000, 5_000]),
  macroStrip: () => macroStrip(),
  crashRisk: (now) => getCrashRiskSnapshot(now),
  fred: (series, limit) => fetchFredSeries(series, limit),
  fredKey: () => !!env.FRED_API_KEY,
  factorBaskets: () => factorBaskets(),
  listThemes: () => listThemes(),
  symbolMeta: (symbol) => symbolMeta(symbol),
  nextEarnings: (symbol, today) => nextEarnings(symbol, today),
  reportingWithin: (among, days, today) => reportingWithin(among, days, today),
  watchlist: () => getWatchlist().map((w) => w.ticker.toUpperCase()),
  getBars: (symbol, limit) => getBars(symbol, limit),
};

let deps: SourceDeps = DEFAULT_SOURCE_DEPS;

/** Tests: replace some of the data calls; null restores the real ones. */
export function setSourceDeps(partial: Partial<SourceDeps> | null): void {
  deps = partial ? { ...DEFAULT_SOURCE_DEPS, ...partial } : DEFAULT_SOURCE_DEPS;
}

/** The data calls in force (suggest.ts reads the shared ones through it). */
export function sourceDeps(): SourceDeps {
  return deps;
}

export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 200);

// ── One call's shared inputs ──

interface Overnight {
  quote: FuturesQuote | null;
  /** The Globex session the bars were read for (futuresSessionDate); null over the weekend close. */
  session: string | null;
  range: { high: number; low: number; from: string; to: string; n: number } | null;
  /** No bars: the range is the quote's session high and low. */
  fromQuote: boolean;
  /** The bar module's note (the continuous-series note). */
  note: string | null;
  /** Why there is no quote. */
  why: string | null;
}

export interface Memo {
  ctx: SourceContext;
  d: SourceDeps;
  snapshot(): Promise<DashboardSnapshot>;
  heat(): Promise<HeatData>;
  missing(): Promise<string[]>;
  positions(): Promise<string[]>;
  futures(): Promise<Map<string, FuturesQuote>>;
  /** Whether the brokers' resting orders were loaded before heat read them (the wait heat() does first). */
  ordersReady(): Promise<boolean>;
  overnight(root: '/ES' | '/NQ'): Promise<Overnight>;
  /** buildRows(trackedSymbols()): breadth and the gap suggestions. */
  universe(): Promise<BuiltRows>;
}

function once<T>(f: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | null = null;
  return () => (p ??= f());
}

/** How long heat waits for a cold working-orders fetch (the brokers' axios timeout is 8 s); the sources' own cap is 20 s. */
const WORKING_ORDERS_WAIT_MS = 8_000;

/**
 * getWorkingOrders' cache holds the brokers' answer, waiting up to `ms` for a
 * cold first fetch: on a cold start getWorkingOrders answers empty after 3 s
 * while the fetch carries on, and computeHeat would then read a position with
 * a resting broker stop as having none.
 */
async function workingOrdersReady(ms: number): Promise<boolean> {
  if (getWorkingOrdersAsOf() != null) return true;
  const until = Date.now() + ms;
  // Starts the fetch, or joins the one running.
  await getWorkingOrders().catch(() => []);
  while (getWorkingOrdersAsOf() == null && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  return getWorkingOrdersAsOf() != null;
}

export function memoOf(ctx: SourceContext, d: SourceDeps = deps): Memo {
  const snapshot = once(() => d.snapshot());
  const ordersReady = once(() => d.workingOrdersReady(WORKING_ORDERS_WAIT_MS).catch(() => false));
  // The resting orders load alongside the snapshot, so heat's stops are the brokers' (positions_near_stop says when they aren't).
  const heat = once(async () => {
    const [snap] = await Promise.all([snapshot(), ordersReady()]);
    return d.heat(snap);
  });
  const missing = once(async () => d.missingAccounts(await snapshot()));
  // Off the same snapshot (JACK's positionSymbols would build a second one); a failed snapshot is the holdings lists' note.
  const positions = once(async () => {
    try { return d.heldSymbols(await snapshot()); } catch { return []; }
  });
  const futures = once(() => d.futuresQuotes());
  const universe = once(async () => d.buildRows(d.trackedSymbols()));
  const nights = new Map<string, () => Promise<Overnight>>();
  const overnight = (root: '/ES' | '/NQ') => {
    if (!nights.has(root)) nights.set(root, once(() => readOvernight(root, ctx.now, d, futures)));
    return nights.get(root)!();
  };
  return { ctx, d, snapshot, heat, missing, positions, futures, ordersReady, overnight, universe };
}

async function readOvernight(root: '/ES' | '/NQ', now: Date, d: SourceDeps, futures: () => Promise<Map<string, FuturesQuote>>): Promise<Overnight> {
  if (!d.tsAuthed()) return { quote: null, session: null, range: null, fromQuote: false, note: null, why: 'TradeStation not signed in' };
  let quote: FuturesQuote | null;
  try {
    quote = (await futures()).get(root) ?? null;
  } catch (err) {
    // key_levels' SPY lines don't depend on it: say so on the /ES line instead of failing the source.
    return { quote: null, session: null, range: null, fromQuote: false, note: null, why: `futures quotes failed: ${errText(err)}` };
  }
  // The continuous root: the live quote names no contract (TradableSymbol reads null).
  const session = futuresSessionDate(now);
  let range: Overnight['range'] = null;
  let note: string | null = null;
  if (session) {
    try {
      const res = await d.sessionMinutes(root, session, now);
      note = res.note;
      const bars = res.bars.map((b) => ({ ...b, o: scalePx(b.o, res.scale), h: scalePx(b.h, res.scale), l: scalePx(b.l, res.scale), c: scalePx(b.c, res.scale) }));
      range = overnightRange(bars, session);
    } catch (err) {
      note = `overnight bars failed: ${errText(err)}`;
    }
  }
  // The quote's high and low stand in for the bars only when it printed in the session trading now: over a
  // weekend or before the first print they are the previous session's whole range, never this overnight's.
  const fromQuote = !range && quote?.high != null && quote?.low != null && futuresFresh(quote.tradeTime, now);
  return { quote, session, range, fromQuote, note, why: quote ? null : 'no quote' };
}

/** A futures quote's freshness for a source: from the Globex session trading now, and not over 30 minutes old while Globex trades. */
function futuresQuoteState(tradeTime: string | null, now: Date): { fresh: boolean; stale: boolean } {
  const fresh = futuresFresh(tradeTime, now);
  const old = futuresMarketOpen(now) && !!tradeTime && now.getTime() - Date.parse(tradeTime) > 30 * 60_000;
  return { fresh, stale: !fresh || old };
}

/** 'the 11-20 settle': the settle a futures quote's prevClose is (the session before the quote's own). */
function settleLabel(tradeTime: string | null): string {
  const s = tradeTime ? futuresSessionOf(tradeTime) : null;
  return s ? `the ${mmdd(prevTradingDay(s))} settle` : 'the settle';
}

/** ' (no trade yet this session; last 11-20 16:59 ET)' on a quote from an earlier session, else ''. */
const notThisSession = (fresh: boolean, tradeTime: string | null): string =>
  (fresh ? '' : ` (no trade yet this session${tradeTime ? `; last ${whenEt(tradeTime)}` : ''})`);

// ── Helpers ──

type Source = (m: Memo) => Promise<AutoValue>;

const value = (o: { asOf: string; basis: string; lines: AutoLine[]; data?: Record<string, unknown>; notes?: string[]; stale?: boolean }): AutoValue =>
  ({ asOf: o.asOf, basis: o.basis, lines: o.lines, data: o.data ?? {}, notes: o.notes ?? [], stale: o.stale ?? false });

const nowIso = (m: Memo) => m.ctx.now.toISOString();
const maxDate = (ds: (string | null | undefined)[]): string | null => ds.reduce<string | null>((a, d) => (d && (!a || d > a) ? d : a), null);
const BAND: Record<Band, string> = { low: 'Low', elevated: 'Elevated', high: 'High', critical: 'Critical' };
const tick = (b: boolean) => (b ? '✓' : '✗');
/** A source with no line of data: an AutoError naming each missing part once (readOne labels the throw). */
function nothingRead(missing: string[]): never {
  throw new Error([...new Set(missing)].join('; ') || 'no data');
}
/** Missing accounts as notes; the snapshot failing is a note too (the holdings lists then can't be trusted). */
async function missingNotes(m: Memo, what: string): Promise<{ missing: string[]; notes: string[] }> {
  try {
    const missing = await m.missing();
    return { missing, notes: missing.map((t) => `${t} not reporting: its ${what} are missing here`) };
  } catch (err) {
    return { missing: [], notes: [`dashboard snapshot unavailable (${errText(err)}): ${what} may be missing`] };
  }
}

function noPositionsLine(missing: string[]): AutoLine {
  return missing.length
    ? { label: 'Positions', value: `No open positions in the reporting accounts (${missing.join(', ')} not reporting)`, tone: 'warn' }
    : { label: 'Positions', value: 'No open positions', tone: 'muted' };
}

/** A release line: '08:30 ET' (weekly 'Wed 11-25 08:30 ET') · 'Initial Jobless Claims · cons 220K · prev 215K · major', a major in amber. */
function econLine(e: EconEventRow, withDay: boolean): AutoLine {
  const parts = [econName(e.event).text];
  if (e.actual) parts.push(`actual ${e.actual}`);
  if (e.consensus) parts.push(`cons ${e.consensus}`);
  if (e.previous) parts.push(`prev ${e.previous}`);
  if (e.importance === 3) parts.push('major');
  return {
    label: withDay ? `${dayLabel(e.date)} ${etTime(e.time_et)}` : etTime(e.time_et),
    value: parts.join(' · '),
    ...(e.importance === 3 ? { tone: 'warn' as const } : {}),
  };
}

/**
 * A note for the releases Nasdaq lists more than once at one time under one
 * name with no period ('Core PCE Price Index' as YoY and MoM, 'Building
 * Permits' as the level and the change), so the lines don't read as
 * duplicates. Which is which is never guessed.
 */
function repeatedNames(ev: EconEventRow[]): string[] {
  const count = new Map<string, { base: string; n: number }>();
  for (const e of ev) {
    const n = econName(e.event);
    if (n.period) continue;
    const k = `${e.date}|${e.time_et ?? ''}|${n.base.toLowerCase()}`;
    const c = count.get(k) ?? count.set(k, { base: n.base, n: 0 }).get(k)!;
    c.n++;
  }
  const names = [...new Set([...count.values()].filter((c) => c.n > 1).map((c) => c.base))];
  if (!names.length) return [];
  const list = names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ');
  return [`${list}: Nasdaq lists ${names.length === 1 ? 'it' : 'each'} more than once at the same time without saying which is MoM, YoY or the level`];
}

const econData = (e: EconEventRow) => ({ date: e.date, time_et: e.time_et, event: e.event, consensus: e.consensus, previous: e.previous, importance: e.importance, release: e.release });

/** The trading days Monday–Friday of the week holding `ymd`. */
const weekDays = (ymd: string): string[] => {
  const mon = mondayOf(ymd);
  return [0, 1, 2, 3, 4].map((i) => addDays(mon, i)).filter(isTradingDay);
};

/** '11-30', '11-30, 12-01', or '11-24, 11-25, 11-30 and 5 more'. */
const daysText = (days: string[]): string => (days.length > 3
  ? `${days.slice(0, 3).map(mmdd).join(', ')} and ${days.length - 3} more`
  : days.map(mmdd).join(', '));

/**
 * US early closes in [from, to] from the stored Nasdaq calendar (its rows read
 * 'United States - Thanksgiving Day - Early close at 13:00'), and the window's
 * sessions that calendar doesn't cover yet. NYSE's early-close days aren't in
 * the rule-based mechanics calendar.
 */
function earlyCloses(from: string, to: string): { events: { date: string; kind: 'early_close'; label: string }[]; uncovered: string[]; days: string[] } {
  const re = /^(?:United States - )?(.*?)\s*-\s*Early close at (\d{1,2}:\d{2})/i;
  const byDate = new Map<string, { date: string; kind: 'early_close'; label: string }>();
  for (const e of econEvents(from, to, { usOnly: true })) {
    const hit = re.exec(e.event);
    if (!hit || !isTradingDay(e.date) || byDate.has(e.date)) continue;
    byDate.set(e.date, { date: e.date, kind: 'early_close', label: `Early close ${etTime(hit[2])}${hit[1] ? `: ${hit[1]}` : ''}` });
  }
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isTradingDay(d)) days.push(d);
  return { events: [...byDate.values()], uncovered: uncoveredDays(days), days };
}

/**
 * The mechanics note for sessions whose early closes aren't loaded: 'Early-close
 * dates after 12-04 not loaded yet' when they are the window's last sessions,
 * else the days themselves.
 */
function earlyCloseGapNote(uncovered: string[], days: string[]): string | null {
  if (!uncovered.length) return null;
  const set = new Set(uncovered);
  const first = days.findIndex((d) => set.has(d));
  const tail = first >= 0 && days.slice(first).every((d) => set.has(d)) && days.slice(first).length === uncovered.length;
  if (tail && first > 0) return `Early-close dates after ${mmdd(days[first - 1])} not loaded yet`;
  if (tail) return 'Early-close dates not loaded yet';
  return `Early-close dates not loaded yet for ${daysText(uncovered)}`;
}

const uncoveredNote = (days: string[]) => (days.length === 1
  ? `Nasdaq's calendar for ${days[0]} isn't stored yet (it's fetched from 8 AM ET)`
  : `Nasdaq's calendar isn't stored yet for ${days.map(mmdd).join(', ')} (it's fetched from 8 AM ET)`);

// ── The sources (contract §5.2) ──

const INDEX_ETFS = ['SPY', 'QQQ', 'IWM'];

const SOURCES: Record<string, Source> = {
  /** buildRows (src/jack/rows.ts:92) for the ETFs; $SPX.X from its stored bars (getBars + its SMAs). */
  index_vs_dma: async (m) => {
    const built = m.d.buildRows(INDEX_ETFS);
    const rows: IndexRow[] = INDEX_ETFS.map((symbol) => {
      const r = built.rows.find((x) => x.symbol === symbol);
      return r && r.last != null
        ? { symbol, last: r.last, date: r.barDate, d20: r.distSma20, d50: r.distSma50, d200: r.distSma200, live: r.live }
        : { symbol, last: null, date: null, d20: null, d50: null, d200: null, live: false };
    });
    rows.push(indexRowFromBars('$SPX.X', m.d.getBars('$SPX.X', 260)));
    const bare = rows.filter((r) => r.last == null).map((r) => `${r.symbol}: no stored bars`);
    if (bare.length === rows.length) nothingRead(bare);
    const settled = settledSession(m.ctx.now);
    const notes = ['NDX and RUT: no stored index bars; QQQ and IWM stand in', ...bare];
    const behind = rows.filter((r) => !r.live && r.date != null && r.date < settled);
    for (const r of behind) notes.push(`${r.symbol} bars end ${mmdd(r.date!)}`);
    const live = rows.some((r) => r.live);
    const newest = maxDate(rows.filter((r) => !r.live).map((r) => r.date));
    return value({
      asOf: live || !newest ? nowIso(m) : closeIso(newest),
      basis: live ? `live ${etHm(nowIso(m))} ET` : newest ? `settled ${newest} close` : 'stored bars',
      lines: rows.filter((r) => r.last != null).map(indexLine),
      data: { rows },
      notes,
      stale: behind.length > 0,
    });
  },

  /** macroStrip().vol (src/jack/macro.ts:78): a vol reading up to 6 min old, else one Schwab VIX chain request. */
  vol: async (m) => {
    const strip = await m.d.macroStrip();
    const v = strip.vol;
    if (!v) throw new Error(strip.problems.join('; ') || 'no vol reading');
    const lines: AutoLine[] = [];
    const notes: string[] = [];
    if (v.vix != null) {
      const parts = [`${px(v.vix)}${v.vixChangePct != null ? ` (${pct(v.vixChangePct)})` : ''}`];
      if (v.vixPct1y != null) parts.push(`${(v.vixPct1y * 100).toFixed(1)}th pct of the year`);
      lines.push({ label: 'VIX', value: parts.join(' · ') });
    } else notes.push('no VIX reading');
    if (v.vixVix3m != null) {
      lines.push({ label: 'VIX/VIX3M', value: `${v.vixVix3m.toFixed(2)} · ${v.vixVix3m > 1 ? 'backwardated' : 'contango'}`, ...(v.vixVix3m > 1 ? { tone: 'warn' as const } : {}) });
    } else notes.push('no VIX/VIX3M reading');
    if (v.vvix != null) lines.push({ label: 'VVIX', value: v.vvix.toFixed(1) });
    else notes.push('no VVIX reading');
    if (v.rr25 != null) {
      lines.push({ label: '25Δ skew', value: `${signed(v.rr25 * 100)} vol pts · ${v.rr25 <= 0 ? 'puts over calls' : 'calls over puts'}` });
    } else notes.push('no 25-delta VIX skew');
    if (!v.live) notes.push("outside the session: the last session's readings (skew as last recorded)");
    // Outside the session these are the last session's readings: date them to its close, so a Playbook
    // pre-fill never reads Friday's VIX as this morning's.
    return value({
      asOf: v.live ? nowIso(m) : closeIso(settledSession(m.ctx.now)),
      basis: v.live ? 'live (the Vol monitor, up to 6 min old)' : 'last session',
      lines, data: { ...v }, notes,
    });
  },

  /** getCrashRiskSnapshot (src/crash-risk/monitor.ts:308): the live reading, else the settled one. */
  crash_risk: async (m) => {
    const snap = await m.d.crashRisk(m.ctx.now);
    const r = snap.live ?? snap.settled;
    if (!r || !r.score) throw new Error(snap.problems.join('; ') || 'no Crash Risk reading');
    const score = r.score;
    const t = r.triggers;
    const alt = snap.alternatives.percentile.live ?? snap.alternatives.percentile.settled;
    const lines: AutoLine[] = [
      { label: 'Index', value: `${Math.round(score.total)} · ${BAND[score.band]}`, ...(score.band === 'high' || score.band === 'critical' ? { tone: 'warn' as const } : {}) },
      // Each 0–25 score beside the level it scores: 'VIX 23.0' alone read as the VIX quote.
      { label: 'Components', value: crashComponentsText(score.components, r.values) },
      { label: 'Triggers', value: `SPY < 100d ${tick(t.spyBelowMa)} · 20d vol > 25% ${tick(t.rvAbove)} · COR1M > 60 ${tick(t.corrAbove)}` },
    ];
    if (alt) lines.push({ label: 'Percentile reading', value: `${alt.total.toFixed(1)} · ${BAND[alt.band]}`, tone: 'muted' });
    const at = r.at ?? nowIso(m);
    return value({
      asOf: r.live ? at : closeIso(r.date),
      basis: r.live ? `live ${etHm(at)} ET (provisional)` : `settled ${r.date} close`,
      lines,
      data: {
        date: r.date, live: r.live, total: score.total, band: score.band, components: score.components, triggers: t, pctTotal: alt?.total ?? null, pctBand: alt?.band ?? null,
        inputs: r.values ? { vix: r.values.vix, vvix: r.values.vvix, cor1m: r.values.cor1m, belowMa: r.values.belowMa } : null,
      },
      notes: [...snap.problems],
      stale: !snap.settled || snap.settled.date < settledSession(m.ctx.now),
    });
  },

  /** breadthFromRows over the tracked universe (src/jack/market.ts:117) and NYSE $ADV / $DECL from stretch_bars. */
  breadth: async (m) => {
    const built = await m.universe();
    const b = breadthFromRows(built.rows);
    const nyse = getDb().prepare(`
      SELECT a.date AS date, a.close AS adv, d.close AS decl FROM stretch_bars a
      JOIN stretch_bars d ON d.symbol = '$DECL' AND d.date = a.date
      WHERE a.symbol = '$ADV' ORDER BY a.date DESC LIMIT 1`).get() as { date: string; adv: number; decl: number } | undefined;
    const share = (v: number | null) => (v == null ? '—' : `${v.toFixed(1)}%`);
    const lines: AutoLine[] = [];
    const missing: string[] = [];
    if (b.names) {
      lines.push(
        { label: `Tracked universe (${num(b.names, 0)} names)`, value: `${share(b.above20)} > 20d · ${share(b.above50)} > 50d · ${share(b.above200)} > 200d` },
        { label: 'Up / down', value: `${num(b.advancers, 0)} / ${num(b.decliners, 0)}` },
      );
    } else missing.push('tracked universe: no stocks with bars');
    if (nyse) {
      const ad = nyse.adv - nyse.decl;
      lines.push({ label: `NYSE ${mmdd(nyse.date)}`, value: `adv ${num(nyse.adv, 0)} · dec ${num(nyse.decl, 0)} · A−D ${signed(ad, 0)}`, ...(ad < 0 ? { tone: 'down' as const } : ad > 0 ? { tone: 'up' as const } : {}) });
    } else missing.push('NYSE advance/decline not stored');
    if (!lines.length) nothingRead(missing);
    const live = b.names > 0 && built.rows.some((r) => r.live);
    const newest = b.names ? maxDate(built.rows.map((r) => r.barDate)) : null;
    const universe = !b.names ? null : live ? `universe live ${etHm(nowIso(m))} ET` : newest ? `universe at the ${newest} close` : 'universe';
    return value({
      asOf: live ? nowIso(m) : newest ? closeIso(newest) : nyse ? closeIso(nyse.date) : nowIso(m),
      basis: [universe, nyse ? `NYSE ${nyse.date}` : null].filter(Boolean).join(' · '),
      lines,
      data: { universe: b, nyse: nyse ? { date: nyse.date, adv: nyse.adv, decl: nyse.decl } : null },
      notes: [...(b.names ? ['tracked universe, not the S&P 500'] : []), ...missing],
      stale: !!nyse && nyse.date < settledSession(m.ctx.now),
    });
  },

  /** HYG / LQD from getBars, and FRED's HY OAS (fetchFredSeries, src/macro/fred-client.ts:30; cached 1 h). */
  credit: async (m) => {
    const c = creditReading(m.d.getBars('HYG', 30), m.d.getBars('LQD', 30));
    const lines: AutoLine[] = [];
    const notes: string[] = [];
    if (c) {
      const where = c.sma20 == null ? 'no 20-day yet' : c.ratio < c.sma20 ? 'below its 20-day' : 'above its 20-day';
      lines.push({
        label: 'HYG / LQD', value: `${c.ratio.toFixed(4)}${c.chg5 != null ? ` · ${pct(c.chg5)} in 5 sessions` : ''} · ${where}`,
        ...(c.sma20 != null ? { tone: c.ratio < c.sma20 ? 'down' as const : 'up' as const } : {}),
      });
    } else notes.push('HYG / LQD: no stored bars');
    let oas: ReturnType<typeof oasChange> = null;
    if (!m.d.fredKey()) notes.push('HY OAS: not configured');
    else {
      oas = oasChange(await m.d.fred('BAMLH0A0HYM2', 30));
      if (oas) {
        const ch = oas.chg5Bp;
        lines.push({
          label: 'HY OAS', value: `${oas.value.toFixed(2)}% (${mmdd(oas.date)})${ch != null ? ` · ${bp(ch)} in 5 obs` : ''}`,
          ...(ch != null && ch > 0 ? { tone: 'down' as const } : ch != null && ch < 0 ? { tone: 'up' as const } : {}),
        });
        notes.push('FRED is a day behind');
      } else notes.push('HY OAS unavailable: FRED returned nothing');
    }
    if (!lines.length) nothingRead(notes);
    return value({
      asOf: c ? closeIso(c.date) : nowIso(m),
      basis: [c ? `settled ${c.date} close` : null, oas ? `OAS ${oas.date}` : null].filter(Boolean).join(' · '),
      lines,
      data: { ratio: c?.ratio ?? null, sma20: c?.sma20 ?? null, chg5: c?.chg5 ?? null, date: c?.date ?? null, oas },
      notes,
      stale: !!c && c.date < settledSession(m.ctx.now),
    });
  },

  /** futuresQuotes (/ZN, /GC) and one fetchQuotesDetailed for $TNX.X, UUP, USO and @BTC, normalized by toMonitorQuote. */
  cross_asset: async (m) => {
    if (!m.d.tsAuthed()) throw new Error('TradeStation not signed in');
    const now = m.ctx.now;
    const [fq, detailed] = await Promise.all([m.futures(), m.d.quotesDetailed(['$TNX.X', 'UUP', 'USO', '@BTC'])]);
    const phase = sessionPhase(now);
    const monitors = MONITOR_GROUPS.flatMap((g) => g.symbols);
    const raw = (s: string) => detailed.quotes.find((q) => String(q.Symbol ?? '').toUpperCase() === s);
    const lines: AutoLine[] = [];
    const missing: string[] = [];
    const items: Record<string, unknown>[] = [];
    let fresh = 0;
    let newest: string | null = null;
    const staleTail = (tradeTime: string | null) => ` (no trade yet this session${tradeTime ? `; last ${whenEt(tradeTime)}` : ''})`;
    const push = (key: string, label: string, o: { last: number | null; prev: number | null; changePct: number | null; changeBp?: number | null; tradeTime: string | null },
      text: (o: { last: number; changePct: number | null; changeBp?: number | null }) => string, future: boolean) => {
      if (o.last == null) { missing.push(`${label}: no quote`); items.push({ key, ...o }); return; }
      const isFresh = future ? futuresFresh(o.tradeTime, now) : cashFresh(o.tradeTime, now);
      if (isFresh) { fresh++; if (o.tradeTime && (!newest || o.tradeTime > newest)) newest = o.tradeTime; }
      const tone = o.changePct == null ? undefined : o.changePct > 0 ? 'up' as const : o.changePct < 0 ? 'down' as const : undefined;
      lines.push({ label, value: `${text({ last: o.last, changePct: o.changePct, changeBp: o.changeBp })}${isFresh ? '' : staleTail(o.tradeTime)}`, ...(tone ? { tone } : {}) });
      items.push({ key, ...o });
    };
    const chg = (c: number | null) => (c == null ? 'no change' : pct(c, 2));
    const monitorOf = (s: string) => {
      const q = raw(s);
      const mq = toMonitorQuote(monitors.find((x) => x.symbol === s) ?? { symbol: s, label: s, kind: s === '@BTC' ? 'future' : 'equity' }, q, phase);
      return { last: mq.last, prev: mq.prevClose, changePct: mq.changePct, changeBp: mq.changeBp, tradeTime: q?.TradeTime ?? null };
    };
    const futOf = (root: string) => {
      const q = fq.get(root);
      const last = q?.last ?? null, prev = q?.prevClose ?? null;
      return { last, prev, changePct: last != null && prev ? (last / prev - 1) * 100 : null, tradeTime: q?.tradeTime ?? null };
    };
    const settleOf = (tradeTime: string | null) => {
      const s = tradeTime ? futuresSessionOf(tradeTime) : null;
      return s ? `the ${mmdd(prevTradingDay(s))} settle` : 'the last settle';
    };
    const tnx = monitorOf('$TNX.X');
    push('tnx', '10Y yield', tnx, (o) => `${o.last.toFixed(2)}% · ${o.changeBp != null ? bp(o.changeBp) : 'no change'} (cash)`, false);
    const zn = futOf('/ZN');
    push('zn', '/ZN', zn, (o) => `${chg(o.changePct)} since ${settleOf(zn.tradeTime)}${o.changePct ? ` (yields ${o.changePct > 0 ? 'lower' : 'higher'})` : ''}`, true);
    push('uup', 'Dollar (UUP)', monitorOf('UUP'), (o) => `${px(o.last)} · ${chg(o.changePct)}`, false);
    push('uso', 'Crude (USO)', monitorOf('USO'), (o) => `${px(o.last)} · ${chg(o.changePct)}`, false);
    push('gc', 'Gold /GC', futOf('/GC'), (o) => `${px(o.last)} · ${chg(o.changePct)}`, true);
    push('btc', 'Bitcoin (CME @BTC)', monitorOf('@BTC'), (o) => `${num(o.last, 0)} · ${chg(o.changePct)}`, true);
    if (!lines.length) nothingRead(missing);
    return value({
      asOf: newest ?? nowIso(m),
      basis: `quotes read ${etHm(nowIso(m))} ET, against each one's last settle or close`,
      lines,
      data: { items },
      notes: ["DXY and WTI aren't on this TradeStation account: UUP and USO stand in", ...missing],
      stale: fresh === 0,
    });
  },

  /** futuresQuotes /ES, /NQ against the settle, and the overnight range from the continuous root's 1-minute bars (sessionMinutes). */
  es_nq_overnight: async (m) => {
    if (!m.d.tsAuthed()) throw new Error('TradeStation not signed in');
    const now = m.ctx.now;
    const lines: AutoLine[] = [];
    const notes: string[] = [];
    const data: Record<string, unknown> = {};
    const missing: { root: string; why: string }[] = [];
    let stale = false;
    let newest: string | null = null;
    let basis = 'futures quotes';
    for (const root of ['/ES', '/NQ'] as const) {
      const o = await m.overnight(root);
      const q = o.quote;
      if (!q || q.last == null || q.prevClose == null) {
        const why = o.why ?? q?.error ?? 'no last price or settle';
        missing.push({ root, why });
        notes.push(`${root}: ${why}`);
        data[root === '/ES' ? 'es' : 'nq'] = null;
        continue;
      }
      const gapPts = q.last - q.prevClose;
      const gapPct = (gapPts / q.prevClose) * 100;
      const settle = settleLabel(q.tradeTime);
      const state = futuresQuoteState(q.tradeTime, now);
      if (q.tradeTime && (!newest || q.tradeTime > newest)) newest = q.tradeTime;
      // /ES's settle names the basis; /NQ's when /ES didn't come back.
      if (q.tradeTime && (root === '/ES' || !lines.length)) basis = `since ${settle}`;
      lines.push({
        label: root,
        value: `${px(q.last)} · ${signed(gapPts, 2)} (${pct(gapPct, 2)}) vs ${settle} ${px(q.prevClose)}${notThisSession(state.fresh, q.tradeTime)}`,
        ...(gapPts > 0 ? { tone: 'up' as const } : gapPts < 0 ? { tone: 'down' as const } : {}),
      });
      let onHigh: number | null = null, onLow: number | null = null, from: string | null = null;
      if (o.range) {
        onHigh = o.range.high; onLow = o.range.low; from = o.range.from;
        const w = etWallOf(Date.parse(from));
        lines.push({ label: `${root} overnight`, value: `${px(onHigh)} / ${px(onLow)} since ${weekday(w.slice(0, 10))} ${w.slice(11, 16)} ET` });
      } else if (o.fromQuote) {
        onHigh = q.high; onLow = q.low;
        lines.push({ label: `${root} overnight`, value: `${px(onHigh!)} / ${px(onLow!)} (session high / low)` });
        notes.push(`${root}: from the quote's session high/low`);
      } else notes.push(`${root}: no overnight bars or session range`);
      if (o.note && !notes.includes(o.note)) notes.push(o.note);
      // An earlier session's quote (a weekend, the first seconds after 18:00) or one gone quiet while Globex trades.
      if (state.stale) stale = true;
      data[root === '/ES' ? 'es' : 'nq'] = { last: q.last, settle: q.prevClose, gapPts, gapPct, onHigh, onLow, from, n: o.range?.n ?? 0 };
    }
    // Neither root quoted: one reason for both when they share it (the futures quotes failing), else each root's.
    if (!lines.length) {
      nothingRead(new Set(missing.map((x) => x.why)).size === 1
        ? [`${missing.map((x) => x.root).join(' and ')}: ${missing[0].why}`]
        : missing.map((x) => `${x.root}: ${x.why}`));
    }
    return value({ asOf: newest ?? nowIso(m), basis, lines, data, notes, stale });
  },

  /** SPY's bar before the session (H / L / C, 50 / 200-day) and /ES's overnight range and settle. */
  key_levels: async (m) => {
    const bars = m.d.getBars('SPY', 260);
    const prior = priorBarOf(bars, m.ctx.sessionDate);
    const lines: AutoLine[] = [];
    const notes: string[] = [];
    let spy: Record<string, unknown> | null = null;
    if (prior) {
      const closes = bars.filter((b) => b.date <= prior.date).map((b) => b.close);
      const s50 = smaOf(closes, 50), s200 = smaOf(closes, 200);
      lines.push({ label: `SPY ${mmdd(prior.date)}`, value: `H ${px(prior.high)} · L ${px(prior.low)} · C ${px(prior.close)}` });
      lines.push({ label: 'SPY 50d / 200d', value: `${s50 != null ? px(s50) : '—'} / ${s200 != null ? px(s200) : '—'}` });
      spy = { date: prior.date, high: prior.high, low: prior.low, close: prior.close, sma50: s50, sma200: s200 };
    } else notes.push('SPY: no stored bars');
    const o = await m.overnight('/ES');
    const q = o.quote;
    let es: Record<string, unknown> | null = null;
    let esBasis: string | null = null;
    let esStale = false;
    // Read only from a quote that came back with a price and a settle, as es_nq_overnight reads it: a quote
    // answering NotEntitled can still carry a settle, and it is no live quote.
    if (q && q.last != null && q.prevClose != null) {
      const tt = q.tradeTime;
      const state = futuresQuoteState(tt, m.ctx.now);
      const range = o.range ? `overnight ${px(o.range.high)} / ${px(o.range.low)} · `
        : o.fromQuote ? `session high / low ${px(q.high!)} / ${px(q.low!)} · ` : '';
      // The settle is dated: from an earlier session's quote it is two settles back, not the last one.
      lines.push({ label: '/ES', value: `${range}${settleLabel(tt)} ${px(q.prevClose)}${notThisSession(state.fresh, tt)}` });
      es = { settle: q.prevClose, onHigh: o.range?.high ?? (o.fromQuote ? q.high : null), onLow: o.range?.low ?? (o.fromQuote ? q.low : null), tradeTime: tt };
      if (o.fromQuote) notes.push("/ES: from the quote's session high/low");
      else if (!o.range) notes.push('/ES: no overnight range');
      // 'live' only for a print from the session trading now; a weekend's quote is named by its time.
      esBasis = state.fresh && tt ? `/ES: live ${etHm(tt)} ET` : tt ? `/ES: last trade ${whenEt(tt)}` : '/ES: quote with no trade time';
      esStale = state.stale;
    } else {
      notes.push(`/ES: ${o.why ?? q?.error ?? 'no last price or settle'}`);
      // The reading lacks its live part: stale, so the SPY levels alone never pass for the whole reading.
      esStale = true;
    }
    // SPY's lines don't need TradeStation: signed out, the source still reads them, the /ES part a note.
    if (!lines.length) nothingRead(notes);
    return value({
      asOf: prior ? closeIso(prior.date) : es && q?.tradeTime ? q.tradeTime : nowIso(m),
      // Names only what was read.
      basis: [prior ? `SPY: settled ${prior.date} close` : null, esBasis].filter(Boolean).join(' · '),
      lines,
      data: { spy, es },
      notes,
      stale: (!!prior && prior.date < prevTradingDay(m.ctx.sessionDate)) || esStale,
    });
  },

  /** econEvents (src/calendar/econ.ts:717) for the session, US, importance ≥ 2. */
  econ_today: async (m) => {
    const s = m.ctx.sessionDate;
    const ev = econEvents(s, s, { usOnly: true, minImportance: 2 });
    const uncovered = uncoveredDays([s]);
    const lines = ev.map((e) => econLine(e, false));
    // The day not stored is no calendar at all, never "no releases".
    if (!ev.length) {
      if (uncovered.length) nothingRead([uncoveredNote(uncovered)]);
      lines.push({ label: 'Releases', value: 'No notable US releases' });
    }
    return value({
      asOf: nowIso(m), basis: 'stored Nasdaq calendar', lines, data: { events: ev.map(econData) },
      notes: [...repeatedNames(ev), ...(uncovered.length ? [uncoveredNote(uncovered)] : [])], stale: uncovered.length > 0,
    });
  },

  /**
   * The same over Monday–Friday in time order (econEvents' date, time, Nasdaq's own order), majors marked;
   * at most 30 lines, keeping every major before the notables fill the rest.
   */
  econ_week: async (m) => {
    const days = weekDays(m.ctx.sessionDate);
    const mon = mondayOf(m.ctx.sessionDate);
    const ev = econEvents(mon, addDays(mon, 4), { usOnly: true, minImportance: 2 });
    const uncovered = days.length ? uncoveredDays(days) : [];
    const MAX = 30;
    let picked = ev;
    if (ev.length > MAX) {
      const keep = new Set(ev.filter((e) => e.importance === 3).slice(0, MAX));
      for (const e of ev) { if (keep.size >= MAX) break; keep.add(e); }
      picked = ev.filter((e) => keep.has(e));
    }
    const lines = picked.map((e) => econLine(e, true));
    const notes: string[] = [...repeatedNames(picked)];
    if (ev.length > picked.length) notes.push(`${ev.length - picked.length} more notable releases`);
    if (!ev.length) {
      if (uncovered.length && uncovered.length >= days.length) nothingRead([uncoveredNote(uncovered)]);
      lines.push({ label: 'Releases', value: uncovered.length ? 'No notable US releases on the stored days' : 'No notable US releases this week' });
    }
    if (uncovered.length) notes.push(uncoveredNote(uncovered));
    return value({ asOf: nowIso(m), basis: 'stored Nasdaq calendar', lines, data: { events: ev.map(econData) }, notes, stale: uncovered.length > 0 });
  },

  /** econEvents rows of the day (weekly: the week) naming a Fed speaker, the FOMC or the rate decision. */
  fed_speakers: async (m) => {
    const daily = m.ctx.kind === 'daily';
    const s = m.ctx.sessionDate;
    const from = daily ? s : mondayOf(s);
    const to = daily ? s : addDays(from, 4);
    const re = /Speaks$|FOMC|Fed Interest Rate Decision|Fed Chair/i;
    const ev = econEvents(from, to, { usOnly: true }).filter((e) => re.test(e.event));
    const days = daily ? [s] : weekDays(s);
    const uncovered = uncoveredDays(days);
    const lines = ev.map((e) => econLine(e, !daily));
    if (!ev.length) {
      if (uncovered.length && uncovered.length >= days.length) nothingRead([uncoveredNote(uncovered)]);
      lines.push({ label: 'Fed', value: uncovered.length ? 'No Fed speakers listed on the stored days' : 'No Fed speakers listed' });
    }
    return value({
      asOf: nowIso(m), basis: 'stored Nasdaq calendar', lines, data: { events: ev.map(econData) },
      notes: uncovered.length ? [uncoveredNote(uncovered)] : [], stale: uncovered.length > 0,
    });
  },

  /**
   * mechanicsEvents (src/calendar/mechanics.ts:223): daily two weeks ahead, weekly three; sessions away as the
   * calendar counts them. The rule-based calendar has no early closes, so the stored Nasdaq calendar's US
   * "Early close at 13:00" rows join them (the day after Thanksgiving, Christmas Eve, the eve of July 4th).
   */
  mechanics: async (m) => {
    const s = m.ctx.sessionDate;
    const daily = m.ctx.kind === 'daily';
    const from = daily ? s : mondayOf(s);
    const to = addDays(from, daily ? 14 : 20);
    const early = earlyCloses(from, to);
    const ev = [...mechanicsEvents(from, to), ...early.events]
      .sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind))
      .map((e) => ({ ...e, sessionsAway: businessDaysUntil(s, e.date) }));
    // ' · in 13 sessions': a label can carry its own parentheses ('Russell reconstitution (after the close)').
    const lines: AutoLine[] = ev.map((e) => ({
      label: dayLabel(e.date),
      value: `${e.label} · ${e.date === s ? 'today' : `in ${e.sessionsAway} session${e.sessionsAway === 1 ? '' : 's'}`}`,
      ...(e.kind === 'holiday' || e.kind === 'early_close' ? { tone: 'warn' as const } : {}),
    }));
    if (!lines.length) lines.push({ label: 'Mechanics', value: daily ? 'Nothing in the next two weeks' : 'Nothing in the next three weeks' });
    const gap = earlyCloseGapNote(early.uncovered, early.days);
    const notes = gap ? [gap] : [];
    return value({ asOf: nowIso(m), basis: 'rule-based calendar · early closes from the stored Nasdaq calendar', lines, data: { events: ev }, notes });
  },

  /** Holdings (the memo's snapshot, heldSymbolsOf) and the watchlist against nextEarnings, plus last night's amc reports. */
  earnings: async (m) => {
    const s = m.ctx.sessionDate;
    const daily = m.ctx.kind === 'daily';
    const held = new Set(await m.positions());
    const watch = new Set(m.d.watchlist());
    const { notes } = await missingNotes(m, 'holdings');
    const symbols = [...new Set([...held, ...watch])].sort();
    const mon = mondayOf(s);
    const fri = addDays(mon, 4);
    const rows: { symbol: string; held: boolean; watchlist: boolean; date: string; time: string | null; when: string }[] = [];
    for (const symbol of symbols) {
      const n = m.d.nextEarnings(symbol, s);
      if (!n) continue;
      const when = daily ? earningsWhenDaily(n, s) : n.date >= mon && n.date <= fri ? `${dayLabel(n.date)} ${reportTimeText(n.time)}` : null;
      if (when) rows.push({ symbol, held: held.has(symbol), watchlist: watch.has(symbol), date: n.date, time: n.time, when });
    }
    // Last night's reports, reacting this morning.
    const prev = prevTradingDay(s);
    if (symbols.length) {
      const amc = getDb().prepare(`SELECT symbol FROM jack_earnings WHERE date = ? AND time = 'amc' AND symbol IN (SELECT value FROM json_each(?))`)
        .pluck().all(prev, JSON.stringify(symbols)) as string[];
      for (const symbol of amc.sort()) {
        if (rows.some((r) => r.symbol === symbol && r.date === prev)) continue;
        rows.unshift({ symbol, held: held.has(symbol), watchlist: watch.has(symbol), date: prev, time: 'amc', when: `reported ${mmdd(prev)} after the close` });
      }
    }
    const order = (t: string | null) => (t === 'bmo' ? 0 : t === 'amc' ? 2 : 1);
    rows.sort((a, b) => a.date.localeCompare(b.date) || order(a.time) - order(b.time) || a.symbol.localeCompare(b.symbol));
    const lines: AutoLine[] = rows.map((r) => ({
      label: `${r.symbol} (${r.held && r.watchlist ? 'held, watchlist' : r.held ? 'held' : 'watchlist'})`, value: r.when,
      ...(r.held ? { tone: 'warn' as const } : {}),
    }));
    if (!lines.length) lines.push({ label: 'Earnings', value: daily ? 'None of your holdings or watchlist report today' : 'None of your holdings or watchlist report this week' });
    if (!watch.size) notes.push('watchlist empty: holdings only');
    const unsupplied = rows.filter((r) => r.time == null).length;
    if (unsupplied) notes.push(`${unsupplied} report time${unsupplied === 1 ? '' : 's'} not supplied by Nasdaq`);
    return value({ asOf: nowIso(m), basis: 'stored Nasdaq earnings calendar', lines, data: { rows }, notes });
  },

  /** factorBaskets' themes (src/jack/factors.ts:497): spread vs SPY by window, members' leaders from getBars. */
  themes: async (m) => {
    const fb = m.d.factorBaskets();
    const themes = fb.baskets.filter((b) => b.kind === 'theme');
    const pt = (v: number | null) => (v == null ? '—' : signed(v * 100));
    const out = themes.map((b) => {
      const r = b.spread.returns;
      const { leaders, laggards } = leadersOf(b.long.members.map((x) => ({ symbol: x.symbol, bars: m.d.getBars(x.symbol, 25) })));
      return { name: b.label, d1: r.d1, w1: r.w1, m1: r.m1, today: b.spread.today, leaders, laggards };
    });
    // The unit once, ahead of the spreads it covers; the leader and laggard are the members' own returns, in %.
    // The line's tone is the 5D spread (ahead of SPY up, behind down), the window the leader and laggard are read over.
    const lines: AutoLine[] = out.map((t) => {
      const parts = [`vs SPY, pts: 1D ${pt(t.d1)} · 5D ${pt(t.w1)} · 21D ${pt(t.m1)}`];
      if (t.today != null) parts.push(`today ${pt(t.today)}`);
      const lead = t.leaders.w1, lag = t.laggards.w1;
      if (lead) parts.push(`5D leader ${lead.symbol} ${pct(lead.ret)}`);
      if (lag && lag.symbol !== lead?.symbol) parts.push(`laggard ${lag.symbol} ${pct(lag.ret)}`);
      return { label: t.name, value: parts.join(' · '), ...(t.w1 != null && t.w1 < 0 ? { tone: 'down' as const } : t.w1 != null && t.w1 > 0 ? { tone: 'up' as const } : {}) };
    });
    if (!lines.length) lines.push({ label: 'Themes', value: 'No JACK theme baskets' });
    const anyToday = out.some((t) => t.today != null);
    return value({
      asOf: fb.asOf ? closeIso(fb.asOf) : nowIso(m),
      basis: `${fb.asOf ? `settled ${fb.asOf} close` : 'no basket history'}${anyToday ? ' · today from live quotes' : ''}`,
      lines,
      data: { asOf: fb.asOf, themes: out },
      notes: ["21D is JACK's 21-session window"],
      stale: fb.asOf != null && fb.asOf < settledSession(m.ctx.now),
    });
  },

  /** computeHeat(snapshot).positions (src/risk/heat.ts:209) within nearStopPct of a stop or target, and those with no stop. */
  positions_near_stop: async (m) => {
    const snap = await m.snapshot();
    const heat = await m.heat();
    const ready = await m.ordersReady();
    const { missing, notes } = await missingNotes(m, 'positions');
    const near = getSetting('nearStopPct');
    const rows = nearStopRows(heat.positions, near);
    // The brokers' resting orders never arrived (a cold start, a slow broker): their stops are missing from these
    // lines. Not loaded when heat started (computeHeat then read an empty list after its 3 s grace, and the fetch can
    // land before heat stamps workingOrdersAsOf), or still not loaded after it. Loaded, a missing stop is no stop.
    const ordersMissing = heat.positions.length > 0 && (!ready || heat.workingOrdersAsOf == null);
    const lines: AutoLine[] = rows.map((r) => {
      const label = positionLabel(r.accountTag, r.symbol, r.assetType, r.qty);
      const none = ordersMissing ? 'no stop seen (broker orders not loaded)' : 'no stop';
      switch (r.kind) {
        case 'stop': return { label, value: `${r.distStopPct!.toFixed(1)}% from its stop ${px(r.stop!)}`, tone: 'warn' as const };
        case 'no-stop': return { label, value: none, tone: 'warn' as const };
        case 'premium': return { label, value: r.risk != null ? `${none} · premium ${usd(r.risk)} at risk` : `${none} · premium at risk`, tone: 'warn' as const };
        default: return { label, value: `${r.distTargetPct!.toFixed(1)}% from its target ${px(r.target!)}`, tone: 'up' as const };
      }
    });
    if (!lines.length) {
      lines.push(heat.positions.length
        ? { label: 'Positions', value: ordersMissing
          ? `none within ${near}% of a stop or target; broker stops not loaded`
          : `none within ${near}% of a stop or target, and every position has a stop` }
        : noPositionsLine(missing));
    }
    if (ordersMissing) notes.push('broker orders not loaded yet: a position may show no stop although one rests at the broker');
    const at = new Date(snap.timestamp).toISOString();
    return value({
      asOf: at, basis: `dashboard snapshot ${etHm(at)} ET`, lines,
      data: { rows: rows.map(({ kind: _kind, assetType: _type, risk: _risk, ...r }) => r), missingAccounts: missing, workingOrdersAsOf: heat.workingOrdersAsOf ?? null },
      notes, stale: ordersMissing,
    });
  },

  /** reportingWithin(the held symbols, 5 (weekly 7)) with nextEarnings for the date and time. */
  earnings_holdings: async (m) => {
    const s = m.ctx.sessionDate;
    const within = m.ctx.kind === 'daily' ? 5 : 7;
    const held = await m.positions();
    const { notes } = await missingNotes(m, 'holdings');
    const rows = m.d.reportingWithin(held, within, s).map((symbol) => {
      const n = m.d.nextEarnings(symbol, s)!;
      return { symbol, date: n.date, time: n.time, days: n.days };
    });
    const lines: AutoLine[] = rows.map((r) => ({
      label: r.symbol,
      value: `${dayLabel(r.date)} ${reportTimeText(r.time)} (${r.days === 0 ? 'today' : `${r.days} day${r.days === 1 ? '' : 's'}`})`,
      ...(r.days <= 1 ? { tone: 'warn' as const } : {}),
    }));
    // The weekly's item is 'Holdings reporting this week' (its 7 days from the Monday reach the next Monday's open).
    if (!lines.length) lines.push({ label: 'Holdings', value: m.ctx.kind === 'daily' ? `No holdings report in the next ${within} days` : 'No holdings report this week' });
    return value({ asOf: nowIso(m), basis: 'stored Nasdaq earnings calendar', lines, data: { rows }, notes });
  },

  /** heat.singleName by JACK theme (listThemes), else sector (symbolMeta), else futures group (futureSpec), else Other. */
  exposure_by_theme: async (m) => {
    const heat = await m.heat();
    const { missing, notes } = await missingNotes(m, 'positions');
    const groups = exposureGroups(heat.singleName, m.d.listThemes(), (u) => m.d.symbolMeta(u)?.sector ?? null, (u) => futureSpec(u)?.group ?? null);
    const lines: AutoLine[] = groups.map((g) => ({
      label: g.kind === 'other' ? 'Other' : `${g.name} (${g.kind})`,
      value: `${g.pct.toFixed(1)}% NAV · ${g.names.slice(0, 6).join(', ')}${g.names.length > 6 ? ` +${g.names.length - 6}` : ''}`,
    }));
    if (!lines.length) lines.push(noPositionsLine(missing));
    return value({
      asOf: heat.asOf, basis: `dashboard snapshot ${etHm(heat.asOf)} ET`, lines,
      data: { groups, missingAccounts: missing }, notes,
    });
  },

  /** getAllSettings: the daily stop in $ and R, max trades, the giveback rule, the daytrade cap. */
  risk_limits: async (m) => {
    const s = getAllSettings();
    const cap = s.dailyLossCap;
    const R = s.riskUnitUsd;
    const lines: AutoLine[] = [
      { label: 'Daily stop', value: cap == null ? 'not set' : `${usd(cap)} realized loss ${R ? `= ${(cap / R).toFixed(1)}R at ${usd(R)}` : '· R — (set one R in dollars)'}` },
      { label: 'Max trades', value: s.maxTradesPerDay == null ? 'not set' : `${s.maxTradesPerDay} a day` },
      { label: 'Giveback', value: s.givebackPct == null ? 'off' : `stop after giving back ${s.givebackPct}% of the day's realized peak (closed trades), once it reaches ${usd(s.givebackMinPeak)}` },
      { label: 'Daytrade loss cap', value: s.daytradeLossCap == null ? 'not set' : usd(s.daytradeLossCap) },
    ];
    return value({
      asOf: nowIso(m), basis: 'Settings', lines,
      data: { dailyLossCap: cap, riskUnitUsd: R, maxTradesPerDay: s.maxTradesPerDay, givebackPct: s.givebackPct, givebackMinPeak: s.givebackMinPeak, daytradeLossCap: s.daytradeLossCap },
    });
  },
};

// ── The reader ──

async function readOne(key: string, m: Memo): Promise<AutoReading> {
  const asOf = nowIso(m);
  const src = SOURCES[key];
  if (!src) return { asOf, error: `unknown source ${key}` };
  const ms = m.d.timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<AutoError>((resolve) => {
      timer = setTimeout(() => resolve({ asOf, error: `timed out after ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}` }), ms);
    });
    // The later result of a timed-out source is ignored: sources write nothing.
    return await Promise.race([src(m).then(capReading), timeout]);
  } catch (err) {
    return { asOf, error: errText(err) || 'failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Every key read concurrently, one memo per call; every key gets an entry and nothing throws (contract §5.1). */
export const readSources: SourceReader = async (keys, ctx) => {
  const m = memoOf(ctx);
  const read = await Promise.all(keys.map(async (k): Promise<[string, AutoReading]> => [k, await readOne(k, m)]));
  return new Map<string, AutoReading>(read);
};
