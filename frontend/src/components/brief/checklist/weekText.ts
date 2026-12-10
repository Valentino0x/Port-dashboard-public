/**
 * Words for a week's review (Playbook Phase 5): the headline, the trades
 * line, the rules kept (an unset limit reads 'no limit set', never 'not
 * measured', which is kept for a set limit the monitor had no readings for),
 * a day's rules, a trade's line, a setup's line with its expectancy before
 * and after the week, and which week the current weekly's top card shows
 * ("Last week", or "Week just ended" from Friday's post-close until Sunday
 * 18:00 ET). Net counts each closed trade whole on the session it went flat;
 * where the sales realized something else (a trade closed in pieces across
 * the week's edge), the trades line leads with what the sales realized and
 * the days show it in their own column. Pure (no React, no DOM), so
 * tests/playbook-analytics-ui.test.ts checks the wording.
 */
import { dowDate, rCoverageText, signedR, signedWhole, withDowDates } from '../../playbook/loopText';
import type { DecayStatus } from '../../playbook/statsTypes';
import { addDays } from './format';
import type {
  RuleTally, WeekCounts, WeekDayRules, WeekReview, WeekSetupLine, WeekSetupPoint, WeekState, WeekTradeLine,
} from './reviewTypes';

/** 'Week of Mon 11-16 – Fri 11-20 · complete' | '… · so far, through Wed 11-18' | '… · not started'. The end is dowDate(last_session); a holiday Friday ends it on Thu. */
export function weekHeadline(w: Pick<WeekReview, 'monday' | 'last_session' | 'state' | 'through'>): string {
  const where = w.state === 'complete' ? 'complete'
    : w.state === 'in_progress' ? (w.through ? `so far, through ${dowDate(w.through)}` : 'so far')
      : 'not started';
  return `Week of ${dowDate(w.monday)} – ${dowDate(w.last_session)} · ${where}`;
}

/**
 * What a set's sales realized, when it reads differently from its net (a trade closed in pieces across the set's
 * edge): the whole-dollar figure, else null (realized not sent, not readable, or the same as net in whole dollars).
 */
export function realizedApart(c: Pick<WeekCounts, 'net' | 'closed' | 'realized'>): number | null {
  if (c.realized == null || !Number.isFinite(c.realized)) return null;
  const net = c.closed > 0 ? c.net : 0;
  return signedWhole(c.realized) === signedWhole(net) ? null : c.realized;
}

/**
 * 'Trades: 6 opened, 6 closed, net +$350 · +1.50R on 2 of 6 · 4W / 2L · 1 opened this week still open'. When the
 * week's sales realized something else than the closed trades' net (a trade closed in pieces across the week's edge,
 * `realized`), it leads with that: 'Trades: 64 opened, 66 closed · realized -$9,680 (sales this week) · net +$1,195
 * (closed trades, whole) · …'. The open count is only the trades opened in the week (a position carried in is not
 * counted), which a daily section H's 'open now' does count.
 */
export function weekTradesLine(t: WeekReview['trades']): string {
  const realized = realizedApart(t);
  const sales = realized != null ? `realized ${signedWhole(realized)} (sales this week)` : '';
  let s = t.closed === 0
    ? `Trades: ${t.opened} opened, none closed${sales ? ` · ${sales}` : ''}`
    : sales
      ? `Trades: ${t.opened} opened, ${t.closed} closed · ${sales} · net ${signedWhole(t.net)} (closed trades, whole)`
      : `Trades: ${t.opened} opened, ${t.closed} closed, net ${signedWhole(t.net)}`;
  if (t.r_count > 0) s += ` · ${signedR(t.r_sum)} on ${t.r_count} of ${t.closed}`;
  if (t.closed > 0) s += ` · ${t.wins}W / ${t.losses}L`;
  if (t.exercised_left_out > 0) s += ` · ${t.exercised_left_out} exercised left out`;
  if (t.open_now > 0) s += ` · ${t.open_now} opened this week still open`;
  return s;
}

/**
 * A day row's Realized cell: what the day's sales realized, whatever trade they belong to ('+$777'); '—' with no sale
 * to show (0 and nothing closed); '?' when the lots couldn't be read; null when the review carries no realized at all.
 */
export function dayRealizedText(d: Pick<WeekCounts, 'closed' | 'realized'>): string | null {
  if (d.realized === undefined) return null;
  if (d.realized === null || !Number.isFinite(d.realized)) return '?';
  if (Math.round(d.realized) === 0 && d.closed === 0) return '—';
  return signedWhole(d.realized);
}

