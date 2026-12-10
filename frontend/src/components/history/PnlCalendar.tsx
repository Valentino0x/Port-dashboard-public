import { useState, type ReactNode } from 'react';
import { formatSignedCurrency, formatCompact } from '../../utils/format';
import {
  CATEGORIES, CATEGORY_CLASS, CATEGORY_GLYPH, CATEGORY_LABEL, MONTHS, WEEKDAYS, callTally, monthCategories, monthGrid, monthTotals,
  pad, pnlHeat as heat, rowMonday, tallyClass, tallyLabel, tallyTitle, weekCategories, weekTotal,
  type CalendarCategory, type WeekTotalData,
} from './calendarModel';

/*
 * One calendar grid, two modes (A3, Playbook Phase 5): History's P&L calendar
 * (`PnlCalendar`, its props and its markup unchanged: tests/calendar-ui.test.ts
 * compares it with a golden captured from the file before this change) and
 * the bias history's yes / partly / no calendar (`CategoryCalendar`). The
 * grid draws the frame (title, monthly / yearly, the month or year and its
 * arrows, the weekday row with its Week column, the legend); a spec says what
 * a day tile, a week cell and a month tile show.
 */

interface Props {
  /** Map of 'YYYY-MM-DD' → day P&L. */
  pnlByDate: Record<string, number>;
  /** Map of 'YYYY-MM-DD' → signed external cash flow, for marking those days. */
  flowByDate?: Record<string, number>;
  /** Optional click handler for day drill-down (e.g., show that day's trades). */
  onPick?: (date: string) => void;
  /** Currently selected date ('YYYY-MM-DD') when `onPick` is used. */
  selected?: string | null;
}

interface GridSpec {
  /** The header's title. */
  title: string;
  /** The dates that have a value: the calendar opens on the latest one's month. */
  dates: string[];
  /** At the header's right, before the monthly / yearly toggle. */
  headerExtra?: ReactNode;
  /** The tile of day `d` of the month shown (`ds` its date), keyed by `ds`. */
  day: (ds: string, d: number) => ReactNode;
  /** The Week column of grid row `row` (its Monday is day `mondayDay` of the month shown), keyed by `w${row}`. */
  week: (year: number, month0: number, mondayDay: number, row: number) => ReactNode;
  /** The yearly view's twelve month tiles, keyed by the month's name. */
  months: (year: number) => ReactNode[];
  legend: ReactNode;
}

function CalendarGrid({ spec }: { spec: GridSpec }) {
  const dates = [...spec.dates].sort();
  // With no data yet, open on the current month (not January) so the empty
  // state still shows "today's" grid rather than a blank month back at year start.
  const now = new Date();
  const currentMonthKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
  const latest = dates[dates.length - 1] ?? currentMonthKey;
  const [view, setView] = useState<'monthly' | 'yearly'>('monthly');
  const [year, setYear] = useState(() => Number(latest.slice(0, 4)));
  const [month0, setMonth0] = useState(() => Number(latest.slice(5, 7)) - 1);

  const toggle = (
    <div className="flex gap-1 text-xs font-mono">
      {(['monthly', 'yearly'] as const).map((v) => (
        <button
          key={v}
          onClick={() => setView(v)}
          className={`px-2 py-0.5 rounded uppercase ${view === v ? 'bg-gray-700 text-gray-100' : 'text-gray-500 hover:text-gray-300'}`}
        >
          {v}
        </button>
      ))}
    </div>
  );

  const Header = (
    <div className="flex items-center justify-between mb-3">
      <div className="text-xs text-gray-500 uppercase tracking-wider">{spec.title}</div>
      {spec.headerExtra != null ? (
        <div className="flex items-center gap-3">{spec.headerExtra}{toggle}</div>
      ) : toggle}
    </div>
  );

  if (view === 'yearly') {
    return (
      <div className="bg-gray-900/60 border border-gray-800 rounded p-4">
        {Header}
        <div className="flex items-center justify-between mb-3">
          <button onClick={() => setYear((y) => y - 1)} className="text-gray-500 hover:text-gray-200 px-2">‹</button>
          <span className="text-sm font-mono text-gray-200">{year}</span>
          <button onClick={() => setYear((y) => y + 1)} className="text-gray-500 hover:text-gray-200 px-2">›</button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {spec.months(year)}
        </div>
        {spec.legend}
      </div>
    );
  }

  // Monthly grid
  const { startWeekday, weeks } = monthGrid(year, month0);

  const prevMonth = () => { if (month0 === 0) { setMonth0(11); setYear((y) => y - 1); } else setMonth0((m) => m - 1); };
  const nextMonth = () => { if (month0 === 11) { setMonth0(0); setYear((y) => y + 1); } else setMonth0((m) => m + 1); };

  return (
    <div className="bg-gray-900/60 border border-gray-800 rounded p-4">
      {Header}
      <div className="flex items-center justify-between mb-3">
        <button onClick={prevMonth} className="text-gray-500 hover:text-gray-200 px-2">‹</button>
        <span className="text-sm font-mono text-gray-200">{MONTHS[month0]} {year}</span>
        <button onClick={nextMonth} className="text-gray-500 hover:text-gray-200 px-2">›</button>
      </div>
      <div className="grid grid-cols-8 gap-1 mb-1">
        {WEEKDAYS.map((w) => <div key={w} className="text-[10px] font-mono uppercase text-gray-600 text-center">{w}</div>)}
        <div className="text-[10px] font-mono uppercase text-gray-500 text-center">Week</div>
      </div>
      <div className="grid grid-cols-8 gap-1">
        {weeks.flatMap((row, r) => [...row.map((d, c) => {
          const i = r * 7 + c;
          if (d === null) return <div key={`e${i}`} />;
          return spec.day(`${year}-${pad(month0 + 1)}-${pad(d)}`, d);
        }), spec.week(year, month0, rowMonday(startWeekday, r), r)])}
      </div>
      {spec.legend}
    </div>
  );
}

