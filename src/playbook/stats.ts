/**
 * Playbook Phase 4 (C5, SPEC §3.5): setup statistics over a setup's
 * observations. Pure: no database, no clock. stats-data.ts loads the
 * observations; decay.ts reads the same ones in close order.
 *
 * Context, not a test: these are the trader's own trades, few of them, with
 * no control. Grade is a breakdown that is shown, never a ranking input (the
 * edge view's rule, src/db/edge.ts): grades are given after the outcome.
 */
import { sessionOf } from '../db/trip-context';
import { etClock } from '../util/market-hours';
import type {
  EntryBucket, SetupStatsDetail, SparkPoint, StatsBucket, StatsLine, StatsObservation, Weekday,
} from './stats-types';

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null);

/** The headline line: counts, win rate, $ and R expectancy, hold. Win / loss by net when it has one, else by R. */
export function statsLine(obs: Pick<StatsObservation, 'net' | 'r' | 'hold_minutes' | 'source'>[]): StatsLine {
  let wins = 0;
  let losses = 0;
  for (const o of obs) {
    const v = o.net ?? o.r;
    if (v == null) continue;
    if (v > 0) wins++;
    else if (v < 0) losses++;
  }
  const nets = obs.map((o) => o.net).filter((x): x is number => x != null);
  const rs = obs.map((o) => o.r).filter((x): x is number => x != null);
  const holds = obs.map((o) => o.hold_minutes).filter((x): x is number => x != null);
  const winNets = nets.filter((x) => x > 0);
  const lossNets = nets.filter((x) => x < 0);
  const grossLoss = lossNets.reduce((s, x) => s + x, 0);
  return {
    n: obs.length,
    wins,
    losses,
    win_rate: obs.length ? wins / obs.length : null,
    usd_count: nets.length,
    net: nets.reduce((s, x) => s + x, 0),
    expectancy_usd: mean(nets),
    avg_win_usd: mean(winNets),
    avg_loss_usd: mean(lossNets),
    profit_factor: lossNets.length ? winNets.reduce((s, x) => s + x, 0) / -grossLoss : null,
    r_count: rs.length,
    expectancy_r: mean(rs),
    avg_win_r: mean(rs.filter((x) => x > 0)),
    avg_loss_r: mean(rs.filter((x) => x < 0)),
    avg_hold_minutes: mean(holds),
    manual: obs.filter((o) => o.source === 'manual').length,
  };
}

/** Close order: close_session, then id (a manual entry without dates sorts first). */
export const closeOrder = (a: Pick<StatsObservation, 'close_session' | 'id'>, b: Pick<StatsObservation, 'close_session' | 'id'>): number =>
  (a.close_session ?? '').localeCompare(b.close_session ?? '') || a.id.localeCompare(b.id);

/** Cumulative $ and R in close order, one point per observation. cum_r stays null until the first R. */
export function sparkOf(obs: StatsObservation[]): SparkPoint[] {
  let usd = 0;
  let r: number | null = null;
  return [...obs].sort(closeOrder).map((o) => {
    usd += o.net ?? 0;
    if (o.r != null) r = (r ?? 0) + o.r;
    return { t: o.close_session ?? '', cum_usd: usd, cum_r: r };
  });
}

/** trip-context's bucket of the ET entry time; null for a bare date (no time of day) or no time. */
export function entryBucketOf(openedAt: string | null): EntryBucket | null {
  if (!openedAt || !openedAt.includes('T')) return null;
  const t = Date.parse(openedAt);
  if (!Number.isFinite(t)) return null;
  return sessionOf(etClock(new Date(t)).minutes);
}

const DAYS: (Weekday | null)[] = [null, 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', null];

/** The session's weekday; Saturday and Sunday (no session) read null. */
export function weekdayOf(session: string | null): Weekday | null {
  if (!session || !/^\d{4}-\d{2}-\d{2}/.test(session)) return null;
  const d = new Date(`${session.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : DAYS[d.getUTCDay()];
}

/** What a breakdown reads of an observation; Phase 5's BookObservation (its setup may be none) fits too. */
export type BreakdownInput = Pick<StatsObservation, 'net' | 'r' | 'hold_minutes' | 'source' | 'regime' | 'spy_trend' | 'entry_bucket' | 'weekday' | 'grade'>;

/** Every key, in its fixed order, with its label: empty buckets included. */
function bucketsBy(obs: BreakdownInput[], keys: readonly (readonly [string, string])[], keyOf: (o: BreakdownInput) => string | null): StatsBucket[] {
  const groups = new Map<string, BreakdownInput[]>();
  for (const o of obs) {
    const k = keyOf(o);
    if (k != null) (groups.get(k) ?? groups.set(k, []).get(k)!).push(o);
  }
  return keys.map(([key, label]) => ({ key, label, stats: statsLine(groups.get(key) ?? []) }));
}

const REGIME_KEYS = [['uptrend', 'Uptrend'], ['downtrend', 'Downtrend'], ['range', 'Range'], ['volatile', 'Volatile'], ['none', 'No regime']] as const;
const SPY_KEYS = [['above', 'SPY above 50-day'], ['below', 'SPY below 50-day'], ['unknown', 'Unknown']] as const;
const BUCKET_KEYS = [
  ['pre', 'Pre-market'], ['open', 'Open (9:30–10)'], ['morning', 'Morning (10–11:30)'], ['midday', 'Midday (11:30–2)'],
  ['afternoon', 'Afternoon (2–3:30)'], ['close', 'Close (3:30–4)'], ['after', 'After hours'], ['unknown', 'Unknown'],
] as const;
const WEEKDAY_KEYS = [['Mon', 'Mon'], ['Tue', 'Tue'], ['Wed', 'Wed'], ['Thu', 'Thu'], ['Fri', 'Fri']] as const;
const GRADE_KEYS = [['A', 'Grade A'], ['B', 'Grade B'], ['C', 'Grade C'], ['none', 'Ungraded']] as const;

/** The setup page's five breakdowns, every key present in a fixed order (an observation without a weekday sits in none of those). */
export function breakdownsOf(obs: BreakdownInput[]): SetupStatsDetail['breakdowns'] {
  return {
    regime: bucketsBy(obs, REGIME_KEYS, (o) => o.regime ?? 'none'),
    spy_trend: bucketsBy(obs, SPY_KEYS, (o) => o.spy_trend ?? 'unknown'),
    entry_bucket: bucketsBy(obs, BUCKET_KEYS, (o) => o.entry_bucket ?? 'unknown'),
    weekday: bucketsBy(obs, WEEKDAY_KEYS, (o) => o.weekday),
    grade: bucketsBy(obs, GRADE_KEYS, (o) => o.grade ?? 'none'),
  };
}
