/**
 * Morning checklist scheduling (Playbook Phase 3): the daily session at 07:30
 * ET on trading days, its 09:25 re-read (and the AI bias when that setting is
 * on), the 09:30 lock prompt, and the weekly session Sunday 18:00 ET with its
 * 18:20 re-read once Globex has traded a while. A 5-minute tick catches up
 * what a sleeping laptop or a restart missed. Every job body is exported so
 * tests run them without startChecklist(). Research and journaling only:
 * nothing here places, changes or cancels an order.
 */
import { schedule, type ScheduledTask } from 'node-cron';
import { emitAlert, type AlertRow } from '../alerts/engine';
import { getDb } from '../db/schema';
import { getSetting } from '../db/settings';
import { etWallToUtcMs } from '../util/et-wall';
import { etClock, etToday, isTradingDay } from '../util/market-hours';
import { runAiBias } from './ai-bias';
import {
  checklistNow, createSession, dueSessions, findSessionRow, isEditable, recentRuns, recordRun, refreshingIds, refreshSession, weekOf,
} from './sessions';
import { ensureChecklistSeeded } from './templates';
import type { Bias, ChecklistKind, ChecklistRun, ChecklistStatus } from './types';

const SCHEDULE = [
  '30 7 * * 1-5 daily create',
  '25 9 * * 1-5 daily refresh (and the AI bias when checklistAutoAiBias is on)',
  '30 9 * * 1-5 lock prompt',
  '0 18 * * 0 weekly create',
  '20 18 * * 0 weekly refresh',
];
const TICK_FIRST_MS = 60_000;
const TICK_EVERY_MS = 5 * 60_000;

