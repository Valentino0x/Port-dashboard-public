/**
 * Stretch strip (top of the Macro tab): is QQQ stretched, is the SPY RSI2 dip
 * rule in a trade, how bumpy is next month likely to be, and what sector
 * correlation reads. Each reading carries its own record, recomputed from
 * stretch_bars whenever a session settles, so the numbers on screen are the
 * history's numbers, not a fixed quote from the study.
 *
 * One alert, `qqq-washout`: QQQ's settled close more than 2 ATR under its
 * 10 EMA, once per episode (no washout close in the previous 10 sessions).
 * Later washout closes in the same episode stay in-app. Close-based only:
 * about two-thirds of intraday touches don't close there, and the record is
 * of closes. Context, never an order.
 */
import { emitAlert } from '../alerts/engine';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { DailyBar } from '../ideas/types';
import { etClock, etDateOf, etToday, isTradingDay } from '../util/market-hours';
import { washoutAlerts } from './alert';
import { lastStretchBar, refreshStretchBars, stretchBars } from './bars';
import {
  correlationReading, CorrReading, RSI2_SINCE, SETTLE_MIN, settledSession, Distribution, emaSeeded, flagRecord, FlagRecord, Rsi2Stats, rsi2Replay, rsi2Stats,
  Rsi2Trade, sectorCorrelation, STRETCHED, stretchSeries, triggerClose, volOutlook, VolOutlook, volRows, WASHOUT,
  washoutState, WashoutState, wilderAtr,
} from './math';

export const QQQ = 'QQQ';
export const SPY = 'SPY';
export const VIX = '$VIX.X';
/** The nine original sector SPDRs (all trade from 1998-12). */
export const SECTORS = ['XLK', 'XLF', 'XLE', 'XLI', 'XLV', 'XLY', 'XLP', 'XLU', 'XLB'] as const;
export const STRETCH_SYMBOLS = [QQQ, SPY, VIX, ...SECTORS];
export { settledSession };

const OPEN_MIN = 9 * 60 + 30;
const CLOSE_MIN = 16 * 60;
const POLL_MS = 5 * 60_000;
const RETRY_MS = 10 * 60_000;
const QUOTE_TTL_MS = 60_000;

// ── Snapshot types ──

export interface QqqReading {
  date: string;
  close: number;
  ema10: number;
  atr14: number;
  stretch: number;
  /** A close at or under this on the next session reads −2 ATR (plain down day; a wide range puts it a little lower). */
  washoutClose: number;
  state: WashoutState;
  washout: FlagRecord;
  stretchedUp: { episodes: Distribution; baseline: Distribution };
}

export interface Rsi2Reading {
  date: string;
  close: number;
  rsi2: number;
  sma200: number;
  sma5: number;
  /** The rule sells at the first close above its 5-day SMA; with today's close in that SMA, that is a close above the last 4 closes' mean. */
  exitAbove: number;
  /** The running trade, marked at `close`. */
  open: (Rsi2Trade & { mark: number }) | null;
  lastTrade: Rsi2Trade | null;
  since2009: Rsi2Stats;
  all: Rsi2Stats;
  allFrom: string;
}

export interface Provisional {
  /** Quote time (ISO); the reading time once the market has closed. */
  at: string;
  /** After the 4:00 PM bell: prices are the official close, waiting to settle at 4:30. */
  closed: boolean;
  qqq: { last: number; stretch: number } | null;
  spy: { last: number; rsi2: number; above200: boolean; signal: boolean } | null;
  vix: number | null;
}

export interface StretchSnapshot {
  /** Last settled session in stretch_bars (QQQ). */
  asOf: string | null;
  qqq: QqqReading | null;
  rsi2: Rsi2Reading | null;
  vol: VolOutlook | null;
  correlation: CorrReading | null;
  /** Live reading during the session, before it settles. */
  provisional: Provisional | null;
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}

// ── Bars (background) ──

let loading: { done: number; total: number } | null = null;
let attemptedFor: string | null = null;
let lastAttempt = 0;
let barError: string | null = null;
/** The session whose bars were last downloaded after it settled; the alert waits for it. */
let verifiedFor: string | null = null;
/** Bumped after each refresh, so a rewrite with the same last dates still recomputes. */
let refreshGen = 0;

function behind(session: string): string[] {
  return STRETCH_SYMBOLS.filter((s) => (lastStretchBar(s) ?? '') < session);
}

