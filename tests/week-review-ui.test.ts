/**
 * A week's review on screen (Playbook Phase 5, round 2 of the review fixes):
 * WeekReviewView and PostCloseReview rendered under jsdom with the app's own
 * React (the tests/calendar-ui.test.ts harness), fetch stubbed with a fixture
 * (no network, no src module). Checks what the pure-word tests can't: the
 * sales' realized P&L reaches the screen (the trades line leads with it, a
 * Realized column books each sale on its own day beside the whole-trade Net),
 * R shows its coverage inline, the per-day notes collapse and the missing-
 * weekly note isn't said twice, and a review shown away from its session's
 * bias says the call being graded and that an answer without a bias isn't
 * scored.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
import { JSDOM } from 'jsdom';
import type { WeekDay, WeekReview } from '../frontend/src/components/brief/checklist/reviewTypes';
import type { SessionView } from '../frontend/src/components/brief/checklist/types';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-week-review-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

const frontendRequire = createRequire(path.join(__dirname, '..', 'frontend', 'package.json'));
type ReactNS = typeof import('react');
const React = frontendRequire('react') as ReactNS;
const { createRoot } = frontendRequire('react-dom/client') as typeof import('react-dom/client');

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.IS_REACT_ACT_ENVIRONMENT = true;
// Classic JSX against a global React (tsx compiles .tsx with the root tsconfig): see tests/calendar-ui.test.ts.
g.React = React;

// ── Fixture: the week of 11-16 as §4.10 case 39 has it (net vs realized per day), with a 2-of-23 R day ──

const rules = { recorded: false, as_of: null, max_loss: null, giveback: null, max_trades: null, max_loss_set: false, giveback_set: false, max_trades_set: false, rules_followed: null };
const dayOf = (date: string, o: Partial<WeekDay>): WeekDay => ({
  date, status: 'done', opened: 0, closed: 0, net: 0, exercised_left_out: 0, wins: 0, losses: 0, r_sum: null, r_count: 0,
  session_id: null, user_bias: null, ai_bias: null, user_timing: null, ai_timing: null, bias_correct: null, ai_correct: null,
  lesson: null, rules, ...o,
});
const line = { answered: 0, yes: 0, partly: 0, no: 0, score: null, yes_rate: null, open: 0, ignored: 0, late: 0, small_sample: true };
const tally = { followed: 0, broken: 0, not_measured: 0, no_limit: 0 };

const WEEK: WeekReview = {
  monday: '2026-11-16',
  sessions: ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'],
  last_session: '2026-11-20',
  state: 'complete',
  through: '2026-11-20',
  as_of: '2026-11-24T03:00:00.000Z',
  trades: {
    opened: 9, closed: 8, net: 1870, exercised_left_out: 0, wins: 6, losses: 2, r_sum: 47.44, r_count: 2, realized: 1370,
    reviewed: 0, unreviewed: 8, dismissed: 0, open_now: 2,
  },
  top: [{ key: 'E|10000001|PPP|long|9201', display: 'PPP', account_tag: 'TS-R', close_session: '2026-11-17', net: 1500, r: null, setup_name: null, grade: null, review_state: 'history' }],
  bottom: [],
  days: [
    dayOf('2026-11-16', { opened: 4, closed: 3, net: 420, realized: 420, wins: 3 }),
    dayOf('2026-11-17', { opened: 1, closed: 2, net: 1400, realized: 900, wins: 2 }),
    dayOf('2026-11-18', { opened: 2, closed: 0, net: 0, realized: -100 }),
    dayOf('2026-11-19', { opened: 1, closed: 23, net: 150, realized: 250, wins: 1, r_sum: 47.44, r_count: 2 }),
    dayOf('2026-11-20', { opened: 1, closed: 1, net: -100, realized: -100, losses: 1 }),
  ],
  rules: { days_recorded: 0, days_followed: 0, days_broken: 0, days_unmeasured: 0, days_no_limits: 0, max_loss: tally, giveback: tally, max_trades: tally },
  bias: { user: line, ai: line },
  weekly: null,
  lessons: [],
  setups: [],
  notes: [
    'no daily checklist for 2026-11-16',
    'no daily checklist for 2026-11-17',
    'no daily checklist for 2026-11-18',
    'no daily checklist for 2026-11-19',
    'no daily checklist for 2026-11-20',
    "no weekly checklist for the week of 2026-11-16: its own call and lesson can't be saved",
    "the week's sales realized +$1,370, each on its own session (FIFO lots, fees in); net (+$1,870) counts each trade that went flat this week whole, on that session",
    'PPP (TS-R): +$500 of its +$1,500 was realized before the week (2026-11-10)',
  ],
  label: 'from your fills and your own answers; context, not a test',
};

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as unknown as Response;
const realFetch = globalThis.fetch;
let served: WeekReview = WEEK;

before(() => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/checklist/weeks/')) return json(served);
    return json({ error: `not stubbed: ${url}` }, 404);
  }) as typeof fetch;
});
after(() => { globalThis.fetch = realFetch; });

/** Mounts, then lets the stubbed fetch settle. */
const mount = async (el: ReturnType<ReactNS['createElement']>) => {
  const div = document.createElement('div');
  const root = createRoot(div);
  await React.act(async () => { root.render(el); });
  await React.act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { div, unmount: async () => { await React.act(async () => { root.unmount(); }); } };
};

const rowCells = (div: Element, day: string): string[] => {
  const tr = [...div.querySelectorAll('tbody tr')].find((r) => r.firstElementChild?.textContent?.startsWith(day));
  assert.ok(tr, `a row for ${day}`);
  return [...tr.querySelectorAll('td')].map((td) => td.textContent ?? '');
};

