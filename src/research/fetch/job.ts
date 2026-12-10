/**
 * The research fetch job (runs in the backend; started only by
 * POST /api/research/bars/fetch, never by a cron). Resumable: every symbol's
 * state is in rb_symbols, written as each page lands.
 *
 * Order: daily full history for every symbol first (SPY, the gap calendar,
 * first of all; one request each, barsback 57,600, replaced whole under
 * series-heal's guards, its gap summary saved), then 15-minute bars for T1,
 * then T2.
 *  - Daily is skipped for a symbol fetched since the last settle (16:30 ET for
 *    stocks and indexes, 17:15 for futures): nothing newer can exist yet, so a
 *    restarted job picks up where it stopped.
 *  - 15-minute, per symbol:
 *     1. a top-up from now back to the newest stored bar (skipped when fetched
 *        since the last settle). Its pages are buffered and merged only once
 *        they reach the stored bars, so a stop part way leaves no hole; one
 *        that needs more than MAX_TOPUP_PAGES pages drops the symbol's
 *        15-minute rows and refetches them ('stale').
 *     2. until the symbol is done, pages backwards from the oldest stored bar
 *        until TradeStation runs out (an empty or refused page, or one with
 *        nothing older) or the tier's floor is reached (T1: none, as deep as
 *        TradeStation goes, unless t1From; T2: t2Years back, nothing older
 *        kept). Each page is stored as it lands (the stored span stays
 *        contiguous from its oldest bar).
 *    Every page after the first asks lastdate = the stored edge + 30 minutes,
 *    so it overlaps the stored bars by at least one bar whether TradeStation
 *    reads lastdate inclusively or not, and the overlap is compared first with
 *    series-heal's seriesReshifted (STOCK_TOLERANCE; FUTURES_TOLERANCE for the
 *    back-adjusted @ series): a split, or a futures roll, moves it, and then
 *    the symbol's 15-minute rows are dropped and fetched again from scratch
 *    (resetM15, rb_heal_log) — at most once per symbol per run. A page that
 *    ends before the stored bars (TradeStation not honouring the overlap)
 *    fails the symbol rather than leave a hole.
 *    Stocks, ETFs and indexes ask for the regular session with the template
 *    the probe found; futures roots not on the 18:00-17:00 Globex day (CBOT
 *    grains) are daily only.
 * After a symbol's 15-minute bars its coverage is checked (yielding between
 * months) and the summary saved on the symbol.
 *
 * Concurrency 2, attempts ≥ 300 ms apart (wider after a 429), 429s retried by
 * the runner, paused in the windows of windows.ts (runner.ts). Ten failures in
 * a row stop the job. An error an item doesn't handle itself (the database
 * refusing a write) stops the job too; both workers finish before the job
 * reports, so a new job can't start while one is still running.
 */
import { tsMarketSymbol } from '../../config/constants';
import { FUTURES_TOLERANCE, STOCK_TOLERANCE, seriesReshifted } from '../../ideas/series-heal';
import type { DailyBar } from '../../ideas/types';
import { lastSettledSession } from '../../jack/futures';
import { settledSession } from '../../stretch/math';
import { etWallToUtcMs } from '../../util/et-wall';
import { CALENDAR_SYMBOL, saveDailyGaps, symbolCoverage } from '../store/coverage';
import type { RBar } from '../store/pack';
import {
  ReplaceRefusedError, SymbolKind, Tier, clearTiersExcept, getSymbol, mergeM15Async, patchSymbol, readM15, recordOutcome,
  replaceDaily, resetM15, upsertSymbols,
} from '../store/store';
import { PlannedSymbol, m15Excluded } from './tiers';
import { Runner, StopRequested } from './runner';
import { classify, parseDaily, parseIntraday, tsIso } from './tradestation';

export type FetchTier = 'daily' | 't1' | 't2' | 'all';
export const FETCH_TIERS: FetchTier[] = ['daily', 't1', 't2', 'all'];

