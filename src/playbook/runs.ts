/**
 * Playbook Phase 4: the nightly job's log (playbook_runs, contract §4.1). One
 * row per step of a run, written as the step starts and again as it ends, so
 * a step's row is visible while it runs. summary_json holds the step's result
 * (run-types.ts): the open trades' marks (C8) and tomorrow's candidates (C16)
 * are read back from it, so neither needs a table of its own. Raw SQL over
 * getDb() only: src/checklist/suggest.ts imports this module for the
 * candidates, so it imports nothing of the checklist's or the nightly's.
 * Journaling and research only: nothing here places, changes or cancels an order.
 */
import { getDb } from '../db/schema';
import {
  JOB_STEPS,
  type CandidateList, type InboxStepSummary, type MtmNote, type NightlyRun, type RunJob, type RunStatus, type RunStep,
  type RunStepName, type RunStepStatus, type RunTrigger, type StatsStepSummary, type StepSummary, type TradeMarksResponse,
} from './run-types';

export interface RunRef { run_uid: string; job: RunJob; run_date: string; trigger: RunTrigger }

/** A step cut off by a restart carries this error prefix; doneSessions doesn't count it, so the catch-up runs it again. */
export const INTERRUPTED_PREFIX = 'interrupted:';

/** The step whose end makes a job's run "done" for its session. */
const LAST_STEP: Record<RunJob, RunStepName> = { 'post-close': 'summary', evening: 'candidates' };

const MAX_RUNS = 200;
/** marksFor reads at most this many post-close inbox steps. */
const MARKS_ROWS = 400;

interface RunRow {
  id: number; run_uid: string; job: RunJob; run_date: string; trigger: RunTrigger; step: RunStepName; status: RunStepStatus;
  started_at: string; finished_at: string | null; summary_json: string | null; error: string | null;
}

function parseJson<T>(s: string | null): T | null {
  if (!s) return null;
  try { return JSON.parse(s) as T; } catch { return null; }
}

// ── Writes ──

/** INSERT the step as 'running'; returns its row id. */
export function beginStep(run: RunRef, step: RunStepName, now: Date = new Date()): number {
  const info = getDb().prepare(`
    INSERT INTO playbook_runs (run_uid, job, run_date, trigger, step, status, started_at)
    VALUES (?, ?, ?, ?, ?, 'running', ?)`).run(run.run_uid, run.job, run.run_date, run.trigger, step, now.toISOString());
  return Number(info.lastInsertRowid);
}

export function endStep(
  id: number, status: Exclude<RunStepStatus, 'running'>, summary: StepSummary | null, error: string | null, now: Date = new Date(),
): void {
  getDb().prepare('UPDATE playbook_runs SET status = ?, finished_at = ?, summary_json = ?, error = ? WHERE id = ?')
    .run(status, now.toISOString(), summary == null ? null : JSON.stringify(summary), error, id);
}

/** Every 'running' row left by a process that stopped mid-run becomes 'failed'. Called once at start; returns the rows changed. */
export function markInterruptedRuns(now: Date = new Date()): number {
  return getDb().prepare(`UPDATE playbook_runs SET status = 'failed', finished_at = COALESCE(finished_at, ?), error = ? WHERE status = 'running'`)
    .run(now.toISOString(), `${INTERRUPTED_PREFIX} the backend stopped during the run`).changes;
}

// ── Runs ──

function stepOf(r: RunRow): RunStep {
  const ms = r.finished_at ? Date.parse(r.finished_at) - Date.parse(r.started_at) : null;
  return {
    step: r.step, status: r.status, started_at: r.started_at, finished_at: r.finished_at,
    ms: ms != null && Number.isFinite(ms) ? ms : null,
    summary: parseJson<StepSummary>(r.summary_json), error: r.error,
  };
}

/** Any step running → 'running'; every step that isn't skipped failed → 'failed'; some failed → 'partial'; else 'ok'. */
export function runStatusOf(steps: Pick<RunStep, 'status'>[]): RunStatus {
  if (steps.some((s) => s.status === 'running')) return 'running';
  const ran = steps.filter((s) => s.status !== 'skipped');
  const failed = ran.filter((s) => s.status === 'failed').length;
  if (failed && failed === ran.length) return 'failed';
  return failed ? 'partial' : 'ok';
}

