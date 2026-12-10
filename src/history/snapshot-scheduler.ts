import { schedule, ScheduledTask } from 'node-cron';
import { getDashboardSnapshot } from '../engine/portfolio';
import { insertDailySnapshots } from '../db/snapshots';
import { getYtdRealizedTotal } from '../db/queries';
import { syncClosedTradesShared } from './trade-sync';
import { DashboardSnapshot } from '../brokers/types';
import { ACCOUNTS } from '../config/accounts';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { isConnected as ibkrConnected } from '../brokers/ibkr/connection';
import { isRegularSession } from '../util/market-hours';

let task: ScheduledTask | null = null;
let tradeSyncInterval: ReturnType<typeof setInterval> | null = null;
let lastTradeSync = 0;
let lastTradeCount = -1;

/**
 * Reasons a snapshot would record incomplete data — so we skip it rather than
 * persist a wrong NAV (which is exactly how the historical rows got corrupted).
 * Two failure modes:
 *   1. A feed that was working is now serving stale last-good data (accounts[].stale).
 *   2. A core broker that holds accounts isn't connected, so its accounts are
 *      missing entirely from NAV — a silent gap the stale flag doesn't catch
 *      (e.g. IBKR/TWS down → futures vanish, recorded as $0).
 * Crypto-source (Coinbase/wallet) fetch failures are covered by case 1.
 */
function snapshotBlockers(snapshot: DashboardSnapshot): string[] {
  const issues: string[] = [];

  const staleTags = snapshot.accounts.filter((a) => a.stale).map((a) => a.config.tag);
  if (staleTags.length) issues.push(`stale feed: ${staleTags.join(', ')}`);

  const live: Record<string, boolean> = {
    tradestation: tsAuthed(),
    schwab: schwabAuthed(),
    ibkr: ibkrConnected(),
  };
  const brokersWithAccounts = new Set(ACCOUNTS.map((a) => a.broker));
  for (const b of ['tradestation', 'schwab', 'ibkr'] as const) {
    if (brokersWithAccounts.has(b) && !live[b]) issues.push(`${b} not connected`);
  }
  return issues;
}

export interface SnapshotAttempt {
  at: string;                                   // ISO timestamp of the attempt
  status: 'saved' | 'skipped' | 'error';
  date?: string;                                // ET snapshot date (when saved)
  nav?: number;
  blockers: string[];                           // completeness issues (when skipped)
  detail?: string;                              // error message (when error)
}

let lastAttempt: SnapshotAttempt | null = null;
export function getLastAttempt(): SnapshotAttempt | null { return lastAttempt; }

/**
 * Take a snapshot, recording the outcome for the status endpoint.
 * `force` bypasses the completeness guard (manual override / backfill).
 */
export async function runSnapshot(force = false): Promise<SnapshotAttempt> {
  const at = new Date().toISOString();
  try {
    const snapshot = await getDashboardSnapshot();
    const blockers = snapshotBlockers(snapshot);
    if (blockers.length && !force) {
      lastAttempt = { at, status: 'skipped', blockers };
      console.warn(`[snapshot] SKIPPED — incomplete data (${blockers.join('; ')}). No row written.`);
      return lastAttempt;
    }
    const ytdRealized = getYtdRealizedTotal();
    insertDailySnapshots(snapshot, ytdRealized);
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(snapshot.timestamp);
    const nav = snapshot.allocation.total.value;
    lastAttempt = { at, status: 'saved', date, nav, blockers };
    console.log(`[snapshot] Saved ${date} — NAV ${Math.round(nav)}${force && blockers.length ? ` (forced; ${blockers.join('; ')})` : ''}.`);
    return lastAttempt;
  } catch (err) {
    lastAttempt = { at, status: 'error', blockers: [], detail: String(err) };
    console.error('[snapshot] Failed:', err);
    return lastAttempt;
  }
}

/**
 * Schedule daily portfolio snapshot at 10:00 PM ET, every day.
 * Runs 7 days/week so weekend crypto moves are captured (equities/futures just
 * carry their last close). The America/New_York timezone tracks DST, so it's
 * 10 PM Eastern wall-clock year-round (EDT in summer, EST in winter).
 *
 * 1. Fetch current positions + balances from all accounts
 * 2. Write per-account rows to daily_snapshots
 * 3. Write portfolio-level row to portfolio_snapshots
 * 4. Include running YTD realized P&L from closed_trades
 */
export function startSnapshotScheduler(): void {
  // cron: minute hour * * day-of-week  → 10:00 PM ET, every day
  task = schedule('0 22 * * *', () => { void runSnapshot(false); }, {
    timezone: 'America/New_York',
  });

  console.log('[snapshot] Scheduler started — snapshots at 10:00 PM ET, daily.');

  // Sync closed trades on a session-aware cadence. The Daytrade P&L tile reads
  // closed_trades, so during the session a 30-minute lag meant a round trip you
  // just closed didn't appear — the figure is intraday, the pipeline feeding it
  // shouldn't be half-hourly. A full sync re-imports the year from both brokers
  // and re-runs LIFO matching in ~2.5s, well inside Schwab's 120 req/min, so
  // the tighter cadence is cheap. One timer ticks at the fast rate and gates
  // itself, rather than two timers racing the same re-import.
  const TICK_MS = 2 * 60 * 1000;
  const OFF_HOURS_MS = 30 * 60 * 1000;
  // index.ts runs a sync at boot; start the off-hours clock from now so the
  // first tick doesn't immediately repeat it.
  lastTradeSync = Date.now();
  tradeSyncInterval = setInterval(async () => {
    const due = isRegularSession() || Date.now() - lastTradeSync >= OFF_HOURS_MS;
    if (!due) return;
    try {
      lastTradeSync = Date.now();
      const n = await syncClosedTradesShared();
      if (n !== lastTradeCount) {
        const delta = lastTradeCount < 0 ? '' : ` (${n > lastTradeCount ? '+' : ''}${n - lastTradeCount})`;
        console.log(`[trade-sync] Periodic sync: ${n} trades in book${delta}`);
        lastTradeCount = n;
      }
    } catch (err) {
      console.warn('[trade-sync] Periodic sync failed:', String(err));
    }
  }, TICK_MS);
  console.log('[trade-sync] Periodic sync every 2 min during RTH, else every 30 min.');
}

/** Take a snapshot immediately, forced past the completeness guard (manual trigger). */
export async function takeSnapshotNow(): Promise<SnapshotAttempt> {
  return runSnapshot(true);
}

export function stopSnapshotScheduler(): void {
  if (task) {
    task.stop();
    task = null;
  }
  if (tradeSyncInterval) {
    clearInterval(tradeSyncInterval);
    tradeSyncInterval = null;
  }
}
