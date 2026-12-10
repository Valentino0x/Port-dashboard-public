/**
 * Playbook Phase 5 (contract §4.6): the review of one week, Monday to Friday,
 * computed on read from what is already stored or computed: each daily's
 * post-close record (review_auto_json, Phase 4), the trader's answers and
 * lessons, the trade book and the setup observations. Pure: no database, no
 * clock beyond `now`. Nothing is stored (a snapshot would go stale the moment
 * the trader grades a day or names a setup on a trade).
 *
 * Days are NYSE trading days (a holiday left out); a trade's day is its
 * TradeSummary session / close_session, so a futures trade is dated by its
 * Globex session (a Sunday-evening /NQ entry is Monday's, D12). 'no limit
 * set' and 'not measured' are kept apart: post-close.ts writes followed null
 * for both. Context, not a test.
 *
 * `net` counts each trade whole on the session it went flat (the contract's
 * rule, as section H's net_closed), so a trade carried in brings the sales it
 * made before the week, and the sales of a trade still open (or flat after
 * the week) are in no week's net. Added after the Phase 5 review: `realized`
 * books each FIFO lot on its own closing fill's session (realizedBySessionOf),
 * and the notes name the trades where the two part.
 */
import { etWallToUtcMs } from '../util/et-wall';
import { etToday, isTradingDay } from '../util/market-hours';
import { decayOf } from '../playbook/decay';
import { statsLine } from '../playbook/stats';
import type { StatsObservation } from '../playbook/stats-types';
import type { TradeFill, TradeSummary } from '../playbook/trade-types';
import type { TaxLot } from '../tax/lots';
import { accuracyLine, callCutoffMs, callTiming } from './accuracy';
import {
  WEEK_LABEL,
  type RuleTally, type WeekCounts, type WeekDay, type WeekDayRules, type WeekDayStatus, type WeekReview, type WeekSetupLine,
  type WeekSetupPoint, type WeekState, type WeekTradeLine,
} from './review-types';
import type { Bias, ReviewCall } from './types';

/** The post-close run's time (src/playbook/nightly.ts:53): a day's section H exists from then. */
export const WEEK_DONE_HHMM = '17:20';

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Whole dollars with a sign, as the frontend's signedWhole writes them: '+$4,601', '-$664', '$0'. */
function signedWhole(n: number): string {
  const r = Math.round(n);
  return r === 0 ? '$0' : `${r > 0 ? '+' : '-'}$${Math.abs(r).toLocaleString('en-US')}`;
}

/** What realizedBySessionOf reads of a tax lot (src/tax/lots.ts). */
export type RealizedLot = Pick<TaxLot, 'closeFillId' | 'sold' | 'pnl'>;

/**
 * A trade's realized P&L by session: each FIFO lot its legs opened (the tax desk's lots, fees in, the lots the
 * leg's net is summed from, trades.ts finalizeLeg) on the session of the fill that closed it, read from the leg's
 * own close row so a futures sale is dated by its Globex session (D12); an assumed expiry on its date. Null when
 * a leg's lots don't add up to its net (they came from another build than the trade: a sync raced the read).
 */
export function realizedBySessionOf(
  legs: readonly { net: number; fills: readonly Pick<TradeFill, 'fill_id' | 'effect' | 'session'>[] }[],
  lotsByOpen: ReadonlyMap<string, readonly RealizedLot[]>,
): Map<string, number> | null {
  const out = new Map<string, number>();
  for (const leg of legs) {
    const closeSession = new Map<string, string>();
    for (const f of leg.fills) if (f.effect === 'close' && f.fill_id) closeSession.set(f.fill_id, f.session);
    let sum = 0;
    for (const f of leg.fills) {
      if (f.effect !== 'open' || !f.fill_id) continue;
      for (const l of lotsByOpen.get(f.fill_id) ?? []) {
        const session = (l.closeFillId ? closeSession.get(l.closeFillId) : null) || l.sold;
        out.set(session, (out.get(session) ?? 0) + l.pnl);
        sum += l.pnl;
      }
    }
    if (Math.abs(sum - leg.net) > 0.01) return null;
  }
  return out;
}