/**
 * Download every symbol again whenever the settled session moves on (and once
 * after each start, so bars stored before they settled get rewritten). Retries
 * every RETRY_MS while anything is missing.
 */
function refreshHistory(now = new Date()): void {
  if (loading || !tsAuthed()) return;
  const session = settledSession(now);
  if (verifiedFor === session && behind(session).length === 0) { barError = null; return; }
  if (session === attemptedFor && Date.now() - lastAttempt < RETRY_MS) return;
  attemptedFor = session;
  lastAttempt = Date.now();
  loading = { done: 0, total: STRETCH_SYMBOLS.length };
  refreshStretchBars(STRETCH_SYMBOLS, session, (done, total) => { loading = { done, total }; })
    .then((r) => {
      barError = r.failed.length ? `Bar fetch failed for ${r.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}` : null;
      if (!r.failed.some((f) => f.symbol === QQQ) && lastStretchBar(QQQ) === session) verifiedFor = session;
    })
    .catch((err) => { barError = `Bar fetch failed: ${String(err)}`; })
    .finally(() => {
      loading = null;
      refreshGen++;
      try { evaluateWashout(); } catch (err) { console.warn('[stretch] washout check failed:', String(err)); }
    });
}

// ── Readings (recomputed when a settled bar arrives) ──

interface Computed {
  key: string;
  qqq: { bars: DailyBar[]; stretch: number[] } | null;
  reading: Omit<StretchSnapshot, 'provisional' | 'problems' | 'loading' | 'computedAt'>;
}
let computed: Computed | null = null;

function computeKey(): string {
  return `${refreshGen}|${STRETCH_SYMBOLS.map((s) => lastStretchBar(s) ?? '-').join('|')}`;
}

function qqqReading(bars: DailyBar[], stretch: number[]): QqqReading | null {
  const n = bars.length - 1;
  if (n < 260) return null;
  const ema = emaSeeded(bars.map((b) => b.close));
  const atr = wilderAtr(bars);
  const up = flagRecord(bars, stretch, (x) => x > STRETCHED);
  return {
    date: bars[n].date, close: bars[n].close, ema10: ema[n], atr14: atr[n], stretch: stretch[n],
    washoutClose: triggerClose(ema[n], atr[n], bars[n].close),
    state: washoutState(bars, stretch),
    washout: flagRecord(bars, stretch, (x) => x < WASHOUT),
    stretchedUp: { episodes: up.episodes, baseline: up.baseline },
  };
}

function rsi2Reading(bars: DailyBar[]): Rsi2Reading | null {
  const n = bars.length - 1;
  if (n < 260) return null;
  const r = rsi2Replay(bars);
  return {
    date: bars[n].date, close: bars[n].close, rsi2: r.rsi2[n], sma200: r.sma200[n], sma5: r.sma5[n],
    exitAbove: bars.slice(-4).reduce((t, b) => t + b.close, 0) / 4,
    open: r.open ? { ...r.open, mark: bars[n].close / r.open.entry - 1 } : null,
    lastTrade: r.trades.at(-1) ?? null,
    since2009: rsi2Stats(r.trades, RSI2_SINCE, bars[n].date),
    all: rsi2Stats(r.trades, bars[0].date, bars[n].date),
    allFrom: r.trades[0]?.entryDate ?? bars[0].date,
  };
}

function compute(): Computed {
  const key = computeKey();
  if (computed && computed.key === key) return computed;
  const qBars = stretchBars(QQQ);
  const qStretch = stretchSeries(qBars);
  const spy = stretchBars(SPY);
  const vix = stretchBars(VIX);
  const sectors = SECTORS.map((s) => stretchBars(s));
  computed = {
    key,
    qqq: qBars.length ? { bars: qBars, stretch: qStretch } : null,
    reading: {
      asOf: qBars.at(-1)?.date ?? null,
      qqq: qqqReading(qBars, qStretch),
      rsi2: rsi2Reading(spy),
      vol: qBars.length && vix.length ? volOutlook(volRows(qBars, vix)) : null,
      correlation: sectors.every((s) => s.length > 300) ? correlationReading(sectorCorrelation(sectors), qBars) : null,
    },
  };
  return computed;
}

// ── Live (provisional) reading ──

let quoteCache: { at: number; value: Provisional | null } | null = null;

function inSession(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= OPEN_MIN && minutes < SETTLE_MIN;
}

