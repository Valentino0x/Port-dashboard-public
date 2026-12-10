/**
 * The research store's jobs inside the backend: at most one at a time (the
 * probe or a fetch), started only from the admin routes (src/server/research.ts),
 * never by a cron. TradeStation rotates its refresh token on every use and
 * withTsBackoff's pause is per process, so these calls must run here, in the
 * process that owns the token; scripts/research/bars.ts only calls the routes.
 * Neither starts while this computer is handed off or mid-transfer
 * (data/HANDOFF.json, data/TRANSFER.lock), PCC_IGNORE_HANDOFF or not.
 */
import path from 'path';
import { env } from '../../config/env';
import { barsVerifyStatus } from '../../ideas/bars';
import { describeGuard, readGuard } from '../../transfer/guard';
import { getScanProgress } from '../../ideas/scanner';
import { captureInFlight } from '../../playbook/chart-capture';
import { getMeta, getResearchDb, researchDbBytes, researchDbPath } from '../store/db';
import type { CoverageSummary } from '../store/coverage';
import { FETCH_TIERS, FetchOptions, FetchTier, JobProgress, runFetchJob } from './job';
import { PROBE_META_KEY, ProbeResult, runProbe } from './probe';
import { Runner, RunnerDeps, defaultRunnerDeps } from './runner';
import { currentTierPlan } from './tiers-data';
import type { PlannedSymbol, TierPlan } from './tiers';
import { BarFetcher, researchFetcher } from './tradestation';
import { pauseAt } from './windows';

export { FETCH_TIERS } from './job';
export type { FetchTier } from './job';

/** Test seams: the fetcher, the clock, pacing, the plan, the fixture folder. */
export interface ResearchDeps extends Partial<Omit<RunnerDeps, 'fetcher' | 'job' | 'pauses'>> {
  fetcher?: BarFetcher;
  plan?: () => PlannedSymbol[];
  factorsPath?: string;
  fixtureDir?: string | null;
}

let deps: ResearchDeps = {};

/** Tests only: replace the seams (null restores the defaults). */
export function setResearchDeps(d: ResearchDeps | null): void {
  deps = d ?? {};
}

/** A job is running (409). */
export class ResearchBusyError extends Error {}
/** The request can't run now or as asked (400; 409 for a pause window, with `until`). */
export class ResearchRefusedError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400, readonly until: string | null = null) { super(message); }
}

interface Running {
  kind: 'fetch' | 'probe';
  startedAt: string;
  options: FetchOptions | { force?: boolean };
  runner: Runner;
  progress: JobProgress | null;
  promise: Promise<void>;
}

interface LastRun {
  kind: 'fetch' | 'probe';
  startedAt: string;
  finishedAt: string;
  state: 'done' | 'stopped' | 'failed';
  error: string | null;
  options: FetchOptions | { force?: boolean };
  requests: number;
  throttled: number;
  maxInFlight: number;
  progress: JobProgress | null;
}

let running: Running | null = null;
let last: LastRun | null = null;

/** Another barcharts job of the backend's is running: the research job waits for it. */
function otherBarJobs(): string | null {
  try {
    if (getScanProgress().running) return 'the Idea Engine scan is running';
    if (barsVerifyStatus().running) return 'an idea_bars verify is running';
    if (captureInFlight()) return 'the Playbook chart capture is running';
  } catch { /* a module not ready: don't block */ }
  return null;
}

function runnerFor(fetcher: BarFetcher, job: 'fetch' | 'probe'): Runner {
  const { fetcher: _f, plan: _p, factorsPath: _fp, fixtureDir: _fd, ...over } = deps;
  return new Runner(defaultRunnerDeps(fetcher, { busy: otherBarJobs, ...over, job, pauses: job === 'fetch' }));
}

function needFetcher(): BarFetcher {
  const f = researchFetcher(deps.fetcher);
  if (!f) throw new ResearchRefusedError('TradeStation is not authorized in the backend (sign in at /auth/ts first)');
  return f;
}

const emptyProgress = (): JobProgress => ({
  phase: null, total: 0, done: 0, skipped: 0, ok: 0, failed: 0, refused: 0, empty: 0, bars: 0, heals: 0, serverWaits: 0, current: [], lastErrors: [], phases: [],
});

/**
 * Refuse while this computer is handed off or a transfer is under way: the
 * backend shouldn't be running then at all, and PCC_IGNORE_HANDOFF (read-only
 * inspection) must not let a fetch run either. The guard files sit beside the
 * main database.
 */
