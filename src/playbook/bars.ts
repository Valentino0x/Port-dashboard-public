/**
 * Playbook Phase 2: the trade chart bar cache (trade_chart_bars). One packed
 * row per chart symbol + session of 1-minute bars, and one daily series per
 * chart symbol that idea_bars lacks (futures contract months, `$NDX.X`).
 * Fetched from TradeStation by date range when a chart is opened, or by the
 * post-close capture (chart-capture.ts), and stored only once the session has
 * settled. Values are kept as TradeStation sent them (wire scale; /JY is in
 * USD per 100 yen) and scaled to CME quoting when panels are built, so a
 * /6J tick survives the packing.
 *
 * Playbook code never writes idea_bars: the event study and filing events
 * read SPY's idea_bars as the calendar. Every request goes through
 * withTsBackoff (the shared 429 pause), at most two at a time. Research only:
 * nothing here touches orders.
 */
import zlib from 'zlib';
import type Database from 'better-sqlite3';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { tsGet } from '../brokers/tradestation/client';
import { BACKOFF_MS, withTsBackoff } from '../brokers/tradestation/throttle';
import { canonicalFuturesRoot, FUTURES_ROOT_ALIASES, getFuturesRootSymbol, TS_QUOTE_SCALE, tsMarketSymbol } from '../config/constants';
import { getBarsBetween } from '../db/ideas';
import { getDb } from '../db/schema';
import type { DailyBar } from '../ideas/types';
import { futuresWireSymbol, lastSettledSession } from '../jack/futures';
import { settledSession } from '../stretch/math';
import { etWallOf, etWallToUtcIso, etWallToUtcMs } from '../util/et-wall';
import { isTradingDay, prevTradingDay } from '../util/market-hours';
import type { CaptureResult, ChartCacheStatus } from './chart-types';

export type BarKind = 'equity' | 'index' | 'future';
/** t = UTC epoch seconds of the bar START (daily: the date's UTC midnight). */
export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }

/** One bar as TradeStation's barcharts send it (values often arrive as strings). */
export interface RawBar { TimeStamp: string; Open: string | number; High: string | number; Low: string | number; Close: string | number; TotalVolume: string | number }

/**
 * The RAW request: one TradeStation barcharts call, resolving to its `Bars`
 * array (empty when none), or throwing an axios-style error
 * (`{ response: { status, headers } }`) on HTTP errors. Callers always wrap it
 * in `withTsBackoff`; a fetcher never retries by itself.
 */
export type BarFetcher = (wire: string, params: Record<string, string>) => Promise<RawBar[]>;

export type WireSource = 'ts' | 'ts-sibling' | 'ts-continuous';
type RowSource = WireSource | 'ts-empty';

export interface FetchOpts { cachedOnly?: boolean; now?: Date; fetcher?: BarFetcher; backoff?: number[] }
export interface MinuteResult {
  bars: Bar[];
  source: 'cache' | 'fetched' | 'live' | 'missing';
  wire: string | null;
  scale: number;
  note: string | null;
  /** A 5xx or network error (nothing stored); the capture lists it under `failed`. */
  error?: string;
}
/** CME-scaled (scale applied). */
export interface DailyResult { bars: DailyBar[]; source: 'idea_bars' | 'cache' | 'fetched' | 'missing'; note: string | null; error?: string }

export const NOT_AUTHORIZED_NOTE = 'TradeStation not authorized: cached bars only.';
export const CONTINUOUS_NOTE = 'continuous series: prices can differ from your fills by the roll adjustment';
const emptyNote = (session: string) => `No 1-minute bars from TradeStation for ${session}.`;
const refusedNote = (symbol: string, statuses: string[]) => `TradeStation has no bars for ${symbol} (${[...new Set(statuses)].join(', ')}).`;
const failedNote = (message: string) => `TradeStation bars failed: ${message}`;

// ── Table (lazy DDL, the src/calendar/schema.ts pattern) ──

const DDL = `
  CREATE TABLE IF NOT EXISTS trade_chart_bars (
    symbol TEXT NOT NULL,           -- the chart symbol ('NVDA', '/NQZ26', '$SPX.X')
    interval TEXT NOT NULL CHECK(interval IN ('1m','1d')),
    session_date TEXT NOT NULL,     -- 1m: the session (ET date; futures: Globex session). 1d: '*' (one series per symbol)
    bars BLOB NOT NULL,             -- packBars(): gzip JSON, TradeStation's values as fetched (scale applied when building panels)
    n INTEGER NOT NULL,
    first_t INTEGER, last_t INTEGER,
    covered_from TEXT, covered_to TEXT,  -- '1d' rows: the ET date range already requested (settled part only); NULL on '1m' rows
    wire TEXT NOT NULL,             -- the TradeStation symbol actually fetched
    source TEXT NOT NULL CHECK(source IN ('ts','ts-sibling','ts-continuous','ts-empty')),
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (symbol, interval, session_date)
  );
`;

