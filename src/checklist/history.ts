/**
 * Playbook Phase 5 (contract §4.7): the checklist's history, read from the
 * stored sessions and the trade book on every request; nothing is stored.
 *
 *  - biasHistory: every daily session in a range with the trader's call, the
 *    AI's, the trader's own yes / partly / no answers, each call's timing
 *    against the 10:00 ET cutoff, SPY's move beside it (a fact, never a
 *    grade) and the post-close record's rules and net; plus the weeklies and
 *    the accuracy lines (accuracy.ts).
 *  - weekReview: one week's review (week-review.ts) over its dailies, its
 *    weekly, the trades of its sessions and the setup observations, plus
 *    each of those trades' realized P&L by session from the tax desk's FIFO
 *    lots (added after the Phase 5 review: net counts a trade whole on the
 *    session it went flat).
 *
 * Imports trades-data, stats-data, tax/data and sessions; none of them
 * imports this module, so no new import cycle forms. Research and journaling only.
 */
import { getDb } from '../db/schema';
import { getBarsBetween } from '../db/ideas';
import { cleanDate } from '../playbook/fields';
import { setupObservations } from '../playbook/stats-data';
import type { TradeSummary } from '../playbook/trade-types';
import { getTradesByKey, listTrades } from '../playbook/trades-data';
import { PlaybookError } from '../playbook/types';
import { taxModel } from '../tax/data';
import { biasAccuracy, callCutoffMs, callTiming, sideLines, spyMoveOf } from './accuracy';
import {
  ACCURACY_LABEL, BIAS_HISTORY_EMPTY,
  type BiasDay, type BiasHistoryResponse, type WeekCall, type WeekReview,
} from './review-types';
import { checklistNow, weekOf } from './sessions';
import type { Bias, ReviewCall } from './types';
import {
  isMonday, postCloseRecordOf, realizedBySessionOf, weekCutoffDay, weekReviewOf, weekSessions,
  type RealizedLot, type WeekDailyRow, type WeekWeeklyRow,
} from './week-review';

interface HistoryRow {
  id: number; session_date: string;
  user_bias: Bias | null; user_conviction: number | null; ai_bias: Bias | null; ai_conviction: number | null;
  ai_at: string | null; locked_at: string | null;
  review_bias_correct: ReviewCall | null; review_ai_correct: ReviewCall | null; review_lesson: string | null; review_auto_json: string | null;
}

const COLUMNS = `id, session_date, user_bias, user_conviction, ai_bias, ai_conviction, ai_at, locked_at,
       review_bias_correct, review_ai_correct, review_lesson, review_auto_json`;

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Each trade's realized P&L by session (realizedBySessionOf) over the tax desk's FIFO lots, the lots the trade book's
 * nets are summed from: taxModel() is read right after getTradesByKey, which brings the book up to that model
 * (trades-data.ts currentBook). A trade the book no longer has, or whose lots don't add up to its net, reads null.
 */
function realizedByTrade(trades: readonly TradeSummary[]): Map<string, Map<string, number> | null> {
  const out = new Map<string, Map<string, number> | null>();
  if (!trades.length) return out;
  const full = getTradesByKey(trades.map((t) => t.key));
  const lotsByOpen = new Map<string, RealizedLot[]>();
  for (const l of taxModel().fifo.lots) {
    const list = lotsByOpen.get(l.openFillId);
    if (list) list.push(l);
    else lotsByOpen.set(l.openFillId, [l]);
  }
  for (const t of trades) {
    const f = full.get(t.key);
    out.set(t.key, f ? realizedBySessionOf(f.legs, lotsByOpen) : null);
  }
  return out;
}