function assertNotHandedOff(): void {
  const g = readGuard(env.DB_PATH);
  if (!g) return;
  const what = g.kind === 'handoff' ? 'handed off' : 'in the middle of a computer transfer';
  throw new ResearchRefusedError(`this computer is ${what} (${g.file}); research jobs don't run here.${describeGuard(g)}`, 409);
}

/** Where the probe writes its raw bars: beside the research store, never inside the repo's tracked tree. */
export function probeFixtureDir(): string {
  return path.join(path.dirname(researchDbPath()), 'probe');
}

function finish(r: Running, state: LastRun['state'], error: string | null): void {
  last = {
    kind: r.kind, startedAt: r.startedAt, finishedAt: new Date(r.runner.deps.now()).toISOString(), state, error, options: r.options,
    requests: r.runner.state.requests, throttled: r.runner.state.throttled, maxInFlight: r.runner.state.maxInFlight, progress: r.progress,
  };
  running = null;
}

/** Start a fetch in the background. Throws ResearchBusyError while a job runs, ResearchRefusedError when it can't start. */
export function startFetch(opts: FetchOptions): RunningView {
  if (running) throw new ResearchBusyError(`a research ${running.kind} is already running`);
  if (!FETCH_TIERS.includes(opts.tier)) throw new ResearchRefusedError(`tier must be one of ${FETCH_TIERS.join(', ')}`);
  assertNotHandedOff();
  const fetcher = needFetcher();
  let stockTemplate: string | null | undefined = undefined;
  if (opts.tier !== 'daily') {
    const probe = getMeta<ProbeResult>(PROBE_META_KEY);
    if (!probe) throw new ResearchRefusedError('run the probe first (POST /api/research/bars/probe): the 15-minute fetch needs its depth and session-template findings');
    if (!probe.sessionTemplate?.found) {
      throw new ResearchRefusedError('the probe found no sessiontemplate that gives stocks only their regular session; 15-minute stock bars would not be regular session');
    }
    stockTemplate = probe.sessionTemplate.value;
  }
  const plan = deps.plan ? deps.plan() : currentTierPlan({ factorsPath: deps.factorsPath }).symbols;
  const runner = runnerFor(fetcher, 'fetch');
  const progress = emptyProgress();
  const r: Running = { kind: 'fetch', startedAt: new Date(runner.deps.now()).toISOString(), options: opts, runner, progress, promise: Promise.resolve() };
  running = r;
  r.promise = runFetchJob({ runner, plan, stockTemplate, progress }, opts)
    .then((res) => finish(r, res.state, res.error))
    .catch((e) => {
      console.error('[research] fetch job failed:', e);
      finish(r, 'failed', (e as Error).message ?? String(e));
    });
  return viewOf(r);
}

/** Start the probe in the background (refused inside a pause window unless forced). */
export function startProbe(opts: { force?: boolean } = {}): RunningView {
  if (running) throw new ResearchBusyError(`a research ${running.kind} is already running`);
  assertNotHandedOff();
  const fetcher = needFetcher();
  const runner = runnerFor(fetcher, 'probe');
  if (!opts.force) {
    const p = pauseAt(new Date(runner.deps.now()), runner.deps.windows);
    if (p) throw new ResearchRefusedError(`inside the ${p.reason} window; run it after ${p.until.toISOString()}, or pass force`, 409, p.until.toISOString());
  }
  const r: Running = { kind: 'probe', startedAt: new Date(runner.deps.now()).toISOString(), options: opts, runner, progress: null, promise: Promise.resolve() };
  running = r;
  r.promise = runProbe(runner, { fixtureDir: deps.fixtureDir === undefined ? probeFixtureDir() : deps.fixtureDir })
    .then(() => finish(r, runner.stopRequested ? 'stopped' : 'done', null))
    .catch((e) => {
      const stopped = runner.stopRequested;
      if (!stopped) console.error('[research] probe failed:', e);
      finish(r, stopped ? 'stopped' : 'failed', stopped ? null : (e as Error).message ?? String(e));
    });
  return viewOf(r);
}

/** Ask the running job to stop after its requests in flight; false when nothing runs. */
export function stopResearch(): boolean {
  if (!running) return false;
  running.runner.stop();
  return true;
}