// ── The P&L mode (History) ──

export default function PnlCalendar({ pnlByDate, flowByDate = {}, onPick, selected }: Props) {
  const spec: GridSpec = {
    title: 'PnL Calendar',
    dates: Object.keys(pnlByDate),
    day: (ds, d) => {
      const v = pnlByDate[ds];
      const flow = flowByDate[ds];
      const title = [
        v !== undefined ? `${ds}: ${formatSignedCurrency(v)}` : ds,
        flow !== undefined ? `cash ${formatSignedCurrency(flow)} (excluded)` : '',
      ].filter(Boolean).join(' · ');
      if (onPick) {
        const isSelected = selected === ds;
        return (
          <button
            key={ds}
            type="button"
            onClick={() => onPick(ds)}
            className={`relative aspect-square rounded flex flex-col items-center justify-center cursor-pointer transition-shadow ${heat(v)} ${
              isSelected ? 'ring-2 ring-sky-400' : 'hover:ring-1 hover:ring-gray-500'
            }`}
            title={`${title} · click to view trades`}
          >
            {flow !== undefined && (
              <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400" />
            )}
            <span className="text-[11px] font-mono">{d}</span>
            {v !== undefined && <span className="text-[9px] font-mono opacity-80">{formatCompact(v)}</span>}
          </button>
        );
      }
      return (
        <div
          key={ds}
          className={`relative aspect-square rounded flex flex-col items-center justify-center ${heat(v)}`}
          title={title}
        >
          {flow !== undefined && (
            // Amber dot flags a day with a recorded deposit/withdrawal that's
            // been netted out of the tile's P&L.
            <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-400" />
          )}
          <span className="text-[11px] font-mono">{d}</span>
          {v !== undefined && <span className="text-[9px] font-mono opacity-80">{formatCompact(v)}</span>}
        </div>
      );
    },
    week: (year, month0, mondayDay, r) => <WeekTotal key={`w${r}`} {...weekTotal(pnlByDate, year, month0, mondayDay)} />,
    months: (year) => {
      const totals = monthTotals(pnlByDate, year);
      return MONTHS.map((m, i) => {
        const v = totals[i];
        const has = !Number.isNaN(v);
        return (
          <div key={m} className={`rounded px-3 py-3 border border-gray-800 ${has ? heat(v) : 'bg-transparent text-gray-700'}`}>
            <div className="text-xs font-mono uppercase">{m}</div>
            <div className="text-sm font-mono mt-1">{has ? formatSignedCurrency(v) : '—'}</div>
          </div>
        );
      });
    },
    legend: <Legend />,
  };
  return <CalendarGrid spec={spec} />;
}

