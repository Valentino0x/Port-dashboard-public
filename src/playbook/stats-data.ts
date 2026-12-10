/**
 * Setup statistics over the trade book (Phase 4, contract §5.3): loads the
 * observations, memoizes them, and hands them to stats.ts and decay.ts.
 * FROZEN exports: statsOverview, setupStatsDetail.
 *
 * An observation is every closed trade whose review names the setup, any
 * review status (a dismissed trade still names it: SPEC §3.5 "over ALL
 * trades"), plus each unlinked entry's manual net / R (C5, marked 'manual').
 * A linked entry counts through its trade only. Left out: open trades
 * (counted apart), exercised trades (their net is incomplete), reviews whose
 * trade is gone, and every trade whose review names no setup. Reads only;
 * context, not a test.
 *
 * Phase 5 (contract §4.2) adds the whole Playbook's two breakdown scopes to
 * the same memo, built in the same pass: 'reviewed' = every closed trade
 * whose review status is reviewed or promoted, with a setup or not, plus every
 * unlinked entry's manual numbers (setup or not); 'setups' = the union of the
 * setup stats' observations, so it ties out to the Setups list. Exports
 * setupObservations and bookObservations for the ranking, the breakdowns and
 * the week review (src/playbook/analytics-data.ts, src/checklist/history.ts).
 */
import { regimeByDate } from '../checklist/read';
import { REGIME_ITEM_KEY } from '../checklist/types';
import { getBars } from '../db/ideas';
import { getDb } from '../db/schema';
import { prepSeries } from '../db/trip-context';
import { etToday } from '../util/market-hours';
import { basisValues, decayBasisOf, decayOf, rollingMeans } from './decay';
import { listSetups } from './setups';
import { breakdownsOf, closeOrder, entryBucketOf, sparkOf, statsLine, weekdayOf } from './stats';
import {
  STATS_LABEL,
  type SetupStatsDetail, type SetupStatsSummary, type SpyTrend, type StatsObservation, type StatsOverview,
} from './stats-types';
import type { BookObservation, BreakdownScope } from './analytics-types';
import type { ReviewStatus } from './trade-types';
import { getTradeSummaries, tradeBookVersion } from './trades-data';
import type { Direction, EntryTimeframe, Grade, PlaybookSetup } from './types';

const SPARK_POINTS = 60;
const NO_SETUPS = 'No setups yet: stats appear once a reviewed trade names one.';

/** A breakdown scope's observations (close order), the open trades it would count and its exercised trades' close sessions. */
interface BookScope {
  observations: BookObservation[];
  open: number;
  excluded: (string | null)[];
}

interface Memo {
  key: string;
  /** Every setup (listSetups all), active ones first by name. */
  setups: PlaybookSetup[];
  /** Setup id → its observations, in close order. */
  bySetup: Map<number, StatsObservation[]>;
  open: Map<number, number>;
  excluded: Map<number, number>;
  /** Phase 5: setup id → the close sessions of its exercised (excluded) trades. */
  excludedSessions: Map<number, (string | null)[]>;
  /** Phase 5: a trade observation's review status, by trade key (for the 'setups' scope's review_status). */
  statusByKey: Map<string, ReviewStatus>;
  /** Phase 5: the 'reviewed' scope, built with the rest. */
  reviewed: BookScope;
  /** Phase 5: the 'setups' scope, built on first use from the overview's setups. */
  setupsScope: BookScope | null;
  summaries: Map<number, SetupStatsSummary>;
  details: Map<number, SetupStatsDetail>;
  overview: SetupStatsSummary[] | null;
}

let memo: Memo | null = null;

/**
 * Everything an observation reads: the trade book (its version rebuilds the
 * book after a sync), the reviews, the entries, the setups, the regime
 * answers, the Stocks in Play rows and the observed stops (R's first and
 * third sources), SPY's newest bar and the ET date. The sums beside each
 * MAX(updated_at) catch two writes in one millisecond.
 */