/** Resolves once no job runs (tests). */
export async function researchIdle(): Promise<void> {
  while (running) await running.promise;
}

// ── Status ──

export interface RunningView {
  kind: 'fetch' | 'probe';
  state: 'running' | 'paused' | 'stopping';
  startedAt: string;
  options: FetchOptions | { force?: boolean };
  paused: { until: string; reason: string } | null;
  requests: number;
  throttled: number;
  maxInFlight: number;
  /** The current spacing between attempts (widened after 429s) and the job's own throttle backoff. */
  gapMs: number;
  backedOffUntil: string | null;
  progress: JobProgress | null;
}

function viewOf(r: Running): RunningView {
  return {
    kind: r.kind,
    state: r.runner.stopRequested ? 'stopping' : r.runner.state.paused ? 'paused' : 'running',
    startedAt: r.startedAt,
    options: r.options,
    paused: r.runner.state.paused,
    requests: r.runner.state.requests,
    throttled: r.runner.state.throttled,
    maxInFlight: r.runner.state.maxInFlight,
    gapMs: r.runner.state.gapMs,
    backedOffUntil: r.runner.state.backedOffUntil,
    progress: r.progress ? { ...r.progress, current: [...r.progress.current], lastErrors: r.progress.lastErrors.slice(0, 10) } : null,
  };
}

export interface ResearchStatus {
  db: { path: string; bytes: number };
  running: RunningView | null;
  last: LastRun | null;
  counts: {
    symbols: number;
    byTier: Record<string, number>;
    byKind: Record<string, number>;
    /** The study's status (from the daily data). */
    byStatus: Record<string, number>;
    byDailyStatus: Record<string, number>;
    byM15Status: Record<string, number>;
    daily: { symbols: number; bars: number };
    m15: { symbols: number; bars: number; done: number; months: number };
    coverage: { checked: number; closeMismatches: number; rangeViolations: number; volumeMismatches: number; barCountMismatches: number; dailyMissing: number };
    /** 15-minute series dropped and refetched (rb_heal_log). */
    heals: number;
  };
  /** The latest failed / refused / throttled requests. */
  lastErrors: { at: string; job: string; symbol: string; interval: string; status: string; http: number | null; error: string | null }[];
  /** 429s logged in the last 24 hours. */
  throttled24h: number;
  probe: ProbeSummary | null;
  plan?: TierPlan['counts'] & { excluded: number };
}

export interface ProbeSummary {
  ranAt: string;
  requests: number;
  throttled: number;
  depth: ProbeResult['depth'];
  sessionTemplate: { found: boolean; value: string | null; noParam: ProbeResult['sessionTemplate']['noParam']; explicit: ProbeResult['sessionTemplate']['explicit'] };
  m15: Record<string, { count: number; first: string | null; more: boolean | null; error?: string }>;
  native: Record<string, { count: number; matched: number | null; unmatched: number | null; mismatched: number | null; error?: string }>;
  m1: { count: number; first: string | null; more: boolean | null } | null;
  lastdate: ProbeResult['lastdate'] | null;
  fixtures: ProbeResult['fixtures'];
  errors: string[];
}

export function probeSummary(p: ProbeResult | null): ProbeSummary | null {
  if (!p) return null;
  const m15: ProbeSummary['m15'] = {};
  for (const [k, s] of Object.entries(p.m15)) m15[k] = { count: s.count, first: s.first, more: s.more, ...(s.error ? { error: s.error } : {}) };
  const native: ProbeSummary['native'] = {};
  for (const [k, n] of Object.entries(p.native)) {
    native[k] = { count: n.count, matched: n.parity?.matched ?? null, unmatched: n.parity?.unmatched ?? null, mismatched: n.parity?.mismatched ?? null, ...(n.error ? { error: n.error } : {}) };
  }
  return {
    ranAt: p.startedAt, requests: p.requests, throttled: p.throttled, depth: p.depth,
    sessionTemplate: { found: p.sessionTemplate.found, value: p.sessionTemplate.value, noParam: p.sessionTemplate.noParam, explicit: p.sessionTemplate.explicit },
    m15, native, m1: p.m1 ? { count: p.m1.count, first: p.m1.first, more: p.m1.more } : null, lastdate: p.lastdate ?? null, fixtures: p.fixtures, errors: p.errors,
  };
}

const countBy = (rows: { k: string | null; n: number }[]): Record<string, number> =>
  Object.fromEntries(rows.map((r) => [r.k ?? 'daily-only', r.n]));

