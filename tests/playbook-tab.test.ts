/**
 * The Playbook tab's views (2026-11-24: the Morning Brief tab folded in as the
 * first three, so the whole day is one sidebar tab): the two groups in the
 * order of the day, the time-of-day default on a fresh load, and the view
 * hand-off the Dashboard's Today's plan card uses (lib/handoff.ts
 * openPlaybookView). No React, no DOM, no network, no src module.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-tab-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let V: typeof import('../frontend/src/components/playbook/tabViews');
let H: typeof import('../frontend/src/lib/handoff');

before(async () => {
  V = await import('../frontend/src/components/playbook/tabViews');
  H = await import('../frontend/src/lib/handoff');
});

describe('the Playbook tab views', () => {
  test('the morning views come first, then the trade views, each once', () => {
    assert.deepEqual(V.MORNING_TABS.map((t) => t.id), ['checklist', 'bias']);
    assert.deepEqual(V.TRADE_TABS.map((t) => t.id), ['inbox', 'trades', 'playbook', 'setups', 'analytics', 'runs']);
    assert.equal(new Set(V.VIEWS).size, V.VIEWS.length);
    // The entries grid is labelled Entries, so no view reads "Playbook → Playbook".
    assert.equal(V.TRADE_TABS.find((t) => t.id === 'playbook')?.label, 'Entries');
    assert.ok([...V.MORNING_TABS, ...V.TRADE_TABS].every((t) => t.hint.length > 10), 'every button explains itself');
  });

  test('isView accepts only the views', () => {
    for (const v of V.VIEWS) assert.equal(V.isView(v), true);
    for (const v of ['history', 'grid', '', null, undefined, 3]) assert.equal(V.isView(v), false, String(v));
  });

  test('a fresh load opens the checklist until 4 PM ET and the inbox from 4 PM', () => {
    // 2026-11-24 is EST (UTC−5).
    assert.equal(V.defaultView(new Date('2026-11-24T05:01:00Z')), 'checklist'); // 00:01 ET
    assert.equal(V.defaultView(new Date('2026-11-24T12:30:00Z')), 'checklist'); // 07:30 ET
    assert.equal(V.defaultView(new Date('2026-11-24T20:59:00Z')), 'checklist'); // 15:59 ET
    assert.equal(V.defaultView(new Date('2026-11-24T21:00:00Z')), 'inbox');     // 16:00 ET
    assert.equal(V.defaultView(new Date('2026-11-25T04:59:00Z')), 'inbox');     // 23:59 ET
    // Daylight time (UTC−4): 15:59 EDT is 19:59Z.
    assert.equal(V.defaultView(new Date('2026-07-15T19:59:00Z')), 'checklist');
    assert.equal(V.defaultView(new Date('2026-07-15T20:00:00Z')), 'inbox');
  });
});

/** Runs fn with a stub window at that path; returns the events fired and the URLs window.open got. */
function withWindow(pathname: string, fn: () => void): { seen: string[]; opened: string[] } {
  const seen: string[] = [];
  const opened: string[] = [];
  const target = new EventTarget() as EventTarget & { location?: { pathname: string }; open?: (u: string) => void };
  target.location = { pathname };
  target.open = (u: string) => { opened.push(u); };
  target.addEventListener(H.NAVIGATE_EVENT, (e) => seen.push(`nav:${(e as CustomEvent).detail.tab}`));
  target.addEventListener(H.OPEN_PLAYBOOK_EVENT, () => seen.push('open'));
  const g = globalThis as unknown as { window?: unknown };
  const had = 'window' in g;
  const prev = g.window;
  g.window = target;
  try { fn(); } finally { if (had) g.window = prev; else delete g.window; }
  return { seen, opened };
}

describe('openPlaybookView', () => {
  test('main window: stashes the view once, switches to the Playbook and tells a mounted tab', () => {
    const { seen, opened } = withWindow('/', () => H.openPlaybookView('checklist'));
    assert.deepEqual(seen, ['nav:playbook', 'open']);
    assert.deepEqual(opened, []);
    assert.equal(H.consumePlaybookView(), 'checklist');
    assert.equal(H.consumePlaybookView(), null, 'consumed once');
    // A trade target is a separate stash: the view never reads as one.
    assert.equal(H.consumePlaybookTarget(), null);
  });

  test('a Dashboard pop-out opens a Playbook window on the view; a Playbook pop-out switches in place', () => {
    const dash = withWindow('/panel/portfolio', () => H.openPlaybookView('checklist'));
    assert.deepEqual(dash.opened, ['/panel/playbook?view=checklist']);
    assert.deepEqual(dash.seen, []);
    assert.equal(H.consumePlaybookView(), null, 'nothing stashed in a window with no Playbook');
    for (const path of ['/panel/playbook', '/panel/brief']) {
      const pb = withWindow(path, () => H.openPlaybookView('inbox'));
      assert.deepEqual(pb.opened, [], path);
      assert.deepEqual(pb.seen, ['nav:playbook', 'open'], path);
      assert.equal(H.consumePlaybookView(), 'inbox', path);
    }
  });
});

describe('showInPlaybook', () => {
  test('a Playbook pop-out (also a saved /panel/brief one) opens the trade in place; other pop-outs open a window', () => {
    assert.equal(H.inOtherPanel('/'), false);
    assert.equal(H.inOtherPanel('/panel/playbook'), false);
    assert.equal(H.inOtherPanel('/panel/brief'), false);
    assert.equal(H.inOtherPanel('/panel/brief/'), false);
    assert.equal(H.inOtherPanel('/panel/history'), true);
    assert.equal(H.inOtherPanel('/panel/jack'), true);
    assert.equal(H.inOtherPanel('/panel/playbooks'), true);

    const inPb = withWindow('/panel/brief', () => H.showInPlaybook({ trade: 'E|1|NBIS|long|f1' }));
    assert.deepEqual(inPb.opened, []);
    assert.deepEqual(inPb.seen, ['nav:playbook', 'open']);
    assert.deepEqual(H.consumePlaybookTarget(), { trade: 'E|1|NBIS|long|f1' });

    const inHist = withWindow('/panel/history', () => H.showInPlaybook({ trip: 'TS-M|NBIS|2026-11-23' }));
    assert.deepEqual(inHist.opened, [`/panel/playbook?trip=${encodeURIComponent('TS-M|NBIS|2026-11-23')}`]);
    assert.deepEqual(inHist.seen, []);
    assert.equal(H.consumePlaybookTarget(), null);
  });
});