/** A day row's R cell: '+47.44R (2/23)' with R on some of the closed trades, '+1.00R' on all, '—' on none. */
export function dayRText(d: Pick<WeekCounts, 'closed' | 'r_sum' | 'r_count'>): string {
  if (d.r_sum == null) return '—';
  const cov = rCoverageText({ r_count: d.r_count, n: d.closed });
  return `${signedR(d.r_sum)}${cov ? ` ${cov}` : ''}`;
}

const NO_WEEKLY_NOTE = 'no weekly checklist for the week of ';
// The per-day notes of §4.6 step 9: one per day, collapsed into one line per kind.
const DAY_NOTE = /^(no daily checklist for|rules not recorded for) (\d{4}-\d{2}-\d{2})(.*)$/;

/** Dates as runs of consecutive sessions: 'Mon 11-16 – Wed 11-18, Fri 11-20'; two in a row read 'Mon 11-16, Tue 11-17'. */
function datesRuns(dates: readonly string[], sessions: readonly string[]): string {
  const sorted = [...new Set(dates)].sort();
  const runs: string[][] = [];
  for (const d of sorted) {
    const run = runs[runs.length - 1];
    const prev = run?.[run.length - 1];
    const i = sessions.indexOf(d);
    if (run && prev != null && i > 0 && sessions[i - 1] === prev) run.push(d);
    else runs.push([d]);
  }
  return runs.map((r) => (r.length >= 3 ? `${dowDate(r[0])} – ${dowDate(r[r.length - 1])}` : r.map(dowDate).join(', '))).join(', ');
}

/**
 * The review's notes as the UI lists them: dates in 'Mon 11-16' form, each kind of per-day note ('no daily checklist
 * for …', 'rules not recorded for …') collapsed into one line at its first place ('no daily checklist for Mon 11-16 –
 * Fri 11-20'), and the missing-weekly note left out when the caller says so itself (`omitNoWeekly`).
 */
export function weekNotesOf(notes: readonly string[], sessions: readonly string[], opts: { omitNoWeekly?: boolean } = {}): string[] {
  const groups = new Map<string, { head: string; tail: string; dates: string[] }>();
  const out: (string | { group: string })[] = [];
  for (const n of notes) {
    if (opts.omitNoWeekly && n.startsWith(NO_WEEKLY_NOTE)) continue;
    const m = DAY_NOTE.exec(n);
    if (!m) {
      out.push(withDowDates(n));
      continue;
    }
    const key = `${m[1]}\u0000${m[3]}`;
    const g = groups.get(key);
    if (g) g.dates.push(m[2]);
    else {
      groups.set(key, { head: m[1], tail: m[3], dates: [m[2]] });
      out.push({ group: key });
    }
  }
  return out.map((x) => {
    if (typeof x === 'string') return x;
    const g = groups.get(x.group)!;
    return `${g.head} ${datesRuns(g.dates, sessions)}${withDowDates(g.tail)}`;
  });
}

/** 'Reviewed 3 of 6 closed · 2 not reviewed · 1 dismissed'; '' when closed = 0; a zero part is left out. */
export function weekReviewedLine(t: WeekReview['trades']): string {
  if (t.closed === 0) return '';
  let s = `Reviewed ${t.reviewed} of ${t.closed} closed`;
  if (t.unreviewed > 0) s += ` · ${t.unreviewed} not reviewed`;
  if (t.dismissed > 0) s += ` · ${t.dismissed} dismissed`;
  return s;
}

/** One rule's days: 'no limit set' when none had it set; else '✓1 ✗1 not measured 1 no limit 1'; 'not recorded' with none. */
function tallyText(t: RuleTally): string {
  if (t.no_limit > 0 && t.followed === 0 && t.broken === 0 && t.not_measured === 0) return 'no limit set';
  const parts = [
    t.followed > 0 ? `✓${t.followed}` : '',
    t.broken > 0 ? `✗${t.broken}` : '',
    t.not_measured > 0 ? `not measured ${t.not_measured}` : '',
    t.no_limit > 0 ? `no limit ${t.no_limit}` : '',
  ].filter(Boolean);
  return parts.length ? parts.join(' ') : 'not recorded';
}

/**
 * 'Rules kept on 1 of 2 measured days · daily stop ✓1 not measured 1 · giveback no limit set · max trades ✓1 ✗1': the
 * denominator is the measured days (followed or broken); recorded days that weren't are counted apart,
 * 'Rules kept on 0 of 2 measured days (2 more recorded, not measured)', and with none measured 'Rules: no measured day (…)'.
 */
