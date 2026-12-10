/**
 * Factor Monitor snapshot: z20 per factor basket over completed sessions,
 * and the regime scores built on them.
 *
 * Bars come from the shared idea_bars cache. Symbols behind the last
 * completed session are fetched from TradeStation in the background — once
 * per session, failures retried every 10 minutes — so a cold start with
 * hundreds of new tickers doesn't hold the request; the snapshot reports
 * progress instead. Snapshots are shared for a minute and dropped when a
 * refresh lands.
 */
import { isAuthenticated } from '../brokers/tradestation/auth';
import { getBars, latestBarDate } from '../db/ideas';
import { lastCompletedSession, refreshBars } from '../ideas/bars';
import { FactorDef, loadFactorConfig } from './config';
import { factorStat, FactorStat, R20_WINDOW, Z_WINDOW } from './math';
import { headlineRegime, scoreRegimes, ScoredRegime } from './score';

/** A full z window of 20-day returns needs Z_WINDOW + R20_WINDOW closes; slack covers gaps. */
const BARS_NEEDED = Z_WINDOW + R20_WINDOW + 60;
const RETRY_EVERY_MS = 10 * 60_000;
const SNAPSHOT_TTL_MS = 60_000;

export interface FactorRow extends FactorDef, FactorStat {
  /** Tickers with no cached bars (the basket is computed from the rest). */
  missing: string[];
}

export interface FactorSnapshot {
  /** Latest session any factor has; a factor with an older asOf is stale. */
  asOf: string | null;
  factors: FactorRow[];
  regimes: ScoredRegime[];
  headline: string | null;
  problems: string[];
  computedAt: string;
  /** Background bar fetch in flight. */
  loadingBars: { done: number; total: number } | null;
}

/** The session the last refresh pass targeted, and symbols still to retry for it. */
let attemptedFor: string | null = null;
let lastAttempt = 0;
let failed: { symbol: string; error: string }[] = [];
let fetchError: string | null = null;
let loading: { done: number; total: number } | null = null;
let cached: { at: number; snap: Omit<FactorSnapshot, 'loadingBars'> } | null = null;

function startRefresh(symbols: string[]): void {
  if (loading || !isAuthenticated()) return;
  const session = lastCompletedSession();
  const newPass = session !== attemptedFor;
  if (!newPass && Date.now() - lastAttempt < RETRY_EVERY_MS) return;

  const todo = symbols.filter((s) => {
    const last = latestBarDate(s);
    return last === null || (last < session && (newPass || failed.some((f) => f.symbol === s)));
  });
  attemptedFor = session;
  lastAttempt = Date.now();
  if (todo.length === 0) {
    failed = [];
    fetchError = null;
    return;
  }

  loading = { done: 0, total: todo.length };
  refreshBars(todo, (done, total) => { loading = { done, total }; })
    .then((r) => {
      failed = r.failed;
      fetchError = null;
    })
    .catch((err) => {
      failed = todo.map((symbol) => ({ symbol, error: 'not attempted' }));
      fetchError = `Bar fetch failed: ${String(err)}`;
    })
    .finally(() => {
      loading = null;
      cached = null;
    });
}

function build(): Omit<FactorSnapshot, 'loadingBars'> {
  const { factors, regimes, problems } = loadFactorConfig();
  const symbols = [...new Set(factors.flatMap((f) => f.tickers))];
  startRefresh(symbols);

  const bars = Object.fromEntries(symbols.map((s) => [s, getBars(s, BARS_NEEDED)]));
  const rows: FactorRow[] = factors.map((f) => ({
    ...f,
    ...factorStat(f.tickers, bars),
    missing: f.tickers.filter((s) => bars[s].length === 0),
  }));
  const scored = scoreRegimes(regimes, Object.fromEntries(rows.map((r) => [r.name, r.z20])));
  // Only report failures for tickers still in the config (an edit may have fixed one).
  const stillFailing = failed.filter((f) => symbols.includes(f.symbol));
  const dates = rows.map((r) => r.asOf).filter((d): d is string => d !== null).sort();

  return {
    asOf: dates.at(-1) ?? null,
    factors: rows,
    regimes: scored,
    headline: headlineRegime(scored)?.name ?? null,
    problems: [
      ...(isAuthenticated() ? [] : ['TradeStation not signed in — z20s use cached bars']),
      ...(fetchError ? [fetchError] : stillFailing.length
        ? [`Bar fetch failed for ${stillFailing.length} symbol(s): ${stillFailing.map((f) => `${f.symbol} (${f.error})`).join(', ')}`]
        : []),
      ...problems,
    ],
    computedAt: new Date().toISOString(),
  };
}

export function getFactorSnapshot(): FactorSnapshot {
  if (!cached || Date.now() - cached.at >= SNAPSHOT_TTL_MS) cached = { at: Date.now(), snap: build() };
  return { ...cached.snap, loadingBars: loading };
}
