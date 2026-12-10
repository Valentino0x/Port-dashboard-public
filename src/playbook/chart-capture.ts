/**
 * Playbook Phase 2: the post-close capture of trade chart bars (A12). At
 * 8:10 PM ET on trading days (equity post-market ends at 8:00) it stores the
 * day's 1-minute sessions for every intraday trade, and the daily series of
 * futures trades and of chart symbols idea_bars lacks, so tonight's review
 * opens from the cache. A startup catch-up (from 2 minutes after start, once
 * the boot trade sync has stored the fills) does the same for the last 5
 * trading sessions that have trades but no stored rows. Older trades are
 * fetched when their chart is opened. Only settled sessions are stored; at
 * most 80 requests a run, one at a time, 250 ms apart. It never triggers a
 * trade sync. Research only: nothing here touches orders.
 */
import { schedule, ScheduledTask } from 'node-cron';
import { tradeSyncInFlight } from '../history/trade-sync';
import { etToday, isTradingDay, prevTradingDay } from '../util/market-hours';
import {
  barKindOf, dailyRange, fetcherFor, hasMinuteRow, ideaBarsHas, sessionMinutes, sessionSettled, setCaptureStatus, type BarFetcher,
} from './bars';
import { chartPlan } from './chart';
import type { CaptureResult } from './chart-types';
import type { Trade } from './trade-types';
import { getTrade, listTrades } from './trades-data';
import { PlaybookError } from './types';

export interface CaptureTarget { chart_symbol: string; interval: '1m' | '1d'; session?: string; from?: string; to?: string }

const MAX_REQUESTS = 80;
const GAP_MS = 250;
/** The catch-up starts no sooner than this after startup, and then waits for a trade sync in flight. */
const CATCH_UP_DELAY_MS = 120_000;
const CATCH_UP_SESSIONS = 5;
/** A sync still running after this long is left running: the catch-up goes ahead with the fills stored by then. */
const SYNC_WAIT_MAX_MS = 10 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Thrown by the counting fetcher once a run's request budget is spent: the run stops there, nothing is marked failed. */
class BudgetSpent extends Error {
  constructor() { super('capture request budget spent'); }
}

/**
 * What a session's trades need: each intraday trade's 1-minute sessions, and
 * the daily series of each futures trade or chart symbol idea_bars lacks
 * (one target per symbol, its windows joined). A trade with nothing to chart
 * (futures options, NYMEX futures) is no target.
 */
export function targetsForTrades(trades: Trade[], now = new Date()): CaptureTarget[] {
  const minute = new Map<string, CaptureTarget>();
  const daily = new Map<string, CaptureTarget>();
  for (const trade of trades) {
    const plan = chartPlan(trade, now);
    if (!plan.chartSymbol || !plan.kind) continue;
    const sym = plan.chartSymbol;
    for (const s of plan.sessions) minute.set(`${sym}|${s}`, { chart_symbol: sym, interval: '1m', session: s });
    if (plan.kind === 'future' || !ideaBarsHas(sym)) {
      const d = daily.get(sym);
      if (!d) daily.set(sym, { chart_symbol: sym, interval: '1d', from: plan.daily.from, to: plan.daily.to });
      else {
        if (plan.daily.from < d.from!) d.from = plan.daily.from;
        if (plan.daily.to > d.to!) d.to = plan.daily.to;
      }
    }
  }
  return [...minute.values(), ...daily.values()];
}

/** The capture targets of the trades whose span covers `session`. */
export function captureTargets(session: string): CaptureTarget[] {
  const trades: Trade[] = [];
  for (const s of listTrades({ from: session, to: session, limit: 2000 }, { marks: null }).trades) {
    const t = getTrade(s.key, { marks: null });
    if (t) trades.push(t);
  }
  return targetsForTrades(trades);
}

let running: Promise<CaptureResult> | null = null;
let last: CaptureResult | null = null;

export function lastCapture(): CaptureResult | null {
  return last;
}

/** The capture running now, if any: a caller that must not collide with it (the nightly's bars step) awaits it. */
export function captureInFlight(): Promise<CaptureResult> | null {
  return running;
}

/** Store the targets' settled bars for a session. 409 while another capture runs. */
export async function captureSession(
  session: string,
  opts: { now?: Date; fetcher?: BarFetcher; backoff?: number[]; maxRequests?: number; targets?: CaptureTarget[]; gapMs?: number } = {},
): Promise<CaptureResult> {
  if (running) throw new PlaybookError(409, 'a chart capture is already running');
  setCaptureStatus({ capturing: true, last_capture: last });
  running = runCapture(session, opts);
  try {
    last = await running;
    return last;
  } finally {
    running = null;
    setCaptureStatus({ capturing: false, last_capture: last });
  }
}

