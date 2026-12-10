/**
 * Playbook Phase 5 (contract §4.5): the trader's bias calls and the AI's, as
 * the trader graded them in each session's post-close review. Pure: no
 * database, no clock beyond its arguments.
 *
 * Score = (yes + ½ partly) / scored calls. A side's answer counts only when
 * that side's bias was recorded (else it is 'ignored', shown), and only when
 * the call was in by CALL_CUTOFF_HHMM ET on its session (the trader's by the
 * session's lock, the AI's by its run): a call made, changed or re-run later
 * could have seen the market move, so it is 'late', counted and never scored.
 * Nothing here grades a bias: SPY's move (spyMoveOf) is a fact shown beside a
 * call, never a grade. Context, not a test.
 */
import { etWallToUtcMs } from '../util/et-wall';
import { prevTradingDay } from '../util/market-hours';
import {
  ACCURACY_SMALL_SAMPLE, CALL_CUTOFF_HHMM, CALL_VALUE,
  type AccuracyLine, type BiasAccuracy, type CallTiming, type HeadToHead,
} from './review-types';
import { BIASES, type Bias, type ReviewCall } from './types';

export interface CallRow { bias: Bias | null; call: ReviewCall | null; timing: CallTiming | null }
export interface PairRow {
  user_bias: Bias | null; ai_bias: Bias | null; bias_correct: ReviewCall | null; ai_correct: ReviewCall | null;
  user_timing: CallTiming | null; ai_timing: CallTiming | null;
}

/** UTC ms of CALL_CUTOFF_HHMM ET on `day` (etWallToUtcMs, src/util/et-wall.ts:18). */
export function callCutoffMs(day: string): number {
  return etWallToUtcMs(day, CALL_CUTOFF_HHMM);
}

/** `at` set: at ≤ cutoff → 'in_time', else 'late'. `at` null: now < cutoff → 'pending', else 'late'. */
export function callTiming(at: string | null, cutoffMs: number, now: Date): CallTiming {
  if (at != null) {
    const t = Date.parse(at);
    return Number.isFinite(t) && t <= cutoffMs ? 'in_time' : 'late';
  }
  return now.getTime() < cutoffMs ? 'pending' : 'late';
}

export function accuracyLine(rows: readonly CallRow[]): AccuracyLine {
  let answered = 0;
  let yes = 0;
  let partly = 0;
  let no = 0;
  let open = 0;
  let ignored = 0;
  let late = 0;
  for (const r of rows) {
    if (r.bias == null) {
      if (r.call != null) ignored++;
      continue;
    }
    if (r.timing === 'late') { late++; continue; }
    // In time or pending (a recorded bias always has a timing; a missing one reads as not yet known).
    if (r.call == null || r.timing !== 'in_time') { open++; continue; }
    answered++;
    if (r.call === 'yes') yes++;
    else if (r.call === 'partly') partly++;
    else no++;
  }
  return {
    answered,
    yes,
    partly,
    no,
    score: answered ? (yes + 0.5 * partly) / answered : null,
    yes_rate: answered ? yes / answered : null,
    open,
    ignored,
    late,
    small_sample: answered < ACCURACY_SMALL_SAMPLE,
  };
}

/** accuracyLine over each bias's rows, every bias in BIASES order (src/checklist/types.ts:31). */
export function byBias(rows: readonly CallRow[]): Record<Bias, AccuracyLine> {
  const out = {} as Record<Bias, AccuracyLine>;
  for (const b of BIASES) out[b] = accuracyLine(rows.filter((r) => r.bias === b));
  return out;
}

/** Over the sessions where both sides are scored: both biases recorded, both in time, both answered. */
export function headToHead(rows: readonly PairRow[]): HeadToHead {
  let sessions = 0;
  let userSum = 0;
  let aiSum = 0;
  let userBetter = 0;
  let aiBetter = 0;
  let same = 0;
  let agreed = 0;
  for (const r of rows) {
    if (r.user_bias == null || r.ai_bias == null || r.bias_correct == null || r.ai_correct == null) continue;
    if (r.user_timing !== 'in_time' || r.ai_timing !== 'in_time') continue;
    sessions++;
    const u = CALL_VALUE[r.bias_correct];
    const a = CALL_VALUE[r.ai_correct];
    userSum += u;
    aiSum += a;
    if (u > a) userBetter++;
    else if (u < a) aiBetter++;
    else same++;
    if (r.user_bias === r.ai_bias) agreed++;
  }
  return {
    sessions,
    user_score: sessions ? userSum / sessions : null,
    ai_score: sessions ? aiSum / sessions : null,
    user_better: userBetter,
    ai_better: aiBetter,
    same,
    agreed,
  };
}

const userRows = (rows: readonly PairRow[]): CallRow[] => rows.map((r) => ({ bias: r.user_bias, call: r.bias_correct, timing: r.user_timing }));
const aiRows = (rows: readonly PairRow[]): CallRow[] => rows.map((r) => ({ bias: r.ai_bias, call: r.ai_correct, timing: r.ai_timing }));

export function biasAccuracy(rows: readonly PairRow[]): BiasAccuracy {
  const user = userRows(rows);
  const ai = aiRows(rows);
  return {
    user: accuracyLine(user),
    ai: accuracyLine(ai),
    both: headToHead(rows),
    by_bias: { user: byBias(user), ai: byBias(ai) },
  };
}

/** Each side's line over a set of sessions (the weekly lines; the week review's daily calls). */
export function sideLines(rows: readonly PairRow[]): { user: AccuracyLine; ai: AccuracyLine } {
  return { user: accuracyLine(userRows(rows)), ai: accuracyLine(aiRows(rows)) };
}

export interface SpyMove { pct: number | null; gap_pct: number | null; oc_pct: number | null }

/**
 * SPY on `date`, in percent: d = the bar dated `date`, p = the bar dated prevTradingDay(date) (market-hours.ts:76; any
 * other earlier bar doesn't count, so a missing session never turns this into a two-day move).
 * pct = (d.close / p.close − 1) × 100 and gap_pct = (d.open / p.close − 1) × 100, null without d or p or when p.close ≤ 0;
 * oc_pct = (d.close / d.open − 1) × 100, null without d or when d.open ≤ 0.
 */
export function spyMoveOf(bars: readonly { date: string; open: number; close: number }[], date: string): SpyMove {
  const prev = prevTradingDay(date);
  const d = bars.find((b) => b.date === date);
  const p = bars.find((b) => b.date === prev);
  if (!d) return { pct: null, gap_pct: null, oc_pct: null };
  const fin = (x: number) => Number.isFinite(x);
  const pOk = p != null && fin(p.close) && p.close > 0;
  return {
    pct: pOk && fin(d.close) ? (d.close / p!.close - 1) * 100 : null,
    gap_pct: pOk && fin(d.open) ? (d.open / p!.close - 1) * 100 : null,
    oc_pct: fin(d.open) && d.open > 0 && fin(d.close) ? (d.close / d.open - 1) * 100 : null,
  };
}
