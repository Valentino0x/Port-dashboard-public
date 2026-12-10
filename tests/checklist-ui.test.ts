/**
 * The morning checklist frontend's pure helpers (Playbook Phase 3): the
 * keyboard map (nothing fires while typing, with a modifier or on a held
 * key), the ET clock and "this week's weekly", the giveback / stop / trades
 * wording the card and the discipline strip share, the session merge (a stale
 * answer never overwrites newer trader edits), the previous day's post-close
 * review (its link, and a session kept on screen past midnight while it's
 * worked in, then let go), the planned-stop wording, field drafts sent as
 * the page goes away (keepalive, nothing twice), the A-list warning read back
 * after a Stocks in Play write, the template editor after a refused save,
 * the no-session text and the giveback rule as the plan shows it, and the
 * visual QA's wording: the plan card with no session, a weekly's titles, a
 * reading line coloured number by number, section F's stored limits against
 * the ones in force, suggestion reasons without repeats, settings refusals by
 * label (gone once their field is typed in), and the trade detail's fees and
 * round-trip keys.
 * No React, no DOM, no network, no src module.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ItemView, SessionView, SipRow, GivebackState, TemplateItem, TemplateView } from '../frontend/src/components/brief/checklist/types';
import type { TradeSummary } from '../frontend/src/components/playbook/tradeTypes';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-checklist-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let keys: typeof import('../frontend/src/components/brief/checklist/keys');
let fmt: typeof import('../frontend/src/components/brief/checklist/format');
let merge: typeof import('../frontend/src/components/brief/checklist/merge');
let sip: typeof import('../frontend/src/components/playbook/sipText');
let draft: typeof import('../frontend/src/components/brief/checklist/draftCore');
let wire: typeof import('../frontend/src/components/brief/checklist/wire');
let tpl: typeof import('../frontend/src/components/brief/checklist/templateEdit');
let tradeText: typeof import('../frontend/src/components/playbook/tradeText');

before(async () => {
  keys = await import('../frontend/src/components/brief/checklist/keys');
  fmt = await import('../frontend/src/components/brief/checklist/format');
  merge = await import('../frontend/src/components/brief/checklist/merge');
  sip = await import('../frontend/src/components/playbook/sipText');
  draft = await import('../frontend/src/components/brief/checklist/draftCore');
  wire = await import('../frontend/src/components/brief/checklist/wire');
  tpl = await import('../frontend/src/components/brief/checklist/templateEdit');
  tradeText = await import('../frontend/src/components/playbook/tradeText');
});

/** A moment from ET wall time (EST or EDT, whichever the date has). */
function et(ymd: string, hhmm: string): Date {
  for (const off of ['-05:00', '-04:00']) {
    const d = new Date(`${ymd}T${hhmm}:00${off}`);
    const c = fmt.etClock(d);
    const [h, m] = hhmm.split(':').map(Number);
    if (c.ymd === ymd && c.minutes === h * 60 + m) return d;
  }
  throw new Error(`no ET time ${ymd} ${hhmm}`);
}

// ── Keyboard ──

const row = (itemKey: string, section = 'A') => ({ tagName: 'DIV', attrs: { 'data-checklist-item': itemKey, 'data-checklist-section': section } });
const key = (k: string, o: Partial<{ code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; target: unknown }> = {}) => ({
  key: k, code: o.code ?? (/^\d$/.test(k) ? `Digit${k}` : k), ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false,
  target: { tagName: 'BODY' }, ...o,
});
const open = { editable: true };
const locked = { editable: false };

describe('checklist keys', () => {
  test('Enter on a focused row marks it; on anything else it is left to the browser', () => {
    assert.deepEqual(keys.checklistKeyAction(key('Enter', { target: row('vol') }), open), { kind: 'toggle', itemKey: 'vol' });
    assert.equal(keys.checklistKeyAction(key('Enter', { target: { tagName: 'BUTTON' } }), open), null, 'a button inside a row presses itself');
    assert.equal(keys.checklistKeyAction(key('Enter'), open), null, 'the page itself');
    assert.equal(keys.checklistKeyAction(key('Enter', { target: row('vol'), shiftKey: true }), open), null);
  });

  test('1 / 2 / 3 set the bias in BIASES order; Shift+1–5 the conviction by code', () => {
    assert.deepEqual(keys.checklistKeyAction(key('1'), open), { kind: 'bias', bias: 'risk_on' });
    assert.deepEqual(keys.checklistKeyAction(key('2'), open), { kind: 'bias', bias: 'neutral' });
    assert.deepEqual(keys.checklistKeyAction(key('3'), open), { kind: 'bias', bias: 'risk_off' });
    assert.equal(keys.checklistKeyAction(key('4'), open), null);
    // Shift+3 is '#' as a key on a US layout: the code says which digit.
    assert.deepEqual(keys.checklistKeyAction(key('#', { code: 'Digit3', shiftKey: true }), open), { kind: 'conviction', value: 3 });
    assert.deepEqual(keys.checklistKeyAction(key('%', { code: 'Digit5', shiftKey: true }), open), { kind: 'conviction', value: 5 });
    assert.equal(keys.checklistKeyAction(key('^', { code: 'Digit6', shiftKey: true }), open), null);
    assert.equal(keys.checklistKeyAction(key('!', { code: 'Digit1', shiftKey: true, target: row('vol') }), open)?.kind, 'conviction');
  });

  test('nothing fires while typing, with ctrl / meta / alt, or on a held key', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      assert.equal(keys.checklistKeyAction(key('1', { target: { tagName } }), open), null, tagName);
      assert.equal(keys.checklistKeyAction(key('Enter', { target: { tagName } }), open), null, tagName);
    }
    assert.equal(keys.checklistKeyAction(key('2', { target: { tagName: 'DIV', isContentEditable: true } }), open), null);
    for (const mod of ['ctrlKey', 'metaKey', 'altKey'] as const) {
      assert.equal(keys.checklistKeyAction(key('1', { [mod]: true }), open), null, mod);
      assert.equal(keys.checklistKeyAction(key('Enter', { [mod]: true, target: row('vol') }), open), null, mod);
      assert.equal(keys.checklistKeyAction(key('Escape', { [mod]: true }), open), null, mod);
    }
    assert.equal(keys.checklistKeyAction(key('1', { repeat: true }), open), null);
    assert.equal(keys.checklistKeyAction(key('Enter', { repeat: true, target: row('vol') }), open), null, 'a held Enter would mark row after row');
  });

  test('Esc leaves a field (or a row), even while typing', () => {
    assert.deepEqual(keys.checklistKeyAction(key('Escape', { target: { tagName: 'TEXTAREA' } }), open), { kind: 'blur' });
    assert.deepEqual(keys.checklistKeyAction(key('Escape', { target: row('vol') }), locked), { kind: 'blur' });
  });

  test('a locked or past session: only Enter on a post-close (H) row, and Esc', () => {
    assert.equal(keys.checklistKeyAction(key('1'), locked), null);
    assert.equal(keys.checklistKeyAction(key('#', { code: 'Digit3', shiftKey: true }), locked), null);
    assert.equal(keys.checklistKeyAction(key('Enter', { target: row('vol', 'A') }), locked), null);
    assert.deepEqual(keys.checklistKeyAction(key('Enter', { target: row('u-lesson-ab12', 'H') }), locked), { kind: 'toggle', itemKey: 'u-lesson-ab12' });
  });
});

// ── Clock and words ──