const BIAS_TEXT: Record<Bias, string> = { risk_on: 'risk on', neutral: 'neutral', risk_off: 'risk off' };
const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** A job that failed outright (a read's own errors are in its run). */
function failed(kind: ChecklistKind, date: string, action: ChecklistRun['action'], by: string, err: unknown): void {
  console.warn(`[checklist] ${kind} ${date} ${action} (${by}) failed:`, errText(err));
  recordRun({ kind, date, action, by, at: new Date().toISOString(), ms: 0, errors: [errText(err)] });
}

// ── Job bodies ──

/** 07:30: today's daily, or a re-read of one made earlier by "Create now" (so 06:xx readings don't stand until 09:25). */
export async function cronDailyCreate(now: Date = checklistNow()): Promise<void> {
  const today = etToday(now);
  if (!isTradingDay(today)) { console.log(`[checklist] ${today} is not a trading day: no daily checklist`); return; }
  try {
    const s = findSessionRow('daily', today);
    if (!s) await createSession('daily', today, { createdBy: 'cron', now, wait: true });
    else if (isEditable(s, now)) await refreshSession(s.id, { now, wait: true, by: 'cron' });
  } catch (err) {
    failed('daily', today, 'create', 'cron', err);
  }
}

/** 09:25: the pre-open re-read (creating the daily when the 07:30 run was missed), then the AI bias when it is switched on. */
export async function cronRefresh0925(now: Date = checklistNow()): Promise<void> {
  const today = etToday(now);
  if (!isTradingDay(today)) return;
  let id: number | null = null;
  try {
    const s = findSessionRow('daily', today);
    if (!s) id = (await createSession('daily', today, { createdBy: 'catch-up', now, wait: true })).view.id;
    else {
      id = s.id;
      if (isEditable(s, now)) await refreshSession(s.id, { now, wait: true, by: 'cron' });
    }
  } catch (err) {
    failed('daily', today, 'refresh', 'cron', err);
  }
  if (id == null || !getSetting('checklistAutoAiBias')) return;
  try {
    if (findSessionRow('daily', today)?.ai_at) return;
    await runAiBias(id, { now });
  } catch (err) {
    failed('daily', today, 'ai', 'cron', err);
  }
}

/** 09:30: the in-app prompt to lock today's plan (once a day: the alert's dedupe key). Never on the phone. */
export function lockPrompt(now: Date = checklistNow()): AlertRow | null {
  const date = etToday(now);
  const s = findSessionRow('daily', date);
  if (!s || s.locked_at) return null;
  const n = (getDb().prepare("SELECT COUNT(*) AS n FROM stocks_in_play WHERE session_id = ? AND status = 'active' AND a_list = 1").get(s.id) as { n: number }).n;
  const bias = s.user_bias ? BIAS_TEXT[s.user_bias] : null;
  const row = emitAlert({
    kind: 'checklist', severity: 'info', dedupeKey: `checklist-lock:${date}`, relay: false,
    title: "Lock today's plan",
    body: `It's 9:30. Bias ${bias ?? 'not set'}, ${n} on the A-list. Lock the checklist to commit to it (Playbook → Checklist).`,
  });
  if (row) recordRun({ kind: 'daily', date, action: 'lock-prompt', by: 'cron', at: new Date().toISOString(), ms: 0, errors: [] });
  return row;
}

/** Sunday 18:00: the coming week's weekly. */
export async function cronWeeklyCreate(now: Date = checklistNow()): Promise<void> {
  const w = weekOf(now);
  if (!w.due) { console.log(`[checklist] the weekly opens Sunday 18:00 ET (now is the week of ${w.monday})`); return; }
  try {
    await createSession('weekly', w.monday, { createdBy: 'cron', now, wait: true });
  } catch (err) {
    failed('weekly', w.monday, 'create', 'cron', err);
  }
}

/** Sunday 18:20: the weekly re-read, once the futures lines mean something (18:00:0x is the first seconds of Globex). */
export async function cronWeeklyRefresh(now: Date = checklistNow()): Promise<void> {
  const w = weekOf(now);
  const s = findSessionRow('weekly', w.monday);
  if (!s || !isEditable(s, now)) return;
  try {
    await refreshSession(s.id, { now, wait: true, by: 'cron' });
  } catch (err) {
    failed('weekly', w.monday, 'refresh', 'cron', err);
  }
}

// ── The catch-up tick ──

/** A session the tick looks at: when it was last read, whether it is locked, and whether a read of it is running now. */
export interface TickSession { refreshed_at: string | null; locked_at: string | null; reading: boolean }
export interface TickState {
  /** Today's daily session (etToday(now)), when it exists. */
  daily: TickSession | null;
  /** This week's weekly (weekOf(now).monday), when it exists. */
  weekly: TickSession | null;
}
export type TickAction =
  | { action: 'create'; kind: ChecklistKind; date: string }
  | { action: 'refresh'; kind: ChecklistKind; date: string }
  | { action: 'lock-prompt'; date: string };

/** Created, never read, and no read running: the first read was lost (a restart while it ran). */
const unread = (s: TickSession | null): s is TickSession => !!s && s.locked_at == null && s.refreshed_at == null && !s.reading;

/**
 * What the 5-minute tick does at `now` (pure): creates first, then refreshes
 * (today's daily, then this week's weekly), then the lock prompt. A refresh
 * makes up the 09:25 re-read a sleeping laptop missed (until 09:45), and reads
 * a session whose first read never finished: the record of a running read is
 * in memory only, so a restart during it leaves the session unread (today's
 * daily from 07:30 to 20:00 on a trading day; this week's weekly any time).
 */
export function tickPlan(now: Date, state: TickState): TickAction[] {
  const { ymd, minutes } = etClock(now);
  const out: TickAction[] = [];
  // 07:30–07:35 belongs to the cron, so created_by reads 'cron' on a normal morning.
  const creates = dueSessions(now, (k) => (k === 'daily' ? state.daily != null : state.weekly != null))
    .filter((c) => !(c.kind === 'daily' && minutes >= 450 && minutes < 455));
  for (const c of creates) out.push({ action: 'create', kind: c.kind, date: c.date });
  const trading = isTradingDay(ymd);
  const d = state.daily;
  // A laptop asleep at 09:25 missed the pre-open re-read: make it up until 09:45.
  const missed0925 = !!d && d.locked_at == null && !d.reading && minutes >= 565 && minutes < 585
    && (d.refreshed_at == null || Date.parse(d.refreshed_at) < etWallToUtcMs(ymd, '09:25'));
  const lostDaily = unread(d) && minutes >= 450 && minutes < 1200;
  if (trading && (missed0925 || lostDaily)) out.push({ action: 'refresh', kind: 'daily', date: ymd });
  if (unread(state.weekly)) out.push({ action: 'refresh', kind: 'weekly', date: weekOf(now).monday });
  if (trading && d && d.locked_at == null && minutes >= 570 && minutes < 960) out.push({ action: 'lock-prompt', date: ymd });
  return out;
}

function tickSession(s: { id: number; refreshed_at: string | null; locked_at: string | null } | null, reading: ReadonlySet<number>): TickSession | null {
  return s ? { refreshed_at: s.refreshed_at, locked_at: s.locked_at, reading: reading.has(s.id) } : null;
}

function tickState(now: Date): TickState {
  const reading = new Set(refreshingIds());
  return {
    daily: tickSession(findSessionRow('daily', etToday(now)), reading),
    weekly: tickSession(findSessionRow('weekly', weekOf(now).monday), reading),
  };
}

let ticking = false;

/** One tick: the plan's actions, one at a time. Exported for tests; skipped while the previous tick still runs. */
export async function checklistTick(now: Date = checklistNow()): Promise<TickAction[]> {
  if (ticking) return [];
  ticking = true;
  try {
    const plan = tickPlan(now, tickState(now));
    for (const a of plan) {
      try {
        if (a.action === 'create') await createSession(a.kind, a.date, { createdBy: 'catch-up', now, wait: true });
        else if (a.action === 'refresh') {
          const s = findSessionRow(a.kind, a.date);
          if (!s) continue;
          if (s.refreshed_at == null) console.log(`[checklist] ${a.kind} ${a.date}: first read never finished, reading now`);
          await refreshSession(s.id, { now, wait: true, by: 'catch-up' });
        } else lockPrompt(now);
      } catch (err) {
        failed(a.action === 'lock-prompt' ? 'daily' : a.kind, a.date, a.action, 'catch-up', err);
      }
    }
    return plan;
  } finally {
    ticking = false;
  }
}

// ── Start / stop ──

let tasks: ScheduledTask[] = [];
let started = false;
let firstTick: ReturnType<typeof setTimeout> | null = null;
let everyTick: ReturnType<typeof setInterval> | null = null;

/** Idempotent; only schedules the jobs (and seeds the templates, retried by the routes if that fails). */
export function startChecklist(): void {
  if (started) return;
  started = true;
  try {
    ensureChecklistSeeded();
  } catch (err) {
    console.warn('[checklist] seeding the templates failed (the routes retry):', errText(err));
  }
  const tz = { timezone: 'America/New_York' };
  tasks = [
    schedule('30 7 * * 1-5', () => { void cronDailyCreate(); }, tz),
    schedule('25 9 * * 1-5', () => { void cronRefresh0925(); }, tz),
    schedule('30 9 * * 1-5', () => { try { lockPrompt(); } catch (err) { console.warn('[checklist] lock prompt failed:', errText(err)); } }, tz),
    schedule('0 18 * * 0', () => { void cronWeeklyCreate(); }, tz),
    schedule('20 18 * * 0', () => { void cronWeeklyRefresh(); }, tz),
  ];
  const tick = () => { void checklistTick().catch((err) => console.warn('[checklist] tick failed:', errText(err))); };
  firstTick = setTimeout(() => {
    firstTick = null;
    tick();
    everyTick = setInterval(tick, TICK_EVERY_MS);
  }, TICK_FIRST_MS);
  console.log('[checklist] Scheduled: daily 7:30 AM ET (re-read 9:25, lock prompt 9:30) on trading days; weekly Sunday 6:00 PM ET (re-read 6:20); catch-up every 5 min.');
}

/** Stops the jobs and the tick; a read in flight finishes on its own. */
export function stopChecklist(): void {
  for (const t of tasks) t.stop();
  tasks = [];
  if (firstTick) clearTimeout(firstTick);
  if (everyTick) clearInterval(everyTick);
  firstTick = null;
  everyTick = null;
  started = false;
}

export function checklistStatus(): ChecklistStatus {
  let seeded = false;
  try {
    seeded = (getDb().prepare('SELECT COUNT(*) AS n FROM checklist_templates').get() as { n: number }).n >= 2;
  } catch {
    seeded = false;
  }
  return { started, seeded, schedule: SCHEDULE.slice(), refreshing: refreshingIds(), runs: recentRuns() };
}