/** The Week column: the sum of the tiles in its row, so the rows add up to the month. A row that runs into
 *  another month says "part" and gives the whole Mon–Sun week in its title. */
function WeekTotal({ inMonth, full, partial, span }: WeekTotalData) {
  const outside = partial && full !== inMonth;
  const title = [
    `Week ${span}`,
    inMonth !== null ? `${partial ? 'days in this month' : 'total'}: ${formatSignedCurrency(inMonth)}` : 'no P&L this month',
    outside && full !== null ? `whole week: ${formatSignedCurrency(full)}` : '',
  ].filter(Boolean).join(' · ');
  return (
    <div
      className={`aspect-square rounded border border-gray-700/70 flex flex-col items-center justify-center ${inMonth === null ? 'text-gray-700' : heat(inMonth)}`}
      title={title}
    >
      <span className="text-[9px] font-mono uppercase text-gray-400">{outside ? 'Wk part' : 'Wk'}</span>
      <span className="text-[11px] font-mono font-semibold">{inMonth !== null ? formatCompact(inMonth) : '—'}</span>
      {outside && full !== null && <span className="text-[9px] font-mono text-gray-400 whitespace-nowrap">full {formatCompact(full)}</span>}
    </div>
  );
}

function Legend() {
  return (
    <div className="flex items-center gap-4 mt-3 text-[10px] font-mono uppercase text-gray-500">
      <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-emerald-500/20" /> Profit</span>
      <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-gray-800" /> Flat</span>
      <span className="flex items-center gap-1"><span className="w-3 h-3 rounded-sm bg-red-500/20" /> Loss</span>
      <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-amber-400" /> Cash flow</span>
    </div>
  );
}

// ── The category mode (Playbook → Bias history: the bias calls) ──

export interface CategoryCalendarProps {
  /** The header's title, where P&L mode says 'PnL Calendar'. */
  title: string;
  /** 'YYYY-MM-DD' → that day's category; a day not in it gets the empty tile. */
  valueByDate: Record<string, CalendarCategory>;
  /** A tile's title; absent → the date. */
  titleByDate?: Record<string, string>;
  /** The small line under the day number ('on', 'neu', 'off', '—'). */
  labelByDate?: Record<string, string>;
  /** Given: a tile with a value is a <button> calling it with the date. */
  onPick?: (date: string) => void;
  selected?: string | null;
  /** At the header's right, before the monthly / yearly toggle (the You | AI toggle). */
  headerExtra?: React.ReactNode;
  /** 'YYYY-MM-DD' → a short corner mark ('*'): the tile keeps its colour and glyph, and the date is left out of the Week column's and the month tiles' tallies (the bias history marks a late call: shown, not scored). */
  unscoredByDate?: Record<string, string>;
  /** The legend's entry for the corner mark, verbatim ('* not in by 10:00 ET: not scored'), shown only when given. */
  unscoredLegend?: string;
}

const OPEN_RING = ' ring-1 ring-inset ring-gray-600';
/** A grade's glyph (✓ ½ ✗ ?), in the sans font at 12 px so it reads without colour: at the tiles' 9 px monospace '½' looked like '%'. */
const GLYPH_CLASS = 'font-sans text-xs leading-none';