describe('checklist format', () => {
  test('weekOf: the contract §4.12 table', () => {
    assert.deepEqual(fmt.weekOf(et('2026-11-22', '17:59')), { monday: '2026-11-16', due: false });
    assert.deepEqual(fmt.weekOf(et('2026-11-22', '18:00')), { monday: '2026-11-23', due: true });
    assert.deepEqual(fmt.weekOf(et('2026-11-25', '12:00')), { monday: '2026-11-23', due: true });
    assert.deepEqual(fmt.weekOf(et('2026-11-28', '12:00')), { monday: '2026-11-23', due: false });
    assert.deepEqual(fmt.weekOf(et('2027-03-14', '18:00')), { monday: '2027-03-15', due: true });
    assert.deepEqual(fmt.weekOf(et('2026-11-23', '00:05')), { monday: '2026-11-23', due: true });
  });

  test('etClock and hm read US/Eastern across the DST change', () => {
    assert.deepEqual(fmt.etClock(new Date('2026-11-23T14:31:00Z')), { ymd: '2026-11-23', minutes: 9 * 60 + 31, weekday: 1 });
    assert.deepEqual(fmt.etClock(new Date('2026-06-23T13:31:00Z')), { ymd: '2026-06-23', minutes: 9 * 60 + 31, weekday: 2 });
    assert.equal(fmt.etClock(new Date('2026-11-23T04:59:00Z')).ymd, '2026-11-22', 'ET midnight is 05:00Z in EST');
    assert.equal(fmt.hm('2026-11-23T05:00:00.000Z'), '00:00');
    assert.equal(fmt.etTime('2026-11-23T14:31:00Z'), '09:31 ET');
    assert.equal(fmt.etDayTime('2026-11-23T12:30:00.000Z'), 'Mon 11-23 07:30 ET');
    assert.equal(fmt.etTime(null), '');
    assert.equal(fmt.etTime('not a time'), '');
  });

  test('isCurrentSession: today\'s daily, this week\'s weekly, locked or not', () => {
    const now = et('2026-11-25', '12:00');
    assert.equal(fmt.isCurrentSession({ kind: 'daily', session_date: '2026-11-25' }, now), true);
    assert.equal(fmt.isCurrentSession({ kind: 'daily', session_date: '2026-11-24' }, now), false);
    assert.equal(fmt.isCurrentSession({ kind: 'weekly', session_date: '2026-11-23' }, now), true);
    assert.equal(fmt.isCurrentSession({ kind: 'weekly', session_date: '2026-11-16' }, now), false);
  });

  test('the daily stop in $ and R, and trades against the max', () => {
    assert.equal(fmt.stopText(15000, 2000), 'daily stop $15,000 (≈ 7.5R)');
    assert.equal(fmt.stopText(15000, 3000), 'daily stop $15,000 (≈ 5R)');
    assert.equal(fmt.stopText(15000, null), 'daily stop $15,000 · R —');
    assert.equal(fmt.stopText(null, 2000), 'no daily stop set');
    assert.equal(fmt.tradesText({ count: 2, max: 4, over: false, trades: [] }), 'trades 2 / 4');
    assert.equal(fmt.tradesText({ count: 3, max: null, over: false, trades: [] }), 'trades 3 (no max)', "the strip's and the plan card's words for no max");
    assert.equal(fmt.tradesText(null), 'trades —');
  });

  const g = (o: Partial<GivebackState>): GivebackState => ({
    pct: 30, minPeak: 2000, peak: null, peakAt: null, last: null, lastAt: null, givenBack: null, givenBackPct: null,
    armed: false, hitAt: null, paused: null, ...o,
  });

  test('giveback wording: off, not armed, armed, HIT, paused', () => {
    assert.deepEqual(fmt.givebackText(g({ pct: null })), { text: 'off', level: 'muted' });
    assert.deepEqual(fmt.givebackText(g({})), { text: 'not armed: no realized peak yet (arms at $2,000)', level: 'ok' });
    assert.deepEqual(fmt.givebackText(g({ peak: 1100 })), { text: 'not armed: realized peak +$1,100 < $2,000', level: 'ok' });
    const armed = g({ peak: 3200, peakAt: '2026-11-23T15:42:00Z', armed: true, last: 2816, givenBack: 384, givenBackPct: 12 });
    assert.deepEqual(fmt.givebackText(armed), { text: 'armed: realized peak +$3,200 at 10:42 AM ET, given back 12% of 30%', level: 'ok' });
    assert.equal(fmt.givebackText({ ...armed, givenBackPct: 20 }).level, 'warn', 'two thirds of the limit');
    assert.deepEqual(fmt.givebackText({ ...armed, hitAt: '2026-11-23T16:15:00Z' }), { text: 'HIT 11:15 AM ET: done for the day', level: 'over' });
    // Paused replaces the state, so a peak that isn't being watched never reads as armed.
    const paused = { ...armed, paused: 'SC-M not reporting: giveback readings paused' };
    assert.deepEqual(fmt.givebackText(paused), { text: 'paused: SC-M not reporting', level: 'warn' });
    assert.equal(fmt.givebackText({ ...paused, hitAt: '2026-11-23T16:15:00Z' }).level, 'over', 'a hit still reads as hit');
    assert.equal(fmt.givebackText(null).level, 'muted');
  });

  test('giveback cell level: over once hit, warn while paused or from two thirds of the limit', () => {
    assert.equal(fmt.givebackLevel(g({ pct: null, hitAt: 'x' })), 'ok');
    assert.equal(fmt.givebackLevel(g({ armed: true, givenBackPct: 19.9 })), 'ok');
    assert.equal(fmt.givebackLevel(g({ armed: true, givenBackPct: 20 })), 'warn');
    assert.equal(fmt.givebackLevel(g({ paused: 'SC-M not reporting' })), 'warn');
    assert.equal(fmt.givebackLevel(g({ hitAt: '2026-11-23T16:15:00Z' })), 'over');
  });

  test('the previous day\'s post-close review: pending while a called bias has no grade', () => {
    const s = { session_date: '2026-11-20', user_bias: 'risk_on' as const, ai_bias: null, review_bias_correct: null, review_ai_correct: null };
    assert.equal(fmt.reviewPending(s), true, 'the trader called it and has not graded it');
    assert.deepEqual(fmt.previousDayLink(s), { text: 'Fri 2026-11-20: post-close review not finished', pending: true });
    const graded = { ...s, review_bias_correct: 'partly' as const };
    assert.equal(fmt.reviewPending(graded), false);
    assert.deepEqual(fmt.previousDayLink(graded), { text: 'previous day: Fri 2026-11-20', pending: false });
    assert.equal(fmt.reviewPending({ ...graded, ai_bias: 'risk_off' }), true, "the AI's call still needs its grade");
    assert.equal(fmt.reviewPending({ ...graded, ai_bias: 'risk_off', review_ai_correct: 'no' }), false);
    assert.equal(fmt.reviewPending({ ...s, user_bias: null }), false, 'no bias called: nothing to grade');
  });

  test('prices and targets typed into fields; numbers on the wire', () => {
    assert.equal(fmt.parsePrice(''), null);
    assert.equal(fmt.parsePrice(' $1,234.50 '), 1234.5);
    assert.throws(() => fmt.parsePrice('14l.5'), /is not a number/);
    assert.deepEqual(fmt.parseTargets('150, 155.5'), [150, 155.5]);
    assert.deepEqual(fmt.parseTargets('150 155.5;160'), [150, 155.5, 160]);
    assert.deepEqual(fmt.parseTargets(''), []);
    assert.throws(() => fmt.parseTargets('1,2,3,4,5,6'), /at most 5/);
    assert.equal(fmt.signedPct(4.2), '+4.2%');
    assert.equal(fmt.signedPct(-1), '−1.0%');
    assert.equal(fmt.signedPct(null), '—');
  });
});

// ── Merge ──

const item = (k: string, o: Partial<ItemView> = {}): ItemView => ({
  item_key: k, section: 'A', label: k, help: null, item_type: 'auto', source_key: k, input_kind: 'none', options: null,
  sort_order: 10, enabled: true, auto: null, auto_at: null, user_value: null, note: null, checked_at: null, updated_at: null, ...o,
});

const sipRow = (uid: string, o: Partial<SipRow> = {}): SipRow => ({
  uid, session_id: 1, ticker: uid.toUpperCase(), status: 'active', source: 'user', sources: [], direction: null, catalyst: null,
  catalyst_kind: null, last: null, gap_pct: null, rvol: null, auto_note: null, auto_at: null, levels_auto: null, levels: null,
  playbook_entry_uid: null, playbook_entry_title: null, setup_id: null, setup_name: null, resembles_text: null, entry_plan: null,
  stop: null, stop_set_at: null, targets: [], size: null, invalidation: null, a_list: false, sort_order: 10,
  created_at: '2026-11-23T12:30:00.000Z', updated_at: '2026-11-23T12:30:00.000Z', ...o,
});

