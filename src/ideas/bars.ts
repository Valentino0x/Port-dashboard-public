/**
 * Daily OHLCV via TradeStation barcharts, cached in SQLite (idea_bars) so the
 * nightly scan only fetches each symbol's incremental bars. Requests run in a
 * small worker pool with a gap between calls; when TS throttles anyway (429),
 * the pool backs off together with escalating pauses (withTsBackoff).
 *
 * Split heal (2026-11-25). TradeStation serves split-adjusted history, so after
 * a split every bar before it is divided by the ratio, while the bars stored
 * here before the split stay in the old frame (SOXX and ITA read 521.94 / 207.74
 * then 171.29 / 71.43 across their 2026-10-29 3:1 splits). Three checks keep the
 * stored series in TradeStation's current frame:
 *  - every incremental fetch reaches at least OVERLAP stored sessions back; when
 *    the oldest of them no longer matches (beyond STOCK_TOLERANCE), the whole
 *    series is refetched, compared and replaced (replaceBars, one transaction);
 *  - the nightly scan fully refetches and compares a tenth of the stored symbols
 *    (rollingVerifyPlan: a fixed bucket per symbol, the next bucket each scan
 *    night), the whole set on the first scan after this shipped, catching a
 *    step older than the incremental overlap or a corrected print;
 *  - POST /api/ideas/bars/verify runs the same compare on demand (runBarsVerify).
 * A replace keeps the stretch strip's guards: never from a download shorter
 * than MIN_KEEP of the stored bars or one with a price ≤ 0 where the stored bar
 * was positive (HealRefusedError: nothing written; over a split the symbol is
 * left stale so the scanner skips it, over a plain revision the tail still
 * comes in), stored bars past the download's end are kept (mergeDownload), and
 * history never grows back past the stored oldest bar or 1300 sessions,
 * whichever is older. A heal is classified on its NEWEST differing bar, so an
 * older revised print can't hide a split. Each one is written with its log row
 * (idea_bar_heals, one transaction), announced on onBarsRewritten
 * (src/ideas/bar-events.ts), then logged; caches over idea_bars key on the log's
 * MAX(id), so a heal by another process counts too, and src/jack/heal.ts redoes
 * JACK's bar events and drops its screen rows. A nightly verify that fails for
 * want of a usable download falls back to the incremental refresh. A scan waits
 * for a running verify (one barcharts pool at a time). Futures roots ('/NQ')
 * are left to src/jack/futures.ts, which heals its own back-adjusted series.
 */
import { AxiosError } from 'axios';
import { tsGet } from '../brokers/tradestation/client';
import { withTsBackoff } from '../brokers/tradestation/throttle';
import { tsMarketSymbol } from '../config/constants';
import {
  allBars,
  getBarVerifyMarker,
  getBars,
  latestBarDate,
  oldestBarDate,
  replaceBars,
  setBarVerifyMarker,
  storedStockSymbols,
  upsertBars,
} from '../db/ideas';
import { emitBarsRewritten } from './bar-events';
import {
  MIN_KEEP,
  STOCK_TOLERANCE,
  VERIFY_BUCKETS,
  VerifyPlan,
  mergeDownload,
  rollingVerifyPlan,
  seriesDiff,
  seriesReshifted,
  splitLabel,
  splitRatioOf,
} from './series-heal';
import { DailyBar } from './types';

interface TSBarRaw {
  TimeStamp: string;
  Open: string | number;
  High: string | number;
  Low: string | number;
  Close: string | number;
  TotalVolume: string | number;
}
interface TSBarchartResponse {
  Bars: TSBarRaw[];
}

/**
 * ~5 years of dailies. The 10 EMA monthly streak needs years of history to
 * seed the monthly XAverage and count long no-touch regimes (RadarScreen
 * loads 120 monthly bars for the same reason); dailies also cover 52-week
 * stats. Still one request per symbol — only storage grows.
 */
const FULL_BARS_BACK = 1300;
const CONCURRENCY = 3;
const REQUEST_GAP_MS = 150;
/**
 * Stored sessions an incremental fetch reaches back into: it asks for the
 * calendar days since the last stored bar plus this many bars, and calendar
 * days ≥ sessions, so at least this many stored bars come back to compare.
 */
