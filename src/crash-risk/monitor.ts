/**
 * Crash Risk Index (top of the Macro tab, every sub-tab). Scoring and record
 * in math.ts. The headline fields (settled / live `score`, `history`,
 * `record`, `recordExCorr`, `recordLongest`, `exCorr`, `vixMom`) are the
 * fixed-threshold scoring, each record from its latest series' first bar; the
 * percentile scoring is the second reading, under `alternatives.percentile`,
 * with its records on its own (warmed-up) sessions, and each reading's `pct`
 * holds the percentiles behind it.
 *
 * Bars: VVIX and COR1M are downloaded whole into stretch_bars with
 * refreshStretchBars (2 TradeStation requests), under the stretch monitor's
 * rules: whenever the settled session (4:30 PM ET, settledSession) moves on,
 * once after each start, and every RETRY_MS while one is still behind. SPY and
 * $VIX.X are only read here, from the rows the stretch monitor keeps, so no
 * bar is fetched twice. From 9:30 AM to 4:30 PM ET on a session that hasn't
 * settled, a live reading scores today's quotes (cached QUOTE_TTL_MS; the
 * official Close from 4:00 PM), the percentiles ranked as if appended to
 * settled history and SMA100 / realized vol / "5 back" on it; it is provisional,
 * and the record counts settled closes only. The live reading waits until all
 * four series reach the last settled session (lateSeries), and a missing bar
 * is named in `problems`. No alerts. Context, never an order.
 */
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { getDb } from '../db/schema';
import { lastStretchBar, refreshStretchBars, stretchBars } from '../stretch/bars';
import { SETTLE_MIN, settledSession } from '../stretch/math';
import { etClock, etDateOf, etToday, isTradingDay } from '../util/market-hours';
import {
  BandRecord, bandRecord, buildModel, Day, FIXED_ANCHORS, liveDay, LivePrices, Model, Score, scoreDays, scoreExCorr, scoreFixed,
  scoreFixedExCorr, scoreFixedVixMom, scoreOf, triggerRecord, TriggerRecord, Triggers, triggersOf,
} from './math';

export const SPY = 'SPY';
export const VIX = '$VIX.X';
export const VVIX = '$VVIX.X';
export const COR1M = '$COR1M.X';
/** Downloaded here; SPY and $VIX.X belong to the stretch monitor. */
export const OWN_SYMBOLS = [VVIX, COR1M];
const ALL_SYMBOLS = [SPY, VIX, VVIX, COR1M];

const OPEN_MIN = 9 * 60 + 30;
const CLOSE_MIN = 16 * 60;
const POLL_MS = 5 * 60_000;
const RETRY_MS = 10 * 60_000;
const QUOTE_TTL_MS = 30_000;
/** The sparkline: the last year of settled scores. */
const HISTORY_SESSIONS = 252;

// ── Snapshot types ──

export interface CrashValues {
  spy: number;
  sma100: number;
  belowMa: number;
  rv20: number;
  vix: number;
  vixRoc5: number;
  vvix: number;
  cor1m: number;
  cor1mChg5: number;
}

export interface QuoteTimes {
  spy: string | null;
  vix: string | null;
  vvix: string | null;
  cor1m: string | null;
}

export interface CrashReading {
  /** The session the reading is for. */
  date: string;
  live: boolean;
  /** Quote time (ISO) for a live reading; the reading time once the market has closed. */
  at: string | null;
  /** Live after the 4:00 PM bell: the official close, waiting to settle at 4:30. */
  closed: boolean;
  /** Each series' quote time (ISO TradeTime) for a live reading; null for a settled one. */
  times: QuoteTimes | null;
  /** The headline: fixed-threshold scoring (scoreFixed). */
  score: Score | null;
  /** Each series' percentile in its own history (momentum's two apart): the percentile scoring's inputs, the second reading. */
  pct: { vix: number; vvix: number; corr: number; belowMa: number; vixRoc: number };
  values: CrashValues;
  /** The session before it, for changes. */
  prev: CrashValues | null;
  triggers: Triggers;
}

/** One scoring's readings and records. */
export interface ScoringView {
  settled: Score | null;
  live: Score | null;
  /** The same scoring without COR1M, today (to place it in the long record's bands). */
  exCorr: { settled: Score | null; live: Score | null };
  /** Full index, from COR1M's 252nd session (2023-03). */
  record: BandRecord | null;
  /** Without COR1M (VIX, VVIX, momentum × 100/3), from VVIX's 252nd session (2013-03). */
  recordLong: BandRecord | null;
}

