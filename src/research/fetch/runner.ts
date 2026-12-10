/**
 * The research jobs' request runner: every TradeStation request the fetch job
 * or the probe makes goes through `request`, which
 *  - stops on request (StopRequested; a stop also cuts short any wait);
 *  - waits out the pause windows (windows.ts), any other barcharts job of the
 *    backend's (`busy`) and its own throttle backoff, checking again every
 *    `pollMs`, and checks again after the spacing wait, so no attempt starts
 *    inside a window;
 *  - spaces attempt starts at least `gapMs` apart across all workers, widened
 *    after a 429 (doubled, at most maxGapMs) and decaying back slowly;
 *  - runs each attempt inside withTsBackoff with no retries of its own, so it
 *    still waits out the process-wide 429 pause other callers set, and does
 *    its retries here instead: a 429 shares a bounded pause with the other
 *    callers (extendSharedPause), waits, and goes back through the gate (a
 *    retry never runs inside a window or after a stop). After max429 429s on
 *    one request the request fails (ThrottledError) and the whole job backs
 *    off for jobBackoffMs (only the research job waits for that);
 *  - logs every attempt, 429s included, to rb_fetch_log.
 * The clock and sleep are injected, so tests run all of it on a fake clock.
 */
import { extendSharedPause, withTsBackoff } from '../../brokers/tradestation/throttle';
import { getResearchDb } from '../store/db';
import { BarFetcher, RawBar, classify, httpStatusOf } from './tradestation';
import { PAUSE_WINDOWS, Pause, PauseWindow, pauseAt } from './windows';

export interface RunnerDeps {
  fetcher: BarFetcher;
  /** Epoch ms. */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Minimum spacing between attempt starts, all workers together (the floor the widened spacing decays back to). */
  gapMs: number;
  /** The widest the spacing grows after 429s. */
  maxGapMs: number;
  /** The wait after a request's 1st, 2nd, … 429 (TradeStation's retry-after wins when it sends one). */
  backoff: number[];
  /** 429s on one request before it fails and the job backs off. */
  max429: number;
  /** How long the whole job waits after a request failed on 429s. */
  jobBackoffMs: number;
  /** Share a 429's wait with every withTsBackoff caller (extendSharedPause; tests pass a recorder). */
  sharePause: (ms: number) => void;
  /** Honour the pause windows (the fetch job does; the probe is refused in them instead). */
  pauses: boolean;
  windows: PauseWindow[];
  /** Another barcharts job in the backend that this one should wait for: its description, else null. */
  busy: () => string | null;
  /** How often a paused job looks again. */
  pollMs: number;
  job: 'fetch' | 'probe';
}

export const REQUEST_GAP_MS = 300;
export const MAX_GAP_MS = 5_000;
export const RETRY_MS = [2_000, 5_000, 15_000];
export const MAX_429 = 3;
export const JOB_BACKOFF_MS = 5 * 60_000;
export const POLL_MS = 10_000;
/** The most one research 429 adds to the process-wide pause. */
export const SHARED_PAUSE_CAP_MS = 60_000;

export const defaultRunnerDeps = (fetcher: BarFetcher, over: Partial<RunnerDeps> = {}): RunnerDeps => ({
  fetcher,
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
  gapMs: REQUEST_GAP_MS,
  maxGapMs: MAX_GAP_MS,
  backoff: RETRY_MS,
  max429: MAX_429,
  jobBackoffMs: JOB_BACKOFF_MS,
  sharePause: extendSharedPause,
  pauses: true,
  windows: PAUSE_WINDOWS,
  busy: () => null,
  pollMs: POLL_MS,
  job: 'fetch',
  ...over,
});

/** Thrown out of `request` once a stop was asked for. */
export class StopRequested extends Error {
  constructor() { super('stopped on request'); }
}

/** A request TradeStation kept answering 429; the job backs off. */
export class ThrottledError extends Error {
  constructor(n: number) { super(`TradeStation answered 429 ${n} times in a row; the job backs off`); }
}

export type Interval = '1d' | '15m' | '60m' | '240m' | '1m';

export interface RunnerState {
  /** Attempts made (a retried request counts each attempt). */
  requests: number;
  /** Attempts that came back 429. */
  throttled: number;
  inFlight: number;
  maxInFlight: number;
  paused: { until: string; reason: string } | null;
  /** The current spacing between attempt starts. */
  gapMs: number;
  /** The job's own throttle backoff, while one runs. */
  backedOffUntil: string | null;
}

const retryAfterOf = (e: unknown): number | null => {
  const s = Number((e as { response?: { headers?: Record<string, unknown> } } | null)?.response?.headers?.['retry-after']);
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
};

export class Runner {
  private stopAsked = false;
  private nextAt = 0;
  private jobPauseUntil = 0;
  private stopWaiters = new Set<() => void>();
  readonly state: RunnerState;

  constructor(readonly deps: RunnerDeps) {
    this.state = { requests: 0, throttled: 0, inFlight: 0, maxInFlight: 0, paused: null, gapMs: deps.gapMs, backedOffUntil: null };
  }

  stop(): void {
    this.stopAsked = true;
    for (const w of [...this.stopWaiters]) w();
    this.stopWaiters.clear();
  }
  get stopRequested(): boolean { return this.stopAsked; }

