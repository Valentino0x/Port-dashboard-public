/**
 * The daily IV record behind IV rank. Schwab keeps no IV history, so a reading
 * missed is gone: each session, one 30-day reading per tracked name goes into
 * jack_iv_daily, held names first.
 *
 * It shares Schwab's 120 requests a minute with the live portfolio, so it walks
 * slowly (20 a minute) through the afternoon, while option markets are open and
 * quoted, and resumes where it stopped if the backend restarts. A name Schwab has
 * no chain for gets an empty row, so it isn't asked for again that day.
 */
import { etClock, isTradingDay } from '../util/market-hours';
import { fetchChain, NoChain, OptionsUnavailable, analyzeExpiries, constantMaturityReading, IvReading, ParsedChain, saveIvReading, symbolsRecorded } from './options';
import { positionSymbols, trackedSymbols } from './universe';

const WINDOW_OPEN_MIN = 13 * 60;
const WINDOW_CLOSE_MIN = 16 * 60;
const PACE_MS = 3_000;
const TICK_MS = 60_000;
/** Only the expiries around 30 days, to keep the download small: wide enough for monthly-only names. */
const CHAIN_FROM_DAYS = 7;
const CHAIN_TO_DAYS = 60;
/** Enough for the 25-delta wings on $1-strike ETFs at 30 days. */
const CHAIN_STRIKES = 40;
const TIMEOUT_MS = 15_000;
const MAX_FAILURES_IN_A_ROW = 5;
const RATE_LIMIT_PAUSE_MS = 120_000;
const AFTER_FAILURES_PAUSE_MS = 10 * 60_000;
const EMPTY: IvReading = { spot: null, atmIv: null, put25Iv: null, call25Iv: null, rr25: null };

export function inRecordingWindow(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= WINDOW_OPEN_MIN && minutes < WINDOW_CLOSE_MIN;
}

export function readingOf(chain: ParsedChain, nowMs: number): IvReading {
  return constantMaturityReading(analyzeExpiries(chain, nowMs, null), chain.spot);
}

export interface SweepDeps {
  fetch: (symbol: string) => Promise<ParsedChain>;
  save: (symbol: string, reading: IvReading) => void;
  sleep: (ms: number) => Promise<void>;
  /** Stop when this turns false: the window closed or the app is shutting down. */
  keepGoing: () => boolean;
  now: () => number;
}

export interface SweepResult {
  recorded: number;
  noChain: number;
  failed: number;
  /** Ended on repeated failures: wait before the next attempt. */
  gaveUp: boolean;
  /** Schwab not connected: nothing to do until it is. */
  disconnected: boolean;
}

const statusOf = (err: unknown) => (err as { response?: { status?: number } }).response?.status;

export async function sweep(symbols: string[], deps: SweepDeps): Promise<SweepResult> {
  const out: SweepResult = { recorded: 0, noChain: 0, failed: 0, gaveUp: false, disconnected: false };
  let streak = 0;
  for (const symbol of symbols) {
    if (!deps.keepGoing()) break;
    try {
      deps.save(symbol, readingOf(await deps.fetch(symbol), deps.now()));
      out.recorded++;
      streak = 0;
    } catch (err) {
      if (err instanceof NoChain) {
        deps.save(symbol, EMPTY);
        out.noChain++;
        streak = 0;
      } else if (err instanceof OptionsUnavailable) {
        out.disconnected = true;
        break;
      } else {
        out.failed++;
        if (++streak >= MAX_FAILURES_IN_A_ROW) {
          out.gaveUp = true;
          break;
        }
        if (statusOf(err) === 429) await deps.sleep(RATE_LIMIT_PAUSE_MS);
      }
    }
    await deps.sleep(PACE_MS);
  }
  return out;
}

let timer: NodeJS.Timeout | null = null;
let running = false;
let stopped = true;
let notBefore = 0;

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function dueSymbols(today: string): Promise<string[]> {
  const done = symbolsRecorded(today);
  const held = await positionSymbols().catch(() => [] as string[]);
  const tracked = new Set(trackedSymbols());
  // Held options trade on names outside the tracked universe too, but those join it within minutes.
  const first = held.map((s) => s.toUpperCase()).filter((s) => tracked.has(s));
  return [...new Set([...first, ...tracked])].filter((s) => !done.has(s));
}

async function tick(): Promise<void> {
  if (running || stopped || Date.now() < notBefore || !inRecordingWindow()) return;
  running = true;
  try {
    const today = etClock().ymd;
    const todo = await dueSymbols(today);
    if (todo.length === 0) return;
    const r = await sweep(todo, {
      fetch: (s) => fetchChain(s, { fromDays: CHAIN_FROM_DAYS, toDays: CHAIN_TO_DAYS, strikes: CHAIN_STRIKES, timeoutMs: TIMEOUT_MS }),
      save: (s, reading) => saveIvReading(s, today, reading),
      sleep,
      keepGoing: () => !stopped && inRecordingWindow(),
      now: Date.now,
    });
    if (r.gaveUp || r.disconnected) notBefore = Date.now() + AFTER_FAILURES_PAUSE_MS;
    console.log(`[jack] IV record ${today}: ${r.recorded} read, ${r.noChain} without a chain, ${r.failed} failed of ${todo.length}${r.disconnected ? ' (Schwab not connected)' : r.gaveUp ? ' (stopped after repeated failures)' : ''}`);
  } catch (err) {
    console.warn('[jack] IV record failed:', String(err));
    notBefore = Date.now() + AFTER_FAILURES_PAUSE_MS;
  } finally {
    running = false;
  }
}

export function startIvRecorder(): void {
  stopped = false;
  const loop = () => {
    timer = setTimeout(() => { void tick().finally(loop); }, TICK_MS);
  };
  loop();
}

export function stopIvRecorder(): void {
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
}