function runOf(rows: RunRow[]): NightlyRun {
  const first = rows[0];
  const order = JOB_STEPS[first.job];
  const steps = [...rows].sort((a, b) => order.indexOf(a.step) - order.indexOf(b.step) || a.id - b.id).map(stepOf);
  const status = runStatusOf(steps);
  const started = rows.map((r) => r.started_at).sort()[0];
  const finished = status === 'running' ? null : rows.map((r) => r.finished_at ?? '').sort().pop() || null;
  return { run_uid: first.run_uid, job: first.job, run_date: first.run_date, trigger: first.trigger, status, started_at: started, finished_at: finished, steps };
}

/** Runs newest first (by their first step's start), steps in JOB_STEPS order. limit default 30, at most 200. */
export function listRuns(q: { job?: RunJob; from?: string; to?: string; limit?: number } = {}): NightlyRun[] {
  const limit = Math.min(Math.max(Math.floor(q.limit ?? 30), 1), MAX_RUNS);
  const db = getDb();
  const uids = db.prepare(`
    SELECT run_uid FROM playbook_runs
    WHERE (? IS NULL OR job = ?) AND (? IS NULL OR run_date >= ?) AND (? IS NULL OR run_date <= ?)
    GROUP BY run_uid ORDER BY MIN(started_at) DESC, MIN(id) DESC LIMIT ?`)
    .pluck().all(q.job ?? null, q.job ?? null, q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null, limit) as string[];
  if (!uids.length) return [];
  const rows = db.prepare('SELECT * FROM playbook_runs WHERE run_uid IN (SELECT value FROM json_each(?)) ORDER BY id')
    .all(JSON.stringify(uids)) as RunRow[];
  const by = new Map<string, RunRow[]>();
  for (const r of rows) (by.get(r.run_uid) ?? by.set(r.run_uid, []).get(r.run_uid)!).push(r);
  return uids.filter((u) => by.has(u)).map((u) => runOf(by.get(u)!));
}

export function getRun(runUid: string): NightlyRun | null {
  const rows = getDb().prepare('SELECT * FROM playbook_runs WHERE run_uid = ? ORDER BY id').all(runUid) as RunRow[];
  return rows.length ? runOf(rows) : null;
}

/**
 * Sessions whose run of `job` is done: a non-manual run whose last step
 * (post-close: 'summary'; evening: 'candidates') reached ok, failed or
 * skipped, and was not cut off by a restart (its error doesn't start with
 * 'interrupted:'). So a run cut off in any step, its last included, is run
 * again by the catch-up.
 */
export function doneSessions(job: RunJob): Set<string> {
  return new Set(getDb().prepare(`
    SELECT DISTINCT run_date FROM playbook_runs
    WHERE job = ? AND step = ? AND trigger <> 'manual' AND status IN ('ok','failed','skipped')
      AND COALESCE(error, '') NOT LIKE 'interrupted:%'`).pluck().all(job, LAST_STEP[job]) as string[]);
}

// ── Reading summaries back ──

/** The newest ok 'candidates' step whose summary's for_date is `forDate` (manual runs included). A JSON that doesn't parse reads as none. */
export function candidatesFor(forDate: string): CandidateList | null {
  const json = getDb().prepare(`
    SELECT summary_json FROM playbook_runs
    WHERE job = 'evening' AND step = 'candidates' AND status = 'ok' AND json_valid(summary_json)
      AND json_extract(summary_json, '$.for_date') = ?
    ORDER BY finished_at DESC, id DESC LIMIT 1`).pluck().get(forDate) as string | undefined;
  const list = parseJson<CandidateList>(json ?? null);
  return list && Array.isArray(list.candidates) ? list : null;
}

interface InboxRun { run_date: string; trigger: RunTrigger; summary: InboxStepSummary }

/** Post-close inbox summaries, newest first. */
function inboxSteps(where: string, params: unknown[], limit: number): InboxRun[] {
  const rows = getDb().prepare(`
    SELECT run_date, trigger, summary_json FROM playbook_runs
    WHERE job = 'post-close' AND step = 'inbox' AND status = 'ok' AND ${where}
    ORDER BY finished_at DESC, id DESC LIMIT ?`).all(...params, limit) as { run_date: string; trigger: RunTrigger; summary_json: string | null }[];
  const out: InboxRun[] = [];
  for (const r of rows) {
    const s = parseJson<InboxStepSummary>(r.summary_json);
    if (s && Array.isArray(s.open_marks)) out.push({ run_date: r.run_date, trigger: r.trigger, summary: s });
  }
  return out;
}