async function runCapture(
  session: string,
  opts: { now?: Date; fetcher?: BarFetcher; backoff?: number[]; maxRequests?: number; targets?: CaptureTarget[]; gapMs?: number },
): Promise<CaptureResult> {
  const now = opts.now ?? new Date();
  const result: CaptureResult = {
    session, started_at: new Date().toISOString(), finished_at: null, targets: 0, fetched: 0, cached: 0, failed: [], skipped: null,
  };
  const finish = (skipped: string | null = null): CaptureResult => ({ ...result, skipped, finished_at: new Date().toISOString() });
  if (!isTradingDay(session)) return finish('not a trading day');
  const base = fetcherFor(opts);
  if (!base) return finish('TradeStation not authorized');

  const targets = opts.targets ?? captureTargets(session);
  result.targets = targets.length;
  const max = opts.maxRequests ?? MAX_REQUESTS;
  const gap = opts.gapMs ?? GAP_MS;
  let requests = 0;
  let spent = false;
  const counting: BarFetcher = (wire, params) => {
    if (requests >= max) { spent = true; return Promise.reject(new BudgetSpent()); }
    requests++;
    return base(wire, params);
  };
  const fetchOpts = { now, fetcher: counting, backoff: opts.backoff };

  for (const t of targets) {
    if (requests >= max) break;
    const before = requests;
    let source: string;
    let error: string | undefined;
    if (t.interval === '1m') {
      const s = t.session ?? session;
      // Only settled sessions are stored: a live session would be fetched and thrown away.
      if (!sessionSettled(barKindOf(t.chart_symbol), s, now)) continue;
      const r = await sessionMinutes(t.chart_symbol, s, fetchOpts);
      source = r.source;
      error = r.error;
    } else {
      const r = await dailyRange(t.chart_symbol, t.from ?? session, t.to ?? session, fetchOpts);
      source = r.source;
      error = r.error;
    }
    if (spent) break;
    if (source === 'fetched') result.fetched++;
    else if (source === 'cache' || source === 'idea_bars') result.cached++;
    else if (error) result.failed.push({ symbol: t.chart_symbol, error });
    if (requests > before && gap > 0) await sleep(gap);
  }
  return finish();
}

async function runLogged(session: string, why: string, opts: { targets?: CaptureTarget[]; now?: Date; gapMs?: number } = {}): Promise<void> {
  if (running) return;
  try {
    const r = await captureSession(session, opts);
    if (r.skipped) console.log(`[chart-capture] ${why} ${session}: skipped (${r.skipped})`);
    else console.log(`[chart-capture] ${why} ${session}: ${r.targets} targets, ${r.fetched} fetched, ${r.cached} cached${r.failed.length ? `, ${r.failed.length} failed` : ''}`);
  } catch (err) {
    console.warn(`[chart-capture] ${why} ${session} failed:`, String(err));
  }
}

/** Whether `p` settled (either way) within `ms`; the timer is cleared either way. */
async function settlesWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([p.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CatchUpOpts {
  now?: Date;
  /** The trade sync to wait for (default: the one in flight, src/history/trade-sync.ts). Tests pass their own. */
  waitForSync?: () => Promise<unknown> | null;
  syncWaitMs?: number;
  gapMs?: number;
}

/**
 * The last 5 trading sessions with trades whose 1-minute bars aren't stored
 * yet, oldest first. A trade sync in flight (the boot sync, while the backend
 * was down for days) is waited for first: a session's targets come from its
 * stored fills, and a session found without them would be passed over for good.
 */
export async function catchUp(opts: CatchUpOpts = {}): Promise<void> {
  const sync = (opts.waitForSync ?? tradeSyncInFlight)();
  if (sync && !(await settlesWithin(sync, opts.syncWaitMs ?? SYNC_WAIT_MAX_MS))) {
    console.warn('[chart-capture] catch-up: the trade sync is still running; going ahead with the fills stored so far');
  }
  if (!fetcherFor()) { console.log('[chart-capture] catch-up skipped (TradeStation not authorized)'); return; }
  let s = etToday(opts.now);
  if (!isTradingDay(s)) s = prevTradingDay(s);
  const sessions: string[] = [];
  for (let i = 0; i < CATCH_UP_SESSIONS; i++) { sessions.unshift(s); s = prevTradingDay(s); }
  for (const session of sessions) {
    let targets: CaptureTarget[];
    try {
      targets = captureTargets(session);
    } catch (err) {
      console.warn(`[chart-capture] catch-up ${session}: trades unavailable:`, String(err));
      continue;
    }
    if (!targets.some((t) => t.interval === '1m' && !hasMinuteRow(t.chart_symbol, t.session ?? session))) continue;
    await runLogged(session, 'catch-up', {
      targets: targets.filter((t) => t.interval === '1d' || !hasMinuteRow(t.chart_symbol, t.session ?? session)),
      now: opts.now,
      gapMs: opts.gapMs,
    });
  }
}

let task: ScheduledTask | null = null;
let catchUpTimer: ReturnType<typeof setTimeout> | null = null;

export function startChartCapture(): void {
  if (task) return;
  task = schedule('10 20 * * 1-5', () => {
    const today = etToday();
    if (isTradingDay(today)) void runLogged(today, 'nightly');
  }, { timezone: 'America/New_York' });
  // After the boot trade sync (catchUp waits for it), so the missed sessions' fills are in the book.
  catchUpTimer = setTimeout(() => { catchUpTimer = null; void catchUp().catch((err) => console.warn('[chart-capture] catch-up failed:', String(err))); }, CATCH_UP_DELAY_MS);
  console.log('[chart-capture] Scheduled: trade chart bars at 8:10 PM ET on trading days.');
}

export function stopChartCapture(): void {
  task?.stop();
  task = null;
  if (catchUpTimer) clearTimeout(catchUpTimer);
  catchUpTimer = null;
}
