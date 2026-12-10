/**
 * Playbook Phase 4: the nightly job (contract §4). Two runs a session, each a
 * fixed list of steps logged in playbook_runs (runs.ts):
 *  - post-close, 17:20 ET on trading days (after the 17:00 CME close and the
 *    17:15 futures bar settle, C14): sync → bars → inbox (with the open
 *    trades' marks, C8) → stats → post-close (the checklist's section H) →
 *    summary (the playbook-nightly alert, one per session);
 *  - evening, after each JACK pipeline run (≈ 20:10–20:20 ET): bars → the
 *    section H refresh → tomorrow's candidates (C16).
 * A 5-minute tick catches up what a sleeping or restarted backend missed: at
 * most 10 sessions back, never before the floor, never today's post-close
 * before 17:20. One run at a time; a failed step never stops the next. Every
 * outside call goes through `deps` (setNightlyDeps), so tests make none. The
 * job writes only its log, computed summaries, the checklist's
 * review_auto_json and the alert: never a trader's field. Nothing here
 * places, changes or cancels an order.
 */
import crypto from 'crypto';
import { schedule, type ScheduledTask } from 'node-cron';
import { emitAlert, relayStatus, relaysToWebhook } from '../alerts/engine';
import { isAuthenticated as tsIsAuthenticated } from '../brokers/tradestation/auth';
import { isConnectionHealthy as schwabIsHealthy } from '../brokers/schwab/auth';
import { isBuilding as dailyFiveIsBuilding, readySession as dailyFiveReadySession } from '../daily-five';
import { getDb } from '../db/schema';
import { getSetting } from '../db/settings';
import { syncClosedTradesShared } from '../history/trade-sync';
import { getScanProgress } from '../ideas/scanner';
import { getPipelineProgress, onPipelineComplete } from '../jack/pipeline';
import { broadcastMessage } from '../server/ws';
import { etWallOf, etWallToUtcIso, etWallToUtcMs } from '../util/et-wall';
import { etClock, etDateOf, etToday, futuresSessionOf, isTradingDay, nextTradingDay, prevTradingDay } from '../util/market-hours';
import { computeCandidates } from './candidates';
import { captureInFlight, captureSession } from './chart-capture';
import type { CaptureResult } from './chart-types';
import { bodyObject, cleanDate, cleanEnum } from './fields';
import { computePostClose, writePostClose } from './post-close';
import {
  beginStep, doneSessions, endStep, getRun, markInterruptedRuns, previousDecay, previousMarks, sessionMarks, type RunRef,
} from './runs';
import type {
  BarsStepSummary, CandidateList, DecayFlag, InboxStepSummary, MtmNote, NightlyRun, NightlyStatus, NightlyWsMessage, PostCloseStepSummary,
  RunJob, RunStepName, RunStepStatus, RunTrigger, StatsStepSummary, StepSummary, SummaryStepSummary, SyncStepSummary,
} from './run-types';
import { statsOverview } from './stats-data';
import type { StatsOverview } from './stats-types';
import { dayLabel, nightlySummaryText } from './summary';
import type { MarkIndex, TradeSummary } from './trade-types';
import { getInbox, listTrades, loadMarks } from './trades-data';
import { PlaybookError } from './types';

// ── Constants and the floor (§4.2) ──

export const POST_CLOSE_HHMM = '17:20';
export const NIGHTLY_FIRST_SESSION = '2026-11-23';
export const CATCH_UP_SESSIONS = 10;
export const NIGHTLY_SCHEDULE: readonly string[] = [
  '20 17 * * 1-5 post-close (trading days)',
  'after each JACK pipeline run: evening (candidates for the next session)',
  'every 5 min (first 4 min after start): catch-up',
];
/** The earliest session a manual run may name: where stored fills begin (FILL_HISTORY_START, src/history/trade-sync.ts). */
export const MANUAL_FIRST_SESSION = '2026-01-01';
/** A catch-up run that starts in [23:00, 07:00) ET keeps its alert in-app (relay: false). */
export const QUIET_FROM_MIN = 23 * 60;
export const QUIET_TO_MIN = 7 * 60;
/** The evening run's bars step for today's session starts no earlier than this (equity 1-minute bars settle at 20:05, bars.ts:211). */
export const EVENING_BARS_HHMM = '20:06';

const POST_CLOSE_MIN = 17 * 60 + 20;
/** 17:20–17:25 is the cron's: the tick leaves today's post-close to it, so a normal evening's run reads 'cron'. */
const CRON_WINDOW_END_MIN = POST_CLOSE_MIN + 5;
const TICK_FIRST_MS = 4 * 60_000;
const TICK_EVERY_MS = 5 * 60_000;
const MAX_OPEN_MARKS = 50;