export const DAILY_BARS_BACK = 57_600;
/**
 * TradeStation caps an intraday request at 500,000 minutes (barsback × interval): HTTP 400
 * "Request exceeds history limit" above it (seen by the 2026-11-25 probe). 15-minute pages
 * are therefore at most 33,333 bars; deeper history comes from paging back with lastdate.
 */
export const TS_INTRADAY_MAX_MINUTES = 500_000;
export const M15_BARS_BACK = Math.floor(TS_INTRADAY_MAX_MINUTES / 15);
/**
 * TradeStation answers HTTP 500 when a 15-minute page asks for more bars than a symbol has (the
 * 2026-11-25 probe: CRWV, a 2025 IPO, at 33,333 bars). A 5xx is retried with half the barsback,
 * down to this floor, before the item fails.
 */
export const M15_MIN_SHRINK_BARS = 400;
/**
 * Waits before asking again at the floor while TradeStation still answers 5xx there. The night
 * of 2026-11-25 it failed even 400-bar pages for names with decades of history (CMI, CLF, CNC
 * …, mid-history, not at its start); failing the symbol at once burned through the queue and
 * risked the ten-failures-in-a-row stop. Only after the last wait does the item fail. The
 * first waits are short: that night a 400-bar page still answered ~85% of the time, so one
 * failure was usually a blip, and a minute's wait each time took a third of the workers' time.
 */
export const M15_SERVER_WAITS_MS = [5_000, 20_000, 60_000, 3 * 60_000, 10 * 60_000];

/**
 * One 15-minute request, halving barsback on a 5xx until it answers or reaches
 * M15_MIN_SHRINK_BARS; at the floor a 5xx waits `retry.waits` in turn and asks again;
 * any other failure (and the last 5xx) is thrown as is.
 *
 * `hint` carries the page size that last worked across requests of one job: the
 * 2026-11-25 download saw TradeStation answer most 33,333-bar pages with 500/504 and
 * 16,666 (sometimes 8,333) succeed early in the evening, then after 21:45 ET only ~8% of
 * 8,333-bar pages and ~85% of 520-bar ones. A request starts at min(asked, hint.size); a
 * size that had to shrink and came back full becomes the new hint, down to the floor (a
 * floor of a quarter of the cap made every page that night cost ~4 failed tries of ~6 s).
 * A young listing's short-history 500 looks the same, and the server recovers, so the hint
 * also grows back: after HINT_GROW_AFTER clean pages at its size it tries double.
 */
export async function requestShrinking<T>(
  request: (params: Record<string, string>) => Promise<T>,
  params: Record<string, string>,
  hint?: { size: number; streak?: number },
  retry?: { waits: number[]; wait: (ms: number) => Promise<void> },
): Promise<T> {
  let barsback = Number(params.barsback);
  if (hint && hint.size < barsback) barsback = Math.max(M15_MIN_SHRINK_BARS, hint.size);
  const first = barsback;
  let waited = 0;
  for (;;) {
    try {
      const out = await request({ ...params, barsback: String(barsback) });
      if (hint) {
        if (barsback < first && Array.isArray(out) && out.length >= barsback) {
          hint.size = Math.max(M15_MIN_SHRINK_BARS, barsback);
          hint.streak = 0;
        } else if (barsback === first && barsback >= hint.size) {
          hint.streak = (hint.streak ?? 0) + 1;
          if (hint.streak >= HINT_GROW_AFTER && hint.size < M15_BARS_BACK) {
            hint.size = Math.min(M15_BARS_BACK, hint.size * 2 + 1);
            hint.streak = 0;
          }
        }
      }
      return out;
    } catch (e) {
      const f = classify(e);
      const serverError = f.kind === 'failed' && f.status !== null && f.status >= 500;
      if (!serverError) throw e;
      if (barsback > M15_MIN_SHRINK_BARS) {
        barsback = Math.max(M15_MIN_SHRINK_BARS, Math.floor(barsback / 2));
        continue;
      }
      if (!retry || waited >= retry.waits.length) throw e;
      await retry.wait(retry.waits[waited++]);
    }
  }
}