export interface CrashRiskSnapshot {
  /** Last settled session (SPY). */
  asOf: string | null;
  /** The headline's scoring: fixed thresholds (FIXED_ANCHORS), matched to one reference reading, not fitted. */
  scoring: { method: 'fixed'; anchors: typeof FIXED_ANCHORS };
  /** Readings: `score` is the headline, `pct` the percentiles behind the alternative. */
  settled: CrashReading | null;
  live: CrashReading | null;
  /** Settled headline scores over the last year, oldest first. */
  history: { date: string; score: number }[];
  /**
   * The headline's record, full index: from COR1M's first bar (2022-03-18),
   * since fixed levels need no warm-up.
   */
  record: BandRecord | null;
  /** The headline's long record without COR1M (VIX, VVIX, momentum × 100/3): from VVIX's first bar (2012-03-14). */
  recordExCorr: BandRecord | null;
  /**
   * The headline's longest record, VIX and momentum only (each × 50): from
   * SPY's first 100-day SMA (1993-06), across 2000–02, 2008 and 2020.
   */
  recordLongest: BandRecord | null;
  /** All three crash triggers at once, over COR1M's history. */
  triggerRecord: TriggerRecord | null;
  /** Today's headline without COR1M, to place it in recordExCorr's bands. */
  exCorr: { settled: Score | null; live: Score | null };
  /** Today's headline on VIX and momentum only, to place it in recordLongest's bands. */
  vixMom: { settled: Score | null; live: Score | null };
  alternatives: {
    /** The percentile scoring (each series ranked in its own history): the second reading, its records on its own sessions. */
    percentile: ScoringView;
  };
  since: Model['since'] | null;
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}

// ── Bars (background) ──

let loading: { done: number; total: number } | null = null;
let attemptedFor: string | null = null;
let lastAttempt = 0;
let barError: string | null = null;
/** The session whose VVIX / COR1M bars were downloaded after it settled. */
let verifiedFor: string | null = null;

function behind(session: string): string[] {
  return OWN_SYMBOLS.filter((s) => (lastStretchBar(s) ?? '') < session);
}

/**
 * The stretch monitor's rule for VVIX and COR1M: download again whenever the
 * settled session moves on and once after each start (so a bar stored before
 * it settled is rewritten), retrying every RETRY_MS while one is behind.
 */
function refreshHistory(now = new Date()): void {
  if (loading || !tsAuthed()) return;
  const session = settledSession(now);
  if (verifiedFor === session && behind(session).length === 0) { barError = null; return; }
  if (session === attemptedFor && Date.now() - lastAttempt < RETRY_MS) return;
  attemptedFor = session;
  lastAttempt = Date.now();
  loading = { done: 0, total: OWN_SYMBOLS.length };
  refreshStretchBars(OWN_SYMBOLS, session, (done, total) => { loading = { done, total }; })
    .then((r) => {
      barError = r.failed.length ? `Bar fetch failed for ${r.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}` : null;
      if (r.failed.length === 0 && behind(session).length === 0) verifiedFor = session;
    })
    .catch((err) => { barError = `Bar fetch failed: ${String(err)}`; })
    .finally(() => { loading = null; });
}

// ── Model (recomputed when any of the four series changes) ──

interface Computed {
  key: string;
  model: Model;
  /** The headline (fixed) per session, without COR1M, and on VIX + momentum only. */
  fixed: (Score | null)[];
  fixedEx: (Score | null)[];
  fixedVm: (Score | null)[];
  /** The percentile scoring per session, and without COR1M. */
  pct: (Score | null)[];
  pctEx: (Score | null)[];
  record: BandRecord;
  recordExCorr: BandRecord;
  recordLongest: BandRecord;
  pctRecord: BandRecord;
  pctRecordLong: BandRecord;
  triggers: TriggerRecord;
}
let computed: Computed | null = null;

/**
 * Count, last date and sum of closes per series: SPY and VIX are rewritten by
 * the stretch monitor, sometimes with the same last date (a bar stored before
 * it settled, a back-adjustment), and that must still recompute.
 */
function computeKey(): string {
  const q = getDb().prepare('SELECT COUNT(*) AS n, MAX(date) AS d, TOTAL(close) AS s FROM stretch_bars WHERE symbol = ?');
  return ALL_SYMBOLS.map((sym) => {
    const r = q.get(sym) as { n: number; d: string | null; s: number };
    return `${r.n}:${r.d ?? '-'}:${r.s}`;
  }).join('|');
}