  /** deps.sleep, cut short by a stop. */
  private nap(ms: number): Promise<void> {
    if (this.stopAsked) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => { this.stopWaiters.delete(done); resolve(); };
      this.stopWaiters.add(done);
      this.deps.sleep(ms).then(done, done);
    });
  }

  /** A wait a job asks for (a server-error retry): cut short by a stop, which it then throws. */
  async wait(ms: number): Promise<void> {
    if (this.stopAsked) throw new StopRequested();
    await this.nap(ms);
    if (this.stopAsked) throw new StopRequested();
  }

  private pauseNow(): Pause | null {
    const nowMs = this.deps.now();
    const now = new Date(nowMs);
    if (this.deps.pauses) {
      const p = pauseAt(now, this.deps.windows);
      if (p) return p;
    }
    const other = this.deps.busy();
    if (other) return { until: new Date(nowMs + this.deps.pollMs), reason: other };
    if (this.jobPauseUntil > nowMs) return { until: new Date(this.jobPauseUntil), reason: 'TradeStation throttled the research job (429s); backing off' };
    this.state.backedOffUntil = null;
    return null;
  }

  /** Wait until fetching is allowed (throws StopRequested if a stop comes meanwhile). */
  async gate(): Promise<void> {
    for (;;) {
      if (this.stopAsked) throw new StopRequested();
      const p = this.pauseNow();
      if (!p) break;
      this.state.paused = { until: p.until.toISOString(), reason: p.reason };
      const wait = Math.max(1, Math.min(p.until.getTime() - this.deps.now(), this.deps.pollMs));
      await this.nap(wait);
    }
    this.state.paused = null;
  }

  /** The gate, then the spacing; again if a window began during the spacing wait. */
  private async slot(): Promise<void> {
    for (;;) {
      await this.gate();
      const now = this.deps.now();
      const at = Math.max(now, this.nextAt);
      this.nextAt = at + this.state.gapMs;
      if (at > now) await this.nap(at - now);
      if (this.stopAsked) throw new StopRequested();
      if (!this.pauseNow()) return;
    }
  }

  private widen(): void {
    this.state.gapMs = Math.min(this.deps.maxGapMs, Math.max(this.state.gapMs * 2, this.deps.gapMs * 2));
  }

  private relax(): void {
    this.state.gapMs = Math.max(this.deps.gapMs, Math.round(this.state.gapMs * 0.97));
  }

  /** One barcharts request: attempts through the slot, withTsBackoff and the log; 429s retried here (module header). */
  async request(wire: string, interval: Interval, params: Record<string, string>): Promise<RawBar[]> {
    let n429 = 0;
    for (;;) {
      await this.slot();
      this.state.inFlight++;
      this.state.maxInFlight = Math.max(this.state.maxInFlight, this.state.inFlight);
      let retryAfter: number | null = null;
      try {
        const bars = await withTsBackoff(() => this.attempt(wire, interval, params), []);
        this.relax();
        return bars;
      } catch (e) {
        if (httpStatusOf(e) !== 429) throw e;
        retryAfter = retryAfterOf(e);
      } finally {
        this.state.inFlight--;
      }
      n429++;
      this.state.throttled++;
      this.widen();
      const wait = Math.min(retryAfter ?? this.deps.backoff[Math.min(n429 - 1, this.deps.backoff.length - 1)] ?? 0, SHARED_PAUSE_CAP_MS);
      this.deps.sharePause(wait);
      if (n429 >= this.deps.max429) {
        this.jobPauseUntil = Math.max(this.jobPauseUntil, this.deps.now() + this.deps.jobBackoffMs);
        this.state.backedOffUntil = new Date(this.jobPauseUntil).toISOString();
        throw new ThrottledError(n429);
      }
      await this.nap(wait);
      if (this.stopAsked) throw new StopRequested();
    }
  }

  private async attempt(wire: string, interval: Interval, params: Record<string, string>): Promise<RawBar[]> {
    const startedAt = this.deps.now();
    const t0 = Date.now();
    this.state.requests++;
    try {
      const bars = await this.deps.fetcher(wire, params);
      logAttempt({ at: startedAt, job: this.deps.job, wire, interval, params, status: bars.length ? 'ok' : 'empty', http: 200, ms: Date.now() - t0, bars: bars.length, error: null });
      return bars;
    } catch (e) {
      const http = httpStatusOf(e);
      if (http === 429) {
        logAttempt({ at: startedAt, job: this.deps.job, wire, interval, params, status: '429', http, ms: Date.now() - t0, bars: null, error: 'HTTP 429' });
      } else {
        const f = classify(e);
        logAttempt({ at: startedAt, job: this.deps.job, wire, interval, params, status: f.kind, http, ms: Date.now() - t0, bars: null, error: f.message });
      }
      throw e;
    }
  }
}

interface LogRow {
  at: number; job: string; wire: string; interval: Interval; params: Record<string, string>;
  status: 'ok' | 'empty' | 'refused' | 'failed' | '429'; http: number | null; ms: number; bars: number | null; error: string | null;
}

function logAttempt(r: LogRow): void {
  try {
    getResearchDb().prepare(`
      INSERT INTO rb_fetch_log (at, job, symbol, interval, params, status, http, ms, bars, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(new Date(r.at).toISOString(), r.job, r.wire, r.interval, JSON.stringify(r.params), r.status, r.http, r.ms, r.bars, r.error);
  } catch (e) {
    console.warn('[research] could not log a request:', (e as Error).message);
  }
}