function memoKey(now: Date): string {
  const db = getDb();
  const row = (sql: string, ...params: unknown[]) => Object.values(db.prepare(sql).get(...params) as Record<string, unknown>).join(':');
  return [
    tradeBookVersion(),
    row(`SELECT COUNT(*), MAX(updated_at), TOTAL(setup_id), TOTAL(unicode(grade)), TOTAL(planned_stop), TOTAL(planned_risk_usd),
                TOTAL(unicode(status))
         FROM playbook_reviews`),
    row('SELECT COUNT(*), MAX(updated_at), TOTAL(setup_id), TOTAL(manual_net_pnl), TOTAL(manual_r) FROM playbook_entries'),
    row('SELECT COUNT(*), MAX(updated_at), TOTAL(active) FROM rc_setups'),
    row("SELECT COUNT(*), MAX(updated_at) FROM checklist_responses WHERE session_kind = 'daily' AND item_key = ?", REGIME_ITEM_KEY),
    row("SELECT COUNT(*), MAX(updated_at), TOTAL(stop) FROM stocks_in_play WHERE session_kind = 'daily'"),
    row('SELECT COUNT(*) FROM playbook_observed_stops'),
    row("SELECT MAX(date) FROM idea_bars WHERE symbol = 'SPY'"),
    etToday(now),
  ].join('#');
}