/**
 * The status the route and the CLI poll. Everything comes from rb_symbols
 * (bar counts are its summaries), plus COUNT(*) of rb_m15 (answered from the
 * primary key's index) and small reads of the logs: no blob table is scanned,
 * so the cost is O(symbols) however many bars are stored.
 */
export function researchStatus(opts: { plan?: boolean } = {}): ResearchStatus {
  const db = getResearchDb();
  const one = <T>(sql: string, ...a: unknown[]) => db.prepare(sql).get(...a) as T;
  const all = <T>(sql: string, ...a: unknown[]) => db.prepare(sql).all(...a) as T[];
  let cov = { checked: 0, closeMismatches: 0, rangeViolations: 0, volumeMismatches: 0, barCountMismatches: 0, dailyMissing: 0 };
  for (const r of all<{ coverage: string }>('SELECT coverage FROM rb_symbols WHERE coverage IS NOT NULL')) {
    try {
      const c = JSON.parse(r.coverage) as CoverageSummary;
      cov = {
        checked: cov.checked + 1,
        closeMismatches: cov.closeMismatches + (c.m15?.closeMismatches ?? 0),
        rangeViolations: cov.rangeViolations + (c.m15?.rangeViolations ?? 0),
        volumeMismatches: cov.volumeMismatches + (c.m15?.volumeMismatches ?? 0),
        barCountMismatches: cov.barCountMismatches + (c.m15?.barCountMismatches ?? 0),
        dailyMissing: cov.dailyMissing + (c.daily?.missing ?? 0),
      };
    } catch { /* a bad row: skip */ }
  }
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const out: ResearchStatus = {
    db: { path: researchDbPath(), bytes: researchDbBytes() },
    running: running ? viewOf(running) : null,
    last,
    counts: {
      symbols: one<{ n: number }>('SELECT COUNT(*) AS n FROM rb_symbols').n,
      byTier: countBy(all('SELECT tier AS k, COUNT(*) AS n FROM rb_symbols GROUP BY tier')),
      byKind: countBy(all('SELECT kind AS k, COUNT(*) AS n FROM rb_symbols GROUP BY kind')),
      byStatus: countBy(all('SELECT status AS k, COUNT(*) AS n FROM rb_symbols GROUP BY status')),
      byDailyStatus: countBy(all('SELECT daily_status AS k, COUNT(*) AS n FROM rb_symbols GROUP BY daily_status')),
      byM15Status: countBy(all('SELECT m15_status AS k, COUNT(*) AS n FROM rb_symbols GROUP BY m15_status')),
      daily: one('SELECT COALESCE(SUM(daily_count > 0), 0) AS symbols, COALESCE(SUM(daily_count), 0) AS bars FROM rb_symbols'),
      m15: {
        ...one<{ symbols: number; bars: number; done: number }>('SELECT COALESCE(SUM(m15_count > 0), 0) AS symbols, COALESCE(SUM(m15_count), 0) AS bars, COALESCE(SUM(m15_done = 1 AND m15_count > 0), 0) AS done FROM rb_symbols'),
        months: one<{ n: number }>('SELECT COUNT(*) AS n FROM rb_m15').n,
      },
      coverage: cov,
      heals: one<{ n: number }>('SELECT COUNT(*) AS n FROM rb_heal_log').n,
    },
    lastErrors: all("SELECT at, job, symbol, interval, status, http, error FROM rb_fetch_log WHERE status NOT IN ('ok', 'empty') ORDER BY id DESC LIMIT 20"),
    throttled24h: one<{ n: number }>("SELECT COUNT(*) AS n FROM rb_fetch_log WHERE status = '429' AND at >= ?", since).n,
    probe: probeSummary(getMeta<ProbeResult>(PROBE_META_KEY)),
  };
  if (opts.plan) {
    const p = deps.plan ? { symbols: deps.plan(), excluded: [] as TierPlan['excluded'] } : currentTierPlan({ factorsPath: deps.factorsPath });
    const symbols = p.symbols;
    const byKind: Record<string, number> = {};
    for (const s of symbols) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
    out.plan = {
      daily: symbols.length, t1: symbols.filter((s) => s.tier === 't1').length, t2: symbols.filter((s) => s.tier === 't2').length,
      byKind, excluded: p.excluded.length,
    };
  }
  return out;
}