function session(o: Partial<SessionView> = {}, items: ItemView[] = [], sipRows: SipRow[] = []): SessionView {
  return {
    id: 1, kind: 'daily', session_date: '2026-11-23', template_version: 1, created_by: 'cron', created_at: '2026-11-23T12:30:00.000Z',
    updated_at: '2026-11-23T12:30:00.000Z', refreshed_at: '2026-11-23T12:30:05.000Z', refreshing: false, locked_at: null, unlocked_at: null,
    editable: true, user_bias: null, user_conviction: null, game_plan: null, ai: null,
    review: { bias_correct: null, ai_correct: null, lesson: null, auto: null },
    sections: [{ section: 'A', title: 'Big Picture', items }], sip: sipRows, sip_warning: null,
    progress: { checked: 0, total: items.length }, ...o,
  };
}

describe('checklist merge', () => {
  test('a stale reload keeps the newer trader edits and takes the newer reading', () => {
    const prev = session(
      { updated_at: '2026-11-23T13:10:00.000Z', user_bias: 'risk_off', game_plan: 'wait for 10:00' },
      [item('vol', { note: 'VIX bid', checked_at: '2026-11-23T13:09:00.000Z', updated_at: '2026-11-23T13:09:00.000Z', auto_at: '2026-11-23T12:30:05.000Z' })],
    );
    // A GET that started before those edits, answered after a fresher read.
    const stale = session(
      { updated_at: '2026-11-23T12:30:00.000Z', refreshed_at: '2026-11-23T14:25:04.000Z' },
      [item('vol', { auto: { asOf: 'x', basis: 'live', lines: [], data: {}, notes: [], stale: false }, auto_at: '2026-11-23T14:25:04.000Z' })],
    );
    const m = merge.mergeSession(prev, stale);
    assert.equal(m.user_bias, 'risk_off');
    assert.equal(m.game_plan, 'wait for 10:00');
    assert.equal(m.updated_at, '2026-11-23T13:10:00.000Z');
    const v = m.sections[0].items[0];
    assert.equal(v.note, 'VIX bid');
    assert.equal(v.checked_at, '2026-11-23T13:09:00.000Z');
    assert.equal(v.auto_at, '2026-11-23T14:25:04.000Z', 'the reading is the newer one');
    assert.equal(m.refreshed_at, '2026-11-23T14:25:04.000Z');
    assert.deepEqual(m.progress, { checked: 1, total: 1 });
  });

  test('a newer copy wins; another session replaces the old one', () => {
    const prev = session({}, [item('vol', { note: 'a', updated_at: '2026-11-23T13:00:00.000Z' })]);
    const next = session({ updated_at: '2026-11-23T13:05:00.000Z', locked_at: '2026-11-23T13:05:00.000Z', editable: false },
      [item('vol', { note: 'b', updated_at: '2026-11-23T13:04:00.000Z' })]);
    const m = merge.mergeSession(prev, next);
    assert.equal(m.locked_at, '2026-11-23T13:05:00.000Z');
    assert.equal(m.editable, false);
    assert.equal(m.sections[0].items[0].note, 'b');
    const other = session({ id: 2, session_date: '2026-11-24' });
    assert.equal(merge.mergeSession(m, other), other);
    assert.equal(merge.mergeSession(null, other), other);
  });

  test('an item answer goes into its row (or its section, when new); progress follows', () => {
    const s = session({}, [item('vol'), item('credit', { sort_order: 30 })]);
    const marked = merge.applyItem(s, item('vol', { checked_at: '2026-11-23T13:00:00.000Z', updated_at: '2026-11-23T13:00:00.000Z' }));
    assert.deepEqual(marked.progress, { checked: 1, total: 2 });
    const added = merge.applyItem(marked, item('u-new-ab12', { sort_order: 20 }));
    assert.deepEqual(added.sections[0].items.map((i) => i.item_key), ['vol', 'u-new-ab12', 'credit']);
    assert.equal(added.progress.total, 3);
  });

  test('Stocks in Play rows: trader columns by updated_at, auto columns by auto_at, server order', () => {
    const s = session({}, [], [
      sipRow('nvda', { stop: 141.5, updated_at: '2026-11-23T13:00:00.000Z', sort_order: 10 }),
      sipRow('amd', { status: 'suggested', sort_order: 1000 }),
    ]);
    const stale = sipRow('nvda', { stop: null, gap_pct: 2.1, auto_at: '2026-11-23T14:25:00.000Z', updated_at: '2026-11-23T12:30:00.000Z' });
    const m = merge.applySipRows(s, [stale, sipRow('mu', { status: 'active', sort_order: 20 })]);
    const nvda = m.sip.find((r) => r.uid === 'nvda')!;
    assert.equal(nvda.stop, 141.5, 'the newer stop stays');
    assert.equal(nvda.gap_pct, 2.1, 'the newer read lands');
    assert.deepEqual(m.sip.map((r) => r.uid), ['nvda', 'mu', 'amd'], 'active by sort order, then suggested');
    assert.deepEqual(merge.removeSipRow(m, 'mu').sip.map((r) => r.uid), ['nvda', 'amd']);
  });

  test('a session being worked in stays on screen when /today moves past it (midnight, Sunday 18:00)', () => {
    const mon = session({ id: 7, session_date: '2026-11-23' });
    const week = session({ id: 3, kind: 'weekly', session_date: '2026-11-23' });
    const tue = session({ id: 8, session_date: '2026-11-24' });
    // Mon 23:58 typing Monday's lesson; Tue 00:01 /today has no daily yet.
    assert.equal(merge.carriedOver({ daily: mon, weekly: week }, { daily: null, weekly: week }, 7), mon);
    // Tue 07:30 the new daily replaces it.
    assert.equal(merge.carriedOver({ daily: mon, weekly: week }, { daily: tue, weekly: week }, 7), mon);
    assert.equal(merge.carriedOver({ daily: mon, weekly: week }, { daily: mon, weekly: week }, 7), null, 'still current');
    assert.equal(merge.carriedOver({ daily: mon, weekly: week }, { daily: null, weekly: week }, 3), null, 'the weekly was on screen, not the daily');
    assert.equal(merge.carriedOver({ daily: mon, weekly: week }, { daily: null, weekly: week }, null), null, 'nothing being worked in');
    const next = session({ id: 4, kind: 'weekly', session_date: '2026-11-30' });
    assert.equal(merge.carriedOver({ daily: null, weekly: week }, { daily: null, weekly: next }, 3), week, 'Sunday 18:00');
  });

  test('a carried session goes at the first check it is not worked in (a caret left in the box is not work); one opened from the link stays', () => {
    const mon = session({ id: 7, session_date: '2026-11-23' });
    const week = session({ id: 3, kind: 'weekly', session_date: '2026-11-23' });
    const tue = session({ id: 8, session_date: '2026-11-24' });
    const at = (ymd: string, hhmm: string) => et(ymd, hhmm).getTime();
    const working = (last: { sessionId: number; at: number }, ymd: string, hhmm: string) => merge.workingSession(last, at(ymd, hhmm));

    // Mon 23:55 a key in Monday's lesson; Tue 00:00 /today has no daily: carried.
    const typing = { sessionId: 7, at: at('2026-11-23', '23:55') };
    const carried = merge.nextPast(null, { daily: mon, weekly: week }, { daily: null, weekly: week }, working(typing, '2026-11-24', '00:00'));
    assert.deepEqual(carried, { view: mon, carried: true });
    // The last key at 00:05; then the window is left as it is, the caret still in the lesson box.
    const done = { sessionId: 7, at: at('2026-11-24', '00:05') };
    const slots = { daily: null, weekly: week };
    assert.equal(merge.nextPast(carried, slots, null, working(done, '2026-11-24', '00:14')), carried, '9 minutes on: still being worked in');
    assert.equal(working(done, '2026-11-24', '00:15'), null, `${merge.WORKING_IDLE_MS / 60_000} minutes without a key, click or typing`);
    assert.equal(merge.nextPast(carried, slots, null, working(done, '2026-11-24', '00:15')), null, "the minute's check lets it go");
    // With no check in between, 07:30's new daily lets it go: Tuesday's checklist is what shows at 08:00.
    assert.equal(merge.nextPast(carried, slots, { daily: tue, weekly: week }, working(done, '2026-11-24', '07:30')), null);
    // Still typing at 07:30: kept until the typing is done.
    assert.equal(merge.nextPast(carried, slots, { daily: tue, weekly: week }, 7), carried);
    // Work in another session doesn't keep it.
    assert.equal(merge.nextPast(carried, slots, null, 3), null);

    // Opened from the previous-day link: stays through every check until it's closed.
    const opened = { view: mon, carried: false };
    assert.equal(merge.nextPast(opened, { daily: tue, weekly: week }, null, null), opened);
    assert.equal(merge.nextPast(opened, { daily: tue, weekly: week }, { daily: tue, weekly: week }, null), opened);
    assert.equal(merge.nextPast(null, { daily: tue, weekly: week }, { daily: tue, weekly: week }, 8), null, 'nothing moved past, nothing carried');

    // Sunday 18:00: the old weekly carried while worked in, let go once it isn't, and the new week's shows.
    const nextWeek = session({ id: 4, kind: 'weekly', session_date: '2026-11-30' });
    const lastKey = { sessionId: 3, at: at('2026-11-29', '17:58') };
    const weekCarried = merge.nextPast(null, { daily: null, weekly: week }, { daily: null, weekly: nextWeek }, working(lastKey, '2026-11-29', '18:00'));
    assert.deepEqual(weekCarried, { view: week, carried: true });
    const newWeek = { daily: null, weekly: nextWeek };
    assert.equal(merge.nextPast(weekCarried, newWeek, null, working(lastKey, '2026-11-29', '18:07')), weekCarried);
    assert.equal(merge.nextPast(weekCarried, newWeek, null, working(lastKey, '2026-11-29', '18:08')), null);
  });

  test("a view's summary: what the previous-day link reads after its review is saved", () => {
    const v = session({
      id: 7, session_date: '2026-11-20', user_bias: 'risk_on', user_conviction: 3, locked_at: '2026-11-20T14:31:00.000Z',
      ai: { bias: 'neutral', conviction: 2, rationale: [], model: 'm', at: '2026-11-20T13:00:00.000Z', cost_usd: 0.02 },
      review: { bias_correct: 'yes', ai_correct: null, lesson: 'waited', auto: null },
    });
    assert.deepEqual(merge.summaryOf(v), {
      id: 7, kind: 'daily', session_date: '2026-11-20', user_bias: 'risk_on', user_conviction: 3, ai_bias: 'neutral',
      locked_at: '2026-11-20T14:31:00.000Z', review_bias_correct: 'yes', review_ai_correct: null,
    });
    assert.equal(fmt.reviewPending(merge.summaryOf(v)), true, "the AI's grade is still missing");
    assert.equal(merge.summaryOf(session()).ai_bias, null);
  });
});

