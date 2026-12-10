/**
 * Nightly idea-scan scheduler: 8:00 PM ET Mon–Fri (well after the close and
 * the 4:15 snapshot), plus a startup catch-up so a machine that was off at
 * 8 PM still gets its scan when the server next boots.
 */
import { schedule, ScheduledTask } from 'node-cron';
import { activeUniverseTickers, lastCompletedScanDate } from '../db/ideas';
import { isTradingDay, prevTradingDay } from '../util/market-hours';
import { getScanProgress, runIdeaScan } from './scanner';

let task: ScheduledTask | null = null;

function etNowParts(): { ymd: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return { ymd: `${get('year')}-${get('month')}-${get('day')}`, hour: parseInt(get('hour'), 10) || 0 };
}

async function runScheduled(trigger: 'cron' | 'startup'): Promise<void> {
  if (getScanProgress().running) return;
  if (activeUniverseTickers().length === 0) {
    console.log('[ideas] universe is empty — skipping nightly scan');
    return;
  }
  try {
    const summary = await runIdeaScan(trigger);
    console.log(
      `[ideas] ${trigger} scan for ${summary.scanDate}: ${summary.hitCount} hits from ` +
      `${summary.universeCount} symbols (${summary.memoCount} memos, ` +
      `${summary.staleSymbols.length} stale, ${summary.failedSymbols.length} failed)`,
    );
  } catch (err) {
    console.error(`[ideas] ${trigger} scan failed:`, String(err));
  }
}

/** Run a catch-up scan if the last completed trading day was never scanned. */
async function catchUp(): Promise<void> {
  // The session we expect scanned: today once its 8 PM cron slot has passed,
  // otherwise the previous session. ("Most recent weekday" used to count
  // today from midnight, so a machine booting the morning after a missed
  // 8 PM scan skipped that session outright — and the shadow engine then
  // ticked all day on brackets never reconciled against its bar.)
  const { ymd, hour } = etNowParts();
  const expected = hour >= 20 && isTradingDay(ymd) ? ymd : prevTradingDay(ymd);
  const lastDone = lastCompletedScanDate();
  if (lastDone && lastDone >= expected) return;
  console.log(`[ideas] catch-up: no completed scan for ${expected} — running now`);
  await runScheduled('startup');
}

export function startIdeaScheduler(): void {
  task = schedule('0 20 * * 1-5', () => { void runScheduled('cron'); }, {
    timezone: 'America/New_York',
  });
  console.log('[ideas] nightly scan scheduled for 8:00 PM ET Mon-Fri');
  void catchUp();
}

export function stopIdeaScheduler(): void {
  task?.stop();
  task = null;
}
