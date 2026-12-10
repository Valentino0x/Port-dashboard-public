/**
 * Words for Playbook → Bias history (Phase 5, SPEC §2.5): each
 * day's calls as the calendar shows them (the trader's own yes / partly / no,
 * never an automatic grade), a day's title with when each call was in and
 * SPY's move beside it as a fact, the accuracy lines with their counts, the
 * head to head and a weekly call's row. A call counts only when it was in by
 * 10:00 ET on its session (yours locked, the AI's run): a late one is marked
 * '*' and counted apart. Pure (no React, no DOM), so
 * tests/playbook-analytics-ui.test.ts checks the wording; times in ET.
 */
import type { CalendarCategory } from '../../history/calendarModel';
import { dowDate, time12 } from '../../playbook/loopText';
import { BIAS_WORD } from './format';
import type { AccuracyLine, BiasDay, HeadToHead, WeekCall } from './reviewTypes';
import type { Bias } from './types';

export type CallSide = 'user' | 'ai';

/** The side's bias null → 'none'; bias set and answered → the answer; bias set, no answer → 'open'. */
export function categoryOf(d: Pick<BiasDay, 'user_bias' | 'ai_bias' | 'bias_correct' | 'ai_correct'>, side: CallSide): CalendarCategory {
  const bias = side === 'user' ? d.user_bias : d.ai_bias;
  const call = side === 'user' ? d.bias_correct : d.ai_correct;
  if (bias == null) return 'none';
  return call ?? 'open';
}

const SHORT: Record<Bias, string> = { risk_on: 'on', neutral: 'neu', risk_off: 'off' };

/** risk_on 'on', neutral 'neu', risk_off 'off', null '—'. */
export function biasShort(b: Bias | null): string {
  return b ? SHORT[b] : '—';
}

/** '+1.00%' / '-1.00%' (two decimals, sign always; '0.00%'), null → ''. */
export function pct2(x: number | null): string {
  if (x == null || !Number.isFinite(x)) return '';
  const s = Math.abs(x).toFixed(2);
  return Number(s) === 0 ? `${s}%` : `${x > 0 ? '+' : '-'}${s}%`;
}

const pctWhole = (x: number | null): string => (x == null ? '—' : `${Math.round(x * 100)}%`);

/** '9:45 AM ET': the clock times beside the calls say their zone, as the rest of the panel's times do. */
const timeEt = (iso: string | null): string => {
  const t = time12(iso);
  return t ? `${t} ET` : '';
};

function userWhen(d: BiasDay): string {
  switch (d.user_timing) {
    case 'in_time': return `, locked ${timeEt(d.locked_at)}`;
    case 'pending': return ', not locked yet';
    case 'late': return d.locked_at ? `, locked ${timeEt(d.locked_at)}: late, not scored` : ', not locked by 10:00 ET: not scored';
    default: return '';
  }
}

function aiWhen(d: BiasDay): string {
  switch (d.ai_timing) {
    case 'in_time': return `, run ${timeEt(d.ai_at)}`;
    case 'late': return `, run ${timeEt(d.ai_at)}: late, not scored`;
    default: return '';
  }
}

function spyText(d: Pick<BiasDay, 'spy_pct' | 'spy_gap_pct' | 'spy_oc_pct'>): string {
  if (d.spy_pct != null) {
    const parts = [
      d.spy_gap_pct != null ? `gap ${pct2(d.spy_gap_pct)}` : '',
      d.spy_oc_pct != null ? `open to close ${pct2(d.spy_oc_pct)}` : '',
    ].filter(Boolean);
    return `SPY ${pct2(d.spy_pct)} close to close${parts.length ? ` (${parts.join(', ')})` : ''}`;
  }
  if (d.spy_oc_pct != null) return `SPY ${pct2(d.spy_oc_pct)} open to close (no prior bar)`;
  return 'SPY: no bar';
}

/**
 * 'Mon 11-16 · you: risk on (yes, locked 9:45 AM ET) · AI: risk off (no, run
 * 9:25 AM ET) · SPY +1.00% close to close (gap +0.50%, open to close +0.50%) ·
 * rules kept'. SPY's move is a fact beside the calls, never their grade.
 */
export function dayTitle(d: BiasDay): string {
  const parts = [
    dowDate(d.date),
    d.user_bias ? `you: ${BIAS_WORD[d.user_bias]} (${d.bias_correct ?? 'not graded'}${userWhen(d)})` : 'you: no bias',
    d.ai_bias ? `AI: ${BIAS_WORD[d.ai_bias]} (${d.ai_correct ?? 'not graded'}${aiWhen(d)})` : 'AI: none',
    spyText(d),
  ];
  if (d.rules_followed === true) parts.push('rules kept');
  else if (d.rules_followed === false) parts.push('a rule broken');
  return parts.join(' · ');
}