export function CategoryCalendar({
  title, valueByDate, titleByDate, labelByDate, onPick, selected = null, headerExtra, unscoredByDate, unscoredLegend,
}: CategoryCalendarProps) {
  // The tallies leave out the unscored dates, so the Week column and the month tiles agree with the scores shown elsewhere.
  const scored: Record<string, CalendarCategory> = {};
  for (const [d, v] of Object.entries(valueByDate)) if (!unscoredByDate?.[d]) scored[d] = v;

  const spec: GridSpec = {
    title,
    dates: Object.keys(valueByDate),
    headerExtra,
    day: (ds, d) => {
      const v = valueByDate[ds] as CalendarCategory | undefined;
      const mark = unscoredByDate?.[ds];
      const label = labelByDate?.[ds] ?? '';
      const glyph = v ? CATEGORY_GLYPH[v] : '';
      const picked = selected === ds;
      const tint = v ? CATEGORY_CLASS[v] : 'bg-transparent text-gray-700';
      // The selected ring replaces the open tile's thin one (two rings on one tile read as neither).
      const cls = `relative aspect-square w-full rounded flex flex-col items-center justify-center ${picked ? `${tint.replace(OPEN_RING, '')} ring-2 ring-sky-400` : tint}`;
      const aria = v ? `${ds}: ${CATEGORY_LABEL[v]}${mark ? ' (not scored)' : ''}` : undefined;
      const inner = (
        <>
          {mark && <span className="absolute top-0.5 right-1 text-[9px] font-mono">{mark}</span>}
          <span className="text-[11px] font-mono">{d}</span>
          {(label || glyph) && (
            <span className="flex items-baseline gap-1 leading-none opacity-90">
              {label && <span className="text-[9px] font-mono">{label}</span>}
              {label && glyph && ' '}
              {/* The glyph in the sans font at 12 px: at 9 px monospace '½' read as '%' beside '✗'. */}
              {glyph && <span className={GLYPH_CLASS}>{glyph}</span>}
            </span>
          )}
        </>
      );
      const tip = titleByDate?.[ds] ?? ds;
      if (v && onPick) {
        return (
          <button
            key={ds}
            type="button"
            onClick={() => onPick(ds)}
            title={tip}
            aria-label={aria}
            aria-pressed={picked}
            className={`${cls} hover:brightness-125 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500`}
          >
            {inner}
          </button>
        );
      }
      return <div key={ds} title={tip} aria-label={aria} className={cls}>{inner}</div>;
    },
    week: (year, month0, mondayDay, r) => {
      const w = weekCategories(scored, year, month0, mondayDay);
      const t = callTally(w.inMonth);
      const whole = callTally(w.full);
      const tip = [
        `Week ${w.span} · ${tallyTitle(t)}`,
        w.partial && whole.answered !== t.answered ? `whole week: ${tallyLabel(whole)} (${tallyTitle(whole)})` : '',
      ].filter(Boolean).join(' · ');
      return (
        <div
          key={`w${r}`}
          className={`aspect-square rounded border border-gray-700/70 flex flex-col items-center justify-center ${tallyClass(t)}`}
          title={tip}
        >
          <span className="text-[9px] font-mono uppercase text-gray-400">{w.partial ? 'Wk part' : 'Wk'}</span>
          <span className="text-[11px] font-mono font-semibold">{tallyLabel(t)}</span>
          {/* How many days the % is over, as the month tiles say: one graded day must not read as a whole week. */}
          {t.answered > 0 && <span className="text-[9px] font-mono text-gray-300 whitespace-nowrap">{t.answered} graded</span>}
        </div>
      );
    },
    months: (year) => {
      const cats = monthCategories(scored, year);
      return MONTHS.map((m, i) => {
        const t = callTally(cats[i]);
        return (
          <div key={m} className={`rounded px-3 py-3 border border-gray-800 ${t.answered ? tallyClass(t) : 'bg-transparent text-gray-700'}`} title={`${m} ${year} · ${tallyTitle(t)}`}>
            <div className="text-xs font-mono uppercase">{m}</div>
            <div className="text-sm font-mono mt-1">{tallyLabel(t)}</div>
            {t.answered > 0 && <div className="text-[10px] font-mono opacity-80">{t.answered} graded</div>}
          </div>
        );
      });
    },
    legend: <CategoryLegend unscoredLegend={unscoredLegend} />,
  };
  return <CalendarGrid spec={spec} />;
}

function CategoryLegend({ unscoredLegend }: { unscoredLegend?: string }) {
  return (
    <div className="flex items-center flex-wrap gap-x-4 gap-y-1 mt-3 text-[10px] font-mono uppercase text-gray-500">
      {CATEGORIES.map((c) => (
        <span key={c} className="flex items-center gap-1">
          <span className={`w-3 h-3 rounded-sm ${CATEGORY_CLASS[c]}`} />
          {CATEGORY_GLYPH[c] && <span className={`${GLYPH_CLASS} text-gray-300`}>{CATEGORY_GLYPH[c]}</span>}
          {CATEGORY_LABEL[c]}
        </span>
      ))}
      {unscoredLegend && <span className="normal-case text-gray-400">{unscoredLegend}</span>}
    </div>
  );
}