function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** A real calendar date, YYYY-MM-DD, that falls on a Monday. */
export function isMonday(v: string): boolean {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T12:00:00Z`);
  if (!Number.isFinite(t)) return false;
  const d = new Date(t);
  return d.toISOString().slice(0, 10) === v && d.getUTCDay() === 1;
}

/** monday … monday + 4, those that are trading days (isTradingDay). */
export function weekSessions(monday: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < 5; i++) {
    const d = addDays(monday, i);
    if (isTradingDay(d)) out.push(d);
  }
  return out;
}

/** The day a weekly's calls are timed on: weekSessions(monday)[0], else monday (a week with no session). */
export function weekCutoffDay(monday: string): string {
  return weekSessions(monday)[0] ?? monday;
}

/** 'ahead' when day > today (ET); 'today' when day is today and now < 17:20 ET on it (etWallToUtcMs, src/util/et-wall.ts:18); else 'done'. */
export function dayStatusOf(day: string, now: Date): WeekDayStatus {
  const today = etToday(now);
  if (day > today) return 'ahead';
  if (day === today && now.getTime() < etWallToUtcMs(day, WEEK_DONE_HHMM)) return 'today';
  return 'done';
}

export interface WeekDailyRow {
  id: number; session_date: string; user_bias: Bias | null; ai_bias: Bias | null; locked_at: string | null; ai_at: string | null;
  review_bias_correct: ReviewCall | null; review_ai_correct: ReviewCall | null; review_lesson: string | null; review_auto_json: string | null;
}
export interface WeekWeeklyRow {
  id: number; user_bias: Bias | null; ai_bias: Bias | null; locked_at: string | null; ai_at: string | null;
  review_bias_correct: ReviewCall | null; review_ai_correct: ReviewCall | null; review_lesson: string | null; game_plan: string | null;
}
export interface WeekSetupInput { setup_id: number; name: string; active: 0 | 1; observations: readonly StatsObservation[] }
export interface WeekInput {
  monday: string;
  now: Date;
  /** The daily sessions of the week's dates (any order). */
  dailies: readonly WeekDailyRow[];
  weekly: WeekWeeklyRow | null;
  /** Every trade whose span overlaps monday … monday + 4 (listTrades from/to, marks null). */
  trades: readonly TradeSummary[];
  /** Every setup with its observations in close order. */
  setups: readonly WeekSetupInput[];
  /**
   * Added after the Phase 5 review: trade key → its realized P&L by session (realizedBySessionOf), for every trade in
   * `trades`; null for a trade whose lots couldn't be read. Absent: no `realized` field and no realized notes.
   */
  realized?: ReadonlyMap<string, ReadonlyMap<string, number> | null>;
}

const MAX_REALIZED_LINES = 5;

/** '2026-08-04', '2026-08-04, 2026-08-05', '2026-08-04, 2026-08-05 and 3 more sessions'. */
function datesText(dates: readonly string[]): string {
  if (dates.length <= 3) return dates.join(', ');
  const more = dates.length - 2;
  return `${dates.slice(0, 2).join(', ')} and ${more} more sessions`;
}

/** Opened in the set (by entry session), closed in it (by close session), and the closed ones counted (not exercised). */
function countsOver(trades: readonly TradeSummary[], days: ReadonlySet<string>): WeekCounts & { counted: TradeSummary[]; closedAll: TradeSummary[] } {
  const opened = trades.filter((t) => days.has(t.session)).length;
  const closedAll = trades.filter((t) => t.status === 'closed' && t.close_session != null && days.has(t.close_session));
  const counted = closedAll.filter((t) => !t.flags.includes('exercised'));
  const withR = counted.filter((t) => t.r != null);
  return {
    opened,
    closed: closedAll.length,
    net: round2(counted.reduce((s, t) => s + t.net, 0)),
    exercised_left_out: closedAll.length - counted.length,
    wins: counted.filter((t) => t.net > 0).length,
    losses: counted.filter((t) => t.net < 0).length,
    r_sum: withR.length ? withR.reduce((s, t) => s + (t.r as number), 0) : null,
    r_count: withR.length,
    counted,
    closedAll,
  };
}

const plainCounts = (c: WeekCounts): WeekCounts => ({
  opened: c.opened, closed: c.closed, net: c.net, exercised_left_out: c.exercised_left_out,
  wins: c.wins, losses: c.losses, r_sum: c.r_sum, r_count: c.r_count,
});

const lineOf = (t: TradeSummary): WeekTradeLine => ({
  key: t.key, display: t.display, account_tag: t.account_tag, close_session: t.close_session, net: t.net, r: t.r,
  setup_name: t.review?.setup_name ?? null, grade: t.review?.grade ?? null, review_state: t.review_state,
});

/** Ties: the earlier close, then the key. */
const tieOrder = (a: TradeSummary, b: TradeSummary): number =>
  (a.closed_at ?? '').localeCompare(b.closed_at ?? '') || a.key.localeCompare(b.key);

interface RecordShape {
  v?: unknown;
  as_of?: unknown;
  rules_followed?: unknown;
  max_loss?: { cap?: unknown; followed?: unknown } | null;
  giveback?: { pct?: unknown; followed?: unknown } | null;
  max_trades?: { max?: unknown; followed?: unknown } | null;
}

const boolOrNull = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null);

/** A daily's post-close record (review_auto_json v 1, the sessions.ts check), or null. */
export function postCloseRecordOf(json: string | null): RecordShape | null {
  if (!json) return null;
  try {
    const a = JSON.parse(json) as unknown;
    return a && typeof a === 'object' && !Array.isArray(a) && (a as RecordShape).v === 1 ? (a as RecordShape) : null;
  } catch {
    return null;
  }
}

function rulesOf(json: string | null): WeekDayRules {
  const a = postCloseRecordOf(json);
  if (!a) {
    return {
      recorded: false, as_of: null, max_loss: null, giveback: null, max_trades: null,
      max_loss_set: false, giveback_set: false, max_trades_set: false, rules_followed: null,
    };
  }
  return {
    recorded: true,
    as_of: typeof a.as_of === 'string' ? a.as_of : null,
    max_loss: boolOrNull(a.max_loss?.followed),
    giveback: boolOrNull(a.giveback?.followed),
    max_trades: boolOrNull(a.max_trades?.followed),
    max_loss_set: a.max_loss?.cap != null,
    giveback_set: a.giveback?.pct != null,
    max_trades_set: a.max_trades?.max != null,
    rules_followed: boolOrNull(a.rules_followed),
  };
}

function tallyOf(days: readonly WeekDayRules[], pick: (r: WeekDayRules) => { set: boolean; followed: boolean | null }): RuleTally {
  const out: RuleTally = { followed: 0, broken: 0, not_measured: 0, no_limit: 0 };
  for (const r of days) {
    const p = pick(r);
    if (!p.set) out.no_limit++;
    else if (p.followed === true) out.followed++;
    else if (p.followed === false) out.broken++;
    else out.not_measured++;
  }
  return out;
}

function pointOf(obs: readonly StatsObservation[]): WeekSetupPoint {
  const line = statsLine([...obs]);
  return { n: line.n, r_count: line.r_count, expectancy_r: line.expectancy_r, expectancy_usd: line.expectancy_usd, decay: decayOf([...obs]).status };
}

export function weekReviewOf(input: WeekInput): WeekReview {
  const { monday, now } = input;

  // 1. The week's frame.
  const sessions = weekSessions(monday);
  const last_session = sessions[sessions.length - 1] ?? monday;
  const today = etToday(now);
  const through = [...sessions].reverse().find((d) => d <= today) ?? null;
  const complete = now.getTime() >= etWallToUtcMs(last_session, WEEK_DONE_HHMM);
  const state: WeekState = through == null ? 'not_started' : complete ? 'complete' : 'in_progress';

  // What the sales realized, each on its own session, over every trade but the exercised ones (as net);
  // undefined without the lots, null when a trade's lots couldn't be read.
  const realizedOver = (set: ReadonlySet<string>): number | null | undefined => {
    const m = input.realized;
    if (!m) return undefined;
    let sum = 0;
    for (const t of input.trades) {
      if (t.flags.includes('exercised')) continue;
      const by = m.get(t.key);
      if (by == null) return null;
      for (const [s, v] of by) if (set.has(s)) sum += v;
    }
    return round2(sum);
  };
  const withRealized = (c: WeekCounts, set: ReadonlySet<string>): WeekCounts => {
    const realized = realizedOver(set);
    return realized === undefined ? c : { ...c, realized };
  };

  // 2–3. The week's trades.
  const sessionSet = new Set(sessions);
  const week = countsOver(input.trades, sessionSet);
  const trades: WeekReview['trades'] = {
    ...withRealized(plainCounts(week), sessionSet),
    reviewed: week.closedAll.filter((t) => t.review_state === 'reviewed' || t.review_state === 'promoted').length,
    unreviewed: week.closedAll.filter((t) => t.review_state === 'inbox' || t.review_state === 'history').length,
    dismissed: week.closedAll.filter((t) => t.review_state === 'dismissed').length,
    open_now: input.trades.filter((t) => t.status === 'open' && sessionSet.has(t.session)).length,
  };

  // 4. The best and worst counted trades.
  const top = week.counted.filter((t) => t.net > 0).sort((a, b) => b.net - a.net || tieOrder(a, b)).slice(0, 3).map(lineOf);
  const bottom = week.counted.filter((t) => t.net < 0).sort((a, b) => a.net - b.net || tieOrder(a, b)).slice(0, 3).map(lineOf);

  // 5. One row per session.
  const dailyByDate = new Map(input.dailies.map((d) => [d.session_date, d]));
  const days: WeekDay[] = sessions.map((day) => {
    const row = dailyByDate.get(day) ?? null;
    const cutoff = callCutoffMs(day);
    const daySet = new Set([day]);
    return {
      date: day,
      status: dayStatusOf(day, now),
      ...withRealized(plainCounts(countsOver(input.trades, daySet)), daySet),
      session_id: row?.id ?? null,
      user_bias: row?.user_bias ?? null,
      ai_bias: row?.ai_bias ?? null,
      user_timing: row?.user_bias ? callTiming(row.locked_at, cutoff, now) : null,
      ai_timing: row?.ai_bias ? callTiming(row.ai_at, cutoff, now) : null,
      bias_correct: row?.review_bias_correct ?? null,
      ai_correct: row?.review_ai_correct ?? null,
      lesson: row?.review_lesson ?? null,
      rules: rulesOf(row?.review_auto_json ?? null),
    };
  });

  // 6. The rules over the days the post-close run recorded.
  const recorded = days.map((d) => d.rules).filter((r) => r.recorded);
  const anySet = (r: WeekDayRules) => r.max_loss_set || r.giveback_set || r.max_trades_set;
  const rules: WeekReview['rules'] = {
    days_recorded: recorded.length,
    days_followed: recorded.filter((r) => r.rules_followed === true).length,
    days_broken: recorded.filter((r) => r.rules_followed === false).length,
    days_unmeasured: recorded.filter((r) => r.rules_followed == null && anySet(r)).length,
    days_no_limits: recorded.filter((r) => r.rules_followed == null && !anySet(r)).length,
    max_loss: tallyOf(recorded, (r) => ({ set: r.max_loss_set, followed: r.max_loss })),
    giveback: tallyOf(recorded, (r) => ({ set: r.giveback_set, followed: r.giveback })),
    max_trades: tallyOf(recorded, (r) => ({ set: r.max_trades_set, followed: r.max_trades })),
  };

  // 7. The calls, the weekly and the lessons.
  const withDaily = days.filter((d) => d.session_id != null);
  const bias = {
    user: accuracyLine(withDaily.map((d) => ({ bias: d.user_bias, call: d.bias_correct, timing: d.user_timing }))),
    ai: accuracyLine(withDaily.map((d) => ({ bias: d.ai_bias, call: d.ai_correct, timing: d.ai_timing }))),
  };
  const w = input.weekly;
  const weeklyCutoff = callCutoffMs(weekCutoffDay(monday));
  const weekly: WeekReview['weekly'] = w ? {
    session_id: w.id,
    user_bias: w.user_bias,
    ai_bias: w.ai_bias,
    user_timing: w.user_bias ? callTiming(w.locked_at, weeklyCutoff, now) : null,
    ai_timing: w.ai_bias ? callTiming(w.ai_at, weeklyCutoff, now) : null,
    bias_correct: w.review_bias_correct,
    ai_correct: w.review_ai_correct,
    lesson: w.review_lesson,
    game_plan: w.game_plan,
  } : null;
  const lessons = days
    .filter((d) => d.lesson != null && d.lesson.trim() !== '')
    .map((d) => ({ date: d.date, lesson: d.lesson as string }));

  // 8. The setups with an observation closed in the week.
  const setups: WeekSetupLine[] = [];
  for (const s of input.setups) {
    const inWeek = s.observations.filter((o) => o.close_session != null && sessionSet.has(o.close_session));
    if (!inWeek.length) continue;
    const before = pointOf(s.observations.filter((o) => o.close_session != null && o.close_session < monday));
    const after = pointOf(s.observations.filter((o) => o.close_session != null && o.close_session <= last_session));
    setups.push({
      setup_id: s.setup_id, name: s.name, active: s.active, week: statsLine([...inWeek]), before, after,
      decay_changed: before.decay !== after.decay,
    });
  }
  setups.sort((a, b) => a.name.localeCompare(b.name));

  // 9. Notes: each day, then the week's state, then a missing weekly.
  const notes: string[] = [];
  for (const d of days) {
    if (d.status !== 'ahead' && d.session_id == null) notes.push(`no daily checklist for ${d.date}`);
    else if (d.status === 'done' && d.session_id != null && !d.rules.recorded) notes.push(`rules not recorded for ${d.date}: no post-close run wrote them`);
  }
  if (state === 'not_started') notes.push("the week hasn't started: its review fills in as its sessions close");
  else if (state === 'in_progress') notes.push(`the week is still running: through ${through}`);
  if (!w) notes.push(`no weekly checklist for the week of ${monday}: its own call and lesson can't be saved`);

  // After the Phase 5 review: where net (each trade whole, on the session it went flat) and the week's sales part.
  const realizedWeek = realizedOver(sessionSet);
  if (realizedWeek === null) {
    notes.push("the week's sales couldn't be read lot by lot (a sync was running): net counts each trade that went flat this week whole");
  } else if (realizedWeek !== undefined && input.realized) {
    const lines: { amount: number; text: string }[] = [];
    for (const t of input.trades) {
      if (t.flags.includes('exercised')) continue;
      const by = [...(input.realized.get(t.key) ?? new Map<string, number>())].sort(([a], [b]) => a.localeCompare(b));
      const who = `${t.display} (${t.account_tag})`;
      if (t.status === 'closed' && t.close_session != null && sessionSet.has(t.close_session)) {
        // Counted whole in net: the part its sales realized before the week.
        const prior = by.filter(([s]) => s < monday);
        const amount = prior.reduce((s, [, v]) => s + v, 0);
        if (Math.round(amount) === 0) continue;
        const dates = prior.filter(([, v]) => Math.abs(v) >= 0.005).map(([s]) => s);
        lines.push({ amount, text: `${who}: ${signedWhole(amount)} of its ${signedWhole(t.net)} was realized before the week (${datesText(dates)})` });
      } else {
        // In no week's net here: the part its sales realized in the week.
        const amount = by.filter(([s]) => sessionSet.has(s)).reduce((s, [, v]) => s + v, 0);
        if (Math.round(amount) === 0) continue;
        const why = t.status === 'open' ? 'the trade is still open'
          : t.close_session != null && t.close_session > last_session ? `it went flat on ${t.close_session}, after the week`
          : "it didn't go flat this week";
        lines.push({ amount, text: `${who}: ${signedWhole(amount)} was realized this week by partial exits; ${why}, so net leaves it out` });
      }
    }
    if (lines.length) {
      notes.push(`the week's sales realized ${signedWhole(realizedWeek)}, each on its own session (FIFO lots, fees in); net (${signedWhole(week.net)}) counts each trade that went flat this week whole, on that session`);
      lines.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount) || a.text.localeCompare(b.text));
      for (const l of lines.slice(0, MAX_REALIZED_LINES)) notes.push(l.text);
      const rest = lines.length - MAX_REALIZED_LINES;
      if (rest > 0) notes.push(`and ${rest} more trade${rest === 1 ? '' : 's'} closed in pieces across the week's edge`);
    }
  }

  return {
    monday,
    sessions,
    last_session,
    state,
    through,
    as_of: now.toISOString(),
    trades,
    top,
    bottom,
    days,
    rules,
    bias,
    weekly,
    lessons,
    setups,
    notes,
    label: WEEK_LABEL,
  };
}
