/**
 * JACK lifecycle: the pipeline runs after each Idea Engine scan (bars are
 * fresh then), as a startup catch-up when the last run is behind the bar
 * cache, and from a fallback cron at 8:45 PM ET in case no scan ran. The
 * quote poller keeps screener prices live while a JACK window is open, and the
 * news prefetcher keeps headlines warm for held names and the digest's movers,
 * the filings watcher alerts on new SEC filings for held names, the
 * earnings calendar stays current (and alerts the morning before a held name
 * reports), a daily IV reading is recorded per name each afternoon, and held
 * names missing from the tracked universe are added automatically. SEC
 * filings across the universe become events after each pipeline run and at
 * 7:30 AM ET (filing-events.ts); morning briefs are written at 8:15 AM ET
 * (morning-briefs.ts).
 */
import { schedule, ScheduledTask } from 'node-cron';
import { getScanProgress, onScanComplete } from '../ideas/scanner';
import { lastRun } from './db';
import { completedSessionTarget, getPipelineProgress, runJackPipeline, benchmarkCalendar } from './pipeline';
import { startQuotePoller, stopQuotePoller } from './quotes';
import { refreshRowContext } from './rows';
import { positionSymbols, trackedSymbols } from './universe';
import { eventDigest } from './digest';
import { startNewsPrefetch, stopNewsPrefetch } from './news';
import { startFilingWatch, stopFilingWatch } from './filing-watch';
import { trackHoldings } from './service';
import { startAlertRules } from './alert-rules';
import { startPriceAlerts, stopPriceAlerts } from './price-alerts';
import { seedThemes } from './factors';
import { startEarnings, stopEarnings } from './earnings';
import { refreshEventStudyIfStale } from './event-study';
import { startIvRecorder, stopIvRecorder } from './iv-recorder';
import { emitAlert } from '../alerts/engine';
import { filingPassStatus, refreshFilingEvents } from './filing-events';
import { morningDue, runMorningBriefs } from './morning-briefs';

let fallback: ScheduledTask | null = null;
let filingCron: ScheduledTask | null = null;
let morningCron: ScheduledTask | null = null;
let morningStartup: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;
let holdingsTimer: NodeJS.Timeout | null = null;

/** How often to check for held names missing from the tracked universe. */
const HOLDINGS_INTERVAL_MS = 10 * 60_000;

/** Keep every held name tracked — a position opened mid-day joins within a cycle. */
function scheduleHoldings(ms: number): void {
  if (holdingsTimer) clearTimeout(holdingsTimer);
  holdingsTimer = setTimeout(() => {
    // A running pipeline is mid-way through the same bars; catch it next tick.
    const run = getPipelineProgress().running ? Promise.resolve() : trackHoldings().then(() => undefined);
    void run
      .catch((err) => console.warn('[jack] holdings tracking failed:', String(err)))
      .finally(() => scheduleHoldings(HOLDINGS_INTERVAL_MS));
  }, ms);
}

function run(trigger: string): void {
  if (getPipelineProgress().running) return;
  runJackPipeline(trigger)
    .then(() => refreshEventStudyIfStale())
    .then(() => refreshFilingEvents(`pipeline-${trigger}`))
    .catch((err) => console.warn(`[jack] ${trigger} run failed:`, String(err)));
}

function morning(trigger: string): void {
  if (!morningDue()) return;
  // Let a running filing pass finish, so overnight 8-Ks are in the briefs.
  if (filingPassStatus().running) {
    if (morningStartup) clearTimeout(morningStartup);
    morningStartup = setTimeout(() => morning(trigger), 2 * 60_000);
    return;
  }
  void runMorningBriefs(trigger);
}

/** Held names first, then the session digest's top non-held movers. */
async function newsWatchSymbols(): Promise<string[]> {
  const held = await positionSymbols();
  const digest = await eventDigest({ limit: 12 });
  return [...held, ...digest.top.map((r) => r.symbol)];
}

/** True when the newest completed session hasn't been through the pipeline. */
function behind(): boolean {
  const done = lastRun('done');
  return !done?.barDate || done.barDate < completedSessionTarget();
}

export function startJack(): void {
  onScanComplete(() => run('scan'));
  fallback = schedule('45 20 * * 1-5', () => { if (behind()) run('cron'); }, { timezone: 'America/New_York' });
  // After-hours 8-Ks in before the morning briefs; the briefs, then a catch-up for a late start.
  filingCron = schedule('30 7 * * 1-5', () => { void refreshFilingEvents('morning'); }, { timezone: 'America/New_York' });
  morningCron = schedule('15 8 * * 1-5', () => morning('cron'), { timezone: 'America/New_York' });
  morningStartup = setTimeout(() => morning('startup'), 5 * 60_000);
  startQuotePoller(trackedSymbols);
  startAlertRules();
  startPriceAlerts();
  try { seedThemes(); } catch (err) { console.warn('[jack] theme seeding failed:', String(err)); }
  startNewsPrefetch(newsWatchSymbols);
  startFilingWatch();
  startEarnings(positionSymbols, emitAlert);
  startIvRecorder();
  scheduleHoldings(15_000);
  // Heat / memberships from the last run so rows are complete before any run.
  try { refreshRowContext(benchmarkCalendar()); } catch { /* empty DB */ }
  startupTimer = setTimeout(() => {
    // An Idea Engine catch-up scan fires our hook when it finishes.
    if (getScanProgress().running) return;
    if (behind() || !lastRun('done')) run('startup');
    else void refreshEventStudyIfStale();
  }, 20_000);
  console.log('[jack] research terminal backend started (pipeline after each idea scan, fallback 8:45 PM ET; filing events 7:30 AM ET + after the pipeline; morning briefs 8:15 AM ET)');
}

export function stopJack(): void {
  fallback?.stop();
  fallback = null;
  filingCron?.stop();
  morningCron?.stop();
  filingCron = morningCron = null;
  if (morningStartup) clearTimeout(morningStartup);
  morningStartup = null;
  if (startupTimer) clearTimeout(startupTimer);
  stopQuotePoller();
  stopNewsPrefetch();
  stopFilingWatch();
  stopEarnings();
  stopIvRecorder();
  stopPriceAlerts();
  if (holdingsTimer) clearTimeout(holdingsTimer);
  holdingsTimer = null;
}