/** Clean pages at the hinted size before the hint tries double again (see requestShrinking). */
export const HINT_GROW_AFTER = 4;
/** The page size that last worked in the running fetch job (see requestShrinking). Reset when a job starts. */
let m15PageHint: { size: number; streak?: number } = { size: M15_BARS_BACK };
export const T2_YEARS = 3;
/**
 * 15-minute pages backwards per symbol per run: a guard against a loop, not a budget. It was
 * 40 while pages were 8,333–33,333 bars; on 2026-11-25/26 TradeStation answered only 400–3,000,
 * and 40 pages left 349 of 604 T1 histories (some to 1991, ~230k bars) part-done. 1,000 pages
 * of 400 bars still reach 1991.
 */
export const MAX_PAGES = 1_000;
/** Top-up pages buffered before a store is judged too stale to top up. */
export const MAX_TOPUP_PAGES = 4;
/** How far past the stored edge a page's lastdate reaches: two 15-minute bars. */
export const OVERLAP_MS = 30 * 60_000;
export const CONCURRENCY = 2;
export const MAX_FAILURES_IN_A_ROW = 10;

export interface FetchOptions {
  tier: FetchTier;
  /** Only these symbols (any symbol for daily; for 15-minute, at the requested tier's depth, or each one's own with 'all'). */
  symbols?: string[];
  /** Refetch daily, and top up 15-minute, even when fetched since the last settle. */
  force?: boolean;
  /** T1's floor (ISO date); null = as deep as TradeStation goes. */
  t1From?: string | null;
  /** T2's depth in years. */
  t2Years?: number;
  concurrency?: number;
  /** 15-minute pages backwards per symbol per run (a guard; a later run continues). */
  maxPages?: number;
}

export interface JobProgress {
  phase: 'daily' | 't1' | 't2' | null;
  /** Work items in the current phase / done of them. */
  total: number;
  done: number;
  skipped: number;
  ok: number;
  failed: number;
  refused: number;
  empty: number;
  bars: number;
  /** 15-minute series dropped and refetched this run (a split, a roll, a stale store). */
  heals: number;
  /** Waits for TradeStation to answer a floor-sized 15-minute page it had failed (M15_SERVER_WAITS_MS). */
  serverWaits: number;
  current: string[];
  lastErrors: { symbol: string; interval: string; error: string; at: string }[];
  phases: { phase: string; total: number; ok: number; skipped: number; failed: number; refused: number; empty: number }[];
}

export interface JobContext {
  runner: Runner;
  plan: PlannedSymbol[];
  /**
   * The sessiontemplate value that makes TradeStation send stocks' regular
   * session (from the probe): null = send none (the default already is),
   * undefined = unknown (15-minute stock fetches are refused).
   */
  stockTemplate: string | null | undefined;
  progress: JobProgress;
}

type ItemResult = 'ok' | 'skipped' | 'failed' | 'refused' | 'empty';

const BARS_PER_SESSION: Record<'stock' | 'future', number> = { stock: 26, future: 92 };
const SESSIONS_PER_DAY = 252 / 365;

const isStockLike = (k: SymbolKind) => k !== 'future';

/** When the newest bar a kind can have became final: 16:30 ET for stocks / indexes, 17:15 for futures. */
export function lastSettleMs(kind: SymbolKind, nowMs: number): number {
  const now = new Date(nowMs);
  return kind === 'future' ? etWallToUtcMs(lastSettledSession(now), '17:15') : etWallToUtcMs(settledSession(now), '16:30');
}

/** The last session whose daily bar is final for a kind. */
export function settledFor(kind: SymbolKind, nowMs: number): string {
  const now = new Date(nowMs);
  return kind === 'future' ? lastSettledSession(now) : settledSession(now);
}