// ── Planned stop wording ──

function trade(o: Partial<TradeSummary> = {}): TradeSummary {
  return {
    key: 'E|1|NVDA|long|f1', account_id: '1', account_tag: 'TS-M', broker: 'tradestation', symbol: 'NVDA', ticker: 'NVDA', display: 'NVDA',
    underlying: 'NVDA', asset_type: 'equity', direction: 'long', status: 'closed', timeframe: 'intraday',
    opened_at: '2026-11-23T15:00:00.000Z', closed_at: '2026-11-23T16:00:00.000Z', session: '2026-11-23', close_session: '2026-11-23',
    hold_minutes: 60, leg_count: 1, grouping: 'single', qty_max: 100, avg_entry: 145, avg_exit: 147, multiplier: 1, open_qty: 0,
    gross: 200, fees: 1, net: 199, mark: null, risk_usd: null, r: null, r_provisional: false, risk_note: null,
    planned_stop: null, stop_source: null, sip: null, regime: null, observed_stop: null, setup_suggestion: null,
    flags: [], trip_keys: [], fill_count: 2, review_state: 'inbox', review: null, entry_uid: null, ...o,
  };
}

const sipRef = (o: Partial<NonNullable<TradeSummary['sip']>> = {}): NonNullable<TradeSummary['sip']> => ({
  session_date: '2026-11-23', uid: 'u1', ticker: 'NVDA', direction: 'long', stop: 141.5, stop_set_at: '2026-11-23T13:00:00.000Z',
  targets: [150], setup_id: null, a_list: true, catalyst: null, ...o,
});