let ensured: Database.Database | null = null;

/** Create trade_chart_bars on this DB handle once; returns the handle. */
export function ensureChartBarsTable(db: Database.Database = getDb()): Database.Database {
  if (ensured === db) return db;
  db.exec(DDL);
  ensured = db;
  return db;
}

interface Row {
  symbol: string; interval: '1m' | '1d'; session_date: string; bars: Buffer; n: number;
  first_t: number | null; last_t: number | null; covered_from: string | null; covered_to: string | null;
  wire: string; source: RowSource; fetched_at: string;
}

function readRow(symbol: string, interval: '1m' | '1d', session: string): Row | undefined {
  return ensureChartBarsTable().prepare('SELECT * FROM trade_chart_bars WHERE symbol = ? AND interval = ? AND session_date = ?')
    .get(symbol, interval, session) as Row | undefined;
}

function writeRow(r: Omit<Row, 'bars' | 'n' | 'first_t' | 'last_t'> & { list: Bar[] }): void {
  ensureChartBarsTable().prepare(`
    INSERT OR REPLACE INTO trade_chart_bars
      (symbol, interval, session_date, bars, n, first_t, last_t, covered_from, covered_to, wire, source, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.symbol, r.interval, r.session_date, packBars(r.list), r.list.length, r.list[0]?.t ?? null, r.list[r.list.length - 1]?.t ?? null,
      r.covered_from, r.covered_to, r.wire, r.source, r.fetched_at);
}

/** Whether a 1m row is stored for this chart symbol and session (the capture's catch-up asks). */
export function hasMinuteRow(chartSymbol: string, session: string): boolean {
  return readRow(chartSymbol, '1m', session) !== undefined;
}

// ── Pure helpers ──

/** 2 decimals from 1,000 up, else 6: lossless for every tick in the fills (/6J's wire 0.62495, /ZN's 1/64). */
const packPx = (v: number): number => {
  const f = Math.abs(v) >= 1000 ? 100 : 1e6;
  return Math.round(v * f) / f;
};

/** zlib.gzipSync(JSON {v:1,t,o,h,l,c,vol}) of the values AS FETCHED (wire scale). */
export function packBars(bars: Bar[]): Buffer {
  const body = {
    v: 1,
    t: bars.map((b) => b.t),
    o: bars.map((b) => packPx(b.o)),
    h: bars.map((b) => packPx(b.h)),
    l: bars.map((b) => packPx(b.l)),
    c: bars.map((b) => packPx(b.c)),
    vol: bars.map((b) => b.v),
  };
  return zlib.gzipSync(Buffer.from(JSON.stringify(body), 'utf8'));
}

export function unpackBars(buf: Buffer): Bar[] {
  const p = JSON.parse(zlib.gunzipSync(buf).toString('utf8')) as { v?: number; t: number[]; o: number[]; h: number[]; l: number[]; c: number[]; vol: number[] };
  if (p?.v !== 1 || !Array.isArray(p.t)) throw new Error('trade_chart_bars: unknown packing');
  return p.t.map((t, i) => ({ t, o: p.o[i], h: p.h[i], l: p.l[i], c: p.c[i], v: p.vol[i] }));
}

const offsetByHour = new Map<number, number>();

/**
 * etWallOf (src/util/et-wall.ts) with the ET offset kept per UTC hour: a
 * 1-minute session is ~1,000 bars, and the offset only changes on the hour
 * (daylight saving switches at 06:00 / 07:00 UTC), so the result is the same.
 */
export function etWallFast(ms: number): string {
  const hour = Math.floor(ms / 3_600_000);
  let off = offsetByHour.get(hour);
  if (off === undefined) {
    const h0 = hour * 3_600_000;
    off = Date.parse(`${etWallOf(h0)}:00Z`) - h0;
    if (offsetByHour.size > 20_000) offsetByHour.clear();
    offsetByHour.set(hour, off);
  }
  return new Date(ms + off).toISOString().slice(0, 16);
}

/** Buckets aligned on ET wall clock (floor(minute-of-day / m) × m): o first, h max, l min, c last, v sum. */
export function foldBars(bars: Bar[], minutes: number): Bar[] {
  const out: Bar[] = [];
  let key = '';
  let cur: Bar | null = null;
  for (const b of bars) {
    const wall = etWallFast(b.t * 1000);
    const mod = Number(wall.slice(11, 13)) * 60 + Number(wall.slice(14, 16));
    const off = mod % minutes;
    const k = `${wall.slice(0, 10)}|${mod - off}`;
    if (k !== key || !cur) {
      if (cur) out.push(cur);
      key = k;
      cur = { t: b.t - off * 60, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function barKindOf(chartSymbol: string): BarKind {
  return chartSymbol.startsWith('$') ? 'index' : chartSymbol.startsWith('/') ? 'future' : 'equity';
}

const utcIso = (ymd: string, hhmm: string) => etWallToUtcIso(ymd, hhmm).replace('.000Z', 'Z');

/**
 * The 1-minute request window for a session, UTC ISO: equities 04:00–20:00 ET
 * (pre- and post-market), indexes 09:30–16:15, futures the Globex session
 * (6 PM the trading day before → 5 PM; Monday's from Friday 6 PM, which takes
 * in Sunday's open).
 */
export function sessionWindow(kind: BarKind, session: string): { first: string; last: string } {
  if (kind === 'equity') return { first: utcIso(session, '04:00'), last: utcIso(session, '20:00') };
  if (kind === 'index') return { first: utcIso(session, '09:30'), last: utcIso(session, '16:15') };
  return { first: utcIso(prevTradingDay(session), '18:00'), last: utcIso(session, '17:00') };
}

const SETTLE_HHMM: Record<BarKind, string> = { equity: '20:05', index: '16:20', future: '17:15' };

/** A session's 1-minute bars are final: equities after 20:05 ET (post-market ends 20:00), indexes 16:20, futures 17:15. */
export function sessionSettled(kind: BarKind, session: string, now = new Date()): boolean {
  return now.getTime() >= etWallToUtcMs(session, SETTLE_HHMM[kind]);
}

/** Micro contracts whose full-size sibling trades at the same price. */
const MICRO_SIBLING: Record<string, string> = { '/MNQ': '/NQ', '/MES': '/ES', '/MGC': '/GC', '/SIL': '/SI' };

/** The divisor that turns a TradeStation price into CME quoting (tsFuturesPriceToCme's; /JY ÷100). */
export function wireScale(chartSymbol: string): number {
  return chartSymbol.startsWith('/') ? TS_QUOTE_SCALE[canonicalFuturesRoot(chartSymbol)] ?? 1 : 1;
}

/**
 * The TradeStation symbols tried for a chart symbol, in order until one
 * returns bars: a stock or index as itself; a futures contract as its
 * TradeStation contract (`/ZWZ26` → WZ26, `/6JU26` → JYU26), then a micro's
 * full-size month (`/SILZ26` → SIZ26), then the root's continuous series
 * through its stand-in (`/SIL` → @SI, never @SIL, which answers 400).
 */
export function wireFor(chartSymbol: string): { wire: string; scale: number; source: WireSource }[] {
  const sym = chartSymbol.trim().toUpperCase();
  if (!sym.startsWith('/')) return [{ wire: sym, scale: 1, source: 'ts' }];
  const root = getFuturesRootSymbol(sym);
  const month = sym.slice(root.length);
  const scale = wireScale(sym);
  const out: { wire: string; scale: number; source: WireSource }[] = [];
  const push = (wire: string, source: WireSource) => { if (!out.some((w) => w.wire === wire)) out.push({ wire, scale, source }); };
  if (month) {
    push(tsMarketSymbol((FUTURES_ROOT_ALIASES[root] ?? root) + month), 'ts');
    const big = MICRO_SIBLING[root];
    if (big) push(tsMarketSymbol(big + month), 'ts-sibling');
  }
  push(futuresWireSymbol(root), 'ts-continuous');
  return out;
}

/** CME-scaled output price; the extra decimals keep a scaled /6J tick exact (0.62495 / 100 = 0.0062495). */
export function scalePx(v: number, scale: number): number {
  if (scale === 1) return v;
  const f = 1e6 * scale;
  return Math.round((v / scale) * f) / f;
}

/** For the JACK helpers: date = the ET wall start on intraday bars, the date itself on daily ones; each price divided by `scale`. */
export function toDailyBars(bars: Bar[], opts: { intraday: boolean; scale: number }): DailyBar[] {
  return bars.map((b) => ({
    date: opts.intraday ? etWallFast(b.t * 1000) : new Date(b.t * 1000).toISOString().slice(0, 10),
    open: scalePx(b.o, opts.scale),
    high: scalePx(b.h, opts.scale),
    low: scalePx(b.l, opts.scale),
    close: scalePx(b.c, opts.scale),
    volume: b.v,
  }));
}

const num = (v: unknown, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** A parsed bar at the packing's precision, so a chart drawn from a fetch matches the same chart from the cache. */
const barOf = (t: number, r: RawBar, c: number): Bar =>
  ({ t, o: packPx(num(r.Open, c)), h: packPx(num(r.High, c)), l: packPx(num(r.Low, c)), c: packPx(c), v: num(r.TotalVolume, 0) });

/** Bars are stamped with their END: a 1m bar starts 60 s earlier. Keep starts inside [first, last). */
function minuteBarsOf(raw: RawBar[], win: { first: string; last: string }): Bar[] {
  const lo = Date.parse(win.first);
  const hi = Date.parse(win.last);
  const byT = new Map<number, Bar>();
  for (const r of raw) {
    const end = Date.parse(r.TimeStamp);
    const c = Number(r.Close);
    if (!Number.isFinite(end) || !Number.isFinite(c)) continue;
    const start = end - 60_000;
    if (start < lo || start >= hi) continue;
    byT.set(start / 1000, barOf(start / 1000, r, c));
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

const dayT = (ymd: string) => Date.parse(`${ymd}T00:00:00Z`) / 1000;
const dateOfT = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

function dailyBarsOf(raw: RawBar[]): Bar[] {
  const byT = new Map<number, Bar>();
  for (const r of raw) {
    const d = String(r.TimeStamp ?? '').slice(0, 10);
    const c = Number(r.Close);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(c)) continue;
    byT.set(dayT(d), barOf(dayT(d), r, c));
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

// ── Requests ──

/** A wire with nothing for us: a 4xx other than 429, or a 200 whose body is an error. */
class RefusedError extends Error {
  constructor(readonly status: string) { super(`TradeStation refused the request (${status})`); }
}

function bodyError(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as { Error?: unknown; Message?: unknown; Errors?: unknown };
  if (typeof d.Error === 'string' && d.Error) return typeof d.Message === 'string' && d.Message ? `${d.Error}: ${d.Message}` : d.Error;
  if (Array.isArray(d.Errors) && d.Errors.length) {
    const e = d.Errors[0] as { Error?: unknown; Message?: unknown };
    if (typeof e?.Error === 'string' && e.Error) return e.Error;
    if (typeof e?.Message === 'string' && e.Message) return e.Message;
  }
  return null;
}

/**
 * The answers that mean a wire has nothing for us: no such series (400, 404,
 * 410, 422) or not entitled (403, or a body that says so). Any other 4xx, 401
 * above all (a rejected token), is about the request, not the symbol: a
 * failure, never remembered, or one bad token would block every symbol tried
 * for 6 hours.
 */
const REFUSED_STATUS = new Set([400, 403, 404, 410, 422]);
const REFUSED_TEXT = /not\s*entitled|not\s*found/i;

/** The refusal's status text, or null when the error is a real failure (5xx, network, auth, 429 past the backoff). */
function refusalOf(e: unknown): string | null {
  if (e instanceof RefusedError) return e.status;
  const r = (e as { response?: { status?: unknown; data?: unknown } } | null)?.response;
  const s = r?.status;
  if (typeof s !== 'number' || s < 400 || s >= 500 || s === 401 || s === 429) return null;
  const msg = bodyError(r?.data);
  if (!REFUSED_STATUS.has(s) && !(msg && REFUSED_TEXT.test(msg))) return null;
  return msg ? `${s} ${msg}` : String(s);
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  const x = e as { message?: unknown; response?: { status?: unknown } } | null;
  if (typeof x?.message === 'string' && x.message) return x.message;
  if (x?.response?.status != null) return `HTTP ${String(x.response.status)}`;
  return String(e);
}

const tsFetcher: BarFetcher = async (wire, params) => {
  const data = await tsGet<{ Bars?: RawBar[] } & Record<string, unknown>>(`/marketdata/barcharts/${encodeURIComponent(wire)}`, { params });
  const bars = Array.isArray(data?.Bars) ? data.Bars : [];
  if (!bars.length) {
    const err = bodyError(data);
    if (err) throw new RefusedError(err);
  }
  return bars;
};

let defaultFetcher: BarFetcher | null = null;

/** Tests only: replace the default fetcher (null restores tsGet). Lets the router tests run without TradeStation. */
export function setDefaultFetcher(f: BarFetcher | null): void {
  defaultFetcher = f;
}

/** The fetcher a call would use: an injected one, the test default, else tsGet only while TradeStation is authorized. */
export function fetcherFor(opts: Pick<FetchOpts, 'fetcher'> = {}): BarFetcher | null {
  return opts.fetcher ?? defaultFetcher ?? (tsAuthed() ? tsFetcher : null);
}

const REFUSED_MS = 6 * 3_600_000;
const refused = new Map<string, { at: number; status: string }>();

/** A wire refused for this interval in the last 6 hours: neither a chart open nor a capture asks again. */
export function refusedRecently(wire: string, interval: '1m' | '1d'): string | null {
  const r = refused.get(`${wire}|${interval}`);
  if (!r) return null;
  if (Date.now() - r.at > REFUSED_MS) { refused.delete(`${wire}|${interval}`); return null; }
  return r.status;
}

// At most two Playbook bar requests in flight; a released slot is handed straight to the next waiter.
const MAX_IN_FLIGHT = 2;
let inFlight = 0;
const waiters: (() => void)[] = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (inFlight < MAX_IN_FLIGHT) inFlight++;
  else await new Promise<void>((resolve) => waiters.push(resolve));
  try {
    return await fn();
  } finally {
    const next = waiters.shift();
    if (next) next(); else inFlight--;
  }
}

const pending = new Map<string, Promise<RawBar[]>>();

/** One request, single-flight per key (`wire|1m|session`, `wire|1d|from|to`), inside a slot and withTsBackoff. */
function request(key: string, fetcher: BarFetcher, wire: string, params: Record<string, string>, backoff: number[]): Promise<RawBar[]> {
  const hit = pending.get(key);
  if (hit) return hit;
  const p = withSlot(() => withTsBackoff(() => fetcher(wire, params), backoff)).finally(() => { pending.delete(key); });
  pending.set(key, p);
  return p;
}

type ChainOutcome =
  | { kind: 'bars'; bars: Bar[]; wire: string; source: WireSource }
  | { kind: 'empty'; wire: string }
  | { kind: 'refused'; statuses: string[] }
  | { kind: 'failed'; message: string };

/** Walk the wires until one returns bars. A refusal is remembered and the next wire tried; a failure stops the walk. */
async function walkChain(
  wires: { wire: string; source: WireSource }[],
  interval: '1m' | '1d',
  keyTail: string,
  params: Record<string, string>,
  parse: (raw: RawBar[]) => Bar[],
  fetcher: BarFetcher,
  backoff: number[],
): Promise<ChainOutcome> {
  const statuses: string[] = [];
  let emptyWire: string | null = null;
  for (const w of wires) {
    const known = refusedRecently(w.wire, interval);
    if (known) { statuses.push(known); continue; }
    let raw: RawBar[];
    try {
      raw = await request(`${w.wire}|${interval}|${keyTail}`, fetcher, w.wire, params, backoff);
    } catch (e) {
      const status = refusalOf(e);
      if (status === null) return { kind: 'failed', message: errorText(e) };
      refused.set(`${w.wire}|${interval}`, { at: Date.now(), status });
      statuses.push(status);
      continue;
    }
    const bars = parse(Array.isArray(raw) ? raw : []);
    if (bars.length) return { kind: 'bars', bars, wire: w.wire, source: w.source };
    emptyWire ??= w.wire;
  }
  return emptyWire ? { kind: 'empty', wire: emptyWire } : { kind: 'refused', statuses };
}

function sourceNote(source: RowSource, wire: string, symbol: string): string | null {
  if (source === 'ts-continuous') return CONTINUOUS_NOTE;
  if (source === 'ts-sibling') return `${symbol} is drawn on the full-size contract's bars (${wire}): the same prices, a larger contract.`;
  return null;
}

// ── 1-minute sessions ──

const EMPTY_REFETCH_MS = 7 * 86_400_000;
const LIVE_MS = 60_000;
const LIVE_MAX = 50;
const liveMemo = new Map<string, { at: number; result: MinuteResult }>();

function minuteFromRow(row: Row, session: string): MinuteResult {
  const scale = wireScale(row.symbol);
  if (row.source === 'ts-empty') return { bars: [], source: 'cache', wire: row.wire, scale, note: emptyNote(session) };
  return { bars: unpackBars(row.bars), source: 'cache', wire: row.wire, scale, note: sourceNote(row.source, row.wire, row.symbol) };
}

const missingMinutes = (scale: number, note: string | null, error?: string): MinuteResult =>
  ({ bars: [], source: 'missing', wire: null, scale, note, ...(error ? { error } : {}) });

/**
 * One session's 1-minute bars for a chart symbol: a stored row, else (unless
 * cachedOnly) a date-range fetch through the wire chain. A settled session is
 * stored (`ts-empty` when nothing came back, refetched after 7 days); an
 * unsettled one is returned 'live' and kept in memory for 60 s only.
 */
export async function sessionMinutes(chartSymbol: string, session: string, opts: FetchOpts = {}): Promise<MinuteResult> {
  const kind = barKindOf(chartSymbol);
  const now = opts.now ?? new Date();
  const scale = wireScale(chartSymbol);
  const row = readRow(chartSymbol, '1m', session);
  const staleEmpty = row?.source === 'ts-empty' && now.getTime() - Date.parse(row.fetched_at) > EMPTY_REFETCH_MS;
  if (row && (!staleEmpty || opts.cachedOnly)) return minuteFromRow(row, session);
  if (opts.cachedOnly) return missingMinutes(scale, null);
  const fetcher = fetcherFor(opts);
  if (!fetcher) return row ? minuteFromRow(row, session) : missingMinutes(scale, NOT_AUTHORIZED_NOTE);

  const settled = sessionSettled(kind, session, now);
  const memoKey = `${chartSymbol}|${session}`;
  if (!settled) {
    const hit = liveMemo.get(memoKey);
    if (hit && Date.now() - hit.at < LIVE_MS) return hit.result;
  }
  const win = sessionWindow(kind, session);
  const params: Record<string, string> = {
    interval: '1', unit: 'Minute', firstdate: win.first, lastdate: win.last,
    ...(kind === 'equity' ? { sessiontemplate: 'USEQPreAndPost' } : {}),
  };
  const out = await walkChain(wireFor(chartSymbol), '1m', session, params, (raw) => minuteBarsOf(raw, win), fetcher, opts.backoff ?? BACKOFF_MS);

  if (out.kind === 'failed') return row ? minuteFromRow(row, session) : missingMinutes(scale, failedNote(out.message), out.message);
  if (out.kind === 'refused') return row ? minuteFromRow(row, session) : missingMinutes(scale, refusedNote(chartSymbol, out.statuses));

  const fetchedAt = now.toISOString();
  let result: MinuteResult;
  if (out.kind === 'bars') {
    if (settled) writeRow({ symbol: chartSymbol, interval: '1m', session_date: session, list: out.bars, covered_from: null, covered_to: null, wire: out.wire, source: out.source, fetched_at: fetchedAt });
    result = { bars: out.bars, source: settled ? 'fetched' : 'live', wire: out.wire, scale, note: sourceNote(out.source, out.wire, chartSymbol) };
  } else {
    if (settled) writeRow({ symbol: chartSymbol, interval: '1m', session_date: session, list: [], covered_from: null, covered_to: null, wire: out.wire, source: 'ts-empty', fetched_at: fetchedAt });
    result = { bars: [], source: settled ? 'fetched' : 'live', wire: out.wire, scale, note: emptyNote(session) };
  }
  if (!settled) {
    liveMemo.set(memoKey, { at: Date.now(), result });
    while (liveMemo.size > LIVE_MAX) liveMemo.delete(liveMemo.keys().next().value as string);
  }
  return result;
}

// ── Daily ranges ──

/** idea_bars holds the symbol from on/before `from` through `end`. */
export function ideaBarsCover(symbol: string, from: string, end: string): boolean {
  const r = getDb().prepare('SELECT MIN(date) AS lo, MAX(date) AS hi FROM idea_bars WHERE symbol = ?').get(symbol) as { lo: string | null; hi: string | null } | undefined;
  return !!r?.lo && !!r.hi && r.lo <= from && r.hi >= end;
}

/** idea_bars has any bar for the symbol. */
export function ideaBarsHas(symbol: string): boolean {
  return getDb().prepare('SELECT 1 FROM idea_bars WHERE symbol = ? LIMIT 1').get(symbol) !== undefined;
}

/** The last session whose daily bar is final: 16:30 ET for stocks and indexes (the repo's rule), 17:15 for futures. */
export function lastDailySettled(kind: BarKind, now = new Date()): string {
  return kind === 'future' ? lastSettledSession(now) : settledSession(now);
}

/**
 * The newest sessions of a series, which TradeStation's daily history can
 * still be catching up on (it stopped at Thursday over a 2026-11 weekend, for
 * $VIX.X among others). Within them a trading session counts as covered only
 * once a bar for it, or a later one, has arrived (a weekend or holiday asked
 * for has no bar to wait for); a series whose last bar is older (an expired
 * month, a delisted name) is covered as asked.
 */
const TAIL_SESSIONS = 5;
/**
 * A tail asked for that came back short is asked again at most this often
 * (per chart symbol, in memory): a month that stopped trading never sends
 * its last sessions, and a lagging history is caught on a later open.
 */
const TAIL_RETRY_MS = 3_600_000;
const tailAsked = new Map<string, { at: number; coveredTo: string; through: string }>();

function sessionsBefore(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < n; i++) d = prevTradingDay(d);
  return d;
}