const OVERLAP = 5;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Most recent weekday (YYYY-MM-DD) in US Eastern. Holidays are not modeled —
 * the scanner treats the max fetched bar date as the effective scan date, so a
 * Monday holiday simply resolves to Friday's data.
 */
export function lastTradingDay(now = new Date()): string {
  const ymd = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  let d = new Date(`${ymd}T12:00:00Z`);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d = new Date(d.getTime() - 86_400_000);
  return d.toISOString().slice(0, 10);
}

function daysBetween(fromYmd: string, toYmd: string): number {
  return Math.max(0, Math.round((Date.parse(toYmd) - Date.parse(fromYmd)) / 86_400_000));
}

/** A session's daily bar is final at 4:10 PM ET, matching the post-close snapshot window. */
const SESSION_FINAL_MINUTES = 16 * 60 + 10;

function etClock(now: Date): { ymd: string; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: (parseInt(get('hour'), 10) || 0) * 60 + (parseInt(get('minute'), 10) || 0),
  };
}

/**
 * Latest weekday whose daily bar is final — today after 4:10 PM ET, else the
 * weekday before. Holidays are not modeled (see lastTradingDay).
 */
export function lastCompletedSession(now = new Date()): string {
  const { ymd, minutes } = etClock(now);
  let d = new Date(`${ymd}T12:00:00Z`);
  if (minutes < SESSION_FINAL_MINUTES) d = new Date(d.getTime() - 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d = new Date(d.getTime() - 86_400_000);
  return d.toISOString().slice(0, 10);
}

/**
 * Drop today's still-developing bar. TS barcharts includes the current
 * session's partial bar intraday; caching it would freeze today at midday
 * values (the nightly refresh skips symbols whose latest bar ≥ today) and
 * score setups on half a session. A bar dated today only counts once the
 * session is over.
 */
function dropPartialBar(bars: DailyBar[], now = new Date()): DailyBar[] {
  const { ymd, minutes } = etClock(now);
  if (minutes >= SESSION_FINAL_MINUTES) return bars;
  return bars.filter((b) => b.date < ymd);
}

function toDailyBar(raw: TSBarRaw): DailyBar {
  return {
    date: raw.TimeStamp.slice(0, 10),
    open: Number(raw.Open),
    high: Number(raw.High),
    low: Number(raw.Low),
    close: Number(raw.Close),
    volume: Number(raw.TotalVolume),
  };
}

/** Completed daily bars, oldest first (today's developing bar dropped). */
export async function fetchBars(symbol: string, barsback: number): Promise<DailyBar[]> {
  const data = await tsGet<TSBarchartResponse>(
    `/marketdata/barcharts/${encodeURIComponent(tsMarketSymbol(symbol))}`,
    { params: { interval: '1', unit: 'Daily', barsback } },
  );
  const bars = (data.Bars ?? [])
    .map(toDailyBar)
    .filter((b) => Number.isFinite(b.close) && Number.isFinite(b.open) && b.date.length === 10);
  return dropPartialBar(bars);
}

// ── Split heal ───────────────────────────────────────────────────────────────

/** The raw request behind every refresh: completed daily bars, oldest first. Callers wrap it in withTsBackoff. */
export type DailyBarFetcher = (symbol: string, barsback: number) => Promise<DailyBar[]>;

let testFetcher: DailyBarFetcher | null = null;

/** Tests only: replace the TradeStation fetch (null restores it), so the heal and the verify route run offline. */
export function setDailyBarFetcher(f: DailyBarFetcher | null): void {
  testFetcher = f;
}

const isFutures = (s: string) => s.startsWith('/');

/** Weekdays after `from` through `to`: an upper bound on the sessions between them. */
export function weekdaysAfter(from: string, to: string): number {
  const a = Date.parse(`${from}T12:00:00Z`);
  const b = Date.parse(`${to}T12:00:00Z`);
  if (!(b > a)) return 0;
  const days = Math.round((b - a) / 86_400_000);
  const weeks = Math.floor(days / 7);
  const dow = new Date(a).getUTCDay();
  let n = weeks * 5;
  for (let i = 1; i <= days - weeks * 7; i++) {
    const w = (dow + i) % 7;
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

/** Bars to request for a whole series: back past the oldest stored bar (the table can hold more than FULL_BARS_BACK). */
export function wholeBarsback(oldestStored: string | null, settled: string): number {
  return Math.max(FULL_BARS_BACK, oldestStored ? weekdaysAfter(oldestStored, settled) + OVERLAP : 0);
}

export type HealSource = 'incremental' | 'rolling' | 'first-pass' | 'verify';

/** One symbol whose stored series differed from TradeStation's (a heal, or what one would be on a dry run). */
export interface BarHeal {
  symbol: string;
  source: HealSource;
  /**
   * From the NEWEST differing bar, so a split is never hidden behind an older
   * revised print: 'split' when stored ÷ TradeStation there is near a split
   * ratio, 'revision' for a corrected print, 'gaps' for only missing / extra dates.
   */
  kind: 'split' | 'revision' | 'gaps';
  /** stored ÷ TradeStation at the newest differing bar (3 = a 3:1 split, 0.1 = 1:10) when it looks like a split, else null. */
  ratio: number | null;
  label: string;
  /** The same at the oldest differing bar (a different value = an old revision under a recent split, or two splits). */
  firstRatio: number | null;
  firstLabel: string;
  /** Oldest / newest stored bar that differed. */
  firstDiffDate: string | null;
  lastDiffDate: string | null;
  /** The first stored session computed on bad bars (see BarHealRow.frames_from). */
  framesFrom: string | null;
  /** At the newest differing bar (the one `ratio` reads). */
  storedClose: number | null;
  fetchedClose: number | null;
  /** At the oldest differing bar. */
  firstStoredClose: number | null;
  firstFetchedClose: number | null;
  changed: number;
  missing: number;
  extra: number;
  barsBefore: number;
  barsAfter: number;
  /** False on a dry run: nothing was written. */
  applied: boolean;
}

/**
 * A difference found but not applied (a download too short to trust, or one
 * with non-positive prices where the stored bars were positive): nothing was
 * written. `splitLike` = a differing bar is off by a split ratio, i.e. the
 * stored series is (likely) in two price frames, so the symbol must not be
 * topped up incrementally either: left stale, the scanner skips it rather than
 * fire on mixed frames. A refusal over a plain revision isn't a frame problem.
 */
export class HealRefusedError extends Error {
  constructor(message: string, readonly splitLike: boolean) {
    super(message);
  }
}

interface Ctx {
  fetch: DailyBarFetcher;
  /** The latest weekday (lastTradingDay): a symbol stored through it is current. */
  expected: string;
  /** The latest session whose bar is final (lastCompletedSession): stored bars past a short download are kept through it. */
  settled: string;
  dryRun: boolean;
}

function ctxOf(opts: { fetcher?: DailyBarFetcher; now?: Date }, dryRun: boolean): Ctx {
  const now = opts.now ?? new Date();
  return { fetch: opts.fetcher ?? testFetcher ?? fetchBars, expected: lastTradingDay(now), settled: lastCompletedSession(now), dryRun };
}

const fetchVia = (ctx: Ctx, symbol: string, barsback: number) => withTsBackoff(() => ctx.fetch(symbol, barsback));

function errorText(e: unknown): string {
  const status = (e as AxiosError).response?.status;
  return status ? `HTTP ${status}` : e instanceof Error ? e.message : String(e);
}

const positive = (b: DailyBar) => [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0);
const sameSplit = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(Math.log(a / b)) <= Math.log(1.02);

/**
 * Compare a whole download with everything stored for the symbol and, when
 * they differ (other than in the newest OVERLAP bars, which every incremental
 * refresh rewrites anyway), replace the stored series and log the heal in one
 * transaction. Otherwise the download's new bars and the overlap tail are
 * upserted, as an incremental refresh would. Synchronous from the one read of
 * the stored bars to the write, so a concurrent refresh can't slip a bar in
 * between. Null when nothing differed. Throws HealRefusedError (writing
 * nothing) when the download can't be trusted.
 */
function applyWhole(symbol: string, whole: DailyBar[], ctx: Ctx, source: HealSource): BarHeal | null {
  const stored = allBars(symbol);
  const tailFrom = stored.length > OVERLAP ? stored[stored.length - OVERLAP].date : '';
  const diff = seriesDiff(stored, whole, STOCK_TOLERANCE, tailFrom);
  if (!diff.changed && !diff.missing && !diff.extra) {
    if (!ctx.dryRun) upsertBars(symbol, tailFrom ? whole.filter((b) => b.date >= tailFrom) : whole);
    return null;
  }
  const first = diff.first;
  const last = diff.last;
  const rLast = last ? splitRatioOf(last.storedClose, last.fetchedClose) : null;
  const rFirst = first ? splitRatioOf(first.storedClose, first.fetchedClose) : null;
  const kind: BarHeal['kind'] = !diff.changed ? 'gaps' : rLast === 'revision' ? 'revision' : 'split';
  const ratio = typeof rLast === 'number' ? rLast : null;
  const firstRatio = typeof rFirst === 'number' ? rFirst : null;
  const splitLike = ratio !== null || firstRatio !== null;
  const label = kind === 'gaps' ? 'gaps' : splitLabel(rLast);
  const firstLabel = kind === 'gaps' ? 'gaps' : splitLabel(rFirst);
  const what = kind === 'gaps'
    ? `${diff.missing} missing / ${diff.extra} extra dates from ${diff.firstGap}`
    : `${diff.changed} bar(s) differ from ${first!.date} to ${last!.date}, stored ${last!.storedClose} vs ${last!.fetchedClose} on ${last!.date} (${kind === 'split' ? `${label} split` : 'revision'})` +
      (label !== firstLabel ? `, ${first!.storedClose} vs ${first!.fetchedClose} on ${first!.date} (${firstLabel === 'revision' ? 'revision' : `${firstLabel} split`})` : '');
  if (whole.length < stored.length * MIN_KEEP) {
    throw new HealRefusedError(`${what}, but the refetch returned only ${whole.length} bars vs ${stored.length} stored; kept the stored ones`, splitLike);
  }
  const storedByDate = new Map(stored.map((b) => [b.date, b]));
  const badPrint = whole.find((b) => !positive(b) && storedByDate.has(b.date) && positive(storedByDate.get(b.date)!));
  if (badPrint) {
    throw new HealRefusedError(`${what}, but TradeStation's ${badPrint.date} bar has a price ≤ 0 where the stored one is positive; kept the stored ones`, splitLike);
  }
  // No growth backwards on every heal: from the stored oldest date, or 1300 sessions back if that's older.
  const floor = [stored[0]?.date, whole[Math.max(0, whole.length - FULL_BARS_BACK)]?.date].filter((d): d is string => !!d).sort()[0] ?? '';
  const merged = mergeDownload(whole.filter((b) => b.date >= floor), stored, ctx.settled);
  // A plain missed split: every differing bar off by one split ratio, through the newest; the frames
  // diverged at the stored session after it. Anything else counts from the oldest difference.
  const after = last ? stored.find((b) => b.date > last.date)?.date ?? null : null;
  const oldest = [first?.date, diff.firstGap].filter((d): d is string => !!d).sort()[0] ?? null;
  const framesFrom = kind === 'split' && sameSplit(ratio, firstRatio) && !diff.missing && !diff.extra && after ? after : oldest;
  const heal: BarHeal = {
    symbol, source, kind, ratio, label, firstRatio, firstLabel,
    firstDiffDate: first?.date ?? null,
    lastDiffDate: last?.date ?? null,
    framesFrom,
    storedClose: last?.storedClose ?? null,
    fetchedClose: last?.fetchedClose ?? null,
    firstStoredClose: first?.storedClose ?? null,
    firstFetchedClose: first?.fetchedClose ?? null,
    changed: diff.changed, missing: diff.missing, extra: diff.extra,
    barsBefore: stored.length, barsAfter: merged.length,
    applied: !ctx.dryRun,
  };
  if (ctx.dryRun) return heal;
  replaceBars(symbol, merged, {
    symbol, source, kind, ratio, label, first_ratio: firstRatio,
    first_diff: heal.firstDiffDate, last_diff: heal.lastDiffDate, frames_from: framesFrom,
    stored_close: heal.storedClose, fetched_close: heal.fetchedClose,
    changed: heal.changed, missing: heal.missing, extra: heal.extra,
    bars_before: heal.barsBefore, bars_after: heal.barsAfter,
  });
  // Announce before logging: the caches must drop whatever happens to the log line.
  emitBarsRewritten(symbol);
  console.log(`[ideas] ${symbol}: ${what}; replaced ${stored.length} stored bars with TradeStation's ${merged.length} (${source})`);
  return heal;
}

/**
 * The incremental refresh, with the heal: the fetch reaches OVERLAP stored
 * sessions back, and when the oldest of them moved (a split TradeStation has
 * applied since) or the fetch doesn't reach what's stored, the whole series is
 * refetched and replaced. A refused replace over a plain revision still takes
 * the tail (as before the heal); over a split it writes nothing.
 */
async function refreshIncremental(symbol: string, ctx: Ctx): Promise<{ skipped: boolean; heal: BarHeal | null }> {
  const last = latestBarDate(symbol);
  if (last && last >= ctx.expected) return { skipped: true, heal: null };
  const barsback = last ? Math.min(FULL_BARS_BACK, daysBetween(last, ctx.expected) + OVERLAP) : FULL_BARS_BACK;
  const bars = await fetchVia(ctx, symbol, barsback);
  if (bars.length === 0) throw new Error('no bars returned');
  if (!last || isFutures(symbol)) {
    upsertBars(symbol, bars);
    return { skipped: false, heal: null };
  }
  if (!seriesReshifted(getBars(symbol, barsback + OVERLAP), bars, STOCK_TOLERANCE)) {
    upsertBars(symbol, bars);
    return { skipped: false, heal: null };
  }
  const whole = await fetchVia(ctx, symbol, wholeBarsback(oldestBarDate(symbol), ctx.settled));
  if (whole.length === 0) throw new Error('no bars returned on the whole-series refetch');
  try {
    return { skipped: false, heal: applyWhole(symbol, whole, ctx, 'incremental') };
  } catch (e) {
    if (!(e instanceof HealRefusedError) || e.splitLike) throw e;
    console.warn(`[ideas] ${symbol}: ${e.message}; took the tail only`);
    upsertBars(symbol, bars);
    return { skipped: false, heal: null };
  }
}

/**
 * The full compare: refetch the whole series and replace it when it differs.
 * A symbol with nothing stored is loaded (`loadIfMissing`, the nightly path)
 * or reported as not stored (the verify route).
 */
async function verifyOne(symbol: string, ctx: Ctx, source: HealSource, loadIfMissing: boolean): Promise<{ compared: boolean; heal: BarHeal | null }> {
  const oldest = oldestBarDate(symbol);
  if (!oldest) {
    if (!loadIfMissing || ctx.dryRun) return { compared: false, heal: null };
    const bars = await fetchVia(ctx, symbol, FULL_BARS_BACK);
    if (bars.length === 0) throw new Error('no bars returned');
    upsertBars(symbol, bars);
    return { compared: false, heal: null };
  }
  const whole = await fetchVia(ctx, symbol, wholeBarsback(oldest, ctx.settled));
  if (whole.length === 0) throw new Error('no bars returned');
  return { compared: true, heal: applyWhole(symbol, whole, ctx, source) };
}

/** Run `work` over `items` CONCURRENCY at a time, REQUEST_GAP_MS between a worker's calls. */
async function inPool<T>(items: T[], work: (item: T) => Promise<void>, gapMs = REQUEST_GAP_MS): Promise<void> {
  const queue = [...items];
  async function worker(): Promise<void> {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      await work(item);
      if (gapMs > 0) await sleep(gapMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, Math.max(items.length, 1)) }, () => worker()));
}

// ── Refresh ──────────────────────────────────────────────────────────────────

export interface RefreshOpts {
  /** Symbols to refetch whole and compare tonight (the nightly rolling verify); they need not be in `symbols`. */
  verify?: Iterable<string>;
  verifySource?: 'rolling' | 'first-pass';
  /** Tests: the fetch, the clock and the pacing. */
  fetcher?: DailyBarFetcher;
  now?: Date;
  gapMs?: number;
}

export interface RefreshResult {
  fetched: number;
  skipped: number;
  failed: { symbol: string; error: string }[];
  /** Series rewritten in this refresh (split heals, revisions). */
  healed: BarHeal[];
  /**
   * The rolling verify: symbols fully compared, and the ones whose compare
   * failed (a refreshed symbol whose compare failed for a reason other than a
   * frame mismatch was refreshed incrementally instead, so it isn't in `failed`).
   */
  verified: { checked: number; failed: { symbol: string; error: string }[] };
}

/** Bring the bar cache current for `symbols` (incremental per symbol, healed on a split), plus tonight's verify slice. */
export async function refreshBars(
  symbols: string[],
  onProgress?: (done: number, total: number, symbol: string) => void,
  opts: RefreshOpts = {},
): Promise<RefreshResult> {
  const ctx = ctxOf(opts, false);
  const wanted = new Set(symbols);
  const verify = new Set([...(opts.verify ?? [])].filter((s) => !isFutures(s)));
  const queue = [...new Set([...symbols, ...verify])];
  const failed: RefreshResult['failed'] = [];
  const healed: BarHeal[] = [];
  const verified: RefreshResult['verified'] = { checked: 0, failed: [] };
  let fetched = 0;
  let skipped = 0;
  let done = 0;

  const incremental = async (symbol: string) => {
    const r = await refreshIncremental(symbol, ctx);
    if (r.skipped) skipped++;
    else fetched++;
    if (r.heal) healed.push(r.heal);
  };

  await inPool(queue, async (symbol) => {
    try {
      if (verify.has(symbol)) {
        // Rate limits back off (shared across workers); other errors land in the catches.
        let r: Awaited<ReturnType<typeof verifyOne>> | null = null;
        try {
          r = await verifyOne(symbol, ctx, opts.verifySource ?? 'rolling', true);
        } catch (e) {
          // A compare that failed for want of a usable download (a 429 past the backoff, a short
          // or bad history over a plain revision) still owes tonight's bars: take them the
          // incremental way, whose own tail check keeps the frames apart. A split it couldn't
          // apply (HealRefusedError.splitLike) leaves the symbol stale on purpose.
          const frames = e instanceof HealRefusedError && e.splitLike;
          verified.failed.push({ symbol, error: errorText(e) });
          if (frames || !wanted.has(symbol)) throw e;
          console.warn(`[ideas] ${symbol}: verify failed (${errorText(e)}); refreshed incrementally instead`);
          await incremental(symbol);
        }
        if (r) {
          if (r.compared) verified.checked++;
          if (r.heal) healed.push(r.heal);
          if (wanted.has(symbol)) fetched++;
        }
      } else {
        await incremental(symbol);
      }
    } catch (e) {
      const error = errorText(e);
      if (wanted.has(symbol)) failed.push({ symbol, error });
      else if (verify.has(symbol) && !verified.failed.some((f) => f.symbol === symbol)) verified.failed.push({ symbol, error });
      if (e instanceof HealRefusedError) console.warn(`[ideas] ${symbol}: ${error}`);
    }
    done++;
    onProgress?.(done, queue.length, symbol);
  }, opts.gapMs);
  return { fetched, skipped, failed, healed, verified };
}

// ── The nightly rolling verify ───────────────────────────────────────────────

/**
 * Tonight's verify slice for the nightly scan over `tickers`: the scan's
 * tickers plus every other stored stock/ETF/index symbol (benchmarks and
 * monitor symbols outside the universe too), futures roots left out.
 */
export function nightlyVerifyPlan(tickers: string[], now = new Date()): VerifyPlan {
  const candidates = [...tickers, ...storedStockSymbols()].filter((s) => !isFutures(s));
  return rollingVerifyPlan(getBarVerifyMarker(), lastTradingDay(now), candidates, VERIFY_BUCKETS);
}

/**
 * Store the marker once a pass has compared at least half its slice (a night
 * with TradeStation logged out leaves the marker alone, so the slice, or the
 * first full pass, runs again next time). Returns a one-line summary for the log.
 */
export function finishNightlyVerify(plan: VerifyPlan, result: RefreshResult): string | null {
  if (plan.symbols.length === 0) return null;
  const ok = result.verified.checked >= Math.ceil(plan.symbols.length / 2);
  if (ok) setBarVerifyMarker(plan.next);
  const heals = result.healed.filter((h) => h.source !== 'incremental');
  const scope = plan.full ? 'first full pass' : `bucket ${plan.bucket! + 1}/${VERIFY_BUCKETS}`;
  return `bar verify (${scope}): ${result.verified.checked} of ${plan.symbols.length} compared, ${heals.length} rewritten` +
    (heals.length ? ` (${heals.slice(0, 12).map((h) => `${h.symbol} ${h.label}`).join(', ')}${heals.length > 12 ? ', …' : ''})` : '') +
    (result.verified.failed.length ? `, ${result.verified.failed.length} failed` : '') +
    (ok ? '' : '; too few compared, the slice runs again next scan');
}

// ── On-demand verify (POST /api/ideas/bars/verify) ──────────────────────────

export interface VerifyResult {
  dryRun: boolean;
  /** Symbols fully compared. */
  checked: number;
  /** Symbols whose stored series differed (applied = false on a dry run). */
  changed: BarHeal[];
  /** Series rewritten (0 on a dry run). */
  healed: number;
  failed: { symbol: string; error: string }[];
  /** Asked for but not compared: futures roots (src/jack/futures.ts heals those) or nothing stored. */
  skipped: { symbol: string; reason: string }[];
  startedAt: string;
  finishedAt: string;
}

export interface VerifyStatus {
  running: boolean;
  dryRun: boolean | null;
  startedAt: string | null;
  done: number;
  total: number;
  symbol: string | null;
  /** The last finished run. */
  last: VerifyResult | null;
  error: string | null;
}

let verifyState: VerifyStatus = { running: false, dryRun: null, startedAt: null, done: 0, total: 0, symbol: null, last: null, error: null };
let verifyRun: Promise<unknown> | null = null;

export function barsVerifyStatus(): VerifyStatus {
  return { ...verifyState };
}

/** Resolves once no verify is running (the nightly scan waits on it: two pools on barcharts trip 429s). */
export async function barsVerifyIdle(): Promise<void> {
  while (verifyRun) await verifyRun;
}

export class BarsVerifyBusyError extends Error {}

/**
 * Refetch whole and compare `symbols` (default, when omitted: every stored
 * symbol but the futures roots) inside the backend, paced like the nightly
 * refresh. Never two at once (BarsVerifyBusyError). A dry run writes nothing;
 * otherwise each differing series is replaced like a nightly heal (source
 * 'verify'). An explicit empty list compares nothing (the route refuses it).
 */
export function runBarsVerify(opts: { symbols?: string[]; dryRun?: boolean; fetcher?: DailyBarFetcher; now?: Date; gapMs?: number } = {}): Promise<VerifyResult> {
  if (verifyState.running) return Promise.reject(new BarsVerifyBusyError('a bar verify is already running'));
  const dryRun = opts.dryRun === true;
  const startedAt = new Date().toISOString();
  verifyState = { ...verifyState, running: true, dryRun, startedAt, done: 0, total: 0, symbol: null, error: null };
  const run = (async (): Promise<VerifyResult> => {
    const ctx = ctxOf(opts, dryRun);
    const requested = opts.symbols !== undefined
      ? [...new Set(opts.symbols.map((s) => String(s).trim().toUpperCase()).filter(Boolean))]
      : storedStockSymbols();
    const skipped: VerifyResult['skipped'] = requested.filter(isFutures).map((symbol) => ({ symbol, reason: 'futures root: src/jack/futures.ts heals its own series' }));
    const symbols = requested.filter((s) => !isFutures(s));
    verifyState = { ...verifyState, total: symbols.length };
    const changed: BarHeal[] = [];
    const failed: VerifyResult['failed'] = [];
    let checked = 0;
    await inPool(symbols, async (symbol) => {
      try {
        const r = await verifyOne(symbol, ctx, 'verify', false);
        if (r.compared) checked++;
        else skipped.push({ symbol, reason: 'no stored bars' });
        if (r.heal) changed.push(r.heal);
      } catch (e) {
        failed.push({ symbol, error: errorText(e) });
      }
      verifyState = { ...verifyState, done: verifyState.done + 1, symbol };
    }, opts.gapMs);
    changed.sort((a, b) => a.symbol.localeCompare(b.symbol));
    const result: VerifyResult = {
      dryRun, checked, changed, healed: changed.filter((c) => c.applied).length, failed, skipped,
      startedAt, finishedAt: new Date().toISOString(),
    };
    console.log(`[ideas] bar verify${dryRun ? ' (dry run)' : ''}: ${checked} compared, ${changed.length} differ${dryRun ? '' : ` (${result.healed} rewritten)`}, ${failed.length} failed`);
    verifyState = { ...verifyState, running: false, symbol: null, last: result };
    return result;
  })().catch((e) => {
    verifyState = { ...verifyState, running: false, symbol: null, error: errorText(e) };
    throw e;
  });
  // Tracked without its outcome, so an unawaited failure is never an unhandled rejection.
  const settled = run.then(() => undefined, () => undefined);
  verifyRun = settled;
  void settled.then(() => { if (verifyRun === settled) verifyRun = null; });
  return run;
}