export function rulesLine(r: WeekReview['rules']): string {
  if (r.days_recorded === 0) return 'Rules: no post-close record this week';
  const measured = r.days_followed + r.days_broken;
  const extra = r.days_unmeasured + r.days_no_limits;
  const why = r.days_unmeasured > 0 && r.days_no_limits > 0
    ? `: ${r.days_unmeasured} not measured, ${r.days_no_limits} with no limit set`
    : r.days_unmeasured > 0 ? ', not measured' : ', no limit set';
  const head = measured > 0
    ? `Rules kept on ${r.days_followed} of ${measured} measured day${measured === 1 ? '' : 's'}` + (extra > 0 ? ` (${extra} more recorded${why})` : '')
    : `Rules: no measured day (${extra} recorded${why})`;
  return head
    + ` · daily stop ${tallyText(r.max_loss)} · giveback ${tallyText(r.giveback)} · max trades ${tallyText(r.max_trades)}`;
}

/** 'not recorded' | '✓' | '✗ max trades' (the broken ones, 'daily stop, giveback, max trades' order) | 'no limits set' | 'not measured'. */
export function dayRulesText(r: WeekDayRules): string {
  if (!r.recorded) return 'not recorded';
  if (r.rules_followed === true) return '✓';
  if (r.rules_followed === false) {
    const broken = [
      r.max_loss === false ? 'daily stop' : '',
      r.giveback === false ? 'giveback' : '',
      r.max_trades === false ? 'max trades' : '',
    ].filter(Boolean);
    return broken.length ? `✗ ${broken.join(', ')}` : '✗';
  }
  return !r.max_loss_set && !r.giveback_set && !r.max_trades_set ? 'no limits set' : 'not measured';
}

/** 'AAA +$300 (+2.00R · Pullback · A)'; parts left out when null: 'GGG +$100'. */
export function tradeLineText(t: WeekTradeLine): string {
  const parts = [t.r != null ? signedR(t.r) : '', t.setup_name ?? '', t.grade ?? ''].filter(Boolean);
  return `${t.display} ${signedWhole(t.net)}${parts.length ? ` (${parts.join(' · ')})` : ''}`;
}

const DECAY_WORD: Record<DecayStatus, string> = { insufficient: 'needs 20', ok: 'ok', decay: 'decay' };
const word = (p: WeekSetupPoint): string => DECAY_WORD[p.decay] ?? p.decay;

/**
 * 'Pullback: 4 closed this week, net +$450 · expectancy now +0.75R over all 4 (R on 2 of 4), none before the week · decay: needs 20'.
 * The week's count is the week's; the expectancy is the setup's whole record through the week ('over all N') against
 * its record before the week ('was +0.40R over 30 before the week'), so neither reads as the week's own.
 */
export function setupLineText(s: WeekSetupLine): string {
  const head = `${s.name}: ${s.week.n} closed this week, net ${signedWhole(s.week.net)}`;
  const b = s.before;
  const exp = s.after.r_count > 0
    ? ` · expectancy now ${signedR(s.after.expectancy_r)} over all ${s.after.n} (R on ${s.after.r_count} of ${s.after.n}), `
      + (b.r_count > 0 ? `was ${signedR(b.expectancy_r)} over ${b.n} before the week${b.r_count < b.n ? ` (R on ${b.r_count} of ${b.n})` : ''}`
        : b.n > 0 ? `was — (no R on the ${b.n} before the week)` : 'none before the week')
    : ` · expectancy now ${signedWhole(s.after.expectancy_usd)} over all ${s.after.n}, `
      + (b.n > 0 ? `was ${signedWhole(b.expectancy_usd)} over ${b.n} before the week` : 'none before the week');
  const decay = s.decay_changed ? ` · decay: ${word(s.before)} → ${word(s.after)}` : ` · decay: ${word(s.after)}`;
  return `${head}${exp}${decay}`;
}

/**
 * The weekly's top card (ChecklistView): its own week once that week's review is complete, from Friday's
 * post-close until Sunday 18:00 ET while the weekly is still the week just ended ({ monday: sessionMonday,
 * own: true, title: 'Week just ended' }), else the week before ({ monday: sessionMonday − 7 days, own: false,
 * title: 'Last week' }); null while the own week's state isn't known yet.
 */
export function lastWeekCardOf(sessionMonday: string, ownState: WeekState | null): { monday: string; own: boolean; title: string } | null {
  if (ownState == null) return null;
  if (ownState === 'complete') return { monday: sessionMonday, own: true, title: 'Week just ended' };
  return { monday: addDays(sessionMonday, -7), own: false, title: 'Last week' };
}
