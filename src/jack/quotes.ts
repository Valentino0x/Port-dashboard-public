/**
 * Live quotes for the tracked universe, polled from TradeStation in batches
 * of 100. Polling only runs while someone is looking — every /api/jack read
 * calls touchJack(), and the poller idles once no JACK window has asked for
 * 10 minutes — so the quote budget the shadow engine and the snapshot loop
 * share isn't spent on an empty room.
 *
 * Regular session: every 30s, stretched for big universes (rthCycleFloorMs).
 * Pre/post market: every 2 min. Overnight and weekends: no polling (the last
 * quote stands).
 *
 * Background demand (enabled formula alert rules) keeps polling alive with
 * no window open, at BACKGROUND_RTH_MS in the session — alerts have to fire
 * whether or not anyone is looking. Listeners run after every poll.
 */
import { AxiosError } from 'axios';
import { fetchQuotesDetailed, TSQuote } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { etDateOf, isTradingDay } from '../util/market-hours';
import { LiveQuote } from './types';

const BATCH = 100;
const BATCH_GAP_MS = 400;
const IDLE_AFTER_MS = 10 * 60_000;
const RTH_INTERVAL_MS = 30_000;
const EXT_INTERVAL_MS = 120_000;
const BACKGROUND_RTH_MS = 60_000;
/**
 * A big universe stretches the session cycle: at most one batch per this
 * many ms on average, so ~2,400 names (24 batches) poll every 60s instead of
 * firing 24 requests every 30s into the quote budget the shadow engine
 * shares. Charts (quoteNow) and price alerts fetch their own symbols fresh.
 */
const RTH_MS_PER_BATCH = 2_500;

export function rthCycleFloorMs(symbolCount: number): number {
  return Math.ceil(symbolCount / BATCH) * RTH_MS_PER_BATCH;
}

const pollListeners: (() => void)[] = [];
let backgroundDemand: () => boolean = () => false;

/** Run `cb` after every successful universe poll (alert rules evaluate here). */
export function onQuotePoll(cb: () => void): void {
  pollListeners.push(cb);
}

/** Keep polling with no window open while `fn()` is true (e.g. alert rules exist). */
export function setBackgroundDemand(fn: () => boolean): void {
  backgroundDemand = fn;
}

const quotes = new Map<string, LiveQuote>();
let lastTouch = 0;
let lastPollAt: number | null = null;
let lastError: string | null = null;
let timer: NodeJS.Timeout | null = null;
let backoffUntil = 0;
let getSymbols: () => string[] = () => [];

export function touchJack(): void {
  const wasIdle = Date.now() - lastTouch > IDLE_AFTER_MS;
  lastTouch = Date.now();
  // First look after an idle stretch: refresh now instead of waiting a cycle.
  if (wasIdle && timer) schedule(1_000);
}

const ET_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
});

export function etClock(now = new Date()): { ymd: string; minutes: number } {
  const p = ET_FMT.formatToParts(now);
  const get = (type: string) => p.find((x) => x.type === type)?.value ?? '';
  return {
    ymd: `${get('year')}-${get('month')}-${get('day')}`,
    minutes: (parseInt(get('hour'), 10) % 24 || 0) * 60 + (parseInt(get('minute'), 10) || 0),
  };
}

export type SessionPhase = 'pre' | 'rth' | 'post' | 'closed';

export function sessionPhase(now = new Date()): SessionPhase {
  const { ymd, minutes } = etClock(now);
  if (!isTradingDay(ymd)) return 'closed';
  if (minutes >= 4 * 60 && minutes < 9 * 60 + 30) return 'pre';
  if (minutes >= 9 * 60 + 30 && minutes < 16 * 60) return 'rth';
  if (minutes >= 16 * 60 && minutes < 20 * 60) return 'post';
  return 'closed';
}

