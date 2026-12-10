/**
 * History's PnlCalendar (A3, Playbook Phase 5): one calendar grid for the P&L
 * mode and the bias history's yes / partly / no mode. `P&L mode unchanged`
 * renders the P&L mode under jsdom with the app's own React and compares its
 * markup with tests/fixtures/pnl-calendar.golden.json, which was captured
 * from the unedited PnlCalendar.tsx (the History tab's weekly totals and its
 * yearly view included), so the generalized file must render it byte for byte
 * as before. Run with UPDATE_GOLDEN=1 only to capture the golden from the
 * original file; never to make a difference go away.
 *
 * Layout (the golden re-check runs this file against the ORIGINAL
 * PnlCalendar.tsx, which has no category mode): module scope holds only node
 * imports, frontendRequire, the jsdom / globalThis.React setup and constants;
 * each describe loads the modules it needs in its own hooks.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { JSDOM } from 'jsdom';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-calendar-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

// The app's own React (frontend/node_modules), the copy the component imports.
const frontendRequire = createRequire(path.join(__dirname, '..', 'frontend', 'package.json'));
type ReactNS = typeof import('react');
const React = frontendRequire('react') as ReactNS;
const { createRoot } = frontendRequire('react-dom/client') as typeof import('react-dom/client');

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.IS_REACT_ACT_ENVIRONMENT = true;
// tsx compiles a .tsx file with the root tsconfig (no `jsx`), so its JSX is classic React.createElement against a
// global React: without this the component throws 'React is not defined'. The DOM is the app's build's.
g.React = React;

const GOLDEN = path.join(__dirname, 'fixtures', 'pnl-calendar.golden.json');
const UPDATE_GOLDEN = process.env.UPDATE_GOLDEN === '1';

const PNL: Record<string, number> = {
  '2026-10-29': 500,
  '2026-10-30': -200,
  '2026-11-02': 1000,
  '2026-11-03': -300.5,
  '2026-11-20': 0,
  '2026-11-23': 1234,
};
const FLOW: Record<string, number> = { '2026-11-03': 5000 };

/** Mounts an element into a detached div; `div.innerHTML` is the markup. */
const mount = async (el: ReturnType<ReactNS['createElement']>) => {
  const div = document.createElement('div');
  const root = createRoot(div);
  await React.act(async () => { root.render(el); });
  return { div, unmount: async () => { await React.act(async () => { root.unmount(); }); } };
};

/** The one <button> whose text is exactly `text`. */
const buttonByText = (root: Element, text: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].filter((b) => b.textContent === text);
  assert.equal(found.length, 1, `exactly one button '${text}'`);
  return found[0];
};