describe('WeekReviewView', () => {
  type ViewFn = typeof import('../frontend/src/components/brief/checklist/WeekReviewView').default;
  let View: ViewFn;
  before(async () => {
    View = (await import('../frontend/src/components/brief/checklist/WeekReviewView')).default;
  });

  test("the sales' realized P&L reaches the screen: the trades line, a Realized column beside the whole-trade Net", async () => {
    served = WEEK;
    const { div, unmount } = await mount(React.createElement(View, { monday: '2026-11-16' }));
    try {
      const text = div.textContent ?? '';
      assert.ok(text.includes('Trades: 9 opened, 8 closed · realized +$1,370 (sales this week) · net +$1,870 (closed trades, whole)'), text);
      assert.ok(text.includes('2 opened this week still open'));
      const heads = [...div.querySelectorAll('thead th')].map((th) => th.textContent);
      assert.deepEqual(heads, ['Day', 'You', 'AI', 'Opened/closed', 'Realized', 'Net', 'R', 'Rules', 'Lesson']);
      // Day, You+AI (no checklist), Opened/closed, Realized, Net, R, Rules, Lesson.
      assert.deepEqual(rowCells(div, 'Tue 11-17').slice(2, 5), ['1/2', '+$900', '+$1,400']);
      assert.deepEqual(rowCells(div, 'Wed 11-18').slice(2, 5), ['2/0', '-$100', '—'], "a partial exit on a day nothing went flat: '—' no more");
      assert.equal(rowCells(div, 'Thu 11-19')[5], '+47.44R (2/23)', 'R with its coverage inline');
      // The lists go by each trade's whole net, and say so where the two part.
      assert.ok(text.includes('Best (whole trades):'));
      assert.ok(text.includes('PPP +$1,500'));
      // The per-day notes in one line; the missing weekly said here (no caller says it).
      const notes = [...div.querySelectorAll('ul li')].map((li) => li.textContent);
      assert.equal(notes[0], 'no daily checklist for Mon 11-16 – Fri 11-20');
      assert.ok(notes.some((n) => n?.startsWith('no weekly checklist for the week of Mon 11-16')));
      assert.ok(notes.includes('PPP (TS-R): +$500 of its +$1,500 was realized before the week (Tue 11-10)'));
    } finally {
      await unmount();
    }
  });

  test("a caller that says the week has no weekly itself: the note isn't repeated", async () => {
    served = WEEK;
    const { div, unmount } = await mount(React.createElement(View, { monday: '2026-11-16', omitNoWeeklyNote: true }));
    try {
      assert.ok(!(div.textContent ?? '').includes('no weekly checklist'));
    } finally {
      await unmount();
    }
  });

  test('a review without the realized field (an older backend): no Realized column, net as before', async () => {
    const strip = <T extends { realized?: number | null }>(c: T): T => { const { realized: _r, ...rest } = c; return rest as T; };
    served = { ...WEEK, trades: strip(WEEK.trades), days: WEEK.days.map(strip) };
    const { div, unmount } = await mount(React.createElement(View, { monday: '2026-11-16' }));
    try {
      const heads = [...div.querySelectorAll('thead th')].map((th) => th.textContent);
      assert.ok(!heads.includes('Realized'));
      assert.ok((div.textContent ?? '').includes('Trades: 9 opened, 8 closed, net +$1,870'));
      assert.ok((div.textContent ?? '').includes('Best:'));
      assert.ok(!(div.textContent ?? '').includes('(whole trades)'));
    } finally {
      await unmount();
      served = WEEK;
    }
  });
});

describe('PostCloseReview', () => {
  type ReviewFn = typeof import('../frontend/src/components/brief/checklist/PostCloseReview').default;
  type DraftsMod = typeof import('../frontend/src/components/brief/checklist/drafts');
  let Review: ReviewFn;
  let Drafts: DraftsMod;
  before(async () => {
    Review = (await import('../frontend/src/components/brief/checklist/PostCloseReview')).default;
    Drafts = await import('../frontend/src/components/brief/checklist/drafts');
  });

  const weekly = (o: Partial<SessionView> = {}): SessionView => ({
    id: 7, kind: 'weekly', session_date: '2026-11-16', template_version: 1, created_by: 'cron', created_at: '2026-11-15T23:00:00.000Z',
    updated_at: '2026-11-15T23:00:00.000Z', refreshed_at: null, refreshing: false, locked_at: null, unlocked_at: null, editable: false,
    user_bias: null, user_conviction: null, game_plan: null, ai: null,
    review: { bias_correct: null, ai_correct: null, lesson: null, auto: null },
    sections: [], sip: [], sip_warning: null, progress: { checked: 0, total: 0 }, ...o,
  });

  test('on the top card: the call being graded sits above the buttons, and no bias says an answer is not scored', async () => {
    const { div, unmount } = await mount(React.createElement(Drafts.DraftProvider, null,
      React.createElement(Review, { session: weekly(), onSession: () => undefined, showCall: true })));
    try {
      const text = div.textContent ?? '';
      const call = text.indexOf("The week's call: you no bias · AI none");
      assert.ok(call >= 0, text);
      assert.ok(call < text.indexOf('Was your bias right?'), 'the call comes before the question');
      assert.ok(text.includes("no bias set this week: an answer isn't scored"));
    } finally {
      await unmount();
    }
  });

  test("section H (no showCall) with a bias: no call line, no 'no bias' line", async () => {
    const { div, unmount } = await mount(React.createElement(Drafts.DraftProvider, null,
      React.createElement(Review, { session: weekly({ user_bias: 'risk_off' }), onSession: () => undefined })));
    try {
      const text = div.textContent ?? '';
      assert.ok(!text.includes("The week's call"));
      assert.ok(!text.includes('no bias set'));
    } finally {
      await unmount();
    }
  });
});