describe('planned stop wording', () => {
  test('a stop from this morning\'s Stocks in Play', () => {
    const t = trade({ planned_stop: 141.5, stop_source: 'sip', sip: sipRef() });
    assert.deepEqual(sip.plannedStopNote(t, '2026-11-23'), {
      text: "Planned stop 141.50 from this morning's Stocks in Play (type a risk $ to override)", warn: false,
    });
    assert.match(sip.plannedStopNote(t, '2026-11-24')!.text, /from the 2026-11-23 Stocks in Play/, 'a later day names the session');
  });

  test('a plan stop set after the entry is not used for R, and says when it was set', () => {
    const t = trade({ sip: sipRef({ stop_set_at: '2026-11-23T15:42:00.000Z' }), planned_stop: null, stop_source: null });
    assert.deepEqual(sip.plannedStopNote(t, '2026-11-23'), {
      text: "This morning's Stocks in Play stop (141.50) was set at 10:42 ET, after the entry: not used for R", warn: true,
    });
  });

  test('an option shows the underlying plan stop, never used for R', () => {
    const t = trade({ asset_type: 'option', symbol: 'NVDA 261218C150', sip: sipRef(), stop_source: 'review', planned_stop: 3.1 });
    assert.deepEqual(sip.plannedStopNote(t, '2026-11-23'), { text: 'underlying plan stop 141.50 (not used for R)', warn: false });
    assert.equal(sip.plannedStopNote(trade({ asset_type: 'option', sip: sipRef({ stop: null, targets: [] }) }), '2026-11-23'), null);
  });

  test('the other direction, a review stop with no plan row, nothing at all', () => {
    const short = trade({ direction: 'short', sip: sipRef({ direction: 'long' }) });
    assert.equal(sip.plannedStopNote(short, '2026-11-23')?.warn, true);
    assert.match(sip.plannedStopNote(short, '2026-11-23')!.text, /row is long: its stop \(141\.50\) isn't used for this short trade/);
    assert.equal(sip.plannedStopNote(trade({ planned_stop: 140, stop_source: 'review' }), '2026-11-23'), null);
    assert.equal(sip.plannedStopNote(trade(), '2026-11-23'), null);
  });

  test('an observed first stop (Phase 4, D15): where it was seen, and how to override it', () => {
    const observed = { stop: 141.5, source: 'broker' as const, seen_at: '2026-11-23T15:42:00.000Z', used: true, why_unused: null };
    const t = trade({ planned_stop: 141.5, stop_source: 'observed', observed_stop: observed });
    assert.deepEqual(sip.plannedStopNote(t, '2026-11-23'), {
      text: 'Stop 141.50 observed 10:42 AM ET (resting broker order); type a stop or a risk $ to override', warn: false,
    });
    assert.equal(
      sip.plannedStopNote(trade({ planned_stop: 141.5, stop_source: 'observed', observed_stop: { ...observed, source: 'plan' } }), '2026-11-23')!.text,
      'Stop 141.50 observed 10:42 AM ET (position plan stop); type a stop or a risk $ to override',
    );
    // A pre-Phase 4 backend sends no observed_stop: the line still reads, without a time.
    const bare = { ...trade({ planned_stop: 141.5, stop_source: 'observed' }) } as Partial<TradeSummary>;
    delete bare.observed_stop;
    assert.equal(sip.plannedStopNote(bare as TradeSummary, '2026-11-23')!.text, 'Stop 141.50 observed (resting broker order); type a stop or a risk $ to override');
    // One R doesn't use says why, muted on the trade's page.
    assert.equal(sip.observedUnusedNote(t), null, 'the one in use needs no second line');
    assert.equal(
      sip.observedUnusedNote(trade({ observed_stop: { ...observed, stop: 140, used: false, why_unused: "the review's stop comes first" } })),
      "Observed stop 140.00 (resting broker order, first seen Mon 11-23 10:42 AM ET) not used: the review's stop comes first",
    );
    assert.equal(sip.observedUnusedNote(trade()), null);
    // The time is in the line already: the reason doesn't repeat it in another date form.
    const late = { stop: 5.5, source: 'broker' as const, seen_at: '2026-11-23T16:40:00.000Z', used: false, why_unused: 'first seen 2026-11-23, after the entry session' };
    assert.equal(
      sip.observedUnusedNote(trade({ session: '2026-11-20', observed_stop: late })),
      'Observed stop 5.50 (resting broker order, first seen Mon 11-23 11:40 AM ET) not used: after the entry session (Fri 11-20)',
    );
    assert.equal(
      sip.observedUnusedNote(trade({ observed_stop: { ...late, why_unused: 'first seen after the trade closed' } })),
      'Observed stop 5.50 (resting broker order, first seen Mon 11-23 11:40 AM ET) not used: after the trade closed',
    );
  });

  test('the review stop input says it is the fallback (stocks and futures only)', () => {
    assert.equal(sip.reviewStopLabel({ asset_type: 'equity', leg_count: 1 }), 'stop entered at review (used when Stocks in Play has none)');
    assert.equal(sip.reviewStopLabel({ asset_type: 'future', leg_count: 1 }), 'stop entered at review (used when Stocks in Play has none)');
    assert.equal(sip.reviewStopLabel({ asset_type: 'option', leg_count: 1 }), 'premium stop');
    assert.equal(sip.reviewStopLabel({ asset_type: 'equity', leg_count: 2 }), 'typed risk $');
  });
});

// ── The giveback rule and the no-session text ──

describe('checklist plan wording', () => {
  const g = (o: Partial<GivebackState>): GivebackState => ({
    pct: 30, minPeak: 2000, peak: null, peakAt: null, last: null, lastAt: null, givenBack: null, givenBackPct: null,
    armed: false, hitAt: null, paused: null, ...o,
  });
  const limits = { givebackPct: 30, givebackMinPeak: 2000 };

  test('the rule from the settings: both numbers, or off', () => {
    assert.equal(fmt.givebackRuleText(30, 2000), '30% of realized peak once it reaches $2,000');
    assert.equal(fmt.givebackRuleText(12.5, 0), '12.5% of realized peak');
    assert.equal(fmt.givebackRuleText(null, 2000), 'off');
  });

  test('until it arms the plan shows the rule (30% and $2,000), then the state', () => {
    assert.deepEqual(fmt.givebackPlanText(g({}), limits), { text: '30% of realized peak once it reaches $2,000 · no peak yet', level: 'ok' });
    assert.deepEqual(fmt.givebackPlanText(g({ peak: 1100 }), limits), { text: '30% of realized peak once it reaches $2,000 · peak +$1,100', level: 'ok' });
    assert.deepEqual(fmt.givebackPlanText(null, limits), { text: '30% of realized peak once it reaches $2,000', level: 'ok' }, 'the discipline state did not load');
    assert.deepEqual(fmt.givebackPlanText(g({ pct: null }), { givebackPct: null, givebackMinPeak: 2000 }), { text: 'off', level: 'muted' });
    assert.deepEqual(fmt.givebackPlanText(g({ peak: 500 }), undefined), { text: '30% of realized peak once it reaches $2,000 · peak +$500', level: 'ok' }, 'no limits: the state carries the rule');
    const armed = g({ peak: 3200, peakAt: '2026-11-23T15:42:00Z', armed: true, last: 2816, givenBack: 384, givenBackPct: 12 });
    assert.deepEqual(fmt.givebackPlanText(armed, limits), fmt.givebackText(armed));
    assert.deepEqual(fmt.givebackPlanText(g({ paused: 'SC-M not reporting' }), limits), { text: 'paused: SC-M not reporting', level: 'warn' });
    assert.equal(fmt.givebackPlanText(g({ hitAt: '2026-11-23T16:15:00Z' }), limits).level, 'over');
  });

  const meta = (o: Partial<{ today: string; trading_day: boolean; next_daily: string | null; daily_due: boolean }> = {}) => ({
    today: '2026-11-23', trading_day: true, next_daily: '2026-11-24T12:30:00.000Z', daily_due: false, ...o,
  });

  test("today's daily due: says so, offers Create now, and doesn't show tomorrow's 07:30 beside it", () => {
    assert.deepEqual(fmt.noSessionText('daily', meta({ daily_due: true }), et('2026-11-23', '09:02')), {
      text: "Today's checklist is due: the scheduler makes it within 5 minutes, or create it now.", next: null, create: '2026-11-23',
    });
  });

  test('before 07:30, after the day, and on a closed day the next time shows', () => {
    assert.deepEqual(fmt.noSessionText('daily', meta({ next_daily: '2026-11-23T12:30:00.000Z' }), et('2026-11-23', '07:00')), {
      text: "Today's checklist opens at 7:30 ET.", next: 'Mon 11-23 07:30 ET', create: '2026-11-23',
    });
    assert.deepEqual(fmt.noSessionText('daily', meta(), et('2026-11-23', '20:30')), {
      text: 'No daily checklist was made today.', next: 'Tue 11-24 07:30 ET', create: null,
    });
    assert.deepEqual(fmt.noSessionText('daily', meta({ today: '2026-11-28', trading_day: false, next_daily: '2026-11-30T12:30:00.000Z' }), et('2026-11-28', '10:00')), {
      text: "Market closed today; the week's checklist is under Weekly.", next: 'Mon 11-30 07:30 ET', create: null,
    });
  });

  test("the weekly: this week's can be made from Sunday 18:00 through Friday", () => {
    assert.equal(fmt.noSessionText('weekly', meta(), et('2026-11-25', '12:00')).create, '2026-11-23');
    // Monday morning: Sunday 18:00 has passed, so it is due, not "opening" later.
    assert.match(fmt.noSessionText('weekly', meta(), et('2026-11-23', '09:08')).text, /^This week's checklist is due \(it opened Sunday 18:00 ET\)/);
    assert.equal(fmt.noSessionText('weekly', meta(), et('2026-11-28', '12:00')).text, "The coming week's checklist opens Sunday at 18:00 ET.");
    assert.equal(fmt.noSessionText('weekly', meta(), et('2026-11-28', '12:00')).create, null);
    assert.equal(fmt.noSessionText('weekly', meta(), et('2026-11-29', '18:00')).create, '2026-11-30');
  });
});

// ── Drafts as the page goes away ──

/** A field whose saves wait until the test answers them. */
function field(o: { value?: string; delay?: number | null } = {}) {
  const calls: { text: string; resolve: (stamp: string) => void; reject: (e: Error) => void }[] = [];
  let server = { value: o.value ?? '', stamp: null as string | null };
  const d = new draft.FieldDraft({
    server: () => server,
    save: (text) => new Promise<string>((resolve, reject) => { calls.push({ text, resolve, reject }); }),
    delay: () => (o.delay === undefined ? null : o.delay),
    changed: () => undefined,
  });
  return { d, calls, setServer: (v: { value: string; stamp: string | null }) => { server = v; } };
}

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('checklist drafts', () => {
  test('pagehide sends unsaved typing at once (no wait for a save in flight), and the unmount and blur after it send nothing twice', async () => {
    const { d, calls } = field();
    d.setText('Mega-cap');
    const first = d.flush();
    assert.equal(calls.length, 1, 'the idle save of the first words is in flight');
    d.setText('Mega-cap tech leads');
    d.sendNow();
    // Synchronous: nothing after a pagehide handler returns is sure to run.
    assert.equal(calls.length, 2);
    assert.equal(calls[1].text, 'Mega-cap tech leads');
    assert.equal(d.state, 'saving');
    d.dispose();
    d.blur();
    d.sendNow();
    calls[0].resolve('2026-11-23T14:00:00.000Z');
    assert.equal(await first, true);
    await settle();
    assert.equal(d.state, 'saving', 'the newer save is still running');
    calls[1].resolve('2026-11-23T14:00:01.000Z');
    await settle();
    await settle();
    assert.equal(calls.length, 2, 'sent once');
    assert.equal(d.state, 'clean');
  });

  test('an older save failing after the newer one landed leaves the field saved', async () => {
    const { d, calls } = field();
    d.setText('Gap and go');
    void d.flush();
    d.setText('Gap and go, A-list only');
    d.sendNow();
    calls[1].resolve('2026-11-23T14:00:01.000Z');
    await settle();
    calls[0].reject(new Error('Failed to fetch'));
    await settle();
    await settle();
    assert.equal(d.error, null);
    assert.equal(d.state, 'clean');
    assert.equal(await d.flush(), true, 'nothing left to send');
    assert.equal(calls.length, 2);
  });

  test('sendNow cancels the idle timer, and does nothing on a clean field', async () => {
    const { d, calls } = field({ delay: 15 });
    d.sendNow();
    assert.equal(calls.length, 0);
    d.setText('SPY 590 pivot');
    d.sendNow();
    assert.equal(calls.length, 1);
    calls[0].resolve('2026-11-23T14:00:00.000Z');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls.length, 1, 'the 15 ms idle save never fired');
  });

  test('a refused save stays unsaved with its reason, and the next flush sends it again', async () => {
    const { d, calls } = field();
    d.setText('stop 141.5');
    d.sendNow();
    calls[0].reject(new Error('session is locked or past'));
    await settle();
    await settle();
    assert.equal(d.state, 'error');
    assert.equal(d.error, 'session is locked or past');
    const again = d.flush();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].text, 'stop 141.5');
    calls[1].resolve('2026-11-23T14:00:00.000Z');
    assert.equal(await again, true);
    assert.equal(d.error, null);
    assert.equal(d.state, 'clean');
  });

  test("a reload never overwrites typing, nor with a copy older than the field's last saved answer", async () => {
    const { d, calls, setServer } = field({ value: 'old' });
    d.setText('typed');
    setServer({ value: 'from a reload', stamp: '2026-11-23T14:05:00.000Z' });
    d.adopt();
    assert.equal(d.text, 'typed', 'unsaved typing stays');
    const saved = d.flush();
    calls[0].resolve('2026-11-23T14:10:00.000Z');
    await saved;
    setServer({ value: 'a stale GET', stamp: '2026-11-23T14:05:00.000Z' });
    d.adopt();
    assert.equal(d.text, 'typed', 'older than the saved answer');
    d.focus();
    setServer({ value: 'from another window', stamp: '2026-11-23T14:20:00.000Z' });
    d.adopt();
    assert.equal(d.text, 'typed', 'not while the field has focus');
    d.blur();
    await settle();
    assert.equal(d.text, 'from another window', 'a newer copy lands once the field is left');
  });

  test('the registry: pagehide sends every unsaved field; Lock waits for one-click saves too', async () => {
    const reg = draft.createDraftRegistry();
    const a = field();
    const b = field();
    const off = reg.register(a.d);
    reg.register(b.d);
    a.d.setText('game plan');
    reg.sendAllNow();
    assert.equal(a.calls.length, 1);
    assert.equal(b.calls.length, 0, 'a clean field sends nothing');
    a.calls[0].resolve('2026-11-23T14:00:00.000Z');
    off();
    a.d.setText('game plan, more');
    reg.sendAllNow();
    assert.equal(a.calls.length, 1, 'an unregistered field is left alone');

    let release!: () => void;
    const click = reg.track(new Promise<void>((r) => { release = r; }));
    let done = false;
    const all = reg.flushAll().then((ok) => { done = true; return ok; });
    await settle();
    assert.equal(done, false, 'waits for the bias click in flight');
    release();
    await click;
    assert.equal(await all, true);
  });

  test('which page events send what', () => {
    assert.equal(draft.lifecycleAction('pagehide', 'visible'), 'now');
    assert.equal(draft.lifecycleAction('beforeunload', 'visible'), 'now');
    assert.equal(draft.lifecycleAction('visibilitychange', 'hidden'), 'flush');
    assert.equal(draft.lifecycleAction('visibilitychange', 'visible'), null);
    assert.equal(draft.lifecycleAction('focus', 'hidden'), null);
  });

  test('answers go as keepalive requests, a long one as an ordinary request', () => {
    const init = wire.answerInit('PUT', { game_plan: 'A-list only' });
    assert.equal(init.method, 'PUT');
    assert.equal(init.keepalive, true);
    assert.equal(init.body, '{"game_plan":"A-list only"}');
    assert.deepEqual(init.headers, { 'Content-Type': 'application/json' });
    assert.equal(wire.answerInit('POST').body, '{}');
    // 9,000 characters but 18,000 bytes: the allowance counts bytes.
    assert.equal(wire.answerInit('PUT', { game_plan: 'é'.repeat(9000) }).keepalive, false);
    assert.equal(wire.answerInit('PUT', { game_plan: 'x'.repeat(15_000) }).keepalive, true);
  });
});