/** Fetched after the last settle: a fetch now can't bring a newer final bar. */
export const isCurrent = (fetchedAt: string | null, kind: SymbolKind, nowMs: number): boolean =>
  !!fetchedAt && Date.parse(fetchedAt) >= lastSettleMs(kind, nowMs);

/** Bars to ask for to reach from `newerMs` back to `olderMs` (with headroom), at most the cap. */
export function barsBetween(kind: SymbolKind, olderMs: number, newerMs: number, cap = M15_BARS_BACK): number {
  const days = Math.max(0, (newerMs - olderMs) / 86_400_000);
  const per = BARS_PER_SESSION[isStockLike(kind) ? 'stock' : 'future'];
  return Math.min(cap, Math.ceil((days * SESSIONS_PER_DAY + 1) * per * 1.2) + per);
}

/** Floor of a tier's 15-minute depth (epoch ms), or null for as deep as TradeStation goes. */
export function floorFor(tier: Tier, nowMs: number, opts: Pick<FetchOptions, 't1From' | 't2Years'>): number | null {
  if (tier === 't1') return opts.t1From ? Date.parse(`${opts.t1From}T00:00:00Z`) : null;
  const years = opts.t2Years ?? T2_YEARS;
  const d = new Date(nowMs);
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** A symbol not in the plan, by its look: '/NQ' a future, '$SPX.X' an index, else a stock. */
export function adHocSymbol(symbol: string, tier: Tier | null): PlannedSymbol {
  const s = symbol.trim().toUpperCase();
  if (s.startsWith('/')) {
    const note = m15Excluded(s, 'future');
    return { symbol: s, wire: tsMarketSymbol(s), kind: 'future', tier: note ? null : tier, reasons: ['requested'], note };
  }
  if (s.startsWith('$')) return { symbol: s, wire: s, kind: 'index', tier, reasons: ['requested'] };
  return { symbol: s, wire: s, kind: 'stock', tier, reasons: ['requested'] };
}

/** Run bookkeeping that must not take a worker down with it (a log write failing). */
function safely(what: string, fn: () => void): void {
  try { fn(); } catch (e) { console.warn(`[research] ${what} failed:`, (e as Error).message); }
}

function noteError(ctx: JobContext, symbol: string, interval: string, error: string): void {
  ctx.progress.lastErrors.unshift({ symbol, interval, error, at: new Date(ctx.runner.deps.now()).toISOString() });
  ctx.progress.lastErrors.length = Math.min(ctx.progress.lastErrors.length, 20);
}

// ── The 15-minute overlap ──

const asDaily = (b: RBar): DailyBar => ({ date: String(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });

export type OverlapResult =
  | { kind: 'same' }
  | { kind: 'moved'; at: number; stored: number; fetched: number }
  | { kind: 'no-overlap' };

/**
 * A fetched page against the stored bars it overlaps: 'same' when the first
 * bar both have agrees (seriesReshifted, the futures tolerance for the
 * back-adjusted continuous series, the stock one otherwise), 'moved' when it
 * doesn't (a split, a roll), 'no-overlap' when they share no bar start.
 */
export function compareOverlap(stored: RBar[], fetched: RBar[], kind: SymbolKind): OverlapResult {
  const byT = new Map(stored.map((b) => [b.t, b]));
  const first = fetched.find((b) => byT.has(b.t));
  if (!first) return { kind: 'no-overlap' };
  const tol = kind === 'future' ? FUTURES_TOLERANCE : STOCK_TOLERANCE;
  if (!seriesReshifted(stored.map(asDaily), fetched.map(asDaily), tol)) return { kind: 'same' };
  return { kind: 'moved', at: first.t, stored: byT.get(first.t)!.c, fetched: first.c };
}

const movedText = (o: Extract<OverlapResult, { kind: 'moved' }>) =>
  `the bar at ${new Date(o.at).toISOString()} was stored at ${o.stored}, TradeStation now has ${o.fetched}`;

// ── Daily ──

async function dailyItem(ctx: JobContext, s: PlannedSymbol, force: boolean): Promise<ItemResult> {
  const row = getSymbol(s.symbol);
  if (!row) return 'skipped';
  const now = ctx.runner.deps.now();
  if (!force && isCurrent(row.daily_fetched_at, row.kind, now)) return 'skipped';
  let raw;
  try {
    raw = await ctx.runner.request(row.wire, '1d', { interval: '1', unit: 'Daily', barsback: String(DAILY_BARS_BACK) });
  } catch (e) {
    if (e instanceof StopRequested) throw e;
    const f = classify(e);
    recordOutcome(s.symbol, '1d', { ok: false, status: f.kind, error: f.message });
    // Refused = TradeStation has nothing for it: don't ask again until the next settle. A failure is retried.
    if (f.kind === 'refused') patchSymbol(s.symbol, { daily_fetched_at: new Date(now).toISOString() });
    noteError(ctx, s.symbol, '1d', f.message);
    return f.kind;
  }
  const settled = settledFor(row.kind, now);
  const bars = parseDaily(raw).filter((b) => b.date <= settled);
  const at = new Date(now).toISOString();
  if (!bars.length) {
    recordOutcome(s.symbol, '1d', { ok: false, status: 'empty', error: 'TradeStation returned no settled bars' });
    patchSymbol(s.symbol, { daily_fetched_at: at });
    return 'empty';
  }
  try {
    replaceDaily(s.symbol, row.wire, bars, settled, at);
  } catch (e) {
    if (!(e instanceof ReplaceRefusedError)) throw e;
    recordOutcome(s.symbol, '1d', { ok: false, status: 'failed', error: e.message });
    patchSymbol(s.symbol, { daily_fetched_at: at });
    noteError(ctx, s.symbol, '1d', e.message);
    return 'failed';
  }
  safely(`the daily gap summary of ${s.symbol}`, () => saveDailyGaps(s.symbol));
  ctx.progress.bars += bars.length;
  recordOutcome(s.symbol, '1d', { ok: true });
  return 'ok';
}

// ── 15-minute ──

async function m15Item(ctx: JobContext, s: PlannedSymbol, tier: Tier, opts: FetchOptions): Promise<ItemResult> {
  let row = getSymbol(s.symbol);
  if (!row) return 'skipped';
  const kind = row.kind;
  const deps = ctx.runner.deps;
  const excluded = m15Excluded(row.symbol, kind);
  if (excluded) {
    patchSymbol(s.symbol, { note: excluded });
    recordOutcome(s.symbol, '15m', { ok: false, status: 'daily-only', error: excluded });
    return 'skipped';
  }
  const failWith = (status: 'failed' | 'refused' | 'empty', error: string): ItemResult => {
    recordOutcome(s.symbol, '15m', { ok: false, status, error });
    noteError(ctx, s.symbol, '15m', error);
    return status;
  };
  if (isStockLike(kind) && ctx.stockTemplate === undefined) return failWith('failed', 'no regular-session template known (run the probe first)');
  const base: Record<string, string> = { interval: '15', unit: 'Minute' };
  if (isStockLike(kind) && ctx.stockTemplate) base.sessiontemplate = ctx.stockTemplate;
  const floor = floorFor(tier, deps.now(), opts);
  // A deeper floor than the one a finished symbol was fetched to (a T2 name promoted to T1, an earlier t1From): page on.
  const deeper = row.m15_done === 1 && row.m15_floor !== null && (floor === null || floor < row.m15_floor);
  patchSymbol(s.symbol, { m15_floor: floor, ...(deeper ? { m15_done: 0 } : {}) });
  row = getSymbol(s.symbol)!;

  let stored = 0;
  let healed = false;
  const fail = (e: unknown): ItemResult => {
    if (e instanceof StopRequested) throw e;
    const f = classify(e);
    return failWith(f.kind, f.message);
  };
  const store = async (bars: RBar[]) => {
    const kept = floor === null ? bars : bars.filter((b) => b.t >= floor);
    if (!kept.length) return;
    const m = await mergeM15Async(s.symbol, kind, kept, new Date(deps.now()).toISOString());
    stored += m.added + m.replaced;
    ctx.progress.bars += m.added;
  };
  const reset = (reason: 'reshift' | 'stale', detail: string) => {
    resetM15(s.symbol, reason, detail);
    ctx.progress.heals++;
    healed = true;
  };
  const serverRetry = {
    waits: M15_SERVER_WAITS_MS,
    wait: async (ms: number) => {
      ctx.progress.serverWaits++;
      console.warn(`[research] ${s.symbol}: TradeStation failed a ${M15_MIN_SHRINK_BARS}-bar 15-minute page; asking again in ${Math.round(ms / 1000)} s`);
      await ctx.runner.wait(ms);
    },
  };

  // 1. Top-up: from now back to the newest stored bar, buffered until it gets there.
  if (row.m15_last !== null && (opts.force || !isCurrent(row.m15_fetched_at, kind, deps.now()))) {
    const newest = row.m15_last;
    const buffer = new Map<number, RBar>();
    let lastdate = deps.now();
    let reached = false;
    let pages = 0;
    while (pages < MAX_TOPUP_PAGES) {
      pages++;
      let raw;
      try {
        const wire = row.wire;
        raw = await requestShrinking((p) => ctx.runner.request(wire, '15m', p), { ...base, barsback: String(barsBetween(kind, newest, lastdate)), lastdate: tsIso(lastdate) }, m15PageHint, serverRetry);
      } catch (e) {
        return fail(e);
      }
      const bars = parseIntraday(raw, 15, deps.now());
      if (!bars.length) break;
      for (const b of bars) buffer.set(b.t, b);
      if (bars[0].t <= newest) { reached = true; break; }
      const next = bars[0].t + OVERLAP_MS;
      if (next >= lastdate) break;
      lastdate = next;
    }
    const list = [...buffer.values()].sort((a, b) => a.t - b.t);
    if (list.length && !reached) {
      if (pages < MAX_TOPUP_PAGES) return failWith('failed', 'the top-up stopped short of the stored bars; nothing merged, the next run asks again');
      reset('stale', `more than ${MAX_TOPUP_PAGES} pages from now back to the newest stored bar (${new Date(newest).toISOString()})`);
    } else if (list.length) {
      const o = compareOverlap(readM15(s.symbol, list[0].t, newest), list, kind);
      if (o.kind === 'same') await store(list);
      else reset('reshift', o.kind === 'moved' ? movedText(o) : 'the top-up shares no bar start with the stored bars');
    }
    if (!healed) patchSymbol(s.symbol, { m15_fetched_at: new Date(deps.now()).toISOString() });
    row = getSymbol(s.symbol)!;
  }

  // 2. Backfill: page backwards from the oldest stored bar until done.
  let done = row.m15_done === 1;
  let cursor = row.m15_first;
  const maxPages = opts.maxPages ?? MAX_PAGES;
  for (let page = 0; !done && page < maxPages; page++) {
    if (floor !== null && cursor !== null && cursor <= floor) { done = true; break; }
    const to = cursor === null ? deps.now() : cursor + OVERLAP_MS;
    const barsback = floor === null ? M15_BARS_BACK : barsBetween(kind, floor, to);
    let raw;
    try {
      const wire = row.wire;
      raw = await requestShrinking((p) => ctx.runner.request(wire, '15m', p), { ...base, barsback: String(barsback), lastdate: tsIso(to) }, m15PageHint, serverRetry);
    } catch (e) {
      // An older page refused once something is stored: TradeStation has nothing older.
      if (!(e instanceof StopRequested) && cursor !== null && classify(e).kind === 'refused') { done = true; break; }
      return fail(e);
    }
    const bars = parseIntraday(raw, 15, deps.now());
    if (!bars.length) {
      if (cursor === null) {
        patchSymbol(s.symbol, { m15_done: 1, m15_fetched_at: new Date(deps.now()).toISOString() });
        return failWith('empty', 'TradeStation returned no bars');
      }
      done = true;
      break;
    }
    if (cursor !== null) {
      const o = compareOverlap(readM15(s.symbol, cursor, to), bars, kind);
      if (o.kind === 'no-overlap' && bars[bars.length - 1].t < cursor) {
        return failWith('failed', `an older page ended at ${new Date(bars[bars.length - 1].t).toISOString()}, before the stored ${new Date(cursor).toISOString()}: TradeStation did not honour the overlap; nothing stored, to leave no hole`);
      }
      if (o.kind !== 'same') {
        if (healed) return failWith('failed', 'the 15-minute prices moved again while they were being refetched; try again later');
        reset('reshift', o.kind === 'moved' ? movedText(o) : 'an older page shares no bar start with the stored bars');
        cursor = null;
        page = -1; // a fresh page budget for the refetch
        continue;
      }
    }
    await store(bars);
    const oldest = bars[0].t;
    if (cursor !== null && oldest >= cursor) { done = true; break; }
    cursor = oldest;
    if (floor !== null && oldest <= floor) done = true;
    patchSymbol(s.symbol, { m15_fetched_at: new Date(deps.now()).toISOString() });
  }
  patchSymbol(s.symbol, { m15_done: done ? 1 : 0, m15_fetched_at: new Date(deps.now()).toISOString() });
  // Coverage reads every stored month (yielding between them): only when this run stored something, or it was never checked.
  if (stored > 0 || getSymbol(s.symbol)?.coverage == null) {
    try {
      await symbolCoverage(s.symbol);
    } catch (e) {
      console.warn(`[research] coverage of ${s.symbol} failed:`, (e as Error).message);
    }
  }
  recordOutcome(s.symbol, '15m', { ok: true });
  return stored || done || healed ? 'ok' : 'skipped';
}

// ── The job ──

export interface JobResult { state: 'done' | 'stopped' | 'failed'; error: string | null }

/**
 * Upsert the planned symbols (one transaction, so rb_symbols holds every
 * symbol's tier), then run the phases. `symbols` limits the run; a symbol
 * not in the plan is added by its look (adHocSymbol).
 */
export async function runFetchJob(ctx: JobContext, opts: FetchOptions): Promise<JobResult> {
  m15PageHint = { size: M15_BARS_BACK };
  const byName = new Map(ctx.plan.map((p) => [p.symbol, p]));
  upsertSymbols(ctx.plan);
  if (ctx.plan.length) clearTiersExcept(new Set(byName.keys()));
  let chosen = ctx.plan;
  if (opts.symbols?.length) {
    const want = [...new Set(opts.symbols.map((x) => x.trim().toUpperCase()).filter(Boolean))];
    const added: PlannedSymbol[] = [];
    chosen = want.map((sym) => {
      const p = byName.get(sym);
      if (p) return p;
      const prior = getSymbol(sym);
      const tier = opts.tier === 't1' || opts.tier === 't2' ? opts.tier : (prior?.tier ?? null);
      const ad = prior
        ? { symbol: sym, wire: prior.wire, kind: prior.kind, tier: m15Excluded(sym, prior.kind) ? null : tier, reasons: (prior.reasons ?? 'requested').split(','), note: prior.note }
        : adHocSymbol(sym, tier);
      added.push(ad);
      return ad;
    });
    upsertSymbols(added);
  }
  const explicit = !!opts.symbols?.length;
  const m15Of = (t: Tier): { s: PlannedSymbol; tier: Tier }[] =>
    chosen.filter((p) => (explicit && opts.tier === t) || p.tier === t).map((s) => ({ s, tier: t }));
  const dailyList = (opts.tier === 'daily' || opts.tier === 'all' ? chosen : chosen.filter((p) => (explicit ? true : p.tier === opts.tier)))
    // The gap calendar first, so every other symbol's gap summary has it.
    .slice().sort((a, b) => (a.symbol === CALENDAR_SYMBOL ? -1 : b.symbol === CALENDAR_SYMBOL ? 1 : 0));
  const phases: { phase: 'daily' | 't1' | 't2'; items: { s: PlannedSymbol; tier: Tier | null }[] }[] = [
    { phase: 'daily', items: dailyList.map((s) => ({ s, tier: null })) },
  ];
  if (opts.tier === 't1' || opts.tier === 'all') phases.push({ phase: 't1', items: m15Of('t1') });
  if (opts.tier === 't2' || opts.tier === 'all') phases.push({ phase: 't2', items: m15Of('t2') });

  let failuresInARow = 0;
  let abort: string | null = null;
  const stopJob = (why: string) => {
    abort ??= why;
    ctx.runner.stop();
  };
  const concurrency = Math.max(1, opts.concurrency ?? CONCURRENCY);
  for (const ph of phases) {
    const pr = ctx.progress;
    pr.phase = ph.phase;
    pr.total = ph.items.length;
    pr.done = 0;
    const tally = { phase: ph.phase, total: ph.items.length, ok: 0, skipped: 0, failed: 0, refused: 0, empty: 0 };
    pr.phases.push(tally);
    const queue = [...ph.items];
    let stopped = false;
    const interval = ph.phase === 'daily' ? '1d' : '15m';
    const worker = async () => {
      try {
        for (let it = queue.shift(); it && !stopped && !abort; it = queue.shift()) {
          const sym = it.s.symbol;
          pr.current.push(sym);
          try {
            const r = ph.phase === 'daily' ? await dailyItem(ctx, it.s, !!opts.force) : await m15Item(ctx, it.s, it.tier as Tier, opts);
            tally[r]++;
            pr[r]++;
            failuresInARow = r === 'failed' ? failuresInARow + 1 : r === 'skipped' ? failuresInARow : 0;
            if (failuresInARow >= MAX_FAILURES_IN_A_ROW) {
              stopJob(`${failuresInARow} symbols in a row failed (last: ${pr.lastErrors[0]?.symbol ?? '?'}: ${pr.lastErrors[0]?.error ?? '?'})`);
            }
          } catch (e) {
            if (e instanceof StopRequested) { stopped = true; return; }
            // An item handles TradeStation's answers itself; what escapes is the store failing (a locked or full disk): stop.
            const msg = (e as Error)?.message ?? String(e);
            tally.failed++;
            pr.failed++;
            safely('noting an error', () => noteError(ctx, sym, interval, msg));
            safely(`recording ${sym}'s failure`, () => recordOutcome(sym, interval, { ok: false, status: 'failed', error: msg }));
            stopJob(`${sym}: ${msg}`);
          } finally {
            pr.current = pr.current.filter((x) => x !== sym);
            pr.done++;
          }
        }
      } catch (e) {
        stopJob(`a worker failed: ${(e as Error)?.message ?? String(e)}`);
      }
    };
    // The gap calendar (SPY) alone first, so every other daily write finds it for its gap summary.
    if (ph.phase === 'daily' && queue[0]?.s.symbol === CALENDAR_SYMBOL) {
      const head = queue.shift()!;
      const rest = queue.splice(0);
      queue.push(head);
      await worker();
      queue.push(...rest);
    }
    // allSettled: the job reports only once every worker has stopped, whatever happened to the others.
    await Promise.allSettled(Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => worker()));
    if (abort) return { state: 'failed', error: abort };
    if (stopped || ctx.runner.stopRequested) return { state: 'stopped', error: null };
  }
  ctx.progress.phase = null;
  return { state: 'done', error: null };
}