export function biasHistory(q: Record<string, unknown> = {}, now: Date = checklistNow()): BiasHistoryResponse {
  // 1. The range.
  const from = cleanDate('from', q.from);
  const to = cleanDate('to', q.to);
  if (from && to && from > to) throw new PlaybookError(400, 'from: after to');
  const db = getDb();

  // 2–3. The dailies in the range, and every weekly whose week (Monday to Sunday) overlaps it.
  const dailies = db.prepare(`
    SELECT ${COLUMNS}
    FROM checklist_sessions
    WHERE kind = 'daily' AND (? IS NULL OR session_date >= ?) AND (? IS NULL OR session_date <= ?)
    ORDER BY session_date`).all(from, from, to, to) as HistoryRow[];
  const weeklies = db.prepare(`
    SELECT ${COLUMNS}
    FROM checklist_sessions
    WHERE kind = 'weekly' AND (? IS NULL OR session_date >= date(?, '-6 days')) AND (? IS NULL OR session_date <= ?)
    ORDER BY session_date`).all(from, from, to, to) as HistoryRow[];

  // 4. SPY, read once.
  const bars = dailies.length
    ? getBarsBetween('SPY', addDays(dailies[0].session_date, -14), dailies[dailies.length - 1].session_date)
    : [];

  // 5–6. Each day.
  const days: BiasDay[] = dailies.map((r) => {
    const cutoff = callCutoffMs(r.session_date);
    const spy = spyMoveOf(bars, r.session_date);
    const record = postCloseRecordOf(r.review_auto_json) as { rules_followed?: unknown; trades?: { net_closed?: unknown } } | null;
    return {
      session_id: r.id,
      date: r.session_date,
      locked_at: r.locked_at,
      user_bias: r.user_bias,
      user_conviction: r.user_conviction,
      ai_bias: r.ai_bias,
      ai_conviction: r.ai_conviction,
      ai_at: r.ai_at,
      user_timing: r.user_bias ? callTiming(r.locked_at, cutoff, now) : null,
      ai_timing: r.ai_bias ? callTiming(r.ai_at, cutoff, now) : null,
      bias_correct: r.review_bias_correct,
      ai_correct: r.review_ai_correct,
      agree: r.user_bias && r.ai_bias ? r.user_bias === r.ai_bias : null,
      lesson: r.review_lesson,
      spy_pct: spy.pct,
      spy_gap_pct: spy.gap_pct,
      spy_oc_pct: spy.oc_pct,
      rules_followed: record && typeof record.rules_followed === 'boolean' ? record.rules_followed : null,
      net_closed: record ? numOrNull(record.trades?.net_closed) : null,
    };
  });

  const weeks: WeekCall[] = weeklies.map((r) => {
    const cutoff = callCutoffMs(weekCutoffDay(r.session_date));
    return {
      session_id: r.id,
      monday: r.session_date,
      locked_at: r.locked_at,
      user_bias: r.user_bias,
      ai_bias: r.ai_bias,
      ai_at: r.ai_at,
      user_timing: r.user_bias ? callTiming(r.locked_at, cutoff, now) : null,
      ai_timing: r.ai_bias ? callTiming(r.ai_at, cutoff, now) : null,
      bias_correct: r.review_bias_correct,
      ai_correct: r.review_ai_correct,
      lesson: r.review_lesson,
    };
  });

  // An answer anywhere in range, scored or not (late, or without a bias), means there is something to show.
  const answered = [...dailies, ...weeklies].some((r) => r.review_bias_correct != null || r.review_ai_correct != null);
  return {
    as_of: now.toISOString(),
    from,
    to,
    days,
    weeks,
    daily: biasAccuracy(days),
    weekly: sideLines(weeks),
    note: answered ? null : BIAS_HISTORY_EMPTY,
    label: ACCURACY_LABEL,
  };
}

export function weekReview(monday: string, now: Date = checklistNow()): WeekReview {
  if (!isMonday(monday)) throw new PlaybookError(400, 'monday: a Monday as YYYY-MM-DD');
  const current = weekOf(now).monday;
  if (monday > current) throw new PlaybookError(400, `that week hasn't opened yet (the current weekly is the week of ${current})`);
  const db = getDb();

  const sessions = weekSessions(monday);
  const dailies = sessions.length
    ? db.prepare(`
        SELECT id, session_date, user_bias, ai_bias, locked_at, ai_at, review_bias_correct, review_ai_correct, review_lesson, review_auto_json
        FROM checklist_sessions
        WHERE kind = 'daily' AND session_date IN (${sessions.map(() => '?').join(', ')})`).all(...sessions) as WeekDailyRow[]
    : [];
  const weekly = (db.prepare(`
    SELECT id, user_bias, ai_bias, locked_at, ai_at, review_bias_correct, review_ai_correct, review_lesson, game_plan
    FROM checklist_sessions
    WHERE kind = 'weekly' AND session_date = ?`).get(monday) as WeekWeeklyRow | undefined) ?? null;

  // Every trade whose span overlaps Monday … Friday, in pages (reviews.ts's allTrades), without marks.
  const trades: TradeSummary[] = [];
  const friday = addDays(monday, 4);
  for (let offset = 0; ; offset += 2000) {
    const page = listTrades({ from: monday, to: friday, sort: 'oldest', limit: 2000, offset }, { marks: null });
    trades.push(...page.trades);
    if (offset + page.trades.length >= page.total || page.trades.length === 0) break;
  }

  const { overview, bySetup } = setupObservations(now);
  const setups = overview.setups.map((s) => ({
    setup_id: s.setup_id, name: s.name, active: s.active, observations: bySetup.get(s.setup_id) ?? [],
  }));

  return weekReviewOf({ monday, now, dailies, weekly, trades, setups, realized: realizedByTrade(trades) });
}