/**
 * One session's open-trade notes as every reader takes them, from its runs
 * (newest first): per trade, the newest scheduled run's note that has a mark,
 * else the newest manual run's that has one, else the newest note at all,
 * scheduled first. A manual run made after the session (Runs → Run again the
 * next morning) marks at that moment's prices, so it never displaces the
 * scheduled run's marks: it only fills what that run couldn't mark.
 */
function preferredNotes(runs: InboxRun[]): Map<string, MtmNote> {
  const ordered = [...runs.filter((r) => r.trigger !== 'manual'), ...runs.filter((r) => r.trigger === 'manual')];
  const out = new Map<string, MtmNote>();
  for (const r of ordered) {
    for (const n of r.summary.open_marks) {
      const had = out.get(n.trade_key);
      if (!had || (had.unrealized == null && n.unrealized != null)) out.set(n.trade_key, n);
    }
  }
  return out;
}

/** Largest |unrealized| first, unmarked last (the inbox step's order). */
const byMark = (a: MtmNote, b: MtmNote): number => (a.unrealized == null ? 1 : 0) - (b.unrealized == null ? 1 : 0)
  || Math.abs(b.unrealized ?? 0) - Math.abs(a.unrealized ?? 0) || a.trade_key.localeCompare(b.trade_key);

/**
 * Each session's open-trade note for the trade, oldest first: per session,
 * the note its runs give it (preferredNotes: a caught-up run that didn't mark
 * it, or a manual run made later, leaves the scheduled run's note as it was).
 */
export function marksFor(tradeKey: string): TradeMarksResponse {
  const runs = new Map<string, InboxRun[]>();
  for (const r of inboxSteps('1 = 1', [], MARKS_ROWS)) {
    if (!r.summary.open_marks.some((n) => n.trade_key === tradeKey)) continue;
    (runs.get(r.run_date) ?? runs.set(r.run_date, []).get(r.run_date)!).push(r);
  }
  const marks: (MtmNote & { session: string })[] = [];
  for (const [session, list] of runs) {
    const note = preferredNotes(list).get(tradeKey);
    if (note) marks.push({ ...note, session });
  }
  return { trade_key: tradeKey, marks: marks.sort((a, b) => a.session.localeCompare(b.session)) };
}

/**
 * The open marks of the latest session before `session` whose post-close
 * runs recorded any, as its runs give them (preferredNotes): the base of
 * MtmNote.change.
 */
export function previousMarks(session: string): Map<string, MtmNote> {
  const latest = getDb().prepare(`
    SELECT MAX(run_date) FROM playbook_runs
    WHERE job = 'post-close' AND step = 'inbox' AND status = 'ok' AND run_date < ?
      AND (CASE WHEN json_valid(summary_json) THEN json_array_length(summary_json, '$.open_marks') END) > 0`)
    .pluck().get(session) as string | null | undefined;
  return latest ? preferredNotes(inboxSteps('run_date = ?', [latest], MARKS_ROWS)) : new Map();
}

/** The decay flags of the latest post-close stats step before `session`: the base of DecayFlag.new. */
export function previousDecay(session: string): Set<number> {
  const json = getDb().prepare(`
    SELECT summary_json FROM playbook_runs
    WHERE job = 'post-close' AND step = 'stats' AND status IN ('ok','skipped') AND summary_json IS NOT NULL AND run_date < ?
    ORDER BY run_date DESC, finished_at DESC, id DESC LIMIT 1`).pluck().get(session) as string | undefined;
  const s = parseJson<StatsStepSummary>(json ?? null);
  return new Set(Array.isArray(s?.decay) ? s!.decay.map((d) => d.setup_id) : []);
}

/**
 * The open marks FOR `session` that section H reads (the post-close run's
 * own, the evening refresh's, a manual re-run's): its post-close runs whose
 * inbox step is ok, as preferredNotes gives them, so a scheduled run's marks
 * win over a later manual run's. null when no run's inbox step is ok, or when
 * none of them marked the open trades (a caught-up session that wasn't the
 * latest: open trades but no notes).
 */
export function sessionMarks(session: string): MtmNote[] | null {
  const runs = inboxSteps('run_date = ?', [session], MARKS_ROWS);
  if (!runs.length) return null;
  const notes = [...preferredNotes(runs).values()];
  if (!notes.length && runs.some((r) => r.summary.open > 0)) return null;
  return notes.sort(byMark);
}