const click = async (el: Element) => {
  await React.act(async () => { el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
};

describe('P&L mode unchanged', () => {
  type PnlCalendarFn = typeof import('../frontend/src/components/history/PnlCalendar').default;
  let PnlCalendar: PnlCalendarFn;

  before(async () => {
    PnlCalendar = (await import('../frontend/src/components/history/PnlCalendar')).default;
  });

  test('monthly, the month before and yearly render as the golden captured from the original file', async () => {
    const { div, unmount } = await mount(React.createElement(PnlCalendar, { pnlByDate: PNL, flowByDate: FLOW }));
    const monthly = div.innerHTML; // opens on November 2026: the latest date
    await click(buttonByText(div, '‹'));
    const previous = div.innerHTML;
    await click(buttonByText(div, 'yearly'));
    const yearly = div.innerHTML;
    await unmount();

    // What the History tab relies on, whatever the golden says.
    assert.ok(monthly.includes('Nov 2026'), 'the monthly view opens on the latest date');
    assert.ok(monthly.includes('Wk part'), 'a row running into October is a partial week');
    assert.ok(monthly.includes('full $300'), 'the partial week gives the whole Mon–Sun week');
    assert.ok(monthly.includes('title="2026-11-23: +$1,234"'));
    assert.ok(monthly.includes('cash +$5,000 (excluded)'), 'a cash-flow day says so in its title');
    assert.ok(monthly.includes('bg-amber-400'), 'the cash-flow dot');
    assert.ok(previous.includes('Oct 2026'), '‹ goes to October');
    assert.ok(yearly.includes('+$300'), 'October in the yearly view');
    assert.ok(yearly.includes('+$1,934'), 'November in the yearly view: 1000 − 300.5 + 0 + 1234, rounded');

    const got = { monthly, previous, yearly };
    if (UPDATE_GOLDEN) {
      fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
      fs.writeFileSync(GOLDEN, JSON.stringify(got, null, 2) + '\n', 'utf8');
      return;
    }
    assert.ok(fs.existsSync(GOLDEN), `missing golden ${GOLDEN}: capture it from the unedited PnlCalendar.tsx with UPDATE_GOLDEN=1`);
    const want = JSON.parse(fs.readFileSync(GOLDEN, 'utf8')) as Record<string, string>;
    assert.deepEqual(Object.keys(want).sort(), ['monthly', 'previous', 'yearly']);
    assert.equal(monthly, want.monthly, 'monthly markup');
    assert.equal(previous, want.previous, 'previous-month markup');
    assert.equal(yearly, want.yearly, 'yearly markup');
  });
});

describe('category mode', () => {
  type Model = typeof import('../frontend/src/components/history/calendarModel');
  type CalendarModule = typeof import('../frontend/src/components/history/PnlCalendar');
  let M: Model;
  let Cal: CalendarModule['CategoryCalendar'];

  before(async () => {
    M = await import('../frontend/src/components/history/calendarModel');
    Cal = (await import('../frontend/src/components/history/PnlCalendar')).CategoryCalendar;
  });

  /** The element whose title is exactly `t` (a day tile with no titleByDate: its date). */
  const byTitle = (root: Element, t: string): Element => {
    const el = [...root.querySelectorAll('[title]')].find((e) => e.getAttribute('title') === t);
    assert.ok(el, `an element titled '${t}'`);
    return el;
  };
  /** The Week cell of the row whose span starts `span` ('Week Nov 16 – Nov 22'). */
  const weekCell = (root: Element, span: string): Element => {
    const el = [...root.querySelectorAll('[title]')].find((e) => (e.getAttribute('title') ?? '').startsWith(span));
    assert.ok(el, `a week cell '${span}'`);
    return el;
  };

  test('pnlHeat: the P&L tile classes, unchanged', () => {
    assert.equal(M.pnlHeat(undefined), 'bg-transparent text-gray-700');
    assert.equal(M.pnlHeat(5), 'bg-emerald-500/25 text-white');
    assert.equal(M.pnlHeat(-1), 'bg-red-500/25 text-white');
    assert.equal(M.pnlHeat(0), 'bg-gray-800 text-white');
  });

  test('monthGrid: Monday first, null padding; rowMonday is the day a row starts on', () => {
    const g = M.monthGrid(2026, 10);
    assert.equal(g.startWeekday, 6, 'Nov 1 2026 is a Sunday');
    assert.equal(g.weeks.length, 6);
    assert.deepEqual(g.weeks[0], [null, null, null, null, null, null, 1]);
    assert.deepEqual(g.weeks[5], [30, null, null, null, null, null, null]);
    assert.equal(M.rowMonday(6, 0), -5);
    assert.equal(M.rowMonday(6, 1), 2);
  });

  test('weekTotal and monthTotals: moved as they were', () => {
    assert.deepEqual(M.weekTotal(PNL, 2026, 10, -5), { inMonth: null, full: 300, partial: true, span: 'Oct 26 – Nov 1' });
    const w = M.weekTotal(PNL, 2026, 10, 2);
    assert.equal(w.inMonth, 699.5);
    assert.equal(w.full, 699.5);
    assert.equal(w.partial, false);
    const t = M.monthTotals(PNL, 2026);
    assert.equal(t[9], 300);
    assert.equal(t[10], 1933.5);
    assert.ok(Number.isNaN(t[0]));
    assert.equal(t.length, 12);
  });

  test('callTally / tallyLabel / tallyTitle / tallyClass: open and none are not answers, partly counts half', () => {
    const t = M.callTally(['yes', 'partly', 'no', 'open', 'none']);
    assert.deepEqual(t, { answered: 3, yes: 1, partly: 1, no: 1, score: 0.5 });
    assert.equal(M.tallyLabel(t), '50%');
    assert.equal(M.tallyTitle(t), '1 yes · 1 partly · 1 no of 3 graded');
    assert.equal(M.tallyClass(t), M.CATEGORY_CLASS.partly);

    const none = M.callTally(['open']);
    assert.equal(none.answered, 0);
    assert.equal(none.score, null);
    assert.equal(M.tallyLabel(none), '—');
    assert.equal(M.tallyTitle(none), 'none graded');
    assert.equal(M.tallyClass(none), 'text-gray-700');

    const two = M.callTally(['yes', 'yes', 'no']);
    assert.equal(M.tallyLabel(two), '67%');
    assert.equal(M.tallyClass(two), M.CATEGORY_CLASS.yes);
    assert.equal(M.tallyClass(M.callTally(['yes', 'yes', 'yes', 'yes', 'no', 'no'])), M.CATEGORY_CLASS.yes, '4/6 is two thirds too');
    assert.equal(M.tallyClass(M.callTally(['yes', 'no', 'no'])), M.CATEGORY_CLASS.no, 'a third');
    assert.equal(M.tallyLabel(M.callTally([])), '—');
  });

  test('weekCategories and monthCategories split as weekTotal and monthTotals do', () => {
    const v = { '2026-10-30': 'yes', '2026-11-01': 'no', '2026-11-02': 'partly', '2026-12-01': 'yes' } as const;
    const w = M.weekCategories(v, 2026, 10, -5);
    assert.deepEqual(w.inMonth, ['no']);
    assert.deepEqual([...w.full].sort(), ['no', 'yes']);
    assert.equal(w.partial, true);
    assert.equal(w.span, 'Oct 26 – Nov 1');
    const m = M.monthCategories(v, 2026);
    assert.equal(m.length, 12);
    assert.deepEqual(m[9], ['yes']);
    assert.deepEqual([...m[10]].sort(), ['no', 'partly']);
    assert.deepEqual(m[11], ['yes']);
    assert.deepEqual(m[0], []);
  });

  test('CategoryCalendar: tiles with a glyph and an aria label, buttons only with a value, the week tally, the legend', async () => {
    const picks: string[] = [];
    const { div, unmount } = await mount(React.createElement(Cal, {
      title: 'Bias calls',
      valueByDate: { '2026-11-16': 'yes', '2026-11-17': 'no' },
      labelByDate: { '2026-11-16': 'on' },
      onPick: (d: string) => { picks.push(d); },
    }));
    try {
      const t16 = byTitle(div, '2026-11-16');
      assert.equal(t16.tagName, 'BUTTON', 'a tile with a value is a button');
      assert.ok((t16.getAttribute('class') ?? '').includes(M.CATEGORY_CLASS.yes));
      const text16 = t16.textContent ?? '';
      for (const s of ['16', 'on', '✓']) assert.ok(text16.includes(s), `the 16th's tile shows '${s}'`);
      assert.equal(t16.getAttribute('aria-label'), '2026-11-16: Yes');
      assert.ok((byTitle(div, '2026-11-17').textContent ?? '').includes('✗'));
      await click(t16);
      assert.deepEqual(picks, ['2026-11-16']);
      assert.notEqual(byTitle(div, '2026-11-18').tagName, 'BUTTON', 'a day with no value is not a button');
      assert.equal(byTitle(div, '2026-11-18').getAttribute('aria-label'), null);
      assert.ok(div.textContent?.includes('Bias calls'), 'the header reads the title');
      assert.ok(!div.textContent?.includes('PnL Calendar'));
      assert.ok(div.textContent?.includes('Nov 2026'), 'opens on the latest date with a value');
      const wk = weekCell(div, 'Week Nov 16 – Nov 22');
      assert.ok((wk.textContent ?? '').includes('50%'), 'yes + no = 50%');
      assert.ok((wk.textContent ?? '').includes('2 graded'), 'the Week cell says how many days its % is over, as the month tiles do');
      assert.equal(wk.getAttribute('title'), 'Week Nov 16 – Nov 22 · 1 yes · 0 partly · 1 no of 2 graded');
      // The glyph is set in the sans font at 12 px: at 9 px monospace '½' read as '%'.
      const glyph16 = [...t16.querySelectorAll('span')].find((s) => s.textContent === '✓');
      assert.ok(glyph16 && (glyph16.getAttribute('class') ?? '').includes('font-sans'), "the tile's glyph in the sans font");
      assert.ok(!(glyph16?.getAttribute('class') ?? '').includes('font-mono'));
      const legendEl = div.lastElementChild?.lastElementChild;
      const legend = legendEl?.textContent ?? '';
      for (const s of ['Yes', 'Partly', 'No', 'Not graded', 'No call', '✓', '½', '✗', '?']) assert.ok(legend.includes(s), `the legend has '${s}'`);
      const half = [...(legendEl?.querySelectorAll('span') ?? [])].find((s) => s.textContent === '½');
      assert.ok(half && (half.getAttribute('class') ?? '').includes('font-sans'), "the legend's ½ in the sans font");
      assert.ok(!legend.includes('not scored'), 'no corner-mark entry unless one is given');

      // The yearly view: the month's tally and how many were graded.
      await click(buttonByText(div, 'yearly'));
      const nov = byTitle(div, 'Nov 2026 · 1 yes · 0 partly · 1 no of 2 graded');
      assert.ok((nov.textContent ?? '').includes('50%'));
      assert.ok((nov.textContent ?? '').includes('2 graded'));
      assert.ok((byTitle(div, 'Oct 2026 · none graded').textContent ?? '').includes('—'));
    } finally {
      await unmount();
    }
  });

  test('CategoryCalendar: an unscored date keeps its colour and glyph, carries its mark, and stays out of the tallies', async () => {
    const { div, unmount } = await mount(React.createElement(Cal, {
      title: 'Bias calls',
      valueByDate: { '2026-11-16': 'yes', '2026-11-17': 'no' },
      labelByDate: { '2026-11-16': 'on' },
      onPick: () => undefined,
      selected: '2026-11-16',
      unscoredByDate: { '2026-11-17': '*' },
      unscoredLegend: '* not in by 10:00 ET: shown, not scored',
    }));
    try {
      const t17 = byTitle(div, '2026-11-17');
      assert.ok((t17.getAttribute('class') ?? '').includes(M.CATEGORY_CLASS.no), 'the trader\'s answer keeps its colour');
      assert.ok((t17.textContent ?? '').includes('*'));
      assert.ok((t17.textContent ?? '').includes('✗'));
      assert.equal(t17.getAttribute('aria-label'), '2026-11-17: No (not scored)');
      const wk = weekCell(div, 'Week Nov 16 – Nov 22');
      assert.ok((wk.textContent ?? '').includes('100%'), 'the 17th is left out of the tally');
      assert.ok((wk.textContent ?? '').includes('1 graded'), 'one scored day: the 100% says it is over one');
      assert.ok(div.textContent?.includes('* not in by 10:00 ET: shown, not scored'));
      const t16 = byTitle(div, '2026-11-16');
      assert.ok((t16.getAttribute('class') ?? '').includes('ring-2 ring-sky-400'), 'the selected tile is ringed');
      assert.equal(t16.getAttribute('aria-pressed'), 'true');
      assert.equal(t17.getAttribute('aria-pressed'), 'false');
    } finally {
      await unmount();
    }
  });

  test('CategoryCalendar: the header extra sits before the toggle; an open tile loses its thin ring when selected', async () => {
    const extra = React.createElement('button', { type: 'button' }, 'You');
    const { div, unmount } = await mount(React.createElement(Cal, {
      title: 'Bias calls',
      valueByDate: { '2026-11-18': 'open', '2026-11-19': 'none' },
      onPick: () => undefined,
      selected: '2026-11-18',
      headerExtra: extra,
    }));
    try {
      const header = div.firstElementChild?.firstElementChild;
      const buttons = [...(header?.querySelectorAll('button') ?? [])].map((b) => b.textContent);
      assert.deepEqual(buttons, ['You', 'monthly', 'yearly']);
      const t18 = byTitle(div, '2026-11-18');
      assert.ok(!(t18.getAttribute('class') ?? '').includes('ring-1'), 'one ring on a selected open tile');
      assert.ok((t18.textContent ?? '').includes('?'));
      const t19 = byTitle(div, '2026-11-19');
      assert.equal(t19.tagName, 'BUTTON', "'none' is a value: the day's review can still be opened");
      assert.equal(t19.getAttribute('aria-label'), '2026-11-19: No call');
      assert.ok((weekCell(div, 'Week Nov 16 – Nov 22').textContent ?? '').includes('—'), 'nothing graded');
      assert.ok(!(weekCell(div, 'Week Nov 16 – Nov 22').textContent ?? '').includes('graded'), 'no count line on nothing graded');
    } finally {
      await unmount();
    }
  });
});