/** No automatic run (cron, catch-up, pipeline) for a session before this: max(playbookInboxFrom, NIGHTLY_FIRST_SESSION). Manual runs don't read it (§4.9). */
export function nightlyFloor(): string {
  const from = getSetting('playbookInboxFrom');
  return typeof from === 'string' && from > NIGHTLY_FIRST_SESSION ? from : NIGHTLY_FIRST_SESSION;
}

// ── The deps seam (§4.3) ──

export interface NightlyDeps {
  /** syncClosedTradesShared (src/history/trade-sync.ts:130). */
  sync(): Promise<number>;
  /** captureInFlight (§3.4). */
  captureInFlight(): Promise<unknown> | null;
  /** captureSession (src/playbook/chart-capture.ts:86). */
  capture(session: string): Promise<CaptureResult>;
  /** loadMarks(8000) (src/playbook/trades-data.ts:463). */
  marks(): Promise<MarkIndex | null>;
  tsAuthed(): boolean;
  /** isConnectionHealthy (src/brokers/schwab/auth.ts:124): a token whose 7-day refresh token is still live. NOT isAuthenticated (:113), which stays true on a dead token. */
  schwabAuthed(): boolean;
  /** readySession (src/daily-five/index.ts:35): the newest session both scanned and piped. */
  readySession(): string | null;
  /**
   * An Idea Engine scan or a JACK pipeline run is in progress (getScanProgress / getPipelineProgress).
   * readySession reads the last finished runs only: after a restart's catch-up pipeline (bar date today), it
   * names today the moment tonight's scan finishes, while the post-scan pipeline is still running and before
   * the Daily Five has begun building. The scheduled evening run waits for both.
   */
  upstreamRunning(): boolean;
  /** isBuilding (src/daily-five/index.ts:153). */
  dailyFiveBuilding(): boolean;
  /** statsOverview (B, §3.10). */
  stats(now: Date): StatsOverview;
  /** emitAlert (src/alerts/engine.ts:52). */
  emit: typeof emitAlert;
  /** null when a playbook-nightly alert would reach the phone relay; else why not. */
  phoneRelay(): string | null;
  /** The timer the evening bars step waits on (default: setTimeout). Tests pass one that records and resolves at once. */
  sleep(ms: number): Promise<void>;
  /** Waits: a running capture (10 min), the Daily Five build (15 min), the Daily Five poll (15 s). */
  waits: { captureMs: number; dailyFiveMs: number; pollMs: number };
}

const REAL_DEPS: NightlyDeps = {
  sync: () => syncClosedTradesShared(),
  captureInFlight: () => captureInFlight(),
  capture: (session) => captureSession(session),
  marks: () => loadMarks(8000),
  tsAuthed: () => tsIsAuthenticated(),
  schwabAuthed: () => schwabIsHealthy(),
  readySession: () => dailyFiveReadySession(),
  upstreamRunning: () => getScanProgress().running || getPipelineProgress().running,
  dailyFiveBuilding: () => dailyFiveIsBuilding(),
  stats: (now) => statsOverview(now),
  // Closures, never a binding read at load: this module may sit inside an import cycle (round-trips, CLAUDE.md).
  emit: (input) => emitAlert(input),
  phoneRelay: () => {
    if (!relayStatus().configured) return 'no ALERT_WEBHOOK_URL';
    if (!relaysToWebhook('playbook-nightly')) return 'playbook-nightly is not in ALERT_WEBHOOK_KINDS';
    return null;
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms))),
  waits: { captureMs: 10 * 60_000, dailyFiveMs: 15 * 60_000, pollMs: 15_000 },
};

let deps: NightlyDeps = REAL_DEPS;

/** Tests: replace some of the outside calls; null restores the real ones. */
export function setNightlyDeps(partial: Partial<NightlyDeps> | null): void {
  deps = partial ? { ...REAL_DEPS, ...partial, waits: { ...REAL_DEPS.waits, ...(partial.waits ?? {}) } } : REAL_DEPS;
}

/** The calls in force (candidates.ts waits on the Daily Five through them). */
export function nightlyDeps(): NightlyDeps {
  return deps;
}

// ── Pure time logic (§4.4) ──

/**
 * The instant the session's checks are read at: `now` until 17:20 ET on the
 * session, then 17:20 ET on it, so the evening refresh made the same night
 * reads exactly what a run made the next morning does. From 18:00
 * futuresSessionOf is the next session, whose evening futures entries
 * discipline would count among the day's "entries after" the stop or the
 * giveback; at 17:20 it is still the session. The day's equity entries are
 * picked by ET date, not by time, so after-hours fills stored since still count.
 */
export function sessionAsOf(session: string, now: Date): Date {
  const cut = etWallToUtcMs(session, POST_CLOSE_HHMM);
  return session === etToday(now) && now.getTime() < cut ? now : new Date(cut);
}

/** ET minutes of `now` in [23:00, 24:00) or [00:00, 07:00). */
export function inQuietHours(now: Date): boolean {
  const { minutes } = etClock(now);
  return minutes >= QUIET_FROM_MIN || minutes < QUIET_TO_MIN;
}

