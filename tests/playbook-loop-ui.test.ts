/**
 * The Playbook Phase 4 frontend's pure helpers (frontend/src/components/
 * playbook/loopText.ts, and lib/handoff.ts's deep-link URLs): the Runs view's
 * one line per step and its run headline in ET, the schedule header, the
 * decay badge (always "context, not a test"), which series a setup's
 * sparkline draws, section H's automatic part line by line ("not measured"
 * and "no limit set" muted), the run status colours, the assist's insert
 * (appends, never replaces) and the round-trip tables' Playbook cell.
 * No React, no DOM, no network, no src module.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type {
  BarsStepSummary, CandidateList, InboxStepSummary, MtmNote, NightlyStatus, PostCloseAuto, RunStep, SyncStepSummary,
} from '../frontend/src/components/playbook/runTypes';
import type { DecayState, SetupStatsSummary } from '../frontend/src/components/playbook/statsTypes';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-loop-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let L: typeof import('../frontend/src/components/playbook/loopText');
let H: typeof import('../frontend/src/lib/handoff');

before(async () => {
  L = await import('../frontend/src/components/playbook/loopText');
  H = await import('../frontend/src/lib/handoff');
});

const step = (o: Partial<RunStep>): RunStep => ({
  step: 'sync', status: 'ok', started_at: '2026-11-23T22:20:00.000Z', finished_at: '2026-11-23T22:20:03.000Z', ms: 3000,
  summary: null, error: null, ...o,
});

const mark = (o: Partial<MtmNote> = {}): MtmNote => ({
  trade_key: 'E|1|COST|long|f1', display: 'COST 261218P1000', account_tag: 'TS-M', ticker: 'COST', direction: 'long', timeframe: 'swing',
  opened_session: '2026-11-23', sessions_held: 1, open_qty: 1, avg_entry: 12.5, mark_price: 10, unrealized: -250, r: null,
  marked_at: '2026-11-23T22:20:00.000Z', change: null, note: null, ...o,
});

describe('Runs view: one line per step', () => {
  test('sync: the fills, this session by broker, the warnings apart (amber), "(sync reused)"', () => {
    const sync: SyncStepSummary = {
      closed_trades: 1541, fills_before: 7998, fills_after: 8012, session_fills: { tradestation: 12, schwab: 2 },
      last_fill_at: { tradestation: '2026-11-23T20:58:00.000Z', schwab: null }, ts_authed: true, schwab_authed: false, reused: false,
      warnings: ['Schwab not connected: fills since its newest stored one (Fri 11-20 3:58 PM ET) may be missing'],
    };
    const line = L.stepLine(step({ summary: sync }), '2026-11-23');
    assert.equal(line.text, '8,012 fills (+14 in the 11-23 session: TS 12, Schwab 2)');
    assert.deepEqual(line.warnings, [{ short: 'Schwab not connected', full: sync.warnings[0] }]);
    assert.equal(L.stepLine(step({ summary: { ...sync, reused: true, warnings: [] } }), '2026-11-24').text,
      '8,012 fills (+14 in the 11-24 session: TS 12, Schwab 2) (sync reused)');
  });

  test('bars: targets, fetched, cached, the equity minutes left for the 8:10 PM capture; or why it skipped', () => {
    const bars: BarsStepSummary = {
      session: '2026-11-23', started_at: '2026-11-23T22:20:03.000Z', finished_at: '2026-11-23T22:20:09.000Z',
      targets: 6, fetched: 2, cached: 1, failed: [], skipped: null, deferred: 3, waited_ms: 0,
    };
    assert.equal(L.stepLine(step({ step: 'bars', summary: bars }), '2026-11-23').text, '6 targets: 2 fetched, 1 cached, 3 left for 8:10 PM');
    assert.equal(
      L.stepLine(step({ step: 'bars', summary: { ...bars, failed: [{ symbol: '/NQZ26', error: '429' }], deferred: 0, waited_ms: 65_000 } }), '2026-11-23').text,
      '6 targets: 2 fetched, 1 cached, 1 failed · waited 1 min 5 s for a chart capture',
    );
    assert.equal(L.stepLine(step({ step: 'bars', status: 'skipped', summary: { ...bars, skipped: 'TradeStation not authorized' } }), '2026-11-23').text,
      'skipped: TradeStation not authorized');
  });

  test('inbox: trades, need review, net in whole dollars, the open ones and their unrealized', () => {
    const inbox: InboxStepSummary = {
      session: '2026-11-23', trades: 8, opened: 6, closed: 7, need_review: 7, inbox_total: 7, net: 4601.25, exercised_left_out: 0,
      r_sum: 0.73, r_count: 1, open: 2, open_unrealized: -664, open_marks: [mark()], unpaired: 0, orphan_reviews: 0, note: null,
    };
    assert.equal(L.stepLine(step({ step: 'inbox', summary: inbox }), '2026-11-23').text, '8 trades, 7 need review, net +$4,601 · 2 open (-$664)');
    assert.equal(
      L.stepLine(step({ step: 'inbox', summary: { ...inbox, trades: 1, need_review: 1, net: -40, exercised_left_out: 1, open: 1, open_unrealized: null } }), '2026-11-23').text,
      '1 trade, 1 needs review, net -$40 (1 exercised left out) · 1 open (not marked)',
    );
    assert.equal(L.stepLine(step({ step: 'inbox', summary: { ...inbox, trades: 0, need_review: 0, net: 0, open: 0 } }), '2026-11-23').text,
      '0 trades, 0 need review, net $0');
  });

  test('stats, post-close, summary and candidates', () => {
    assert.equal(L.stepLine(step({ step: 'stats', status: 'skipped', summary: { setups: 0, with_observations: 0, decay: [], note: 'no setups yet' } }), 'x').text, 'no setups yet');
    const flag = { setup_id: 1, name: 'Pullback', reason: 'rolling-20 -0.31R is below 0', small_sample: true, basis: 'usd' as const, new: true };
    assert.equal(L.stepLine(step({ step: 'stats', summary: { setups: 3, with_observations: 2, decay: [flag], note: null } }), 'x').text, '3 setups, 1 decay flag');
    assert.equal(L.stepLine(step({ step: 'stats', summary: { setups: 1, with_observations: 1, decay: [], note: null } }), 'x').text, '1 setup, no decay flags');
    assert.equal(L.decayFlagText(flag), '"Pullback" rolling-20 -0.31R is below 0 (small sample) ($ basis) (new)', 'as the alert writes it');

    const auto = postCloseAuto();
    assert.equal(L.stepLine(step({ step: 'post-close', summary: { written: true, checklist_session_id: 1, auto } }), '2026-11-23').text,
      'written to the 11-23 checklist · rules followed');
    assert.equal(L.stepLine(step({ step: 'post-close', status: 'skipped', summary: { written: false, checklist_session_id: null, auto: { ...auto, rules_followed: null } } }), '2026-11-23').text,
      'no daily checklist for 11-23: nothing written');

    const sent = { sent: true, dedupe_key: 'playbook-nightly:2026-11-23', alert_id: 9, title: 't', body: 'b', relay: true, relay_note: null, reason: null };
    assert.equal(L.stepLine(step({ step: 'summary', summary: sent }), 'x').text, 'sent (phone)');
    assert.equal(L.summaryLine({ ...sent, relay: false, relay_note: 'caught up: not the latest session' }), 'sent in-app (caught up: not the latest session)');
    assert.equal(L.summaryLine({ ...sent, relay: false, relay_note: 'playbook-nightly is not in ALERT_WEBHOOK_KINDS' }), 'sent in-app (playbook-nightly is not in ALERT_WEBHOOK_KINDS)',
      'never "phone" unless it reached the relay');
    assert.equal(L.summaryLine({ sent: false, relay: null, relay_note: null, reason: 'already sent' }), 'already sent');
    assert.equal(L.summaryLine({ sent: false, relay: null, relay_note: null, reason: 'manual run' }), 'manual run: no alert');

    const list: CandidateList = {
      for_date: '2026-11-24', data_session: '2026-11-23', computed_at: '2026-11-24T01:15:00.000Z',
      candidates: Array.from({ length: 14 }, (_, i) => ({
        ticker: `T${i}`, origin: 'idea' as const, origins: ['idea' as const], reason: 'r', direction: null, catalyst: null, catalyst_kind: null,
        entry_plan: null, stop: null, targets: [], setup_id: null,
      })),
      counts: { setup_screen: 0, daily_five: 5, idea: 8, earnings: 1, flow: 0 }, notes: [],
    };
    assert.equal(L.stepLine(step({ step: 'candidates', summary: list }), '2026-11-23').text, '14 for Tue 11-24: Daily Five 5, ideas 8, earnings 1');
    assert.equal(L.candidatesLine({ ...list, candidates: [] }), 'none for Tue 11-24');
  });

  test('a running step, and a failed one with no summary', () => {
    assert.equal(L.stepLine(step({ status: 'running', summary: null, finished_at: null, ms: null }), 'x').text, 'running…');
    assert.equal(L.stepLine(step({ status: 'failed', summary: null, error: 'boom' }), 'x').text, 'failed');
  });

  test('a summary with no line of its own reads as key / values (ET times, yes / no, lists)', () => {
    assert.deepEqual(L.kvRows({ ts_authed: true, last_fill_at: '2026-11-23T20:58:00.000Z', warnings: [], fills_after: 8012, note: null }), [
      { key: 'ts authed', value: 'yes' },
      { key: 'last fill at', value: 'Mon 11-23 3:58 PM ET' },
      { key: 'warnings', value: 'none' },
      { key: 'fills after', value: '8,012' },
      { key: 'note', value: '—' },
    ]);
    assert.deepEqual(L.kvRows(null), []);
  });
});

describe('Runs view: headline, durations, header, colours', () => {
  test('what ran, when (ET), by what', () => {
    const run = { run_date: '2026-11-23', job: 'post-close' as const, trigger: 'cron' as const, started_at: '2026-11-23T22:20:00.000Z', finished_at: '2026-11-23T22:21:05.000Z' };
    assert.equal(L.runHeadline(run), 'Mon 11-23 · post-close · cron · 5:20–5:21 PM ET');
    assert.equal(L.runHeadline({ ...run, job: 'evening', trigger: 'catch-up', started_at: '2026-11-24T13:00:00.000Z', finished_at: '2026-11-24T13:01:00.000Z' }),
      'Mon 11-23 · evening · catch-up · Tue 11-24 8:00–8:01 AM ET', 'a run made on another day names that day');
    assert.equal(L.runSpanText('2026-11-23T16:58:00.000Z', '2026-11-23T17:01:00.000Z', '2026-11-23'), '11:58 AM–12:01 PM ET');
    assert.equal(L.runSpanText('2026-11-23T22:20:00.000Z', null, '2026-11-23'), 'from 5:20 PM ET');
    assert.equal(L.runSpanText('2026-11-24T04:58:00.000Z', '2026-11-24T05:02:00.000Z', '2026-11-23'), '11:58 PM – Tue 11-24 12:02 AM ET',
      'across midnight the end names its day');
  });

  test("Run post-close now: the latest due session, else today before its 5:20 PM run, else the server's pick (holidays)", () => {
    // Mon 11-23 at noon: today's run is still ahead (next_post_close is today's).
    assert.equal(L.manualPostCloseSession({ due: [], next_post_close: '2026-11-23T22:20:00.000Z' }, '2026-11-23'), '2026-11-23');
    assert.equal(L.manualPostCloseSession({ due: ['2026-11-20', '2026-11-23'], next_post_close: '2026-11-24T22:20:00.000Z' }, '2026-11-23'), '2026-11-23',
      'the latest due');
    // Thanksgiving Thu 11-26 after Wednesday's run: a weekday, but not a trading day. The next run is Fri 11-27's,
    // so nothing is sent and the server picks Wed 11-25 (sending 11-26 was refused with a 400).
    assert.equal(L.manualPostCloseSession({ due: [], next_post_close: '2026-11-27T22:20:00.000Z' }, '2026-11-26'), undefined);
    // Mon 11-23 after its run is done: the server's pick is today.
    assert.equal(L.manualPostCloseSession({ due: [], next_post_close: '2026-11-24T22:20:00.000Z' }, '2026-11-23'), undefined);
    assert.equal(L.manualPostCloseSession({ due: [], next_post_close: '2026-11-30T22:20:00.000Z' }, '2026-11-28'), undefined, 'a Saturday');
  });

  test('the schedule in words, not cron', () => {
    assert.equal(L.scheduleText('20 17 * * 1-5 post-close (trading days)'), '5:20 PM ET, trading days: post-close');
    assert.equal(L.scheduleText('5 9 * * 1-5 morning'), '9:05 AM ET, trading days: morning');
    assert.equal(L.scheduleText('after each JACK pipeline run: evening (candidates for the next session)'),
      'after each JACK pipeline run: evening (candidates for the next session)', 'not a cron line: as sent');
  });

  test("the inbox step's details: what its one line doesn't say, money and R formatted", () => {
    const inbox: InboxStepSummary = {
      session: '2026-11-23', trades: 8, opened: 6, closed: 7, need_review: 7, inbox_total: 7, net: 4601.25, exercised_left_out: 0,
      r_sum: 0.73, r_count: 1, open: 2, open_unrealized: -664, open_marks: [], unpaired: 0, orphan_reviews: 0, note: null,
    };
    assert.deepEqual(L.inboxDetailRows(inbox), [
      { key: 'opened / closed', value: '6 / 7 in the session' },
      { key: 'R, closed trades', value: '+0.73R summed over the 1 of 7 with a stop or risk' },
      { key: 'inbox, every session', value: '7 trades to review' },
    ]);
    const rows = L.inboxDetailRows({ ...inbox, r_sum: null, r_count: 0, inbox_total: 1, unpaired: 2, orphan_reviews: 1 });
    assert.deepEqual(rows.map((r) => r.value), ['6 / 7 in the session', 'none of the 7 has a stop or risk', '1 trade to review', '2', '1']);
    assert.ok(!rows.some((r) => /_/.test(r.key)), 'no snake_case keys');
  });

  test('durations', () => {
    assert.equal(L.durationText(350), '350 ms');
    assert.equal(L.durationText(18_240), '18.2 s');
    assert.equal(L.durationText(125_000), '2 min 5 s');
    assert.equal(L.durationText(120_000), '2 min');
    assert.equal(L.durationText(null), '');
  });

  test('durations never read "60 s": a leftover that rounds up carries into the minutes', () => {
    assert.equal(L.durationText(119_600), '2 min');
    assert.equal(L.durationText(179_500), '3 min');
    assert.equal(L.durationText(3_599_700), '60 min');
    assert.equal(L.durationText(119_400), '1 min 59 s');
    // Each unit starts where the one below would round up into it.
    assert.equal(L.durationText(59_949), '59.9 s');
    assert.equal(L.durationText(59_950), '1 min');
    assert.equal(L.durationText(59_960), '1 min');
    assert.equal(L.durationText(999.4), '999 ms');
    assert.equal(L.durationText(999.6), '1.0 s');
    for (let ms = 0; ms <= 4 * 60_000; ms += 50) {
      assert.doesNotMatch(L.durationText(ms), /\b60 s|1000 ms|60\.0 s|^0 min/, `${ms} ms`);
    }
  });

  test('the header: next run in ET, the evening input, what the catch-up would run, the floor', () => {
    const s: NightlyStatus = {
      started: true, schedule: ['20 17 * * 1-5 post-close (trading days)'], running: null,
      next_post_close: '2026-11-24T22:20:00.000Z', ready_session: '2026-11-23', due: ['2026-11-23'], floor: '2026-11-23',
    };
    assert.equal(L.nextPostCloseText(s.next_post_close), 'next post-close 5:20 PM ET Tue 11-24');
    assert.deepEqual(L.nightlyHeader(s).map((l) => [l.text, l.tone]), [
      ['next post-close 5:20 PM ET Tue 11-24', 'muted'],
      ['evening run reads Mon 11-23 (scanned and piped)', 'muted'],
      ['catch-up pending: 11-23', 'warn'],
      ['automatic runs from 2026-11-23; a manual run may name any trading day since 2026-01-01', 'muted'],
    ]);
    const busy = L.nightlyHeader({ ...s, started: false, running: { run_uid: 'u', job: 'post-close', run_date: '2026-11-23', step: 'inbox' }, due: [], ready_session: null });
    assert.equal(busy[0].text, 'the nightly job is not started on this backend: nothing runs on its own');
    assert.equal(busy[1].text, 'running: post-close Mon 11-23 · Inbox step');
    assert.equal(busy[1].tone, 'live');
    assert.ok(busy.some((l) => l.text === 'no session due'));
  });

  test('run and step status colours: ok green, partial amber, failed red, running blue, skipped grey', () => {
    assert.deepEqual(L.RUN_STATUS_TONE, { running: 'live', ok: 'ok', partial: 'warn', failed: 'bad' });
    assert.deepEqual(L.STEP_STATUS_TONE, { running: 'live', ok: 'ok', skipped: 'muted', failed: 'bad' });
    assert.match(L.TONE_CLASS.bad, /red/);
    assert.match(L.TONE_CLASS.warn, /amber/);
    assert.match(L.TONE_CLASS.ok, /emerald/);
  });

  test('a sync with broker warnings reads amber, never a plain green OK (the wire status unchanged)', () => {
    const sync: SyncStepSummary = {
      closed_trades: 1, fills_before: 1, fills_after: 1, session_fills: { tradestation: 0, schwab: 0 },
      last_fill_at: { tradestation: null, schwab: null }, ts_authed: true, schwab_authed: false, reused: false,
      warnings: ['Schwab not connected: fills may be missing'],
    };
    assert.equal(L.stepTone(step({ summary: sync })), 'warn');
    assert.equal(L.stepTone(step({ summary: { ...sync, warnings: [] } })), 'ok');
    assert.equal(L.stepTone(step({ step: 'bars', status: 'skipped', summary: null })), 'muted');
    const run = { status: 'ok' as const, steps: [step({ summary: sync })] };
    assert.deepEqual(L.runTone(run), { tone: 'warn', text: 'ok, with warnings', title: sync.warnings[0] });
    assert.deepEqual(L.runTone({ status: 'ok', steps: [step({ summary: { ...sync, warnings: [] } })] }), { tone: 'ok', text: 'ok', title: undefined });
    assert.equal(L.runTone({ status: 'failed', steps: [step({ summary: sync })] }).tone, 'bad', 'a worse status keeps its colour');
  });

  test('one time when a run starts and ends in the same minute; no "next post-close" while the job is not started', () => {
    assert.equal(L.runSpanText('2026-11-23T20:21:05.000Z', '2026-11-23T20:21:50.000Z', '2026-11-23'), '3:21 PM ET');
    const s: NightlyStatus = {
      started: false, schedule: [], running: null, next_post_close: '2026-11-24T22:20:00.000Z', ready_session: null, due: [], floor: '2026-11-23',
    };
    assert.ok(!L.nightlyHeader(s).some((l) => l.text.startsWith('next post-close')));
    assert.ok(L.nightlyHeader({ ...s, started: true }).some((l) => l.text.startsWith('next post-close')));
  });
});

describe('setup stats: never a ranking', () => {
  const decay = (o: Partial<DecayState>): DecayState => ({
    status: 'ok', basis: 'r', count: 40, lifetime: 0.6, rolling20: 0.5, small_sample: false, reason: null, label: 'context, not a test', ...o,
  });

  test('the decay badge: decay red with its reason, small sample beside either status, needs 20 below 20; nothing for a plain ok', () => {
    const flagged = L.decayBadges(decay({ status: 'decay', count: 25, small_sample: true, reason: 'rolling-20 -0.10R is below 0' }));
    assert.deepEqual(flagged.map((b) => [b.kind, b.text]), [['decay', 'decay'], ['small', 'small sample']]);
    assert.match(flagged[0].title, /^rolling-20 -0\.10R is below 0/);
    assert.deepEqual(L.decayBadges(decay({ small_sample: true, count: 22 })).map((b) => b.text), ['small sample']);
    assert.deepEqual(L.decayBadges(decay({})), []);
    assert.deepEqual(L.decayBadges(decay({ status: 'insufficient', basis: null, count: 0, small_sample: true })).map((b) => b.text), ['needs 20', 'small sample']);
    // Under 20 is a small sample whatever the flag says: shown beside 'needs 20' on the setup page and the Setups list.
    assert.deepEqual(L.decayBadges(decay({ status: 'insufficient', basis: null, count: 0, small_sample: false })).map((b) => b.kind), ['needs', 'small']);
    assert.match(L.decayBadges(decay({ status: 'decay', basis: 'usd', reason: 'rolling-20 +$20 is under half of lifetime +$60' }))[0].title, /\(\$ basis/);
    for (const b of [...flagged, ...L.decayBadges(decay({ status: 'insufficient', basis: null }))]) {
      assert.ok(b.title.endsWith('· context, not a test'), b.title);
    }
  });

  test("the sparkline draws cumulative R once two trades have one, else cumulative $; its colour is where it ends", () => {
    const summary = (r_count: number): Pick<SetupStatsSummary, 'stats' | 'spark'> => ({
      stats: { r_count } as SetupStatsSummary['stats'],
      spark: [
        { t: '2026-11-20', cum_usd: 100, cum_r: null },
        { t: '2026-11-21', cum_usd: 40, cum_r: 1 },
        { t: '2026-11-23', cum_usd: -30, cum_r: -0.5 },
      ],
    });
    assert.deepEqual(L.sparkSeries(summary(2)), { unit: 'R', values: [1, -0.5] });
    assert.deepEqual(L.sparkSeries(summary(1)), { unit: '$', values: [100, 40, -30] });
    // The title counts the trades, not the points drawn (the R line starts at the first trade with an R).
    const full = { ...summary(2), stats: { r_count: 2, n: 3 } as SetupStatsSummary['stats'] };
    assert.equal(L.sparkTitle(full, 'R'), 'Cumulative R over its 3 trades (R on 2 of 3: a trade without an R adds nothing) · context, not a test');
    assert.equal(L.sparkTitle({ ...full, stats: { r_count: 3, n: 22 } as SetupStatsSummary['stats'] }, '$'),
      'Cumulative $ over the latest 3 trades · context, not a test');
    assert.equal(L.rCoverageText({ r_count: 8, n: 22 }), '(8/22)');
    assert.equal(L.rCoverageText({ r_count: 22, n: 22 }), '');
    assert.equal(L.rCoverageText({ r_count: 0, n: 22 }), '');
    assert.equal(L.sparkUnitText(full, 'R'), 'R on 2/3');
    assert.equal(L.sparkUnitText(full, '$'), '$');
    assert.equal(L.sparkUnitText({ stats: { r_count: 3, n: 3 } as SetupStatsSummary['stats'] }, 'R'), 'R');
    // The setup page's y-axes: nice ends, 0 always a tick.
    assert.deepEqual(L.niceAxis([0.98, 2.3, -0.4]), { domain: [-1, 3], ticks: [-1, 0, 1, 2, 3] });
    assert.deepEqual(L.niceAxis([-973, -975]), { domain: [-1000, 0], ticks: [-1000, -500, 0] });
    assert.deepEqual(L.niceAxis([null, 0.31, 0.12]), { domain: [0, 0.4], ticks: [0, 0.1, 0.2, 0.3, 0.4] });
    assert.deepEqual(L.niceAxis([]), { domain: [-1, 1], ticks: [-1, 0, 1] });
    for (const xs of [[1234.5, -88], [-0.07, 0.02], [15000]]) {
      const a = L.niceAxis(xs);
      assert.ok(a.ticks.includes(0) && a.domain[0] <= Math.min(0, ...xs) && a.domain[1] >= Math.max(0, ...xs), JSON.stringify(xs));
    }
    assert.equal(L.sparkTone([1, -0.5]), 'bad');
    assert.equal(L.sparkTone([1, 2]), 'ok');
    assert.equal(L.sparkTone([]), 'muted');
  });

  test('numbers in their basis: R to 2 decimals with a sign, $ whole', () => {
    assert.equal(L.basisValue(0.62, 'r'), '+0.62R');
    assert.equal(L.basisValue(-0.314, 'r'), '-0.31R');
    assert.equal(L.basisValue(-45.4, 'usd'), '-$45');
    assert.equal(L.basisValue(null, 'r'), '—');
    assert.equal(L.signedR(0.0001), '0.00R');
    assert.equal(L.winRateText(0.5), '50%');
    assert.equal(L.winRateText(null), '—');
  });
});

function postCloseAuto(o: Partial<PostCloseAuto> = {}): PostCloseAuto {
  return {
    v: 1, session: '2026-11-23', as_of: '2026-11-23T22:20:30.000Z',
    trades: { opened: 6, closed: 7, open_now: 2, net_closed: 4601.25, exercised_left_out: 0 },
    a_list: {
      names: ['NVDA'], a_list_net: 1200, others_net: 3401.25, a_list_trades: 2, other_trades: 5, share_pct: 26.1,
      open: { a_list_net: 800, others_net: -200, a_list_trades: 1, other_trades: 1, unknown: 1 }, share_with_open_pct: 37.9,
      by_name: [
        { ticker: 'NVDA', a_list: true, net: 1200, trades: 2, open: 800, open_trades: 1 },
        { ticker: 'MP', a_list: false, net: 0, trades: 0, open: null, open_trades: 1 },
      ],
      note: null,
    },
    max_loss: { cap: 15000, hit_at: null, day_pnl: 2300, day_pnl_at: '2026-11-23T20:59:00.000Z', measured: true, entries_after: [], followed: true },
    giveback: {
      pct: 30, min_peak: 2000, peak: 6780, peak_at: '2026-11-23T15:30:00.000Z', last: 4600, given_back_pct: 32, armed: true,
      hit_at: '2026-11-23T16:07:50.000Z', measured: true, entries_after: [], followed: true,
    },
    max_trades: { max: null, count: 6, alert_at: null, trades: [], followed: null },
    rules_followed: true,
    notes: [],
    ...o,
  };
}

describe('section H: the post-close auto fields', () => {
  test('the day as the run read it: trades, the A-list split (realized exact, open approximate), the names', () => {
    const v = L.postCloseView(postCloseAuto());
    assert.equal(v.asOf, 'As of 5:20 PM ET');
    assert.equal(v.trades, 'Trades: 6 opened, 7 closed, net +$4,601 · 2 open now');
    assert.equal(v.aList.closed, 'A-list, closed: +$1,200 (2) · others +$3,401 (5) · 26% from the A-list');
    assert.equal(v.aList.open, "Open, today's part: A-list +$800 (1) · others -$200 (1) · 1 not known · 38% from the A-list with open");
    assert.deepEqual(v.chips, [
      { ticker: 'NVDA', aList: true, text: 'NVDA +$1,200 · open +$800' },
      { ticker: 'MP', aList: false, text: 'MP open, not known' },
    ]);
    assert.ok(L.OPEN_PART_TITLE.startsWith('Approximate'));
  });

  test('an evening refresh made the next morning still says which day it describes', () => {
    assert.equal(L.postCloseView(postCloseAuto({ as_of: '2026-11-24T13:00:00.000Z' })).asOf, 'As of Tue 11-24 8:00 AM ET');
  });

  test('no checklist, or no A-list: the note instead of the split; no open part without marks', () => {
    const v = L.postCloseView(postCloseAuto({ a_list: { ...postCloseAuto().a_list, names: [], note: 'no A-list names on the checklist' } }));
    assert.equal(v.aList.note, 'no A-list names on the checklist');
    assert.equal(v.aList.closed, null);
    const noMarks = L.postCloseView(postCloseAuto({ a_list: { ...postCloseAuto().a_list, open: null, share_with_open_pct: null } }));
    assert.equal(noMarks.aList.open, null);
  });

  test('the A-list share is rounded once, from the dollars (14.496% stored as 14.5 is 14%, not 15%)', () => {
    const base = postCloseAuto().a_list;
    const v = L.postCloseView(postCloseAuto({
      a_list: {
        ...base, a_list_net: 667.01, others_net: 3934.24, a_list_trades: 1, other_trades: 6, share_pct: 14.5,
        open: { a_list_net: 0, others_net: 120, a_list_trades: 0, other_trades: 1, unknown: 0 }, share_with_open_pct: 14.1,
      },
    }));
    assert.equal(v.aList.closed, 'A-list, closed: +$667 (1) · others +$3,934 (6) · 14% from the A-list');
    assert.equal(v.aList.open, "Open, today's part: A-list $0 (0) · others +$120 (1) · 14% from the A-list with open");
    assert.equal(v.aList.openApprox, true);
    const none = L.postCloseView(postCloseAuto({ a_list: { ...base, share_pct: null, share_with_open_pct: null } }));
    assert.doesNotMatch(none.aList.closed ?? '', /from the A-list/, 'no share when the server gives none (the A-list lost)');
  });

  test("no open trade's part known: how many, no '$0 (0)' terms and no 'with open' share", () => {
    const v = L.postCloseView(postCloseAuto({
      a_list: {
        ...postCloseAuto().a_list,
        open: { a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, unknown: 3 }, share_with_open_pct: 26.1,
      },
    }));
    assert.equal(v.aList.open, "Open: 3 trades, today's part not known (no mark, or no earlier mark to compare)");
    assert.equal(v.aList.openApprox, false);
    const none = L.postCloseView(postCloseAuto({
      a_list: { ...postCloseAuto().a_list, open: { a_list_net: 0, others_net: 0, a_list_trades: 0, other_trades: 0, unknown: 0 } },
    }));
    assert.equal(none.aList.open, null, 'nothing open: no line');
  });

  test('the rules: ✓ followed, the hit time, "no limit set" muted', () => {
    const [stop, giveback, trades] = L.postCloseView(postCloseAuto()).rules;
    assert.deepEqual(stop, { label: 'Max loss', mark: '✓', text: 'daily stop $15,000 not hit (day +$2,300 at 3:59 PM ET)', muted: false, after: [] }, 'a run before 2026-12-04: the NAV day P&L');
    const realized = L.postCloseView(postCloseAuto({ max_loss: { ...postCloseAuto().max_loss, day_pnl: -4_100, day_basis: 'realized' } })).rules[0];
    assert.equal(realized.text, 'daily stop $15,000 not hit (realized -$4,100 at 3:59 PM ET)');
    assert.deepEqual(giveback, { label: 'Giveback', mark: '✓', text: 'giveback 30% hit 11:07 AM ET, nothing opened after', muted: false, after: [] });
    assert.deepEqual(trades, { label: 'Max trades', mark: null, text: '6 trades · no limit set', muted: true, after: [] });
  });

  test('not measured is never a ✓: muted, with the limit named', () => {
    const v = L.postCloseView(postCloseAuto({
      max_loss: { ...postCloseAuto().max_loss, measured: false, followed: null, day_pnl: null, day_pnl_at: null },
      giveback: { ...postCloseAuto().giveback, measured: false, followed: null, hit_at: null },
      rules_followed: null,
    }));
    assert.deepEqual(v.rules[0], { label: 'Max loss', mark: null, text: 'daily stop $15,000: not measured (no P&L readings)', muted: true, after: [] });
    assert.deepEqual(v.rules[1], { label: 'Giveback', mark: null, text: '30% of realized peak: not measured (no P&L readings)', muted: true, after: [] });
    assert.equal(v.overall, null);
    const off = L.postCloseView(postCloseAuto({ max_loss: { ...postCloseAuto().max_loss, cap: null, followed: null }, giveback: { ...postCloseAuto().giveback, pct: null, followed: null } }));
    assert.deepEqual([off.rules[0].text, off.rules[0].muted, off.rules[1].text, off.rules[1].muted], ['no limit set', true, 'no limit set', true]);
  });

  test('✗: the entries after the stop with their ET times; over the max trades', () => {
    const after = [{ accountTag: 'TS-M', symbol: 'NVDA', side: 'buy' as const, time: '2026-11-23T16:20:00.000Z' }];
    const v = L.postCloseView(postCloseAuto({
      max_loss: { ...postCloseAuto().max_loss, hit_at: '2026-11-23T16:00:00.000Z', entries_after: after, followed: false },
      max_trades: {
        max: 1, count: 2, alert_at: '2026-11-23T16:20:30.000Z', followed: false,
        trades: [{ accountTag: 'TS-M', symbol: 'MP', side: 'buy', time: '2026-11-23T15:00:00.000Z' }, ...after],
      },
      rules_followed: false,
    }));
    assert.deepEqual(v.rules[0], { label: 'Max loss', mark: '✗', text: 'daily stop $15,000 hit 11:00 AM ET, 1 entry after it', muted: false, after: ['NVDA buy 11:20 AM ET (TS-M)'] });
    assert.deepEqual(v.rules[2], { label: 'Max trades', mark: '✗', text: '2 of 1 trades (over) · alert 11:20 AM ET', muted: false, after: ['NVDA buy 11:20 AM ET (TS-M)'] });
    assert.deepEqual(v.overall, { mark: '✗', text: 'A rule was broken' });
  });

  test('a giveback armed and held, or not armed yet', () => {
    const held = L.postCloseView(postCloseAuto({ giveback: { ...postCloseAuto().giveback, hit_at: null, given_back_pct: 12.4 } })).rules[1];
    assert.equal(held.text, 'held: gave back 12% of the 30% allowed (realized peak +$6,780)');
    const unarmed = L.postCloseView(postCloseAuto({ giveback: { ...postCloseAuto().giveback, hit_at: null, armed: false, peak: 1100 } })).rules[1];
    assert.equal(unarmed.text, 'not armed (arms at a $2,000 realized peak; peak +$1,100)');
    assert.equal(L.POST_CLOSE_PENDING, "Filled in after 5:20 PM ET by the Playbook's nightly run.");
  });

  test('a stop hit with no day P&L readings names its source; server dates read "Fri 11-20"', () => {
    const v = L.postCloseView(postCloseAuto({
      session: '2026-11-20',
      max_loss: { ...postCloseAuto().max_loss, hit_at: '2026-11-20T16:27:00.000Z', day_pnl: null, day_pnl_at: null, followed: true },
      a_list: { ...postCloseAuto().a_list, note: 'no daily checklist for 2026-11-20' },
      notes: ['giveback not measured: no day P&L readings for 2026-11-20'],
    }));
    assert.equal(v.rules[0].text, 'daily stop $15,000 hit (from the 11:27 AM ET daily-stop alert; no P&L readings), nothing opened after');
    assert.equal(v.aList.note, 'no daily checklist for Fri 11-20');
    assert.deepEqual(v.notes, ['giveback not measured: no day P&L readings for Fri 11-20']);
    assert.ok(!L.OPEN_UNKNOWN_TITLE.startsWith('Approximate'));
  });
});

describe('the AI assist and the round-trip tables', () => {
  test("the draft goes after what's typed, a blank line between; never in place of it", () => {
    assert.equal(L.appendBlock('', '- bought 100\n'), '- bought 100');
    assert.equal(L.appendBlock('My notes.\n\n', '\n- bought 100'), 'My notes.\n\n- bought 100');
    assert.equal(L.appendBlock('My notes.', '   '), 'My notes.', 'an empty draft changes nothing');
  });

  test("the Playbook cell: the journal's legacy setup first, else the review's; one trade opens it, several the trip", () => {
    const base = { key: '10000002|NBIS|2026-11-23', journal: null };
    assert.deepEqual(L.playbookCellOf({ ...base, playbookSetup: 'Pullback', playbookGrade: 'A', playbookKeys: ['E|1|NBIS|long|f1'] }), {
      setup: 'Pullback', setupFrom: 'playbook', grade: 'A', gradeFrom: 'playbook', mixed: false, mixedOn: null, target: { trade: 'E|1|NBIS|long|f1' },
    });
    assert.deepEqual(L.playbookCellOf({ ...base, playbookKeys: ['a', 'b'], playbookMixed: true }).target, { trip: '10000002|NBIS|2026-11-23' });
    assert.equal(L.playbookCellOf({ ...base, playbookKeys: [] }).target, null);
    assert.equal(L.playbookCellOf(base).target, null, 'an older backend sends no keys');
    const legacy = L.playbookCellOf({ ...base, journal: { setup: 'Breakout', grade: 'D' }, playbookSetup: 'Pullback', playbookGrade: 'A' });
    assert.deepEqual([legacy.setup, legacy.setupFrom, legacy.grade, legacy.gradeFrom], ['Breakout', 'journal', 'D', 'journal']);
    assert.equal(L.playbookLabel({ playbookSetup: 'Pullback', playbookGrade: 'A' }), 'Playbook: Pullback A');
    assert.equal(L.playbookLabel({ playbookSetup: null, playbookGrade: 'A' }), 'Playbook: no setup · A');
    assert.equal(L.playbookLabel({}), 'no setup in the Playbook');
  });

  test('a mixed trip says what differs; setups that differ are not "no setup"', () => {
    const base = { key: '10000002|MU|2026-11-20', journal: null, playbookKeys: ['a', 'b'] };
    // NBIS 11-23: every trade Pullback Leaders, graded A and B.
    const grades = { ...base, playbookSetup: 'Pullback Leaders', playbookGrade: null, playbookMixed: true };
    // MU 11-20: Opening Drive C and Pullback Leaders C.
    const setups = { ...base, playbookSetup: null, playbookGrade: 'C' as const, playbookMixed: true };
    // Neither given: setups or grades differ (the roll-up doesn't say which; no setup at all is possible).
    const either = { ...base, playbookSetup: null, playbookGrade: null, playbookMixed: true };
    assert.deepEqual([L.mixedOn(grades), L.mixedOn(setups), L.mixedOn(either), L.mixedOn({ ...base, playbookMixed: false })], ['grades', 'setups', 'either', null]);
    assert.equal(L.playbookLabel(grades), 'Playbook: Pullback Leaders (grades differ)');
    assert.equal(L.playbookLabel(setups), 'Playbook: setups differ · C');
    assert.equal(L.playbookLabel(either), 'Playbook: setups or grades differ');
    assert.deepEqual([L.lacksSetup(grades), L.lacksSetup(setups), L.lacksSetup(either), L.lacksSetup(base)], [false, false, true, true],
      'amber only when no setup is known to exist');
    assert.equal(L.lacksSetup({ ...base, journal: { setup: 'Breakout' } }), false, "the journal's legacy setup counts");
    assert.deepEqual(L.tripRowLabel(setups), { text: 'setups differ · C', tagged: true }, 'JACK says it as the Playbook does, never "untagged"');
    assert.deepEqual(L.tripRowLabel({ ...base, playbookGrade: 'A' }), { text: 'untagged · A', tagged: false }, 'graded without a setup');
    assert.deepEqual(L.tripRowLabel(grades), { text: 'Pullback Leaders', tagged: true });
    assert.deepEqual(L.tripRowLabel(either), { text: 'mixed', tagged: false });
    assert.deepEqual(L.tripRowLabel(base), { text: 'untagged', tagged: false });
  });

  test("server dates read as the rest of the UI's: 'Mon 11-23'", () => {
    assert.equal(L.withDowDates('on the 2026-11-23 Stocks in Play (NVDA, A-list)'), 'on the Mon 11-23 Stocks in Play (NVDA, A-list)');
    assert.equal(L.withDowDates('3 of 4 reviewed trades sharing its tags were Pullback'), '3 of 4 reviewed trades sharing its tags were Pullback');
  });

  test("deep links: a pop-out's URL carries the key encoded, and reads back the same", () => {
    const trade = 'E|10000001|/MNQZ26|long|tradestation-123-1';
    assert.equal(H.playbookPanelUrl({ trade }), `/panel/playbook?trade=${encodeURIComponent(trade)}`);
    assert.deepEqual(H.playbookTargetOf(new URL(`http://x${H.playbookPanelUrl({ trade })}`).search), { trade });
    const trip = '10000001|NBIS 261218C180|2026-11-23';
    assert.deepEqual(H.playbookTargetOf(new URL(`http://x${H.playbookPanelUrl({ trip })}`).search), { trip });
    assert.deepEqual(H.playbookTargetOf('?group=A&trip=a&trade=b'), { trade: 'b' }, 'a trade wins');
    assert.equal(H.playbookTargetOf('?group=A'), null);
    assert.equal(H.playbookTargetOf('?trade=%20'), null);
  });

  test('a pop-out drops its target from the URL once taken, keeping the link group', () => {
    const origin = 'http://localhost:8080';
    const trade = 'E|10000001|NBIS|long|tradestation-123-1';
    const opened = `${origin}${H.playbookPanelUrl({ trade })}`;
    assert.equal(H.withoutPlaybookTarget(opened), `${origin}/panel/playbook`);
    const grouped = `${origin}/panel/playbook?group=B&trade=${encodeURIComponent(trade)}`;
    const left = H.withoutPlaybookTarget(grouped);
    assert.equal(left, `${origin}/panel/playbook?group=B`);
    assert.equal(H.playbookTargetOf(new URL(left).search), null, 'a reload opens the Playbook as left, not the trade');
    assert.equal(
      H.withoutPlaybookTarget(`${origin}/panel/playbook?trip=a&group=none&trade=b#x`),
      `${origin}/panel/playbook?group=none#x`,
    );
    assert.equal(H.withoutPlaybookTarget(`${origin}/panel/playbook?group=A`), `${origin}/panel/playbook?group=A`);
  });
});
