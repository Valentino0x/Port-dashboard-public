/**
 * The calendar's pure parts (A3, Playbook Phase 5): the month grid, the P&L
 * mode's heat, week totals and month totals (moved verbatim from
 * PnlCalendar.tsx, so History's calendar renders exactly as before), and the
 * category mode the bias history uses: a day's yes / partly / no with a glyph
 * beside its colour, and the week's and month's tallies. No React, no DOM, so
 * tests/calendar-ui.test.ts checks it. P&L dates are the browser's local
 * calendar (as they always were); the bias history's are ET session dates.
 */

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

export const pad = (n: number) => String(n).padStart(2, '0');

/** Tailwind classes for a P&L value's heat tile. White text on a green/red
 *  tinted background — the tint signals profit/loss, the text stays readable. */
export function pnlHeat(v: number | undefined): string {
  if (v === undefined) return 'bg-transparent text-gray-700'; // empty / future day — kept faint
  if (v > 0) return 'bg-emerald-500/25 text-white';
  if (v < 0) return 'bg-red-500/25 text-white';
  return 'bg-gray-800 text-white';
}

export const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const shortDate = (d: Date) => `${MONTHS[d.getMonth()]} ${d.getDate()}`;

export interface WeekTotalData {
  /** Sum of the row's days that fall in the month shown; null when none has a P&L. */
  inMonth: number | null;
  /** Sum of the whole Mon–Sun week, days in the neighbouring month included; null when none has a P&L. */
  full: number | null;
  /** The row runs into another month. */
  partial: boolean;
  /** "Oct 26 – Nov 1". */
  span: string;
}

/** The week whose Monday is day `mondayDay` of the month shown (≤ 0 or past month end = the neighbouring month). */
export function weekTotal(pnlByDate: Record<string, number>, year: number, month0: number, mondayDay: number): WeekTotalData {
  let inMonth: number | null = null;
  let full: number | null = null;
  let partial = false;
  const days: Date[] = [];
  for (let k = 0; k < 7; k++) {
    const dt = new Date(year, month0, mondayDay + k);
    days.push(dt);
    const v = pnlByDate[ymd(dt)];
    const mine = dt.getMonth() === month0;
    if (!mine) partial = true;
    if (v === undefined) continue;
    full = (full ?? 0) + v;
    if (mine) inMonth = (inMonth ?? 0) + v;
  }
  return { inMonth, full, partial, span: `${shortDate(days[0])} – ${shortDate(days[6])}` };
}

/** Per-month totals for the yearly view; NaN for a month with no P&L. */
export function monthTotals(pnlByDate: Record<string, number>, y: number): number[] {
  const sums = new Array(12).fill(0);
  const seen = new Array(12).fill(false);
  for (const [d, v] of Object.entries(pnlByDate)) {
    if (Number(d.slice(0, 4)) !== y) continue;
    const m = Number(d.slice(5, 7)) - 1;
    sums[m] += v; seen[m] = true;
  }
  return sums.map((s, i) => (seen[i] ? s : NaN));
}