function compute(): Computed {
  const key = computeKey();
  if (computed && computed.key === key) return computed;
  const model = buildModel({ spy: stretchBars(SPY), vix: stretchBars(VIX), vvix: stretchBars(VVIX), cor1m: stretchBars(COR1M) });
  const fixed = scoreDays(model.days, scoreFixed);
  const fixedEx = scoreDays(model.days, scoreFixedExCorr);
  const fixedVm = scoreDays(model.days, scoreFixedVixMom);
  const pct = scoreDays(model.days, scoreOf);
  const pctEx = scoreDays(model.days, scoreExCorr);
  // Each record over every session its scoring can score (owner, 2026-11-20:
  // "as long a window as possible"): fixed levels need no warm-up, so the fixed
  // records start at their latest series' first bar; the percentile records a
  // year (MIN_HISTORY sessions) later.
  computed = {
    key, model, fixed, fixedEx, fixedVm, pct, pctEx,
    record: bandRecord(model.days, fixed),
    recordExCorr: bandRecord(model.days, fixedEx),
    recordLongest: bandRecord(model.days, fixedVm),
    pctRecord: bandRecord(model.days, pct),
    pctRecordLong: bandRecord(model.days, pctEx),
    triggers: triggerRecord(model.days, fixed),
  };
  return computed;
}

const valuesOf = (d: Day): CrashValues => ({
  spy: d.spy, sma100: d.sma100, belowMa: d.belowMa, rv20: d.rv20, vix: d.vix, vixRoc5: d.vixRoc5,
  vvix: d.vvix, cor1m: d.cor1m, cor1mChg5: d.cor1mChg5,
});

function readingOf(d: Day, prev: Day | null, live: { at: string; closed: boolean; times: QuoteTimes } | null): CrashReading {
  return {
    date: d.date, live: live !== null, at: live?.at ?? null, closed: live?.closed ?? true, times: live?.times ?? null,
    score: scoreFixed(d),
    pct: { vix: d.pVix, vvix: d.pVvix, corr: d.pCorr, belowMa: d.pBelowMa, vixRoc: d.pVixRoc },
    values: valuesOf(d), prev: prev ? valuesOf(prev) : null, triggers: triggersOf(d),
  };
}

// ── Live reading ──

interface LiveQuotes {
  at: string;
  closed: boolean;
  px: LivePrices | null;
  /** Each series' quote time. */
  times: QuoteTimes;
  /** Symbols without a usable quote for today. */
  missing: string[];
}
let quoteCache: { at: number; date: string; value: LiveQuotes } | null = null;

function inSession(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= OPEN_MIN && minutes < SETTLE_MIN;
}

/** Today's quotes, cached QUOTE_TTL_MS; null outside the session or once today has settled. */
async function liveQuotes(lastSettled: string | null, now = new Date()): Promise<LiveQuotes | null> {
  const today = etToday(now);
  if (!inSession(now) || !tsAuthed() || !lastSettled || lastSettled >= today) return null;
  if (quoteCache && quoteCache.date === today && Date.now() - quoteCache.at < QUOTE_TTL_MS) return quoteCache.value;
  // From the bell the quote's Close is the official close; Last keeps moving after hours.
  const closed = etClock(now).minutes >= CLOSE_MIN;
  const quotes = await fetchQuotes(ALL_SYMBOLS);
  const by = new Map(quotes.map((q) => [q.Symbol, q]));
  const priceOf = (sym: string): number | null => {
    const q = by.get(sym);
    if (!q || !q.TradeTime || etDateOf(q.TradeTime) !== today) return null;
    const px = closed && Number(q.Close) > 0 ? Number(q.Close) : Number(q.Last);
    return px > 0 ? px : null;
  };
  const p = { spy: priceOf(SPY), vix: priceOf(VIX), vvix: priceOf(VVIX), cor1m: priceOf(COR1M) };
  const missing = ALL_SYMBOLS.filter((s, i) => [p.spy, p.vix, p.vvix, p.cor1m][i] === null);
  let px: LivePrices | null = null;
  if (p.spy !== null && p.vix !== null && p.vvix !== null && p.cor1m !== null) {
    const low = Number(by.get(SPY)?.Low);
    px = { spy: p.spy, vix: p.vix, vvix: p.vvix, cor1m: p.cor1m, spyLow: low > 0 ? Math.min(low, p.spy) : p.spy };
  }
  const timeOf = (sym: string) => by.get(sym)?.TradeTime ?? null;
  const times: QuoteTimes = { spy: timeOf(SPY), vix: timeOf(VIX), vvix: timeOf(VVIX), cor1m: timeOf(COR1M) };
  const value: LiveQuotes = { at: closed ? now.toISOString() : by.get(SPY)?.TradeTime ?? now.toISOString(), closed, px, times, missing };
  quoteCache = { at: Date.now(), date: today, value };
  return value;
}

// ── Snapshot ──