/**
 * '75% (2 graded: 1 yes · 1 partly · 0 no) · small sample'; '— (none
 * scored)' with nothing scored; then what isn't scored: the calls not graded
 * yet, the late ones, the answers given without a bias.
 */
export function accuracyText(a: AccuracyLine): string {
  let s = a.answered === 0 || a.score == null
    ? '— (none scored)'
    : `${Math.round(a.score * 100)}% (${a.answered} graded: ${a.yes} yes · ${a.partly} partly · ${a.no} no)`;
  if (a.answered > 0 && a.small_sample) s += ' · small sample';
  if (a.open > 0) s += ` · ${a.open} not graded yet`;
  if (a.late > 0) s += ` · ${a.late} late (not in by 10:00 ET: not scored)`;
  if (a.ignored > 0) s += ` · ${a.ignored} answered without a bias (not counted)`;
  return s;
}

/**
 * 'Both graded on 1 session: you 100%, AI 0% · you better 1 · AI better 0 · graded alike 0'; null when sessions = 0.
 * 'graded alike' = your answer and the AI's were worth the same; whether the two calls were the same bias is agreedText's.
 */
export function headToHeadText(h: HeadToHead): string | null {
  if (h.sessions === 0) return null;
  return `Both graded on ${h.sessions} session${h.sessions === 1 ? '' : 's'}: you ${pctWhole(h.user_score)}, AI ${pctWhole(h.ai_score)}`
    + ` · you better ${h.user_better} · AI better ${h.ai_better} · graded alike ${h.same}`;
}

/** 'you and the AI made the same call on 0 of 1' (the same bias, whatever the grades); null when sessions = 0. */
export function agreedText(h: HeadToHead): string | null {
  if (h.sessions === 0) return null;
  return `you and the AI made the same call on ${h.agreed} of ${h.sessions}`;
}

/**
 * The calendar footer's counts for one side, in the accuracy card's terms (AccuracyLine's answered / late / open) so
 * the two agree: graded = answered and scored (a late answer is not), late = the side's late calls (answered or not),
 * open = no answer yet, or a call not in yet (pending), none = no call from that side. They add up to the days.
 */
export function calendarCounts(days: readonly BiasDay[], side: CallSide): { graded: number; late: number; open: number; none: number } {
  const out = { graded: 0, late: 0, open: 0, none: 0 };
  for (const d of days) {
    const c = categoryOf(d, side);
    const timing = side === 'user' ? d.user_timing : d.ai_timing;
    if (c === 'none') out.none++;
    else if (timing === 'late') out.late++;
    else if (c === 'open' || timing !== 'in_time') out.open++;
    else out.graded++;
  }
  return out;
}

/**
 * The call a post-close review grades, said beside its buttons: "The week's call: you risk off · AI none" / "The day's
 * call: you risk on · AI neutral".
 */
export function reviewCallText(kind: 'daily' | 'weekly', userBias: Bias | null, aiBias: Bias | null): string {
  return `${kind === 'weekly' ? "The week's call" : "The day's call"}: you ${userBias ? BIAS_WORD[userBias] : 'no bias'} · AI ${aiBias ? BIAS_WORD[aiBias] : 'none'}`;
}

/** Under "Was your bias right?" when the session has no bias of yours: an answer there is set aside, never scored. */
export function noBiasText(kind: 'daily' | 'weekly'): string {
  return `no bias set ${kind === 'weekly' ? 'this week' : 'this session'}: an answer isn't scored`;
}

/** 'Week of Mon 11-16 · you risk on (not graded) · AI none · lesson'; a late call says 'late: not scored'. */
export function weekRowText(w: WeekCall): string {
  const you = `you ${w.user_bias ? BIAS_WORD[w.user_bias] : 'no bias'} (${w.bias_correct ?? 'not graded'}${w.user_bias && w.user_timing === 'late' ? ', late: not scored' : ''})`;
  const ai = `AI ${w.ai_bias ? `${BIAS_WORD[w.ai_bias]} (${w.ai_correct ?? 'not graded'}${w.ai_timing === 'late' ? ', late: not scored' : ''})` : 'none'}`;
  return `Week of ${dowDate(w.monday)} · ${you} · ${ai}${w.lesson ? ' · lesson' : ''}`;
}

/** The dates whose `side` call is late (that side's bias set, timing 'late') → '*': CategoryCalendar's unscoredByDate. */
export function unscoredOf(days: readonly BiasDay[], side: CallSide): Record<string, string> {
  const out: Record<string, string> = {};
  for (const d of days) {
    const bias = side === 'user' ? d.user_bias : d.ai_bias;
    const timing = side === 'user' ? d.user_timing : d.ai_timing;
    if (bias != null && timing === 'late') out[d.date] = '*';
  }
  return out;
}

export const UNSCORED_LEGEND = '* not in by 10:00 ET: shown, not scored';