/** The month's cells by week row, Monday first: null before the 1st and after the last day. */
export function monthGrid(year: number, month0: number): { startWeekday: number; weeks: (number | null)[][] } {
  const first = new Date(year, month0, 1);
  const startWeekday = (first.getDay() + 6) % 7; // Mon = 0
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const cells: (number | null)[] = [];
  for (let i = 0; i < startWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  while (cells.length % 7) cells.push(null);
  const weeks: (number | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return { startWeekday, weeks };
}

/** The day of the month a grid row's Monday falls on (≤ 0: in the month before), as weekTotal reads it. */
export const rowMonday = (startWeekday: number, row: number): number => row * 7 - startWeekday + 1;

// ── The category mode (the bias history's yes / partly / no) ──

export type CalendarCategory = 'yes' | 'partly' | 'no' | 'open' | 'none';
export const CATEGORIES: readonly CalendarCategory[] = ['yes', 'partly', 'no', 'open', 'none'];
export const CATEGORY_CLASS: Record<CalendarCategory, string> = {
  yes: 'bg-emerald-500/25 text-white',
  partly: 'bg-amber-500/25 text-white',
  no: 'bg-red-500/25 text-white',
  open: 'bg-transparent text-gray-300 ring-1 ring-inset ring-gray-600',
  none: 'bg-gray-800/60 text-gray-500',
};
export const CATEGORY_LABEL: Record<CalendarCategory, string> = { yes: 'Yes', partly: 'Partly', no: 'No', open: 'Not graded', none: 'No call' };
/** Shown in the tile and the legend, so the grade reads without colour (a red-green colour-blind reader, a grey screenshot). */
export const CATEGORY_GLYPH: Record<CalendarCategory, string> = { yes: '✓', partly: '½', no: '✗', open: '?', none: '' };

export interface CallTally { answered: number; yes: number; partly: number; no: number; score: number | null }

/** yes / partly / no counted; open and none are not answers. score = (yes + ½ partly) / answered. */
export function callTally(cats: readonly CalendarCategory[]): CallTally {
  let yes = 0;
  let partly = 0;
  let no = 0;
  for (const c of cats) {
    if (c === 'yes') yes++;
    else if (c === 'partly') partly++;
    else if (c === 'no') no++;
  }
  const answered = yes + partly + no;
  return { answered, yes, partly, no, score: answered ? (yes + 0.5 * partly) / answered : null };
}

/** '—' when none answered, else the score as a whole percent: '67%'. */
export function tallyLabel(t: CallTally): string {
  return t.answered === 0 || t.score == null ? '—' : `${Math.round(t.score * 100)}%`;
}

/** '2 yes · 1 partly · 0 no of 3 graded', or 'none graded'. */
export function tallyTitle(t: CallTally): string {
  return t.answered === 0 ? 'none graded' : `${t.yes} yes · ${t.partly} partly · ${t.no} no of ${t.answered} graded`;
}

// A third and two thirds, with room for the division's last bit (4 / 6 against 2 / 3).
const EPS = 1e-9;

/** 'text-gray-700' when none answered; score ≥ 2/3 → CATEGORY_CLASS.yes; score ≤ 1/3 → .no; else .partly. */
export function tallyClass(t: CallTally): string {
  if (t.answered === 0 || t.score == null) return 'text-gray-700';
  if (t.score >= 2 / 3 - EPS) return CATEGORY_CLASS.yes;
  if (t.score <= 1 / 3 + EPS) return CATEGORY_CLASS.no;
  return CATEGORY_CLASS.partly;
}

/** The categories of one grid row's seven dates (mondayDay as weekTotal reads it), split in month / whole week. */
export function weekCategories(valueByDate: Record<string, CalendarCategory>, year: number, month0: number, mondayDay: number):
  { inMonth: CalendarCategory[]; full: CalendarCategory[]; partial: boolean; span: string } {
  const inMonth: CalendarCategory[] = [];
  const full: CalendarCategory[] = [];
  let partial = false;
  const days: Date[] = [];
  for (let k = 0; k < 7; k++) {
    const dt = new Date(year, month0, mondayDay + k);
    days.push(dt);
    const v = valueByDate[ymd(dt)];
    const mine = dt.getMonth() === month0;
    if (!mine) partial = true;
    if (v === undefined) continue;
    full.push(v);
    if (mine) inMonth.push(v);
  }
  return { inMonth, full, partial, span: `${shortDate(days[0])} – ${shortDate(days[6])}` };
}

/** Each month's categories in year y (12 lists). */
export function monthCategories(valueByDate: Record<string, CalendarCategory>, y: number): CalendarCategory[][] {
  const out: CalendarCategory[][] = Array.from({ length: 12 }, () => []);
  for (const [d, v] of Object.entries(valueByDate)) {
    if (Number(d.slice(0, 4)) !== y) continue;
    const m = Number(d.slice(5, 7)) - 1;
    if (m >= 0 && m < 12) out[m].push(v);
  }
  return out;
}
