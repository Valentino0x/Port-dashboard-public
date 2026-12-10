/**
 * Playbook Phase 5 (contract §4.4): the whole Playbook's breakdowns and the
 * setup ranking, read from Phase 4's stats memo (stats-data.ts) and handed to
 * the same engine (stats.ts statsLine / breakdownsOf; ranking.ts). Computed
 * on read; nothing is stored. Context, not a test: grade is shown, never
 * ranked, and the ranking orders the trader's own few trades.
 */
import { etToday } from '../util/market-hours';
import {
  BREAKDOWN_EMPTY, BREAKDOWN_EMPTY_RANGE, BREAKDOWN_SCOPES, RANK_DEFAULT_WINDOW, RANK_WINDOWS, SCOPE_TEXT,
  type BreakdownScope, type BreakdownsResponse, type RankBasis, type RankWindow, type RankingResponse,
} from './analytics-types';
import { cleanDate, cleanEnum } from './fields';
import { rankSetups } from './ranking';
import { breakdownsOf, statsLine } from './stats';
import { bookObservations, setupObservations } from './stats-data';
import { STATS_LABEL } from './stats-types';
import { PlaybookError } from './types';

const RANK_BASES: readonly RankBasis[] = ['r', 'usd'];

/** GET /api/playbook/analytics/breakdowns's query: a repeated parameter arrives as an array and is refused (400). */
export function cleanBreakdownQuery(q: Record<string, unknown>): { scope: BreakdownScope; from: string | null; to: string | null } {
  const scope = cleanEnum('scope', q.scope, BREAKDOWN_SCOPES) ?? 'reviewed';
  const from = cleanDate('from', q.from);
  const to = cleanDate('to', q.to);
  if (from && to && from > to) throw new PlaybookError(400, 'from: after to');
  return { scope, from, to };
}

/** GET /api/playbook/analytics/ranking's query. */
export function cleanRankingQuery(q: Record<string, unknown>): { window: RankWindow; basis: RankBasis | null } {
  return {
    window: cleanEnum('window', q.window, RANK_WINDOWS) ?? RANK_DEFAULT_WINDOW,
    basis: cleanEnum('basis', q.basis, RANK_BASES),
  };
}

const inRange = (session: string | null, from: string | null, to: string | null): boolean =>
  session != null && (from == null || session >= from) && (to == null || session <= to);

export function playbookBreakdowns(q: { scope: BreakdownScope; from: string | null; to: string | null }, now: Date = new Date()): BreakdownsResponse {
  const { observations, open, excluded } = bookObservations(q.scope, now);
  const ranged = q.from != null || q.to != null;
  const kept = ranged ? observations.filter((o) => inRange(o.close_session, q.from, q.to)) : [...observations];
  const excludedCount = ranged ? excluded.filter((s) => inRange(s, q.from, q.to)).length : excluded.length;
  return {
    as_of: now.toISOString(),
    scope: q.scope,
    scope_text: SCOPE_TEXT[q.scope],
    from: q.from,
    to: q.to,
    stats: statsLine(kept),
    open,
    excluded: excludedCount,
    breakdowns: breakdownsOf(kept),
    observations: [...kept].reverse(),
    note: kept.length ? null : ranged ? BREAKDOWN_EMPTY_RANGE : BREAKDOWN_EMPTY[q.scope],
    label: STATS_LABEL,
  };
}

export function playbookRanking(q: { window: RankWindow; basis: RankBasis | null }, now: Date = new Date()): RankingResponse {
  const { overview, bySetup } = setupObservations(now);
  return rankSetups({ setups: overview.setups, bySetup, window: q.window, basis: q.basis, today: etToday(now), now });
}