// ── The A-list warning after a Stocks in Play write ──

describe('A-list warning', () => {
  test('a write that can move the A-list count reads the session again', () => {
    assert.equal(merge.sipPatchMovesAList({ a_list: true }), true);
    assert.equal(merge.sipPatchMovesAList({ a_list: false }), true);
    assert.equal(merge.sipPatchMovesAList({ catalyst: 'upgrade' }), false);
    assert.equal(merge.sipPatchMovesAList({ stop: 141.5, targets: [150] }), false);
  });

  test("the server's warning comes in with the session read after the write, and goes when it clears", () => {
    const rows = ['a', 'b', 'c', 'd', 'e', 'f'].map((u, i) => sipRow(u, { a_list: true, sort_order: (i + 1) * 10 }));
    const shown = session({ updated_at: '2026-11-23T14:00:00.000Z' }, [], rows.slice(0, 5));
    // The 6th toggle's answer is a row (no session stamp); the GET after it carries the session's new updated_at.
    const after = merge.applySipRows(shown, [rows[5]]);
    assert.equal(after.sip_warning, null);
    const warning = '6 names on the A-list; your limit is 5. A soft limit: nothing is refused.';
    const read = merge.mergeSession(after, session({ updated_at: '2026-11-23T14:00:05.000Z', sip_warning: warning }, [], rows));
    assert.equal(read.sip_warning, warning);
    const back = merge.mergeSession(read, session({ updated_at: '2026-11-23T14:00:09.000Z', sip_warning: null }, [], rows.slice(0, 5)));
    assert.equal(back.sip_warning, null);
    assert.equal(back.sip.length, 5);
  });
});

// ── The template editor after a refused save ──

const tItem = (k: string, o: Partial<TemplateItem> = {}): TemplateItem => ({
  item_key: k, section: 'B', label: `Label ${k}`, help: null, item_type: 'manual', source_key: null, input_kind: 'text', options: null,
  sort_order: 10, enabled: true, origin: 'user', used: false, updated_at: '2026-11-23T12:00:00.000Z', ...o,
});
const tView = (items: TemplateItem[], version = 3): TemplateView => ({ kind: 'weekly', version, items, sources: [] });