async function provisional(c: Computed, now = new Date()): Promise<Provisional | null> {
  const today = etToday(now);
  if (!inSession(now) || !tsAuthed() || c.reading.asOf === today) return null;
  if (quoteCache && Date.now() - quoteCache.at < QUOTE_TTL_MS) return quoteCache.value;
  // From the bell the quote's Close is the official close; Last keeps moving after hours.
  const closed = etClock(now).minutes >= CLOSE_MIN;
  const quotes = await fetchQuotes([QQQ, SPY, VIX]);
  const by = new Map(quotes.map((q) => [q.Symbol, q]));
  const priceOf = (sym: string): number | null => {
    const q = by.get(sym);
    if (!q || !q.TradeTime || etDateOf(q.TradeTime) !== today) return null;
    const px = closed && Number(q.Close) > 0 ? Number(q.Close) : Number(q.Last);
    return px > 0 ? px : null;
  };
  const developing = (bars: DailyBar[], sym: string): DailyBar[] | null => {
    const px = priceOf(sym);
    const q = by.get(sym);
    if (px === null || !q || bars.length === 0 || bars.at(-1)!.date >= today) return null;
    const high = closed ? Number(q.High) || px : Math.max(Number(q.High) || px, px);
    const low = closed ? Number(q.Low) || px : Math.min(Number(q.Low) || px, px);
    return [...bars, { date: today, open: Number(q.Open) || px, high, low, close: px, volume: 0 }];
  };
  const qBars = c.qqq ? developing(c.qqq.bars, QQQ) : null;
  const sBars = developing(stretchBars(SPY), SPY);
  let spy: Provisional['spy'] = null;
  if (sBars) {
    const r = rsi2Replay(sBars);
    const n = sBars.length - 1;
    const rsi2 = r.rsi2[n];
    const above200 = sBars[n].close > r.sma200[n];
    spy = { last: sBars[n].close, rsi2, above200, signal: rsi2 < 10 && above200 };
  }
  const value: Provisional = {
    at: closed ? now.toISOString() : by.get(QQQ)?.TradeTime ?? now.toISOString(),
    closed,
    qqq: qBars ? { last: qBars.at(-1)!.close, stretch: stretchSeries(qBars).at(-1) as number } : null,
    spy,
    vix: priceOf(VIX),
  };
  quoteCache = { at: Date.now(), value };
  return value;
}

// ── Alert ──

/**
 * Raise the washout alerts for the settled closes (texts in alert.ts), once the
 * latest session's bars were downloaded after it settled. Idempotent: each
 * alert has its own dedupe key.
 */
export function evaluateWashout(now = new Date()): void {
  const session = settledSession(now);
  if (verifiedFor !== session) return;
  const c = compute();
  const q = c.reading.qqq;
  if (!c.qqq || !q || q.date !== session) return;
  for (const a of washoutAlerts(c.qqq.bars, c.qqq.stretch, q.washout)) {
    emitAlert({ kind: 'qqq-washout', severity: 'info', dedupeKey: a.dedupeKey, title: a.title, body: a.body, relay: a.relay });
  }
}

// ── Snapshot ──

export async function getStretchSnapshot(now = new Date()): Promise<StretchSnapshot> {
  refreshHistory(now);
  const c = compute();
  const problems: string[] = [];
  if (barError) problems.push(barError);
  if (!tsAuthed()) problems.push('TradeStation not signed in: no new bars or live quotes');
  for (const s of STRETCH_SYMBOLS) if (!lastStretchBar(s) && !loading) problems.push(`No daily history yet for ${s}`);
  let prov: Provisional | null = null;
  try {
    prov = await provisional(c, now);
  } catch (err) {
    problems.push(`Live quotes failed: ${String((err as Error).message ?? err)}`);
  }
  return { ...c.reading, provisional: prov, problems, loading, computedAt: now.toISOString() };
}

// ── Poller ──

let timer: NodeJS.Timeout | null = null;
let firstTick: NodeJS.Timeout | null = null;

export function startStretchMonitor(): void {
  const tick = () => {
    try {
      refreshHistory();
      if (!loading) evaluateWashout();
    } catch (err) {
      console.warn('[stretch] poll failed:', String(err));
    }
  };
  timer = setInterval(tick, POLL_MS);
  firstTick = setTimeout(tick, 45_000);
  console.log('[stretch] stretch strip started (QQQ washout alert after each settled close)');
}

export function stopStretchMonitor(): void {
  if (timer) clearInterval(timer);
  if (firstTick) clearTimeout(firstTick);
  timer = null;
  firstTick = null;
}