/** The trading session on or before a date (a Saturday → its Friday). */
const sessionOnOrBefore = (ymd: string) => (isTradingDay(ymd) ? ymd : prevTradingDay(ymd));

const minDay = (a: string, b: string) => (a < b ? a : b);
const maxDay = (a: string, b: string) => (a > b ? a : b);

/**
 * Daily bars [from, min(to, last settled)] in CME quoting. Stocks and indexes
 * read idea_bars when it covers the window. Otherwise (and always for
 * futures) the symbol's one '1d' row: only the dates it hasn't covered are
 * fetched, gap fetches keep the row's wire (one price frame per row), and only
 * settled dates are stored. A continuous-series row is fetched again whole
 * instead of patched; the newest sessions stay uncovered until their bars
 * arrive (TAIL_SESSIONS), asked again at most hourly. When TradeStation can't fill a stock's window,
 * whatever idea_bars holds of it is drawn.
 */
export async function dailyRange(chartSymbol: string, from: string, to: string, opts: FetchOpts = {}): Promise<DailyResult> {
  const kind = barKindOf(chartSymbol);
  const now = opts.now ?? new Date();
  const settled = lastDailySettled(kind, now);
  const end = to < settled ? to : settled;
  if (from > end) return { bars: [], source: 'missing', note: null };
  if (kind !== 'future' && ideaBarsCover(chartSymbol, from, end)) {
    return { bars: getBarsBetween(chartSymbol, addDays(from, -1), end), source: 'idea_bars', note: null };
  }

  const scale = wireScale(chartSymbol);
  const stored = readRow(chartSymbol, '1d', '*');
  // A series TradeStation answered empty for is asked again, from scratch, after 7 days.
  const staleEmpty = stored?.source === 'ts-empty' && now.getTime() - Date.parse(stored.fetched_at) > EMPTY_REFETCH_MS;
  const row = staleEmpty && !opts.cachedOnly ? undefined : stored;
  const byT = new Map<number, Bar>((row ? unpackBars(row.bars) : []).map((b) => [b.t, b]));
  // One price frame per row: a row that holds bars keeps its wire for every gap.
  let frame: { wire: string; source: WireSource } | null = row && row.n > 0 ? { wire: row.wire, source: row.source as WireSource } : null;
  // A continuous series is back-adjusted at every roll (src/jack/futures.ts reloads it whole for the same
  // reason), so bars fetched before and after one sit in different frames: such a row is replaced, never patched.
  const whole = frame?.source === 'ts-continuous';

  // A tail asked for within the hour that hadn't arrived (TAIL_RETRY_MS) isn't asked again yet.
  const held = tailAsked.get(chartSymbol);
  const tailWait = !!(row?.covered_to && held && held.coveredTo === row.covered_to && end <= held.through
    && now.getTime() - held.at < TAIL_RETRY_MS);
  const wantTo = tailWait ? row!.covered_to! : end;

  const gaps: [string, string][] = [];
  if (!row?.covered_from || !row.covered_to) gaps.push([from, end]);
  else if (whole) {
    if (from < row.covered_from || row.covered_to < wantTo) gaps.push([minDay(from, row.covered_from), maxDay(end, row.covered_to)]);
  } else {
    if (from < row.covered_from) gaps.push([from, addDays(row.covered_from, -1)]);
    if (row.covered_to < wantTo) gaps.push([addDays(row.covered_to, 1), end]);
  }

  let note: string | null = null;
  let error: string | undefined;
  let fetched = false;
  if (gaps.length && !opts.cachedOnly) {
    const fetcher = fetcherFor(opts);
    if (!fetcher) note = NOT_AUTHORIZED_NOTE;
    else {
      const chain = wireFor(chartSymbol);
      let emptyWire: string | null = row?.wire ?? null;
      let covFrom = row?.covered_from ?? null;
      let covTo = row?.covered_to ?? null;
      for (const [a, b] of gaps) {
        const params = { interval: '1', unit: 'Daily', firstdate: `${a}T00:00:00Z`, lastdate: `${b}T23:59:59Z` };
        const out = await walkChain(frame ? [frame] : chain, '1d', `${a}|${b}`, params, dailyBarsOf, fetcher, opts.backoff ?? BACKOFF_MS);
        if (out.kind === 'failed') { note = failedNote(out.message); error = out.message; break; }
        if (out.kind === 'refused') { note = refusedNote(chartSymbol, out.statuses); continue; }
        if (out.kind === 'bars') {
          if (whole) byT.clear();
          for (const bar of out.bars) if (dateOfT(bar.t) <= settled) byT.set(bar.t, bar);
          frame ??= { wire: out.wire, source: out.source };
        } else {
          emptyWire ??= out.wire;
        }
        // What was asked is covered now, bars or not: a contract month listed later isn't asked again.
        covFrom = covFrom && covFrom < a ? covFrom : a;
        covTo = covTo && covTo > b ? covTo : b;
        fetched = true;
      }
      if (fetched) {
        const all = [...byT.values()].sort((x, y) => x.t - y.t);
        // ...except the newest sessions of a live series past its last bar: TradeStation may still send them.
        const newest = all.length ? dateOfT(all[all.length - 1].t) : null;
        const prevTo = row?.covered_to ?? null;
        if (covTo && covTo !== prevTo) {
          const asked = covTo;
          if (newest && newest < sessionOnOrBefore(asked) && newest >= sessionsBefore(settled, TAIL_SESSIONS)) {
            covTo = prevTo ? maxDay(newest, prevTo) : newest;
            tailAsked.set(chartSymbol, { at: now.getTime(), coveredTo: covTo, through: asked });
          } else {
            tailAsked.delete(chartSymbol);
          }
        }
        writeRow({
          symbol: chartSymbol, interval: '1d', session_date: '*', list: all, covered_from: covFrom, covered_to: covTo,
          wire: frame?.wire ?? emptyWire ?? chain[0].wire,
          source: all.length && frame ? frame.source : 'ts-empty',
          fetched_at: now.toISOString(),
        });
      }
    }
  }

  const lo = dayT(from);
  const hi = dayT(end);
  const list = [...byT.values()].filter((b) => b.t >= lo && b.t <= hi).sort((x, y) => x.t - y.t);
  const failure = error ? { error } : {};
  if (kind !== 'future') {
    // idea_bars a session short (16:30 ET until the Idea Engine's 8 PM refresh) or stopped (a delisted name):
    // when TradeStation couldn't fill the window (cached only, not authorized, refused, failed), what it holds
    // beats an empty panel.
    const idea = getBarsBetween(chartSymbol, addDays(from, -1), end);
    if (idea.length > list.length) return { bars: idea, source: 'idea_bars', note, ...failure };
  }
  if (!note && list.length && frame) note = sourceNote(frame.source, frame.wire, chartSymbol);
  return {
    bars: toDailyBars(list, { intraday: false, scale }),
    source: fetched ? 'fetched' : list.length ? 'cache' : 'missing',
    note,
    ...failure,
  };
}

// ── Status ──

let captureStatus: { capturing: boolean; last_capture: CaptureResult | null } = { capturing: false, last_capture: null };

/** chart-capture.ts reports its state here, so the status needs no import back into it. */
export function setCaptureStatus(s: { capturing: boolean; last_capture: CaptureResult | null }): void {
  captureStatus = s;
}

export function chartCacheStatus(): ChartCacheStatus {
  const rows = ensureChartBarsTable().prepare('SELECT interval, COUNT(*) AS n, COALESCE(SUM(LENGTH(bars)), 0) AS b FROM trade_chart_bars GROUP BY interval')
    .all() as { interval: '1m' | '1d'; n: number; b: number }[];
  const by: ChartCacheStatus['by_interval'] = { '1m': { rows: 0, bytes: 0 }, '1d': { rows: 0, bytes: 0 } };
  for (const r of rows) by[r.interval] = { rows: r.n, bytes: r.b };
  return {
    rows: by['1m'].rows + by['1d'].rows,
    bytes: by['1m'].bytes + by['1d'].bytes,
    by_interval: by,
    capturing: captureStatus.capturing,
    last_capture: captureStatus.last_capture,
  };
}