describe('template refusal', () => {
  const regime = tItem('regime', { section: 'A', label: 'Regime', input_kind: 'choice', options: ['uptrend', 'downtrend', 'range', 'volatile'], origin: 'seed' });
  const base = tView([regime, tItem('a'), tItem('race'), tItem('c'), tItem('h1', { section: 'H' })]);

  test('names come from the template as loaded: a deleted item is gone from the edits', () => {
    const edited = tpl.toEdit(base).filter((i) => i.item_key !== 'race');
    assert.deepEqual(tpl.refusedNames(['race'], base, edited), ['Label race']);
    assert.deepEqual(tpl.refusedNames(['zzz'], base, edited), ['zzz'], 'the key only as a last resort');
    assert.deepEqual(tpl.refusedNames(['race'], null, edited), ['race']);
  });

  test('a refused delete comes back where it was, offering disable; every other edit stays', () => {
    let edited = tpl.toEdit(base);
    edited = edited.map((i) => (i.item_key === 'a' ? { ...i, label: 'Watch list' } : i));
    edited = edited.filter((i) => i.item_key !== 'race' && i.item_key !== 'c');
    edited.push({ ...tpl.toEdit(tView([tItem('x')]))[0], id: 'new-1', item_key: undefined, label: 'New one', origin: 'new' });
    // Meanwhile the weekly was created elsewhere: 'race' got answers, and another window added 'd'.
    const fresh = tView([regime, tItem('a'), tItem('race', { used: true }), tItem('c'), tItem('d', { sort_order: 40 }), tItem('h1', { section: 'H' })], 4);
    const out = tpl.afterRefusal(edited, base, fresh, ['race']);
    // Each put back after the nearest item before it on the server that is still in the list (d after race: c was deleted).
    assert.deepEqual(out.map((i) => i.item_key ?? i.id), ['regime', 'a', 'race', 'd', 'h1', 'new-1']);
    const race = out.find((i) => i.item_key === 'race')!;
    assert.equal(race.used, true);
    assert.equal(race.enabled, true, 'restored as saved; the editor offers "disable instead"');
    assert.equal(out.find((i) => i.item_key === 'a')!.label, 'Watch list', 'the rename stays');
    assert.equal(out.some((i) => i.item_key === 'c'), false, 'an unanswered delete stays deleted');
    // The PUT body after "disable instead": race kept (disabled), in B after a; c gone; d kept.
    const body = tpl.toInput(out.map((i) => (i.item_key === 'race' ? { ...i, enabled: false } : i)));
    assert.deepEqual(body.filter((i) => i.section === 'B').map((i) => i.item_key ?? i.label), ['a', 'race', 'd', 'New one']);
    assert.equal(body.find((i) => i.item_key === 'race')!.enabled, false);
  });

  test('a refused item whose neighbour moved sections goes first in its own', () => {
    const edited = tpl.toEdit(base).filter((i) => i.item_key !== 'race').map((i) => (i.item_key === 'a' ? { ...i, section: 'C' as const } : i));
    const out = tpl.afterRefusal(edited, base, tpl.markUsed(base, ['race']), ['race']);
    assert.deepEqual(out.filter((i) => i.section === 'B').map((i) => i.item_key), ['race', 'c']);
  });

  test('a refused change of type or input goes back to the saved shape; new choices typed on a now-answered item stay as additions', () => {
    const b = tView([tItem('q'), tItem('ch', { input_kind: 'choice', options: ['a', 'b'] })]);
    const edited = tpl.toEdit(b).map((i) => {
      if (i.item_key === 'q') return { ...i, label: 'Q relabelled', input_kind: 'choice' as const, optionsText: 'x, y' };
      return { ...i, optionsText: 'a, c' };
    });
    const fresh = tView([tItem('q', { used: true }), tItem('ch', { input_kind: 'choice', options: ['a', 'b'], used: true })]);
    const out = tpl.afterRefusal(edited, b, fresh, ['q']);
    const q = out.find((i) => i.item_key === 'q')!;
    assert.equal(q.input_kind, 'text');
    assert.equal(q.optionsText, '');
    assert.equal(q.label, 'Q relabelled');
    assert.equal(q.used, true);
    const ch = out.find((i) => i.item_key === 'ch')!;
    assert.deepEqual(ch.fixedOptions, ['a', 'b'], 'answered: its choices only grow');
    assert.equal(ch.optionsText, 'c');
    assert.deepEqual(tpl.toInput([ch])[0].options, ['a', 'b', 'c']);
  });

  test('markUsed: the stand-in when the template cannot be re-read', () => {
    const m = tpl.markUsed(base, ['race']);
    assert.equal(m.items.find((i) => i.item_key === 'race')!.used, true);
    assert.equal(m.items.find((i) => i.item_key === 'c')!.used, false);
    assert.equal(base.items.find((i) => i.item_key === 'race')!.used, false, 'the original is left alone');
  });
});

// ── Visual QA (2026-11-23) ──

describe('checklist wording on screen', () => {
  test("the plan card with no session: due once 07:30 has passed, never 'opens at 7:30 (due now)'", () => {
    assert.equal(fmt.noPlanText({ today: '2026-11-23', daily_due: true }, et('2026-11-23', '09:02')), "No plan yet: today's checklist is due (it opened 07:30 ET)");
    assert.equal(fmt.noPlanText({ today: '2026-11-23', daily_due: false }, et('2026-11-23', '07:10')), 'No plan yet: the checklist opens at 07:30 ET');
    assert.equal(fmt.noPlanText({ today: '2026-11-23', daily_due: false }, et('2026-11-23', '20:30')), 'No plan made today');
  });

  test("a weekly's section F is the week's; every other title is the server's", () => {
    assert.equal(fmt.sectionTitle('weekly', 'F', 'Risk for the day'), 'Risk for the week');
    assert.equal(fmt.sectionTitle('daily', 'F', 'Risk for the day'), 'Risk for the day');
    assert.equal(fmt.sectionTitle('weekly', 'A', 'Big Picture'), 'Big Picture');
  });

  test("the AI's missing key is a set-up gap in words; other reasons as the server gave them", () => {
    assert.equal(fmt.aiOutcomeText('No ANTHROPIC_API_KEY: nothing was sent.'), "AI bias isn't set up on this computer (no API key): nothing was sent.");
    assert.equal(fmt.aiOutcomeText('daily AI cap reached'), 'Nothing stored: daily AI cap reached');
    assert.equal(fmt.aiOutcomeText(null), 'Nothing stored (no reason given).');
  });

  test('targets and stops in their fields read as prices do elsewhere (126.40), with no thousands comma to split the list', () => {
    assert.equal(fmt.targetsText([126.4, 1234.5]), '126.40, 1234.50');
    assert.deepEqual(fmt.parseTargets(fmt.targetsText([126.4, 1234.5])), [126.4, 1234.5], 'the text parses back');
    assert.equal(fmt.priceField(42.04), '42.04');
    assert.equal(fmt.priceField(99.1), '99.10');
    assert.equal(fmt.priceField(null), '');
  });
});

describe('reading tones', () => {
  test('a line whose signed numbers disagree colours each by its sign, the rest plain', () => {
    const v = '1D +0.3 · 5D −0.8 · 21D −2.2 pts vs SPY · 5D leader BILL +12.8% · laggard RCAT −52.6%';
    const spans = fmt.toneSpans(v, 'down');
    assert.equal(spans.map((x) => x.text).join(''), v, 'nothing lost or added');
    assert.deepEqual(spans.filter((x) => x.tone).map((x) => [x.text, x.tone]), [
      ['+0.3', 'up'], ['−0.8', 'down'], ['−2.2', 'down'], ['+12.8%', 'up'], ['−52.6%', 'down'],
    ]);
    assert.ok(spans.some((x) => x.tone === null && x.text.includes('5D leader BILL')), 'words stay plain');
  });

  test("a line whose numbers agree, or with one signed number, keeps the server's tone whole", () => {
    const allDown = '1D −9.0 · 5D −13.6 · 21D −19.9 pts vs SPY';
    assert.deepEqual(fmt.toneSpans(allDown, 'down'), [{ text: allDown, tone: 'down' }]);
    // Wider HY spreads are the bad side: '+15 bp' is down on purpose and must stay so.
    const oas = '4.12% (11-20) · +15 bp in 5 obs';
    assert.deepEqual(fmt.toneSpans(oas, 'down'), [{ text: oas, tone: 'down' }]);
    const ad = 'adv 532 · dec 2,227 · A−D −1,695';
    assert.deepEqual(fmt.toneSpans(ad, 'down'), [{ text: ad, tone: 'down' }], 'A−D is not a number');
    assert.deepEqual(fmt.toneSpans('+1.0 · −2.0', undefined), [{ text: '+1.0 · −2.0', tone: null }], 'no tone: nothing to split');
    assert.deepEqual(fmt.toneSpans('+1.0 · −2.0', 'warn'), [{ text: '+1.0 · −2.0', tone: 'warn' }]);
    // A date is not a signed number.
    assert.deepEqual(fmt.toneSpans('since 11-20 settle · +0.4%', 'up'), [{ text: 'since 11-20 settle · +0.4%', tone: 'up' }]);
  });
});