/**
 * Post-close sessions due at `now`, oldest first, and the latest of them:
 * from today once it is a trading day past 17:20 ET (else the trading day
 * before), back at most CATCH_UP_SESSIONS trading days and never below the
 * floor, less those done.
 */
export function postCloseDue(now: Date, done: Set<string>, floor: string): { sessions: string[]; latest: string | null } {
  const { ymd, minutes } = etClock(now);
  const d0 = isTradingDay(ymd) && minutes >= POST_CLOSE_MIN ? ymd : prevTradingDay(ymd);
  const sessions: string[] = [];
  let d = d0;
  for (let i = 0; i < CATCH_UP_SESSIONS && d >= floor; i++) {
    if (!done.has(d)) sessions.unshift(d);
    d = prevTradingDay(d);
  }
  return { sessions, latest: sessions.includes(d0) ? d0 : null };
}

export interface NightlyState {
  postCloseDone: Set<string>;
  eveningDone: Set<string>;
  readySession: string | null;
  floor: string;
  running: boolean;
}
export type NightlyAction =
  | { job: 'post-close'; session: string; latest: boolean }
  | { job: 'evening'; session: string };

/**
 * What the 5-minute tick does at `now`: the due post-close runs oldest first
 * (today's left to the cron while it is in its 17:20–17:25 window), then the
 * evening run when the ready session's candidates are still ahead (an older
 * list is never computed).
 */
export function nightlyPlan(now: Date, s: NightlyState): NightlyAction[] {
  if (s.running) return [];
  const { ymd, minutes } = etClock(now);
  const due = postCloseDue(now, s.postCloseDone, s.floor);
  const out: NightlyAction[] = [];
  for (const session of due.sessions) {
    if (session === ymd && minutes >= POST_CLOSE_MIN && minutes < CRON_WINDOW_END_MIN) continue;
    out.push({ job: 'post-close', session, latest: session === due.latest });
  }
  const r = s.readySession;
  if (r && r >= s.floor && !s.eveningDone.has(r) && nextTradingDay(r) >= ymd) out.push({ job: 'evening', session: r });
  return out;
}

// ── Single flight ──

let running: { run_uid: string; job: RunJob; run_date: string; step: RunStepName | null } | null = null;
/** The run in progress (nightlySettled). */
let current: Promise<unknown> | null = null;
/** A tick pass is under way: the cron and the pipeline hook leave the next run to it. */
let ticking = false;

function claim(job: RunJob, session: string, trigger: RunTrigger, uid?: string): RunRef {
  if (running) throw new PlaybookError(409, 'a nightly run is in progress', { run_uid: running.run_uid });
  const run_uid = uid ?? crypto.randomUUID();
  running = { run_uid, job, run_date: session, step: null };
  return { run_uid, job, run_date: session, trigger };
}

async function own<T>(run: RunRef, p: Promise<T>): Promise<NightlyRun> {
  current = p;
  try {
    await p;
  } finally {
    if (running?.run_uid === run.run_uid) running = null;
    if (current === p) current = null;
  }
  return getRun(run.run_uid)!;
}

/** Resolves once the run in progress (if any) has finished: tests, after a manual run. */
export async function nightlySettled(): Promise<void> {
  while (current) await current.catch(() => {});
}

// ── Steps ──

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);
const round2 = (n: number): number => Math.round(n * 100) / 100;
const hmEt = (iso: string): string => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });

interface StepOutcome<T> { status: RunStepStatus; summary: T | null; error: string | null }

/** begin → body → end (ok, or skipped when the body says so; failed when it throws), then the WS message. Never throws. */
async function step<T extends StepSummary>(
  run: RunRef, name: RunStepName, body: (keep: (partial: T) => void) => Promise<{ summary: T; skipped?: boolean }>,
): Promise<StepOutcome<T>> {
  if (running?.run_uid === run.run_uid) running.step = name;
  const kept: { v: T | null } = { v: null };
  let id: number | null = null;
  let out: StepOutcome<T>;
  try {
    id = beginStep(run, name);
    const r = await body((partial) => { kept.v = partial; });
    out = { status: r.skipped ? 'skipped' : 'ok', summary: r.summary, error: null };
  } catch (err) {
    out = { status: 'failed', summary: kept.v, error: errText(err) };
    console.warn(`[playbook-nightly] ${run.job} ${run.run_date} ${name} failed: ${out.error}`);
  }
  if (id != null) {
    try {
      endStep(id, out.status as Exclude<RunStepStatus, 'running'>, out.summary, out.error);
    } catch (err) {
      console.warn(`[playbook-nightly] ${run.job} ${run.run_date} ${name}: the log write failed: ${errText(err)}`);
    }
  }
  const msg: NightlyWsMessage = { type: 'playbook', kind: 'nightly', run_uid: run.run_uid, job: run.job, run_date: run.run_date, step: name, status: out.status };
  try { broadcastMessage({ ...msg }); } catch { /* no clients is fine */ }
  return out;
}

