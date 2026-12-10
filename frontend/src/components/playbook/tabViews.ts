/**
 * The Playbook tab's views (2026-11-24: the Morning Brief tab folded in, so
 * the whole day is one sidebar tab; its AI brief was removed 2026-11-25). Two
 * groups in the order of the day: the morning (the checklist, the bias calls
 * over time), then the trades (review, the list, the written-up entries,
 * setups, analytics, the nightly job's runs). Pure: no React, so the tests can
 * read it.
 */
export type View =
  | 'checklist' | 'bias'
  | 'inbox' | 'trades' | 'playbook' | 'setups' | 'analytics' | 'runs';

export interface SubTab { id: View; label: string; hint: string }

export const MORNING_TABS: SubTab[] = [
  { id: 'checklist', label: 'Checklist', hint: "Today's checklist: the readings, Stocks in Play with your plan and stops, your bias. Lock it by 10:00 ET" },
  { id: 'bias', label: 'Bias history', hint: 'Your bias calls and the AI\'s over time, as you graded them after the close' },
];

export const TRADE_TABS: SubTab[] = [
  { id: 'inbox', label: 'Inbox', hint: 'Trades to review: grade, setup and stop for each (keys 1 / 2 / 3, s, p, j / k)' },
  { id: 'trades', label: 'Trades', hint: 'Every trade from your fills, reviewed or not' },
  { id: 'playbook', label: 'Entries', hint: 'Trades written up through the five variables, with screenshots' },
  { id: 'setups', label: 'Setups', hint: 'Your setups, their rules and their stats' },
  { id: 'analytics', label: 'Analytics', hint: 'The setups ranked, and breakdowns by regime, time of day and grade' },
  { id: 'runs', label: 'Runs', hint: "The nightly job's runs: after the close and in the evening" },
];

export const VIEWS: View[] = [...MORNING_TABS, ...TRADE_TABS].map((t) => t.id);

export function isView(v: unknown): v is View {
  return typeof v === 'string' && (VIEWS as string[]).includes(v);
}

/** Minutes past midnight in New York. */
function etMinutes(now: Date): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return n('hour') * 60 + n('minute');
}

/**
 * Where the tab opens on a fresh load: the checklist until 4 PM ET, the review
 * inbox from 4 PM. Within a load the tab returns to the view last used.
 */
export function defaultView(now: Date): View {
  return etMinutes(now) < 16 * 60 ? 'checklist' : 'inbox';
}