/** SPY's close against its 50-day SMA at the last close before a session: known at the entry. */
function spyTrendOf(): (session: string | null) => SpyTrend | null {
  const s = prepSeries(getBars('SPY', 2000));
  return (session) => {
    if (!session) return null;
    let lo = 0;
    let hi = s.dates.length - 1;
    let i = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (s.dates[mid] < session) { i = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (i < 0 || !Number.isFinite(s.close[i]) || !Number.isFinite(s.sma50[i])) return null;
    return s.close[i] > s.sma50[i] ? 'above' : s.close[i] < s.sma50[i] ? 'below' : null;
  };
}

interface ManualRow {
  uid: string; title: string; setup_id: number | null; timeframe: EntryTimeframe | null; session_date: string | null; grade: Grade | null;
  manual_symbol: string | null; manual_direction: Direction | null; manual_opened_on: string | null; manual_closed_on: string | null;
  manual_net_pnl: number | null; manual_r: number | null;
}

const dayOf = (s: string | null) => (s ? s.slice(0, 10) : null);

/** A StatsObservation's fields without its setup (Phase 5: the 'reviewed' scope's trades may name none). */
type ObservationFields = Omit<StatsObservation, 'setup_id'>;

function build(key: string): Memo {
  const db = getDb();
  const bySetup = new Map<number, StatsObservation[]>();
  const open = new Map<number, number>();
  const excluded = new Map<number, number>();
  const excludedSessions = new Map<number, (string | null)[]>();
  const statusByKey = new Map<string, ReviewStatus>();
  const reviewed: BookScope = { observations: [], open: 0, excluded: [] };
  const push = (o: StatsObservation) => (bySetup.get(o.setup_id) ?? bySetup.set(o.setup_id, []).get(o.setup_id)!).push(o);
  const bump = (m: Map<number, number>, id: number) => m.set(id, (m.get(id) ?? 0) + 1);
  const spy = spyTrendOf();
  const all = listSetups({ all: true });
  const names = new Map(all.map((s) => [s.id, s.name]));
  const book = (o: ObservationFields, setupId: number | null, status: ReviewStatus | null): BookObservation =>
    ({ ...o, setup_id: setupId, setup_name: setupId != null ? names.get(setupId) ?? null : null, review_status: status });

  // One query for both: the setup stats' reviews (any status, a setup named) and the 'reviewed' scope's (reviewed or
  // promoted, a setup or not). Dismissed reviews with no setup (a bulk dismiss writes ~1,555) are never loaded.
  const reviews = db.prepare(`SELECT trade_key, setup_id, status FROM playbook_reviews WHERE setup_id IS NOT NULL OR status IN ('reviewed', 'promoted')`)
    .all() as { trade_key: string; setup_id: number | null; status: ReviewStatus }[];
  const trades = getTradeSummaries(reviews.map((r) => r.trade_key));
  for (const r of reviews) {
    const t = trades.get(r.trade_key);
    if (!t) continue;
    const inReviewed = r.status === 'reviewed' || r.status === 'promoted';
    if (t.status === 'open') {
      if (r.setup_id != null) bump(open, r.setup_id);
      if (inReviewed) reviewed.open++;
      continue;
    }
    if (t.flags.includes('exercised')) {
      if (r.setup_id != null) {
        bump(excluded, r.setup_id);
        (excludedSessions.get(r.setup_id) ?? excludedSessions.set(r.setup_id, []).get(r.setup_id)!).push(t.close_session);
      }
      if (inReviewed) reviewed.excluded.push(t.close_session);
      continue;
    }
    const fields: ObservationFields = {
      id: t.key, source: 'trade', ticker: t.ticker, display: t.display, direction: t.direction,
      timeframe: t.timeframe, session: t.session, close_session: t.close_session, net: t.net, r: t.r, hold_minutes: t.hold_minutes,
      grade: t.review?.grade ?? null, regime: t.regime, spy_trend: spy(t.session), entry_bucket: entryBucketOf(t.opened_at),
      weekday: weekdayOf(t.session), entry_uid: t.entry_uid,
    };
    if (r.setup_id != null) {
      push({ ...fields, setup_id: r.setup_id });
      statusByKey.set(t.key, r.status);
    }
    if (inReviewed) reviewed.observations.push(book(fields, r.setup_id, r.status));
  }

  // Every unlinked entry with manual numbers, a setup or not: the 'reviewed' scope counts them all, a setup's stats those under it.
  const manual = db.prepare(`
    SELECT uid, title, setup_id, timeframe, session_date, grade, manual_symbol, manual_direction, manual_opened_on, manual_closed_on,
           manual_net_pnl, manual_r
    FROM playbook_entries
    WHERE trade_key IS NULL AND (manual_net_pnl IS NOT NULL OR manual_r IS NOT NULL)`).all() as ManualRow[];
  const regimes = manual.length ? regimeByDate() : new Map();
  for (const e of manual) {
    const opened = dayOf(e.manual_opened_on);
    const closed = dayOf(e.manual_closed_on);
    const session = e.session_date ?? opened;
    const days = opened && closed ? Math.round((Date.parse(closed) - Date.parse(opened)) / 86_400_000) : NaN;
    const fields: ObservationFields = {
      id: `entry:${e.uid}`, source: 'manual', ticker: e.manual_symbol, display: e.title,
      direction: e.manual_direction, timeframe: e.timeframe, session, close_session: closed ?? e.session_date,
      net: e.manual_net_pnl, r: e.manual_r, hold_minutes: Number.isFinite(days) && days >= 0 ? days * 1440 : null,
      grade: e.grade, regime: session ? regimes.get(session) ?? null : null, spy_trend: spy(session), entry_bucket: null,
      weekday: weekdayOf(session), entry_uid: e.uid,
    };
    if (e.setup_id != null) push({ ...fields, setup_id: e.setup_id });
    reviewed.observations.push(book(fields, e.setup_id, null));
  }
  for (const list of bySetup.values()) list.sort(closeOrder);
  reviewed.observations.sort(closeOrder);

  const setups = [...all.filter((s) => s.active === 1), ...all.filter((s) => s.active !== 1)];
  return {
    key, setups, bySetup, open, excluded, excludedSessions, statusByKey, reviewed, setupsScope: null,
    summaries: new Map(), details: new Map(), overview: null,
  };
}

function current(now: Date): Memo {
  const key = memoKey(now);
  if (!memo || memo.key !== key) memo = build(key);
  return memo;
}

function summaryFor(setup: PlaybookSetup, m: Memo): SetupStatsSummary {
  const hit = m.summaries.get(setup.id);
  if (hit) return hit;
  const obs = m.bySetup.get(setup.id) ?? [];
  const out: SetupStatsSummary = {
    setup_id: setup.id,
    name: setup.name,
    active: setup.active,
    timeframe: setup.timeframe,
    jack_screen: setup.jack_screen,
    stats: statsLine(obs),
    open: m.open.get(setup.id) ?? 0,
    excluded: m.excluded.get(setup.id) ?? 0,
    decay: decayOf(obs),
    spark: sparkOf(obs).slice(-SPARK_POINTS),
  };
  m.summaries.set(setup.id, out);
  return out;
}

function overviewOf(m: Memo, now: Date): StatsOverview {
  m.overview ??= m.setups.filter((s) => s.active === 1 || (m.bySetup.get(s.id)?.length ?? 0) > 0).map((s) => summaryFor(s, m));
  return {
    as_of: now.toISOString(),
    setups: m.overview,
    note: m.setups.some((s) => s.active === 1) ? null : NO_SETUPS,
    label: STATS_LABEL,
  };
}

/** Active setups by name, then retired ones that have observations. */
export function statsOverview(now: Date = new Date()): StatsOverview {
  return overviewOf(current(now), now);
}

/** Phase 5: statsOverview's list and each setup's observations in close order (the memo's; never mutate them). */
export function setupObservations(now: Date = new Date()): { overview: StatsOverview; bySetup: ReadonlyMap<number, readonly StatsObservation[]> } {
  const m = current(now);
  return { overview: overviewOf(m, now), bySetup: m.bySetup };
}

/** The 'setups' scope: every setup on the overview's observations as BookObservations, its open trades and exercised close sessions. */
function setupsScopeOf(m: Memo, now: Date): BookScope {
  if (m.setupsScope) return m.setupsScope;
  const out: BookScope = { observations: [], open: 0, excluded: [] };
  for (const s of overviewOf(m, now).setups) {
    for (const o of m.bySetup.get(s.setup_id) ?? []) {
      out.observations.push({ ...o, setup_name: s.name, review_status: o.source === 'trade' ? m.statusByKey.get(o.id) ?? null : null });
    }
    out.open += s.open;
    out.excluded.push(...(m.excludedSessions.get(s.setup_id) ?? []));
  }
  out.observations.sort(closeOrder);
  m.setupsScope = out;
  return out;
}

/**
 * Phase 5: a breakdown scope's observations in close order (closeOrder, stats.ts:55), with the open trades it would
 * count (lifetime) and the close sessions of its exercised trades (for `excluded`, filtered by range in analytics-data.ts).
 * 'setups' = the union of setupObservations().bySetup (each becomes a BookObservation: setup_name from the setup,
 * review_status from its review, null for manual); its open = Σ SetupStatsSummary.open; its exercised = every setup's excluded trades' close sessions.
 */
export function bookObservations(scope: BreakdownScope, now: Date = new Date()): {
  observations: readonly BookObservation[];
  open: number;
  excluded: readonly (string | null)[];
} {
  const m = current(now);
  return scope === 'setups' ? setupsScopeOf(m, now) : m.reviewed;
}

/** A setup's summary with its breakdowns, curve and observations (newest first); null for an unknown id. */
export function setupStatsDetail(setupId: number, now: Date = new Date()): SetupStatsDetail | null {
  const m = current(now);
  const hit = m.details.get(setupId);
  if (hit) return hit;
  const setup = m.setups.find((s) => s.id === setupId);
  if (!setup) return null;
  const obs = m.bySetup.get(setupId) ?? [];
  // The decay basis's rolling-20 at each point: the latest 20 basis values so far (an observation without one carries it on).
  const basis = decayBasisOf(obs);
  const rolling = basis ? rollingMeans(basisValues(obs, basis)) : [];
  let seen = 0;
  const curve = sparkOf(obs).map((p, i) => {
    const v = basis === 'r' ? obs[i].r : basis === 'usd' ? obs[i].net : null;
    if (v != null) seen++;
    return { ...p, rolling20: seen > 0 ? rolling[seen - 1] ?? null : null };
  });
  const out: SetupStatsDetail = {
    ...summaryFor(setup, m),
    breakdowns: breakdownsOf(obs),
    curve,
    observations: [...obs].reverse(),
  };
  m.details.set(setupId, out);
  return out;
}