function toLive(q: TSQuote): LiveQuote | null {
  const n = (v: unknown) => {
    const x = Number(v);
    return Number.isFinite(x) ? x : 0;
  };
  // After the bell TradeStation's Last keeps printing extended-hours trades;
  // Close holds the official session close, which is what a daily bar wants.
  const after = sessionPhase() === 'post' || sessionPhase() === 'closed';
  const last = after && n(q.Close) > 0 ? n(q.Close) : n(q.Last);
  if (!(last > 0)) return null;
  return {
    symbol: q.Symbol.toUpperCase(),
    last,
    open: n(q.Open),
    high: n(q.High),
    low: n(q.Low),
    prevClose: n(q.PreviousClose),
    volume: n(q.Volume),
    tradeTime: q.TradeTime ?? null,
    tradeDate: q.TradeTime ? etDateOf(q.TradeTime) : null,
    fetchedAt: Date.now(),
  };
}

/** Fetch quotes for `symbols` now (batched). Returns how many resolved. */
export async function refreshQuotes(symbols: string[]): Promise<number> {
  if (!tsAuthed() || symbols.length === 0) return 0;
  let got = 0;
  for (let i = 0; i < symbols.length; i += BATCH) {
    const chunk = symbols.slice(i, i + BATCH);
    try {
      const { quotes: qs } = await fetchQuotesDetailed(chunk);
      for (const q of qs) {
        const live = toLive(q);
        if (live) { quotes.set(live.symbol, live); got++; }
      }
      lastError = null;
    } catch (e) {
      const status = (e as AxiosError).response?.status;
      lastError = status ? `HTTP ${status}` : (e as Error).message;
      if (status === 429) { backoffUntil = Date.now() + 120_000; break; }
    }
    if (i + BATCH < symbols.length) await new Promise((r) => setTimeout(r, BATCH_GAP_MS));
  }
  return got;
}

export function getQuote(symbol: string): LiveQuote | null {
  return quotes.get(symbol.toUpperCase()) ?? null;
}

/** Quote for one symbol, fetched if missing or older than maxAgeMs. */
export async function quoteNow(symbol: string, maxAgeMs = 10_000): Promise<LiveQuote | null> {
  const sym = symbol.toUpperCase();
  const cur = quotes.get(sym);
  if (cur && Date.now() - cur.fetchedAt < maxAgeMs) return cur;
  if (sessionPhase() === 'closed' && cur) return cur;
  await refreshQuotes([sym]);
  return quotes.get(sym) ?? null;
}

export function quoteStatus(): { count: number; lastPollAt: string | null; polling: boolean; phase: SessionPhase; error: string | null } {
  return {
    count: quotes.size,
    lastPollAt: lastPollAt ? new Date(lastPollAt).toISOString() : null,
    polling: Date.now() - lastTouch < IDLE_AFTER_MS && sessionPhase() !== 'closed',
    phase: sessionPhase(),
    error: lastError,
  };
}

let pollVersion = 0;
/** Bumps after every poll — lets row caches know quotes moved. */
export function quoteVersion(): number {
  return pollVersion;
}

let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  const phase = sessionPhase();
  const active = Date.now() - lastTouch < IDLE_AFTER_MS;
  let background = false;
  try {
    background = !active && phase !== 'closed' && backgroundDemand();
    // One pass at startup even when closed so rows carry a last price.
    const firstPass = lastPollAt === null;
    if (tsAuthed() && Date.now() >= backoffUntil && (active || firstPass || background) && (phase !== 'closed' || firstPass)) {
      await refreshQuotes(getSymbols());
      // Only the universe poll counts — one-off fetches (a chart's quoteNow,
      // price alerts) would otherwise make the startup first pass look done.
      lastPollAt = Date.now();
      pollVersion++;
      for (const cb of pollListeners) {
        try { cb(); } catch (err) { console.warn('[jack] quote-poll listener failed:', String(err)); }
      }
    }
  } catch (err) {
    lastError = String(err);
  } finally {
    ticking = false;
    schedule(phase === 'rth'
      ? Math.max(background ? BACKGROUND_RTH_MS : RTH_INTERVAL_MS, rthCycleFloorMs(getSymbols().length))
      : phase === 'closed' ? 5 * 60_000 : EXT_INTERVAL_MS);
  }
}

function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { void tick(); }, ms);
}

export function startQuotePoller(symbols: () => string[]): void {
  getSymbols = symbols;
  schedule(15_000);
}

export function stopQuotePoller(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}