describe('section F against the settings in force', () => {
  const reading = (data: Record<string, unknown>) => ({ asOf: '2026-11-23T14:05:00Z', basis: 'Settings', lines: [], data, notes: [], stale: false });
  const stored = { dailyLossCap: 15000, riskUnitUsd: null, maxTradesPerDay: null, givebackPct: 30, givebackMinPeak: 2000, daytradeLossCap: 10000 };

  test('a setting changed since the read is flagged; the same values are not', () => {
    assert.equal(fmt.limitsChanged(reading(stored), { ...stored }), false);
    assert.equal(fmt.limitsChanged(reading(stored), { ...stored, maxTradesPerDay: 4 }), true, 'max trades set after the read');
    assert.equal(fmt.limitsChanged(reading(stored), { ...stored, riskUnitUsd: 2000 }), true);
    assert.equal(fmt.limitsChanged(reading(stored), { ...stored, daytradeLossCap: 5000 }), true, 'the daytrade cap, from the settings themselves');
  });

  test('a key one side lacks never reads as a change; no reading, an error or no live limits: nothing to say', () => {
    const { daytradeLossCap: _cap, ...fromMeta } = stored;
    assert.equal(fmt.limitsChanged(reading(stored), fromMeta), false, "the meta's limits carry no daytrade cap");
    assert.equal(fmt.limitsChanged(reading({ dailyLossCap: 15000 }), { ...stored, maxTradesPerDay: 4 }), false, 'an older reading without the key');
    assert.equal(fmt.limitsChanged(null, stored), false);
    assert.equal(fmt.limitsChanged({ asOf: '2026-11-23T14:05:00Z', error: 'failed' }, stored), false);
    assert.equal(fmt.limitsChanged(reading(stored), null), false);
  });
});

describe('Stocks in Play suggestions', () => {
  const s = (o: Partial<SipRow>) => sipRow('x', { status: 'suggested', ...o });

  test('a reason that starts with the catalyst shows only what it adds, without the source repeated', () => {
    const r = s({
      source: 'daily_five', catalyst: 'Daily Five #1: 10 EMA tag · Weekly · Long',
      sources: [{ source: 'daily_five', reason: 'Daily Five #1: 10 EMA tag · Weekly · Long; 10 EMA Tag (Weekly), score 95.4 · Shadow Book avg R −0.53 over 77 trades' }],
    });
    // The idea's '10 EMA Tag (Weekly), ' label is dropped too: the catalyst already names the setup and its timeframe.
    assert.deepEqual(fmt.suggestionReasons(r), [{ source: null, text: 'score 95.4 · Shadow Book avg R −0.53 over 77 trades' }]);
    const other = s({ ...r, sources: [{ source: 'daily_five', reason: 'Daily Five #1: 10 EMA tag · Weekly · Long; Pullback (Daily), score 80' }] });
    assert.deepEqual(fmt.suggestionReasons(other), [{ source: null, text: 'Pullback (Daily), score 80' }], 'a label the catalyst does not name stays');
  });

  test("last night's candidate: its reason is the catalyst behind 'Last night: ', so it isn't printed twice", () => {
    const vnt = s({
      source: 'candidate', catalyst: 'Daily Five #2: 10 EMA tag · Daily · Long',
      sources: [{ source: 'candidate', reason: 'Last night: Daily Five #2: 10 EMA tag · Daily · Long' }],
    });
    assert.deepEqual(fmt.suggestionReasons(vnt), []);
    const hnge = s({
      source: 'candidate', catalyst: 'Daily Five #1: 10 EMA tag · Weekly · Long',
      sources: [{ source: 'candidate', reason: 'Last night: Daily Five #1: 10 EMA tag · Weekly · Long; 10 EMA Tag (Weekly), score 95.4' }],
    });
    assert.deepEqual(fmt.suggestionReasons(hnge), [{ source: null, text: 'score 95.4' }]);
  });

  test("a reason equal to the catalyst adds nothing; one behind the catalyst's source name shows its rest", () => {
    const earn = s({ source: 'earnings', catalyst: 'Earnings: 11-23, time not supplied', sources: [{ source: 'earnings', reason: 'Earnings: 11-23, time not supplied' }] });
    assert.deepEqual(fmt.suggestionReasons(earn), []);
    const idea = s({ source: 'idea', catalyst: 'Idea Engine: 10 EMA Tag (Monthly)', sources: [{ source: 'idea', reason: '10 EMA Tag (Monthly), score 92.4 · Shadow Book avg R −0.55 over 113 trades' }] });
    assert.deepEqual(fmt.suggestionReasons(idea), [{ source: null, text: 'score 92.4 · Shadow Book avg R −0.55 over 113 trades' }]);
    const gap = s({ source: 'gap', catalyst: 'Gap +19.0% pre-market', sources: [{ source: 'gap', reason: 'Gap +19.0% pre-market' }] });
    assert.deepEqual(fmt.suggestionReasons(gap), []);
  });

  test('another source keeps its name; with no catalyst the reason shows as it is, named', () => {
    const two = s({
      source: 'gap', catalyst: 'Gap +4.0% pre-market',
      sources: [{ source: 'gap', reason: 'Gap +4.0% pre-market' }, { source: 'flow', reason: 'Flow: 2 lines, net +$1.2M' }],
    });
    assert.deepEqual(fmt.suggestionReasons(two), [{ source: 'flow', text: 'Flow: 2 lines, net +$1.2M' }]);
    const bare = s({ source: 'watchlist', catalyst: null, sources: [{ source: 'watchlist', reason: 'on the watchlist' }] });
    assert.deepEqual(fmt.suggestionReasons(bare), [{ source: 'watchlist', text: 'on the watchlist' }]);
  });
});

describe('checklist settings refusals', () => {
  const labels = { givebackPct: 'Giveback rule', dailyLossCap: 'Max daily loss (the daily stop)' };

  test("the server's key reads as the row's label, and names the row to outline", () => {
    assert.deepEqual(fmt.settingsErrorText('givebackPct must be a number from 1 to 100', labels), { text: 'Giveback rule must be a number from 1 to 100', key: 'givebackPct' });
    assert.deepEqual(fmt.settingsErrorText('Unknown setting: foo', labels), { text: 'Unknown setting: foo', key: null });
    assert.deepEqual(fmt.settingsErrorText('Giveback rule must be a number', labels), { text: 'Giveback rule must be a number', key: null }, 'already a label');
  });

  test('typing in the outlined field takes the refusal away; typing in another row leaves it', () => {
    const refused = { text: 'Giveback rule must be a number from 1 to 100', key: 'givebackPct' };
    assert.equal(fmt.settingsErrorAfterEdit(refused, 'givebackPct'), null, 'typed back to its saved value: no outline, no message');
    assert.equal(fmt.settingsErrorAfterEdit(refused, 'dailyLossCap'), refused, 'another row: the refused one stays outlined');
    assert.equal(fmt.settingsErrorAfterEdit({ text: 'Failed to fetch', key: null }, 'dailyLossCap'), null, 'a refusal naming no field was about the save');
    assert.equal(fmt.settingsErrorAfterEdit(null, 'givebackPct'), null);
  });

  test('dollar settings show thousands-separated, and read back the same', () => {
    assert.equal(fmt.settingFieldText(15000, true), '15,000');
    assert.equal(fmt.settingFieldText(2000.5, true), '2,000.5');
    assert.equal(fmt.settingFieldText(30, false), '30');
    assert.equal(fmt.settingFieldText(null, true), '');
    assert.equal(fmt.settingFieldText(true, false), 'true');
    assert.equal(fmt.parsePrice(fmt.settingFieldText(15000, true)), 15000);
  });
});

describe('trade detail text', () => {
  test('fees never read -$0.00', () => {
    assert.equal(tradeText.usd2(-0.001), '$0.00');
    assert.equal(tradeText.usd2(-0), '$0.00');
    assert.equal(tradeText.usd2(-1.5), '-$1.50');
    assert.equal(tradeText.usd2(2.1), '$2.10');
  });

  test("a round trip's key reads as account tag · contract · day", () => {
    assert.equal(tradeText.tripKeyText('10000002|DD|2026-11-20', '10000002', 'TS-M'), 'TS-M · DD · 11-20');
    assert.equal(tradeText.tripKeyText('99|/GCZ26|2026-11-17', '10000002', 'TS-M'), '99 · /GCZ26 · 11-17', 'another account keeps its number');
    assert.equal(tradeText.tripKeyText('odd-key', '1', 'TS-R'), 'odd-key');
  });
});