/** `p`, or give up waiting after `ms` (the work behind it carries on). */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, ms)); });
  try {
    await Promise.race([p.then(() => undefined, () => undefined), late]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// sync

const fillCount = (): number => getDb().prepare('SELECT COUNT(*) FROM fills').pluck().get() as number;

/** Stored fills of the session by broker: stocks and options by ET date, futures by Globex session (D12). */
function sessionFills(session: string): SyncStepSummary['session_fills'] {
  const rows = getDb().prepare('SELECT broker, asset_type, time, et_date FROM fills WHERE et_date BETWEEN ? AND ?')
    .all(prevTradingDay(session), session) as { broker: string; asset_type: string; time: string | null; et_date: string }[];
  const out = { tradestation: 0, schwab: 0 };
  for (const r of rows) {
    const s = r.asset_type === 'future' ? futuresSessionOf(r.time ?? r.et_date) : r.et_date;
    if (s !== session) continue;
    if (r.broker === 'tradestation') out.tradestation++;
    else if (r.broker === 'schwab') out.schwab++;
  }
  return out;
}

function lastFills(): SyncStepSummary['last_fill_at'] {
  const rows = getDb().prepare(`SELECT broker, MAX(time) AS t FROM fills WHERE broker IN ('tradestation','schwab') GROUP BY broker`)
    .all() as { broker: string; t: string | null }[];
  const at = (b: string) => rows.find((r) => r.broker === b)?.t ?? null;
  return { tradestation: at('tradestation'), schwab: at('schwab') };
}

/** One per broker not connected: the sync can't fetch its fills, and swallows that error (trade-sync.ts:99-110). */
function brokerWarnings(ts: boolean, schwab: boolean, last: SyncStepSummary['last_fill_at']): string[] {
  const out: string[] = [];
  for (const [ok, name, at] of [[ts, 'TradeStation', last.tradestation], [schwab, 'Schwab', last.schwab]] as const) {
    if (ok) continue;
    out.push(at
      ? `${name} not connected: fills since its newest stored one (${dayLabel(etDateOf(at) ?? at.slice(0, 10))} ${hmEt(at)} ET) may be missing`
      : `${name} not connected: its fills may be missing`);
  }
  return out;
}

async function syncStep(session: string, reuse: SyncStepSummary | null | undefined): Promise<SyncStepSummary> {
  // One sync per catch-up pass: the later sessions keep its counts and re-read only their own.
  if (reuse) return { ...reuse, reused: true, session_fills: sessionFills(session), last_fill_at: lastFills() };
  const before = fillCount();
  const closed = await deps.sync();
  const last = lastFills();
  const ts = deps.tsAuthed();
  const schwab = deps.schwabAuthed();
  return {
    closed_trades: closed, fills_before: before, fills_after: fillCount(), session_fills: sessionFills(session), last_fill_at: last,
    ts_authed: ts, schwab_authed: schwab, reused: false, warnings: brokerWarnings(ts, schwab, last),
  };
}

// bars

/** The Phase 2 capture for the session, after any capture already running (a 409 meanwhile: wait once more, retry once). */
async function barsStep(session: string, waitedBefore = 0): Promise<{ summary: BarsStepSummary; skipped: boolean }> {
  let waited = waitedBefore;
  const waitRunning = async () => {
    const p = deps.captureInFlight();
    if (!p) return;
    const t0 = Date.now();
    await within(p, deps.waits.captureMs);
    waited += Date.now() - t0;
  };
  await waitRunning();
  let r: CaptureResult;
  try {
    r = await deps.capture(session);
  } catch (err) {
    if (!(err instanceof PlaybookError && err.status === 409)) throw err;
    await waitRunning();
    r = await deps.capture(session);
  }
  const deferred = Math.max(0, r.targets - r.fetched - r.cached - r.failed.length);
  return { summary: { ...r, deferred, waited_ms: waited }, skipped: !!r.skipped };
}

// inbox

/** Trading sessions from `from` to `to`, both counted (0 when `from` is later). */
function sessionsBetween(from: string, to: string): number {
  let n = 0;
  for (let d = from; d <= to && n < 5000; d = nextTradingDay(d)) n++;
  return n;
}

function noteOf(t: TradeSummary, session: string, marks: MarkIndex | null): string | null {
  if (!marks) return 'not marked: the dashboard prices were unavailable';
  if (!t.mark) return 'not marked: no dashboard price for it';
  const d = etDateOf(t.mark.at);
  return d && d > session ? `marked ${etWallOf(Date.parse(t.mark.at)).slice(11, 16)} ET, after the session` : null;
}

function mtmNotes(open: TradeSummary[], session: string, marks: MarkIndex | null): MtmNote[] {
  const prev = previousMarks(session);
  const notes = open.map((t): MtmNote => {
    const unrealized = t.mark?.unrealized ?? null;
    const before = prev.get(t.key)?.unrealized ?? null;
    return {
      trade_key: t.key, display: t.display, account_tag: t.account_tag, ticker: t.ticker, direction: t.direction, timeframe: t.timeframe,
      opened_session: t.session, sessions_held: sessionsBetween(t.session, session), open_qty: t.open_qty, avg_entry: t.avg_entry,
      mark_price: t.mark?.price ?? null, unrealized, r: t.r_provisional ? t.r : null, marked_at: t.mark?.at ?? null,
      change: unrealized != null && before != null ? round2(unrealized - before) : null,
      note: noteOf(t, session, marks),
    };
  });
  notes.sort((a, b) => (a.unrealized == null ? 1 : 0) - (b.unrealized == null ? 1 : 0)
    || Math.abs(b.unrealized ?? 0) - Math.abs(a.unrealized ?? 0) || a.trade_key.localeCompare(b.trade_key));
  return notes.slice(0, MAX_OPEN_MARKS);
}

async function inboxStep(session: string, latest: boolean): Promise<{ summary: InboxStepSummary; rows: TradeSummary[] }> {
  const marks = latest ? await deps.marks() : null;
  const rows = listTrades({ from: session, to: session, limit: 2000 }, { marks }).trades;
  const opened = rows.filter((t) => t.session === session);
  const closed = rows.filter((t) => t.status === 'closed' && t.close_session === session);
  const counted = closed.filter((t) => !t.flags.includes('exercised'));
  const withR = closed.filter((t) => t.r != null);
  const inbox = getInbox({ marks: null });
  // Opened by the session and still open: a trade of a later session (an evening futures entry before a
  // same-evening catch-up, a pre-market buy before a next-morning one) is never the session's.
  const open = listTrades({ status: 'open', limit: 2000 }, { marks }).trades.filter((t) => t.session <= session);
  const marked = open.filter((t) => t.mark);
  return {
    rows,
    summary: {
      session,
      trades: new Set([...opened, ...closed].map((t) => t.key)).size,
      opened: opened.length,
      closed: closed.length,
      need_review: closed.filter((t) => t.review_state === 'inbox').length,
      inbox_total: inbox.counts.inbox,
      net: round2(counted.reduce((s, t) => s + t.net, 0)),
      exercised_left_out: closed.length - counted.length,
      r_sum: withR.length ? round2(withR.reduce((s, t) => s + t.r!, 0)) : null,
      r_count: withR.length,
      open: open.length,
      open_unrealized: marked.length ? round2(marked.reduce((s, t) => s + t.mark!.unrealized, 0)) : null,
      open_marks: latest ? mtmNotes(open, session, marks) : [],
      unpaired: inbox.unpaired.filter((u) => u.session === session).length,
      orphan_reviews: inbox.orphans.length,
      // Only when there is an open trade to mark: with none, "not marked" would describe nothing.
      note: !open.length ? null
        : latest ? (marks ? null : 'open trades not marked: the dashboard prices were unavailable') : 'open trades not marked: caught up after the session',
    },
  };
}

// stats

function statsStep(session: string, now: Date): { summary: StatsStepSummary; skipped: boolean } {
  // A's own count, so the step doesn't lean on the stats module beyond statsOverview.
  const setups = getDb().prepare('SELECT COUNT(*) FROM rc_setups WHERE active = 1').pluck().get() as number;
  if (!setups) return { summary: { setups: 0, with_observations: 0, decay: [], note: 'no setups yet' }, skipped: true };
  // The setups in use only: the overview also lists retired setups with observations (the Setups list's
  // "show retired"), and one retired because it decayed must not be flagged every session from then on.
  const live = deps.stats(now);
  const active = live.setups.filter((s) => s.active === 1);
  const before = previousDecay(session);
  const decay: DecayFlag[] = active.filter((s) => s.decay.status === 'decay').map((s) => ({
    setup_id: s.setup_id, name: s.name, reason: s.decay.reason ?? '', small_sample: s.decay.small_sample,
    basis: s.decay.basis ?? 'usd', new: !before.has(s.setup_id),
  }));
  return { summary: { setups, with_observations: active.filter((s) => s.stats.n > 0).length, decay, note: live.note }, skipped: false };
}

// ── The post-close run (§4.5) ──

/** The post-close run of `session`: one run_uid, six steps in order, each logged. */
export async function runPostClose(
  session: string,
  opts: { trigger: RunTrigger; latest: boolean; now?: Date; reuseSync?: SyncStepSummary | null; runUid?: string },
): Promise<NightlyRun> {
  const run = claim('post-close', session, opts.trigger, opts.runUid);
  return own(run, postCloseSteps(run, session, opts));
}

async function postCloseSteps(
  run: RunRef, session: string, opts: { trigger: RunTrigger; latest: boolean; now?: Date; reuseSync?: SyncStepSummary | null },
): Promise<void> {
  const t0 = Date.now();
  const clock = () => opts.now ?? new Date();
  const caughtUp = session < etToday(clock());
  // Quiet hours are judged when the run starts (a restart at 00:30 would otherwise sound the phone).
  const quiet = opts.trigger === 'catch-up' && inQuietHours(clock());

  const sync = await step<SyncStepSummary>(run, 'sync', async () => ({ summary: await syncStep(session, opts.reuseSync) }));
  const bars = await step<BarsStepSummary>(run, 'bars', () => barsStep(session));
  let rows: TradeSummary[] | undefined;
  const inbox = await step<InboxStepSummary>(run, 'inbox', async () => {
    const r = await inboxStep(session, opts.latest);
    rows = r.rows;
    return { summary: r.summary };
  });
  const stats = await step<StatsStepSummary>(run, 'stats', async () => statsStep(session, clock()));
  // The session's marks as every reader takes them (sessionMarks): this run's own on the 17:20 run, while a
  // manual re-run made later keeps the scheduled run's (its own are that moment's prices). A run that isn't the
  // latest marks nothing: it takes an earlier run's notes when there are some, else null (the open part isn't known).
  const known = sessionMarks(session);
  const marks = opts.latest || known?.length ? known : null;
  const post = await step<PostCloseStepSummary>(run, 'post-close', async (keep) => {
    const now = clock();
    const auto = computePostClose(session, { asOf: sessionAsOf(session, now), now, rows, marks });
    keep({ written: false, checklist_session_id: null, auto });
    const w = writePostClose(session, auto);
    return { summary: { written: w.written, checklist_session_id: w.sessionId, auto }, skipped: !w.written };
  });
  const summary = await step<SummaryStepSummary>(run, 'summary', async () => {
    const { title, body } = nightlySummaryText({
      session, caughtUp,
      sync: sync.status === 'failed' ? null : sync.summary, syncError: sync.error,
      inbox: inbox.status === 'failed' ? null : inbox.summary, inboxError: inbox.error,
      stats: stats.status === 'failed' ? null : stats.summary,
      postClose: post.status === 'failed' ? null : post.summary?.auto ?? null, postCloseError: post.error,
    });
    const dedupe_key = `playbook-nightly:${session}`;
    const none = (reason: string): { summary: SummaryStepSummary; skipped: boolean } =>
      ({ summary: { sent: false, dedupe_key, alert_id: null, title, body, relay: null, relay_note: null, reason }, skipped: true });
    // A manual run never alerts and never stands in for the scheduled one.
    if (opts.trigger === 'manual') return none('manual run');
    let inApp: string | null = null;
    if (!opts.latest) inApp = 'caught up: not the latest session';
    else if (quiet) inApp = 'quiet hours (11 PM–7 AM ET)';
    // Without an in-app reason the engine's own rule decides; relay is claimed only when it will reach the phone.
    const notRelayed = inApp ? null : deps.phoneRelay();
    const row = deps.emit({
      kind: 'playbook-nightly', severity: 'info', dedupeKey: dedupe_key, title, body, tags: 'clipboard', ...(inApp ? { relay: false } : {}),
    });
    if (!row) return none('already sent');
    return { summary: { sent: true, dedupe_key, alert_id: row.id, title, body, relay: !inApp && !notRelayed, relay_note: inApp ?? notRelayed, reason: null } };
  });

  const parts = ([['sync', sync], ['bars', bars], ['inbox', inbox], ['stats', stats], ['post-close', post], ['summary', summary]] as const)
    .map(([n, s]) => `${n} ${s.status}`).join(' · ');
  console.log(`[playbook-nightly] post-close ${session} (${run.trigger}): ${parts} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
}

// ── The evening run (§4.7) ──

/** The evening run of data session `session`: bars, the section H refresh, then the next session's candidates. */
export async function runEvening(session: string, opts: { trigger: RunTrigger; now?: Date; runUid?: string }): Promise<NightlyRun> {
  const run = claim('evening', session, opts.trigger, opts.runUid);
  return own(run, eveningSteps(run, session, opts));
}

async function eveningSteps(run: RunRef, session: string, opts: { trigger: RunTrigger; now?: Date }): Promise<void> {
  const t0 = Date.now();
  const clock = () => opts.now ?? new Date();

  await step<BarsStepSummary>(run, 'bars', async () => {
    // Before 20:06 the day's equity minutes haven't settled: a capture now would skip them, and if it were
    // still running at 20:10 the chart capture's cron would skip too.
    let slept = 0;
    const now = clock();
    if (session === etToday(now)) {
      const from = etWallToUtcMs(session, EVENING_BARS_HHMM);
      if (now.getTime() < from) {
        slept = from - now.getTime();
        await deps.sleep(slept);
      }
    }
    return barsStep(session, slept);
  });
  await step<PostCloseStepSummary>(run, 'post-close', async (keep) => {
    // After-hours trades stored since 17:20 count; the open trades keep the post-close run's marks.
    const now = clock();
    const auto = computePostClose(session, { asOf: sessionAsOf(session, now), now, marks: sessionMarks(session) });
    keep({ written: false, checklist_session_id: null, auto });
    const w = writePostClose(session, auto);
    return { summary: { written: w.written, checklist_session_id: w.sessionId, auto }, skipped: !w.written };
  });
  const c = await step<CandidateList>(run, 'candidates', async () => ({ summary: await computeCandidates(session, { now: clock() }) }));

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  if (c.summary) {
    const n = c.summary.counts;
    console.log(`[playbook-nightly] evening ${session} (${run.trigger}): ${c.summary.candidates.length} candidates for ${c.summary.for_date} `
      + `(Daily Five ${n.daily_five}, ideas ${n.idea}, earnings ${n.earnings}, flow ${n.flow}, setup screens ${n.setup_screen}) in ${secs} s`);
  } else console.log(`[playbook-nightly] evening ${session} (${run.trigger}): candidates ${c.status}${c.error ? ` (${c.error})` : ''} in ${secs} s`);
}

// ── Scheduling (§4.4) ──

function stateOf(): NightlyState {
  let ready: string | null = null;
  try {
    // Nothing is ready while a scan or a pipeline runs: the Daily Five builds only once the pipeline is done.
    ready = deps.upstreamRunning() ? null : deps.readySession();
  } catch (err) { console.warn('[playbook-nightly] ready session unreadable:', errText(err)); }
  return {
    postCloseDone: doneSessions('post-close'), eveningDone: doneSessions('evening'), readySession: ready,
    floor: nightlyFloor(), running: running != null,
  };
}

/** One catch-up pass: nightlyPlan's actions one at a time; the first post-close run's sync serves the rest. */
export async function runTick(now?: Date): Promise<void> {
  if (running || ticking) return;
  ticking = true;
  try {
    const at = () => now ?? new Date();
    const actions = nightlyPlan(at(), stateOf());
    let reuse: SyncStepSummary | null = null;
    for (const a of actions) {
      if (running) break; // a manual run started between two of ours
      try {
        if (a.job === 'post-close') {
          if (doneSessions('post-close').has(a.session)) continue;
          const run = await runPostClose(a.session, { trigger: 'catch-up', latest: a.latest, now: at(), reuseSync: reuse });
          const sync = run.steps.find((s) => s.step === 'sync');
          if (!reuse && sync?.status === 'ok' && sync.summary) reuse = sync.summary as SyncStepSummary;
        } else {
          if (doneSessions('evening').has(a.session)) continue;
          await runEvening(a.session, { trigger: 'catch-up', now: at() });
        }
      } catch (err) {
        console.warn(`[playbook-nightly] catch-up ${a.job} ${a.session} failed:`, errText(err));
      }
    }
  } finally {
    ticking = false;
  }
}

let started = false;
let hooked = false;
let task: ScheduledTask | null = null;
let firstTick: NodeJS.Timeout | null = null;
let tickTimer: NodeJS.Timeout | null = null;

const tick = () => { void runTick().catch((err) => console.warn('[playbook-nightly] tick failed:', errText(err))); };

/** 17:20 ET on weekdays: today's post-close, on a trading day, unless a run or a catch-up pass is under way (the tick then picks it up). */
function cronPostClose(): void {
  const today = etToday();
  if (!isTradingDay(today) || running || ticking) return;
  if (today < nightlyFloor() || doneSessions('post-close').has(today)) return;
  void runPostClose(today, { trigger: 'cron', latest: true }).catch((err) => console.warn('[playbook-nightly] post-close cron failed:', errText(err)));
}

/** After each JACK pipeline run: the evening run when the ready session's list is due. A mid-day console run finds it done. */
function onPipeline(): void {
  if (!started || running || ticking) return;
  try {
    const action = nightlyPlan(new Date(), stateOf()).find((a) => a.job === 'evening');
    if (!action) return;
    void runEvening(action.session, { trigger: 'pipeline' }).catch((err) => console.warn('[playbook-nightly] evening run failed:', errText(err)));
  } catch (err) {
    console.warn('[playbook-nightly] pipeline hook failed:', errText(err));
  }
}

/** Idempotent. */
export function startPlaybookNightly(): void {
  if (started) return;
  started = true;
  try {
    const n = markInterruptedRuns();
    if (n) console.log(`[playbook-nightly] ${n} step(s) cut off by the last stop marked failed: the catch-up runs their sessions again`);
  } catch (err) {
    console.warn('[playbook-nightly] interrupted runs unreadable:', errText(err));
  }
  // Registered after the Daily Five's (index.ts starts it first), so its build has begun when this hook runs.
  if (!hooked) { onPipelineComplete(() => onPipeline()); hooked = true; }
  task = schedule('20 17 * * 1-5', cronPostClose, { timezone: 'America/New_York' });
  // After the Daily Five's 3-minute startup build.
  firstTick = setTimeout(() => {
    firstTick = null;
    tick();
    tickTimer = setInterval(tick, TICK_EVERY_MS);
  }, TICK_FIRST_MS);
  console.log('[playbook-nightly] Scheduled: post-close 5:20 PM ET on trading days; candidates after each JACK pipeline run; catch-up every 5 min.');
}

export function stopPlaybookNightly(): void {
  started = false;
  task?.stop();
  task = null;
  if (firstTick) clearTimeout(firstTick);
  if (tickTimer) clearInterval(tickTimer);
  firstTick = tickTimer = null;
}

/** 17:20 ET on the next trading day, today's while it is still ahead. */
function nextPostClose(now: Date): string {
  const { ymd, minutes } = etClock(now);
  const d = isTradingDay(ymd) && minutes < POST_CLOSE_MIN ? ymd : nextTradingDay(ymd);
  return etWallToUtcIso(d, POST_CLOSE_HHMM);
}

export function nightlyStatus(now: Date = new Date()): NightlyStatus {
  const floor = nightlyFloor();
  let ready: string | null = null;
  try { ready = deps.readySession(); } catch { /* shown as none */ }
  return {
    started,
    schedule: [...NIGHTLY_SCHEDULE],
    running: running ? { ...running } : null,
    next_post_close: nextPostClose(now),
    ready_session: ready,
    due: postCloseDue(now, doneSessions('post-close'), floor).sessions,
    floor,
  };
}

// ── Manual runs (§4.9) ──

/**
 * POST /api/playbook/nightly/run: validates, starts the run in the
 * background, answers at once. A manual run never alerts and never counts as
 * the session's run, so it isn't held to the floor: any trading day from
 * MANUAL_FIRST_SESSION to today (post-close), or to the ready session
 * (evening).
 */
export function startManualRun(raw: unknown, now?: Date): { run_uid: string; job: RunJob; run_date: string } {
  const at = now ?? new Date();
  const body = bodyObject(raw);
  const job = cleanEnum('job', body.job, ['post-close', 'evening'] as const) ?? 'post-close';
  const asked = cleanDate('session', body.session);
  if (running) throw new PlaybookError(409, 'a nightly run is in progress', { run_uid: running.run_uid });
  const run_uid = crypto.randomUUID();
  const failed = (err: unknown) => console.warn(`[playbook-nightly] manual ${job} run failed:`, errText(err));
  if (job === 'post-close') {
    const today = etToday(at);
    const def = postCloseDue(at, new Set(), nightlyFloor()).latest ?? (isTradingDay(today) ? today : null);
    const session = asked ?? def;
    if (!session) throw new PlaybookError(400, 'session: no session is due; name one (YYYY-MM-DD)');
    if (!isTradingDay(session)) throw new PlaybookError(400, `session: ${session} is not a trading day`);
    if (session > today) throw new PlaybookError(400, `session: ${session} is in the future`);
    if (session < MANUAL_FIRST_SESSION) throw new PlaybookError(400, `session: stored fills begin ${MANUAL_FIRST_SESSION}`);
    // The default session (the latest whose time has come) and today's, still live before 17:20, are marked at the
    // dashboard's prices: neither is caught up after the fact. A scheduled run's marks for the session win over a
    // manual run's wherever both have one (runs.ts preferredNotes): the 17:20 run's over today's earlier ones, and
    // the session's own over a "Run again" made the next morning at that morning's prices.
    void runPostClose(session, { trigger: 'manual', latest: session === def || session === today, now, runUid: run_uid }).catch(failed);
    return { run_uid, job, run_date: session };
  }
  // A data session must be a trading day: a weekend's list would read no screen members and lose Friday
  // evening's flow, and as the newest list for its for_date it would replace the real one in the morning.
  if (asked && !isTradingDay(asked)) throw new PlaybookError(400, `session: ${asked} is not a trading day`);
  if (asked && asked < MANUAL_FIRST_SESSION) throw new PlaybookError(400, `session: stored fills begin ${MANUAL_FIRST_SESSION}`);
  let ready: string | null = null;
  try { ready = deps.readySession(); } catch { /* none */ }
  const session = asked ?? ready;
  if (!session || !ready || session > ready) {
    throw new PlaybookError(409, `the Idea Engine scan and JACK pipeline haven't run for ${session ?? 'any session'}`);
  }
  void runEvening(session, { trigger: 'manual', now, runUid: run_uid }).catch(failed);
  return { run_uid, job, run_date: session };
}