/**
 * Series whose newest stored bar is older than `session` (the last settled
 * session). A series with no history at all is reported separately.
 */
export function lateSeries(last: Record<string, string | null>, session: string): string[] {
  return Object.entries(last).filter(([, d]) => d !== null && d < session).map(([s]) => s);
}

const owner = (s: string) => (OWN_SYMBOLS.includes(s) ? s : `${s} (stretch strip)`);

export async function getCrashRiskSnapshot(now = new Date()): Promise<CrashRiskSnapshot> {
  refreshHistory(now);
  const c = compute();
  const days = c.model.days;
  const n = days.length - 1;
  const problems: string[] = [];
  if (barError) problems.push(barError);
  if (!tsAuthed()) problems.push('TradeStation not signed in: no new bars or live quotes');
  const last = Object.fromEntries(ALL_SYMBOLS.map((s) => [s, lastStretchBar(s)]));
  for (const s of ALL_SYMBOLS) {
    if (!last[s] && !loading) problems.push(`No daily history yet for ${s}${OWN_SYMBOLS.includes(s) ? '' : ' (downloaded by the stretch strip)'}`);
  }
  // Every series must reach the last settled session: a live reading on top of a
  // gap would treat two sessions as one (SMA100, realized vol, "5 back"), and a
  // newest SPY session without its index bars has no score.
  const session = settledSession(now);
  const late = lateSeries(last, session);
  if (late.length) {
    problems.push(`History behind the ${session} close: ${late.map((s) => `${owner(s)} ends ${last[s]}`).join(', ')}`
      + `${inSession(now) ? '; no live reading until it catches up' : ''}`);
  }

  const settledDay = n >= 0 ? days[n] : null;
  let liveD: Day | null = null;
  let live: CrashReading | null = null;
  try {
    const q = late.length ? null : await liveQuotes(settledDay?.date ?? null, now);
    if (q?.px && settledDay) {
      liveD = liveDay(c.model, etToday(now), q.px);
      live = readingOf(liveD, settledDay, { at: q.at, closed: q.closed, times: q.times });
    } else if (q && q.missing.length) {
      problems.push(`No live reading: no quote today for ${q.missing.join(', ')}`);
    }
  } catch (err) {
    problems.push(`Live quotes failed: ${String((err as Error).message ?? err)}`);
  }

  const history: { date: string; score: number }[] = [];
  for (let i = Math.max(0, days.length - HISTORY_SESSIONS); i < days.length; i++) {
    const s = c.fixed[i];
    if (s) history.push({ date: days[i].date, score: s.total });
  }
  const at = (xs: (Score | null)[]) => (n >= 0 ? xs[n] : null);
  const rec = (r: BandRecord) => (r.from ? r : null);
  return {
    asOf: settledDay?.date ?? null,
    scoring: { method: 'fixed', anchors: FIXED_ANCHORS },
    settled: settledDay ? readingOf(settledDay, n > 0 ? days[n - 1] : null, null) : null,
    live,
    history,
    record: rec(c.record),
    recordExCorr: rec(c.recordExCorr),
    recordLongest: rec(c.recordLongest),
    triggerRecord: c.triggers.from ? c.triggers : null,
    exCorr: { settled: at(c.fixedEx), live: liveD ? scoreFixedExCorr(liveD) : null },
    vixMom: { settled: at(c.fixedVm), live: liveD ? scoreFixedVixMom(liveD) : null },
    alternatives: {
      percentile: {
        settled: at(c.pct),
        live: liveD ? scoreOf(liveD) : null,
        exCorr: { settled: at(c.pctEx), live: liveD ? scoreExCorr(liveD) : null },
        record: rec(c.pctRecord),
        recordLong: rec(c.pctRecordLong),
      },
    },
    since: days.length ? c.model.since : null,
    problems,
    loading,
    computedAt: now.toISOString(),
  };
}

// ── Poller ──

let timer: NodeJS.Timeout | null = null;
let firstTick: NodeJS.Timeout | null = null;

export function startCrashRiskMonitor(): void {
  const tick = () => {
    try { refreshHistory(); } catch (err) { console.warn('[crash-risk] poll failed:', String(err)); }
  };
  timer = setInterval(tick, POLL_MS);
  // After the stretch strip's first tick (45 s), so the two downloads don't start together.
  firstTick = setTimeout(tick, 60_000);
  console.log('[crash-risk] crash risk index started (VVIX, COR1M bars after each settled close)');
}

export function stopCrashRiskMonitor(): void {
  if (timer) clearInterval(timer);
  if (firstTick) clearTimeout(firstTick);
  timer = null;
  firstTick = null;
}
