/**
 * Playbook Phase 5's frontend words (pure modules, no React, no DOM, no
 * network, no src module): the ranking's score, trades per month and
 * expectancy with their ± and the short-window total, the "one trade = N% of
 * the gains" chip, the window line and the drill-down's bucket key
 * (analyticsText.ts); the bias history's categories, a day's title with when
 * each call was in and SPY's move as a fact, the accuracy lines, the head to
 * head, a weekly row and the late calls' marks (historyText.ts); a week's
 * review line by line, 'no limit set' kept apart from 'not measured', and
 * which week the weekly's top card shows (weekText.ts); and Stocks in Play's
 * "Suggested (…)" header by source (format.ts). Fixtures are typed by the
 * frozen wire mirrors, with the contract's §4.10 numbers.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { BookObservation, RankRow, RankWindowRange } from '../frontend/src/components/playbook/analyticsTypes';
import type { StatsLine } from '../frontend/src/components/playbook/statsTypes';
import type {
  AccuracyLine, BiasDay, HeadToHead, RuleTally, WeekCall, WeekDayRules, WeekReview, WeekSetupLine, WeekTradeLine,
} from '../frontend/src/components/brief/checklist/reviewTypes';
import type { SipRow, SipSource } from '../frontend/src/components/brief/checklist/types';

// House rule for every test: a scratch DB before any import (none of these reach src).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-analytics-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let A: typeof import('../frontend/src/components/playbook/analyticsText');
let H: typeof import('../frontend/src/components/brief/checklist/historyText');
let W: typeof import('../frontend/src/components/brief/checklist/weekText');
let F: typeof import('../frontend/src/components/brief/checklist/format');

before(async () => {
  A = await import('../frontend/src/components/playbook/analyticsText');
  H = await import('../frontend/src/components/brief/checklist/historyText');
  W = await import('../frontend/src/components/brief/checklist/weekText');
  F = await import('../frontend/src/components/brief/checklist/format');
});

// ── Fixtures ──

const day = (o: Partial<BiasDay> & Pick<BiasDay, 'date'>): BiasDay => ({
  session_id: 1, locked_at: null, user_bias: null, user_conviction: null, ai_bias: null, ai_conviction: null, ai_at: null,
  user_timing: null, ai_timing: null, bias_correct: null, ai_correct: null, agree: null, lesson: null,
  spy_pct: null, spy_gap_pct: null, spy_oc_pct: null, rules_followed: null, net_closed: null, ...o,
});

/** §4.10 case 32's 11-16 and 11-19, case 35's 11-17, 11-18 and 11-20. */
const D16 = day({
  session_id: 11, date: '2026-11-16', locked_at: '2026-11-16T14:45:00.000Z', user_bias: 'risk_on', ai_bias: 'risk_off',
  ai_at: '2026-11-16T14:25:00.000Z', user_timing: 'in_time', ai_timing: 'in_time', bias_correct: 'yes', ai_correct: 'no', agree: false,
  lesson: 'Waited for the pullback', spy_pct: 1.0, spy_gap_pct: 0.5, spy_oc_pct: 0.4975124378, rules_followed: true, net_closed: 400,
});
const D17 = day({
  session_id: 12, date: '2026-11-17', locked_at: '2026-11-17T14:50:00.000Z', user_bias: 'neutral', user_timing: 'in_time', bias_correct: 'partly',
  spy_pct: -1.0, spy_gap_pct: 0.495049505, spy_oc_pct: -1.4876847291, rules_followed: false,
});
const D18 = day({ session_id: 14, date: '2026-11-18', user_bias: 'neutral', user_timing: 'late', bias_correct: 'no' });
const D19 = day({ session_id: 13, date: '2026-11-19' });
const D20 = day({
  session_id: 15, date: '2026-11-20', locked_at: '2026-11-20T15:40:00.000Z', user_bias: 'risk_off', user_timing: 'late', bias_correct: 'yes',
  ai_bias: 'neutral', ai_at: '2026-11-20T19:00:00.000Z', ai_timing: 'late', ai_correct: 'yes', agree: false,
});

const line = (o: Partial<AccuracyLine> = {}): AccuracyLine => ({
  answered: 0, yes: 0, partly: 0, no: 0, score: null, yes_rate: null, open: 0, ignored: 0, late: 0, small_sample: true, ...o,
});

const stats = (o: Partial<StatsLine> = {}): StatsLine => ({
  n: 0, wins: 0, losses: 0, win_rate: null, usd_count: 0, net: 0, expectancy_usd: null, avg_win_usd: null, avg_loss_usd: null,
  profit_factor: null, r_count: 0, expectancy_r: null, avg_win_r: null, avg_loss_r: null, avg_hold_minutes: null, manual: 0, ...o,
});

/** §4.10 case 28's week trades. */
const TRADES: WeekReview['trades'] = {
  opened: 6, closed: 6, net: 350, exercised_left_out: 0, wins: 4, losses: 2, r_sum: 1.5, r_count: 2,
  reviewed: 3, unreviewed: 2, dismissed: 1, open_now: 1,
};

const tally = (followed: number, broken: number, not_measured: number, no_limit: number): RuleTally => ({ followed, broken, not_measured, no_limit });

/** §4.10 case 28's rules. */
const RULES: WeekReview['rules'] = {
  days_recorded: 2, days_followed: 1, days_broken: 1, days_unmeasured: 0, days_no_limits: 0,
  max_loss: tally(1, 0, 1, 0), giveback: tally(0, 0, 0, 2), max_trades: tally(1, 1, 0, 0),
};

const dayRules = (o: Partial<WeekDayRules> = {}): WeekDayRules => ({
  recorded: true, as_of: '2026-11-16T22:20:00.000Z', max_loss: null, giveback: null, max_trades: null,
  max_loss_set: false, giveback_set: false, max_trades_set: false, rules_followed: null, ...o,
});

const tradeLine = (o: Partial<WeekTradeLine> & Pick<WeekTradeLine, 'display' | 'net'>): WeekTradeLine => ({
  key: `E|10000001|${o.display}|long|f1`, account_tag: 'TS-R', close_session: '2026-11-16', r: null, setup_name: null, grade: null,
  review_state: 'history', ...o,
});

/** §4.10 case 28's Pullback. */
const PULLBACK: WeekSetupLine = {
  setup_id: 1, name: 'Pullback', active: 1,
  week: stats({ n: 4, net: 450, usd_count: 4, wins: 3, losses: 1, r_count: 2, expectancy_r: 0.75, expectancy_usd: 112.5, manual: 1 }),
  before: { n: 0, r_count: 0, expectancy_r: null, expectancy_usd: null, decay: 'insufficient' },
  after: { n: 4, r_count: 2, expectancy_r: 0.75, expectancy_usd: 112.5, decay: 'insufficient' },
  decay_changed: false,
};

const obs = (o: Partial<BookObservation> = {}): BookObservation => ({
  id: 'E|10000001|AAA|long|f1', source: 'trade', setup_id: null, setup_name: null, review_status: 'reviewed',
  ticker: 'AAA', display: 'AAA', direction: 'long', timeframe: 'intraday', session: '2026-11-16', close_session: '2026-11-16',
  net: 300, r: 2, hold_minutes: 60, grade: null, regime: null, spy_trend: 'above', entry_bucket: null, weekday: 'Mon', entry_uid: null, ...o,
});

const win = (o: Partial<RankWindowRange> & Pick<RankWindowRange, 'key'>): RankWindowRange => ({
  from: '2026-11-02', to: '2026-11-20', sessions: 15, starts_at_first: true, ...o,
});

// ── analyticsText.ts ──

describe('ranking words (analyticsText)', () => {
  test('scoreText: the score on the basis, its own ± (2 × se × per month), the window total under 21 sessions', () => {
    assert.equal(A.scoreText(1960, null, 14, 'usd', 63), '+$1,960/mo');
    assert.equal(A.scoreText(4.2, null, 8.4, 'r', 63), '+4.20R/mo');
    assert.equal(A.scoreText(null, 0.5, 8.4, 'r', 63), '—');
    assert.equal(A.scoreText(1960, 97.97958971, 14, 'usd', 63), '+$1,960/mo ± $2,743');
    assert.equal(A.scoreText(3.5, 0.25, 14, 'r', 63), '+3.50R/mo ± 7.00R');
    assert.equal(A.scoreText(420, 0, 8.4, 'usd', 63), '+$420/mo', 'se 0 (identical results): no ±');
    assert.equal(A.scoreText(3.5, 0.25, 14, 'r', 15), '+2.50R in 15 sessions ± 5.00R');
    assert.equal(A.scoreText(840, null, 42, 'usd', 1), '+$40 in 1 session');
    assert.equal(A.scoreText(-210, null, 21, 'usd', 21), '-$210/mo', 'from 21 sessions a monthly rate');
  });

  test('overlapAbove: a ranked row whose score range overlaps the one above is not told apart from it', () => {
    type Row = Pick<RankRow, 'rank' | 'score_r' | 'score_usd' | 'se_r' | 'se_usd' | 'per_month'>;
    const row = (o: Partial<Row> & Pick<Row, 'rank'>): Row => ({ score_r: null, score_usd: null, se_r: null, se_usd: null, per_month: null, ...o });
    // §4.10 test 6 on $: B 1960 ± 2,743 vs A 420 ± 751.
    assert.deepEqual(A.overlapAbove([
      row({ rank: 1, score_usd: 1960, se_usd: 97.97958971, per_month: 14 }),
      row({ rank: 2, score_usd: 420, se_usd: 44.72135955, per_month: 8.4, score_r: 4.2, se_r: 0.4472135955 }),
    ], 'usd'), [null, 1]);
    // §4.10 test 9: se 0 everywhere; Alpha 840 stands apart, Golf and Hotel are a true tie.
    assert.deepEqual(A.overlapAbove([
      row({ rank: 1, score_usd: 840, se_usd: 0, per_month: 8.4 }),
      row({ rank: 2, score_usd: 700, se_usd: 0, per_month: 7 }),
      row({ rank: 3, score_usd: 700, se_usd: 0, per_month: 7 }),
    ], 'usd'), [null, null, 2]);
    // §4.10 test 9a on R: Outlier 64.4 ± 142.8 vs Steady 3.5 ± 7.
    assert.deepEqual(A.overlapAbove([
      row({ rank: 1, score_r: 64.4, se_r: 10.2, per_month: 7 }),
      row({ rank: 2, score_r: 3.5, se_r: 0.25, per_month: 14 }),
    ], 'r'), [null, 1]);
    assert.deepEqual(A.overlapAbove([], 'r'), []);
  });

  test('perMonthText: one decimal, or the count and the sessions while the window is short', () => {
    assert.equal(A.perMonthText(8.4, 6, 63), '8.4/mo');
    assert.equal(A.perMonthText(14, 10, 63), '14.0/mo');
    assert.equal(A.perMonthText(null, 0, null), '—');
    assert.equal(A.perMonthText(42, 4, 2), '4 in 2 sessions');
    assert.equal(A.perMonthText(21, 1, 1), '1 in 1 session');
  });

  test('expText: the mean ± two standard errors; no ± without one or at 0', () => {
    assert.equal(A.expText(0.5, 0.4472135955, 'r'), '+0.50R ± 0.89R');
    assert.equal(A.expText(50, 44.72, 'usd'), '+$50 ± $89');
    assert.equal(A.expText(0.5, null, 'r'), '+0.50R');
    assert.equal(A.expText(100, 0, 'usd'), '+$100');
    assert.equal(A.expText(null, null, 'usd'), '—');
    assert.equal(A.expText(-1, null, 'r'), '-1.00R');
  });

  test('bestShareText: only over half of the gains', () => {
    assert.equal(A.bestShareText(0.85), 'one trade = 85% of the gains');
    assert.equal(A.bestShareText(1), 'one trade = 100% of the gains');
    assert.equal(A.bestShareText(0.5), null);
    assert.equal(A.bestShareText(null), null);
  });

  test('bestShareChip: on a winning row of 2+ trades only, with what the rest average said on the screen', () => {
    type Row = Pick<RankRow, 'best_share' | 'exp_ex_best' | 'expectancy_r' | 'expectancy_usd'>;
    // The 11-23 copy's #1, 'E2E Trend pullback': 8 trades, +$4,562 a trade, PLTR +$50,921 = 98% of the gains.
    const trend: Row = { best_share: 0.98, exp_ex_best: -2061.29, expectancy_r: null, expectancy_usd: 4562 };
    const chip = A.bestShareChip(trend, 'usd');
    assert.ok(chip);
    assert.equal(chip.share, 'one trade = 98% of the gains');
    assert.equal(chip.without, 'without it -$2,061/trade');
    assert.equal(chip.flips, true, 'a loser without its one trade');
    assert.match(chip.title, /a loss/);
    // A winning row that still wins without it: shown, not flagged as a flip.
    const ok = A.bestShareChip({ best_share: 0.6, exp_ex_best: 0.3, expectancy_r: 0.8, expectancy_usd: 50 }, 'r');
    assert.deepEqual([ok?.without, ok?.flips], ['without it +0.30R/trade', false]);
    // 'E2E Gap fade': six losers and one +$96 winner, a negative expectancy: no chip (it read as if one trade made the setup).
    assert.equal(A.bestShareChip({ best_share: 1, exp_ex_best: -2199, expectancy_r: null, expectancy_usd: -1871 }, 'usd'), null);
    // One trade ('15m bull strat'): always 100%, exp_ex_best null; 'small sample' already says it.
    assert.equal(A.bestShareChip({ best_share: 1, exp_ex_best: null, expectancy_r: 1.2, expectancy_usd: 300 }, 'usd'), null);
    // The basis decides: positive on $, no R expectancy.
    assert.equal(A.bestShareChip({ best_share: 0.9, exp_ex_best: -1, expectancy_r: null, expectancy_usd: 100 }, 'r'), null);
    assert.equal(A.bestShareChip({ best_share: 0.4, exp_ex_best: 10, expectancy_r: 1, expectancy_usd: 100 }, 'usd'), null, 'half or less: no chip');
  });

  test("setupBestShareChip: the ranking's rule over a setup page's own observations", () => {
    // bestOfValues mirrors ranking.ts bestOf: the largest ÷ the positive sum, the mean without it.
    assert.deepEqual(A.bestOfValues([]), { best_share: null, exp_ex_best: null });
    assert.deepEqual(A.bestOfValues([5]), { best_share: 1, exp_ex_best: null });
    assert.deepEqual(A.bestOfValues([-1, -2]), { best_share: null, exp_ex_best: -2 });
    assert.deepEqual(A.bestOfValues([9, 1, -4]), { best_share: 0.9, exp_ex_best: -1.5 });
    // Eight nets, one +$50,921 winner: the ranking row's chip (no R on any, so the net basis).
    const nets = [50921, 1000, -2500, -2600, -2700, -2500, -2600, -2527];
    const obs = nets.map((net) => ({ net, r: null }));
    const mean = nets.reduce((x, y) => x + y, 0) / nets.length;
    const chip = A.setupBestShareChip(obs, { r_count: 0, expectancy_r: null, expectancy_usd: mean });
    assert.ok(chip);
    assert.equal(chip.share, 'one trade = 98% of the gains');
    assert.equal(chip.without, 'without it -$2,061/trade');
    assert.equal(chip.flips, true);
    // On R once two trades have one; a losing setup or a single trade shows none.
    const rObs = [{ r: 4, net: 10 }, { r: 1, net: 900 }, { r: -0.5, net: -50 }];
    assert.equal(A.setupBestShareChip(rObs, { r_count: 3, expectancy_r: 1.5, expectancy_usd: 286 })?.without, 'without it +0.25R/trade');
    assert.equal(A.setupBestShareChip(obs, { r_count: 0, expectancy_r: null, expectancy_usd: -100 }), null);
    assert.equal(A.setupBestShareChip([{ r: null, net: 300 }], { r_count: 0, expectancy_r: null, expectancy_usd: 300 }), null);
  });

  test('spansZeroText: a ranked score whose ± range runs across 0', () => {
    // #1 above: +$6,083/mo ± $17,791 (se_usd × 2 × per month).
    assert.equal(A.spansZeroText(6083, 6671.6, 1.3333), 'range includes 0');
    assert.equal(A.spansZeroText(1960, 97.97958971, 14), 'range includes 0', '+$1,960/mo ± $2,743');
    assert.equal(A.spansZeroText(3.5, 0.1, 14), null, '+3.50R ± 2.80R stays above 0');
    assert.equal(A.spansZeroText(-500, 10, 5), null, 'a range below 0 throughout');
    assert.equal(A.spansZeroText(420, 0, 8.4), null, 'se 0: no range');
    assert.equal(A.spansZeroText(null, 1, 1), null);
  });

  test('rangeProblem: a from after to is said in the inputs\' words, and never sent', () => {
    assert.equal(A.rangeProblem('2026-11-24', '2026-11-23'), 'Closed from (Tue 11-24) is after to (Mon 11-23): pick a later "to", or clear one');
    assert.equal(A.rangeProblem('2026-11-23', '2026-11-23'), null);
    assert.equal(A.rangeProblem('2026-11-24', ''), null);
    assert.equal(A.rangeProblem('', '2026-11-23'), null);
  });

  test('windowText: the window, its dates in ET form, its sessions, and whether it starts at the first trade', () => {
    assert.equal(A.windowText(win({ key: '63' })), 'Last 63 sessions · Mon 11-02 – Fri 11-20 · 15 sessions (from the first trade in reach)');
    assert.equal(A.windowText(win({ key: 'all' })), 'All · Mon 11-02 – Fri 11-20 · 15 sessions');
    assert.equal(A.windowText(win({ key: '126', from: null, sessions: null, starts_at_first: false })), 'Last 126 sessions · no closed trades yet');
    assert.equal(A.windowText(win({ key: '63', from: '2026-08-25', sessions: 63, starts_at_first: false })), 'Last 63 sessions · Tue 08-25 – Fri 11-20 · 63 sessions');
  });

  test('the labels: windows, scopes', () => {
    assert.deepEqual(A.WINDOW_LABEL, { '63': '3 mo', '126': '6 mo', '252': '1 yr', all: 'all' });
    assert.deepEqual(A.SCOPE_LABEL, { reviewed: 'Reviewed trades', setups: 'Trades with a setup' });
  });

  test('bucketKeyOf: the key the server bucketed an observation under', () => {
    const o = obs({ regime: null, spy_trend: 'above', entry_bucket: null, weekday: 'Mon', grade: null });
    assert.equal(A.bucketKeyOf(o, 'regime'), 'none');
    assert.equal(A.bucketKeyOf(o, 'spy_trend'), 'above');
    assert.equal(A.bucketKeyOf(o, 'entry_bucket'), 'unknown');
    assert.equal(A.bucketKeyOf(o, 'weekday'), 'Mon');
    assert.equal(A.bucketKeyOf(o, 'grade'), 'none');
    assert.equal(A.bucketKeyOf({ ...o, weekday: null }, 'weekday'), null, 'no weekday: in none of the buckets');
    const full = obs({ regime: 'range', spy_trend: null, entry_bucket: 'morning', grade: 'A' });
    assert.equal(A.bucketKeyOf(full, 'regime'), 'range');
    assert.equal(A.bucketKeyOf(full, 'spy_trend'), 'unknown');
    assert.equal(A.bucketKeyOf(full, 'entry_bucket'), 'morning');
    assert.equal(A.bucketKeyOf(full, 'grade'), 'A');
  });

  test('obsDatesText: a drill-down row shows its entry session when it closed on another (the buckets go by the entry)', () => {
    // The 11-23 copy: PGNY entered Fri 11-20, closed Mon 11-23, sits under Fri / 'No regime' (11-20 had no checklist).
    const pgny = obs({ display: 'PGNY', session: '2026-11-20', close_session: '2026-11-23', weekday: 'Fri', regime: null });
    const d = A.obsDatesText(pgny);
    assert.equal(d.text, 'Fri 11-20 → Mon 11-23');
    assert.equal(d.spans, true);
    assert.match(d.title, /^Entry session → close session/);
    assert.match(d.title, /weekday go by the entry/);
    assert.equal(A.bucketKeyOf(pgny, 'weekday'), 'Fri', 'bucketed by the entry, as the row now shows');

    const same = A.obsDatesText(obs({ session: '2026-11-23', close_session: '2026-11-23' }));
    assert.deepEqual([same.text, same.spans], ['Mon 11-23', false]);
    assert.match(same.title, /^Entered and closed in this session/);

    // Manual entries: session = session_date ?? manual_opened_on, close = manual_closed_on ?? session_date.
    const noClose = A.obsDatesText(obs({ source: 'manual', session: '2026-11-16', close_session: null }));
    assert.deepEqual([noClose.text, noClose.spans], ['Mon 11-16 → —', true]);
    const noEntry = A.obsDatesText(obs({ source: 'manual', session: null, close_session: '2026-11-17' }));
    assert.deepEqual([noEntry.text, noEntry.spans], ['Tue 11-17', false]);
    const none = A.obsDatesText(obs({ source: 'manual', session: null, close_session: null }));
    assert.deepEqual([none.text, none.spans], ['—', false]);
  });
});

// ── historyText.ts ──

describe('bias history words (historyText)', () => {
  test('categoryOf: no bias = no call; a bias without an answer is open', () => {
    const d = { user_bias: 'risk_on', ai_bias: 'risk_off', bias_correct: 'yes', ai_correct: 'no' } as const;
    assert.equal(H.categoryOf(d, 'user'), 'yes');
    assert.equal(H.categoryOf(d, 'ai'), 'no');
    assert.equal(H.categoryOf({ ...d, user_bias: 'neutral', bias_correct: null }, 'user'), 'open');
    assert.equal(H.categoryOf({ ...d, user_bias: null, bias_correct: 'yes' }, 'user'), 'none', 'an answer without a bias is not a call');
    assert.equal(H.categoryOf({ ...d, ai_bias: null }, 'ai'), 'none');
  });

  test('biasShort and pct2', () => {
    assert.deepEqual([H.biasShort('risk_on'), H.biasShort('neutral'), H.biasShort('risk_off'), H.biasShort(null)], ['on', 'neu', 'off', '—']);
    assert.equal(H.pct2(1), '+1.00%');
    assert.equal(H.pct2(-1), '-1.00%');
    assert.equal(H.pct2(0), '0.00%');
    assert.equal(H.pct2(-0.001), '0.00%', 'never -0.00%');
    assert.equal(H.pct2(null), '');
  });

  test('dayTitle: each call with when it was in, SPY as a fact (close to close, gap, open to close), the rules', () => {
    // Each clock time says its zone, as the panel's other times do ('As of 10:29 PM ET').
    assert.equal(H.dayTitle(D16),
      'Mon 11-16 · you: risk on (yes, locked 9:45 AM ET) · AI: risk off (no, run 9:25 AM ET) · SPY +1.00% close to close (gap +0.50%, open to close +0.50%) · rules kept');
    assert.equal(H.dayTitle(D19), 'Thu 11-19 · you: no bias · AI: none · SPY: no bar');
    assert.equal(H.dayTitle(D20),
      'Fri 11-20 · you: risk off (yes, locked 10:40 AM ET: late, not scored) · AI: neutral (yes, run 2:00 PM ET: late, not scored) · SPY: no bar');
    assert.equal(H.dayTitle(D18), 'Wed 11-18 · you: neutral (no, not locked by 10:00 ET: not scored) · AI: none · SPY: no bar');
    assert.equal(H.dayTitle(day({ date: '2026-11-24', user_bias: 'neutral', user_timing: 'pending' })),
      'Tue 11-24 · you: neutral (not graded, not locked yet) · AI: none · SPY: no bar');
    assert.equal(H.dayTitle(day({ date: '2026-11-20', spy_oc_pct: 1.0101 })), 'Fri 11-20 · you: no bias · AI: none · SPY +1.01% open to close (no prior bar)');
    assert.equal(H.dayTitle(D17),
      'Tue 11-17 · you: neutral (partly, locked 9:50 AM ET) · AI: none · SPY -1.00% close to close (gap +0.50%, open to close -1.49%) · a rule broken');
    assert.equal(H.dayTitle(day({ date: '2026-11-16', spy_pct: 0.2, spy_oc_pct: 0.1 })),
      'Mon 11-16 · you: no bias · AI: none · SPY +0.20% close to close (open to close +0.10%)', 'a missing part is left out');
  });

  test('unscoredOf: the late calls of one side', () => {
    const days = [D16, D17, D18, D19, D20];
    assert.deepEqual(H.unscoredOf(days, 'user'), { '2026-11-18': '*', '2026-11-20': '*' });
    assert.deepEqual(H.unscoredOf(days, 'ai'), { '2026-11-20': '*' });
    assert.equal(H.UNSCORED_LEGEND, '* not in by 10:00 ET: shown, not scored');
  });

  test('accuracyText: the score with its counts, then what is not scored', () => {
    assert.equal(H.accuracyText(line({ answered: 2, yes: 1, partly: 1, no: 0, score: 0.75, yes_rate: 0.5 })),
      '75% (2 graded: 1 yes · 1 partly · 0 no) · small sample');
    assert.equal(H.accuracyText(line({ open: 1 })), '— (none scored) · 1 not graded yet');
    assert.equal(H.accuracyText(line({ late: 2, ignored: 2 })),
      '— (none scored) · 2 late (not in by 10:00 ET: not scored) · 2 answered without a bias (not counted)');
    assert.equal(H.accuracyText(line({ answered: 2, yes: 1, partly: 1, score: 0.75, late: 2 })),
      '75% (2 graded: 1 yes · 1 partly · 0 no) · small sample · 2 late (not in by 10:00 ET: not scored)');
    assert.equal(H.accuracyText(line({ answered: 30, yes: 30, score: 1, yes_rate: 1, small_sample: false })), '100% (30 graded: 30 yes · 0 partly · 0 no)');
    assert.equal(H.accuracyText(line()), '— (none scored)', 'no small-sample tag on nothing');
  });

  test('headToHeadText and agreedText: only the sessions where both are scored; graded alike apart from the same call', () => {
    const h: HeadToHead = { sessions: 1, user_score: 1, ai_score: 0, user_better: 1, ai_better: 0, same: 0, agreed: 0 };
    assert.equal(H.headToHeadText(h), 'Both graded on 1 session: you 100%, AI 0% · you better 1 · AI better 0 · graded alike 0');
    assert.equal(H.headToHeadText({ ...h, sessions: 3, user_score: 0.5, ai_score: 0.5, user_better: 1, ai_better: 1, same: 1 }),
      'Both graded on 3 sessions: you 50%, AI 50% · you better 1 · AI better 1 · graded alike 1');
    assert.equal(H.headToHeadText({ ...h, sessions: 0, user_score: null, ai_score: null, user_better: 0 }), null);
    // Two different 'same's side by side read as one: the bias match has its own words.
    assert.equal(H.agreedText(h), 'you and the AI made the same call on 0 of 1');
    assert.equal(H.agreedText({ ...h, sessions: 4, agreed: 3 }), 'you and the AI made the same call on 3 of 4');
    assert.equal(H.agreedText({ ...h, sessions: 0 }), null);
    assert.ok(!(H.headToHeadText(h) ?? '').includes('same '), "no bare 'same' beside 'the same call'");
  });

  test("calendarCounts: the calendar footer counts in the card's terms, so 'graded' is one number on the screen", () => {
    // Case 35's five days: the user's 11-18 (late, answered no) and 11-20 (late, answered yes) are late, never graded.
    const days = [D16, D17, D18, D19, D20];
    assert.deepEqual(H.calendarCounts(days, 'user'), { graded: 2, late: 2, open: 0, none: 1 },
      'the card reads 2 graded · 2 late: the footer says the same, not 4 graded');
    assert.deepEqual(H.calendarCounts(days, 'ai'), { graded: 1, late: 1, open: 0, none: 3 });
    // An open call, in time or pending, is not graded; a pending call already answered isn't scored yet either (accuracyLine's open).
    const open = day({ date: '2026-11-23', user_bias: 'risk_on', user_timing: 'in_time' });
    const pendingAnswered = day({ date: '2026-11-24', user_bias: 'risk_on', user_timing: 'pending', bias_correct: 'yes' });
    assert.deepEqual(H.calendarCounts([open, pendingAnswered], 'user'), { graded: 0, late: 0, open: 2, none: 0 });
    const all = H.calendarCounts(days, 'user');
    assert.equal(all.graded + all.late + all.open + all.none, days.length, 'they add up to the days');
  });

  test('reviewCallText and noBiasText: the call beside the buttons, and an answer without a bias said to be set aside', () => {
    assert.equal(H.reviewCallText('weekly', 'risk_off', null), "The week's call: you risk off · AI none");
    assert.equal(H.reviewCallText('daily', 'risk_on', 'neutral'), "The day's call: you risk on · AI neutral");
    assert.equal(H.reviewCallText('weekly', null, null), "The week's call: you no bias · AI none");
    assert.equal(H.noBiasText('weekly'), "no bias set this week: an answer isn't scored");
    assert.equal(H.noBiasText('daily'), "no bias set this session: an answer isn't scored");
  });

  test('weekRowText: the week\'s calls, a late one said so', () => {
    const w: WeekCall = {
      session_id: 2, monday: '2026-11-16', locked_at: '2026-11-16T14:00:00.000Z', user_bias: 'risk_on', ai_bias: null, ai_at: null,
      user_timing: 'in_time', ai_timing: null, bias_correct: null, ai_correct: null, lesson: 'x',
    };
    assert.equal(H.weekRowText(w), 'Week of Mon 11-16 · you risk on (not graded) · AI none · lesson');
    assert.equal(H.weekRowText({ ...w, user_timing: 'late', bias_correct: 'yes' }), 'Week of Mon 11-16 · you risk on (yes, late: not scored) · AI none · lesson');
    assert.equal(H.weekRowText({ ...w, monday: '2026-11-23', user_bias: null, user_timing: null, lesson: null }), 'Week of Mon 11-23 · you no bias (not graded) · AI none');
    assert.equal(H.weekRowText({ ...w, ai_bias: 'neutral', ai_timing: 'late', ai_correct: 'no', lesson: null }),
      'Week of Mon 11-16 · you risk on (not graded) · AI neutral (no, late: not scored)');
  });
});

// ── weekText.ts ──

describe('week review words (weekText)', () => {
  test('weekHeadline: complete, so far, not started; a holiday week ends on its last session', () => {
    assert.equal(W.weekHeadline({ monday: '2026-11-16', last_session: '2026-11-20', state: 'complete', through: '2026-11-20' }), 'Week of Mon 11-16 – Fri 11-20 · complete');
    assert.equal(W.weekHeadline({ monday: '2026-11-16', last_session: '2026-11-20', state: 'in_progress', through: '2026-11-18' }),
      'Week of Mon 11-16 – Fri 11-20 · so far, through Wed 11-18');
    assert.equal(W.weekHeadline({ monday: '2026-11-23', last_session: '2026-11-27', state: 'not_started', through: null }), 'Week of Mon 11-23 – Fri 11-27 · not started');
    assert.equal(W.weekHeadline({ monday: '2026-12-21', last_session: '2026-12-24', state: 'complete', through: '2026-12-24' }), 'Week of Mon 12-21 – Thu 12-24 · complete');
  });

  test('weekTradesLine', () => {
    // The open count is the trades opened this week (a daily section H's 'open now' counts carried-in ones too).
    assert.equal(W.weekTradesLine(TRADES), 'Trades: 6 opened, 6 closed, net +$350 · +1.50R on 2 of 6 · 4W / 2L · 1 opened this week still open');
    assert.equal(W.weekTradesLine({ ...TRADES, exercised_left_out: 1 }),
      'Trades: 6 opened, 6 closed, net +$350 · +1.50R on 2 of 6 · 4W / 2L · 1 exercised left out · 1 opened this week still open');
    const none = { ...TRADES, opened: 2, closed: 0, net: 0, wins: 0, losses: 0, r_sum: null, r_count: 0, reviewed: 0, unreviewed: 0, dismissed: 0, open_now: 0 };
    assert.equal(W.weekTradesLine(none), 'Trades: 2 opened, none closed');
    assert.equal(W.weekTradesLine({ ...none, open_now: 2 }), 'Trades: 2 opened, none closed · 2 opened this week still open');
  });

  test("weekTradesLine with the sales' realized P&L: it leads where it differs from the closed trades' net", () => {
    // The same as net (in whole dollars), absent, or unreadable: the line is as before.
    assert.equal(W.weekTradesLine({ ...TRADES, realized: 350.4 }), W.weekTradesLine(TRADES));
    assert.equal(W.weekTradesLine({ ...TRADES, realized: null }), W.weekTradesLine(TRADES), "null: the notes say the lots couldn't be read");
    // §4.10 case 39: PPP's +$500 sold the week before, RRR's −$100 and SSS's +$100 sold in the week with the trades not flat.
    const c39: WeekReview['trades'] = {
      opened: 9, closed: 8, net: 1870, exercised_left_out: 0, wins: 6, losses: 2, r_sum: null, r_count: 0,
      reviewed: 0, unreviewed: 8, dismissed: 0, open_now: 2, realized: 1370,
    };
    assert.equal(W.weekTradesLine(c39),
      'Trades: 9 opened, 8 closed · realized +$1,370 (sales this week) · net +$1,870 (closed trades, whole) · 6W / 2L · 2 opened this week still open');
    // The 11-16 copy: an August PLTR sale inside the week's net.
    assert.match(W.weekTradesLine({ ...c39, opened: 64, closed: 66, net: 1195.35, realized: -9679.85, open_now: 0, wins: 35, losses: 31 }),
      /^Trades: 64 opened, 66 closed · realized -\$9,680 \(sales this week\) · net \+\$1,195 \(closed trades, whole\) · 35W \/ 31L$/);
    // Partial exits only, nothing flat.
    assert.equal(W.weekTradesLine({ ...c39, opened: 1, closed: 0, net: 0, wins: 0, losses: 0, open_now: 1, realized: 1000 }),
      'Trades: 1 opened, none closed · realized +$1,000 (sales this week) · 1 opened this week still open');
    assert.equal(W.realizedApart({ net: 0, closed: 0, realized: 0 }), null);
    assert.equal(W.realizedApart({ net: 1870, closed: 8, realized: 1370 }), 1370);
    assert.equal(W.realizedApart({ net: 1870, closed: 8 }), null, 'absent: a build without the lots');
  });

  test("dayRealizedText and dayRText: a day's sales on their own day, and the R with its coverage inline", () => {
    // §4.10 case 39's days, net → realized: 11-17 +1,400 → +900, 11-18 — (nothing flat) → −100, 11-19 +150 → +250.
    assert.equal(W.dayRealizedText({ closed: 2, realized: 900 }), '+$900');
    assert.equal(W.dayRealizedText({ closed: 0, realized: -100 }), '-$100', 'a partial exit on a day nothing went flat');
    assert.equal(W.dayRealizedText({ closed: 0, realized: 0 }), '—');
    assert.equal(W.dayRealizedText({ closed: 1, realized: 0 }), '$0');
    assert.equal(W.dayRealizedText({ closed: 1, realized: null }), '?');
    assert.equal(W.dayRealizedText({ closed: 1 }), null, 'no realized in the review: no column');
    assert.equal(W.dayRText({ closed: 23, r_sum: 47.44, r_count: 2 }), '+47.44R (2/23)');
    assert.equal(W.dayRText({ closed: 2, r_sum: 1, r_count: 2 }), '+1.00R', 'R on every closed trade: no coverage');
    assert.equal(W.dayRText({ closed: 3, r_sum: null, r_count: 0 }), '—');
  });

  test('weekNotesOf: per-day notes collapsed by kind, dates in ET form, the missing-weekly note left to a caller that says it', () => {
    const sessions = ['2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20'];
    const notes = [
      'no daily checklist for 2026-11-16',
      'no daily checklist for 2026-11-17',
      'no daily checklist for 2026-11-18',
      'rules not recorded for 2026-11-19: no post-close run wrote them',
      'no daily checklist for 2026-11-20',
      'no weekly checklist for the week of 2026-11-16: its own call and lesson can\'t be saved',
      "the week's sales realized -$9,680, each on its own session (FIFO lots, fees in); net (+$1,195) counts each trade that went flat this week whole, on that session",
      'PLTR (TS-M): +$10,400 of its +$50,921 was realized before the week (2026-08-04)',
    ];
    assert.deepEqual(W.weekNotesOf(notes, sessions), [
      'no daily checklist for Mon 11-16 – Wed 11-18, Fri 11-20',
      'rules not recorded for Thu 11-19: no post-close run wrote them',
      'no weekly checklist for the week of Mon 11-16: its own call and lesson can\'t be saved',
      "the week's sales realized -$9,680, each on its own session (FIFO lots, fees in); net (+$1,195) counts each trade that went flat this week whole, on that session",
      'PLTR (TS-M): +$10,400 of its +$50,921 was realized before the week (Tue 08-04)',
    ]);
    const omitted = W.weekNotesOf(notes, sessions, { omitNoWeekly: true });
    assert.equal(omitted.length, 4);
    assert.ok(!omitted.some((n) => n.startsWith('no weekly checklist')), 'said once, by the card');
    // Five in a row, two in a row, and a holiday week (Thanksgiving: 11-26 is no session, so 11-25 and 11-27 are adjacent).
    assert.deepEqual(W.weekNotesOf(sessions.map((d) => `no daily checklist for ${d}`), sessions), ['no daily checklist for Mon 11-16 – Fri 11-20']);
    assert.deepEqual(W.weekNotesOf(['no daily checklist for 2026-11-16', 'no daily checklist for 2026-11-17'], sessions),
      ['no daily checklist for Mon 11-16, Tue 11-17']);
    const thanks = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27'];
    assert.deepEqual(W.weekNotesOf(['2026-11-24', '2026-11-25', '2026-11-27'].map((d) => `rules not recorded for ${d}: no post-close run wrote them`), thanks),
      ['rules not recorded for Tue 11-24 – Fri 11-27: no post-close run wrote them']);
    assert.deepEqual(W.weekNotesOf([], sessions), []);
  });

  test('weekReviewedLine', () => {
    assert.equal(W.weekReviewedLine(TRADES), 'Reviewed 3 of 6 closed · 2 not reviewed · 1 dismissed');
    assert.equal(W.weekReviewedLine({ ...TRADES, unreviewed: 0, dismissed: 0, reviewed: 6 }), 'Reviewed 6 of 6 closed');
    assert.equal(W.weekReviewedLine({ ...TRADES, closed: 0 }), '');
  });

  test("rulesLine: 'no limit set' is never 'not measured'", () => {
    assert.equal(W.rulesLine(RULES), 'Rules kept on 1 of 2 measured days · daily stop ✓1 not measured 1 · giveback no limit set · max trades ✓1 ✗1');
    assert.equal(W.rulesLine({
      days_recorded: 3, days_followed: 0, days_broken: 0, days_unmeasured: 1, days_no_limits: 2,
      max_loss: tally(0, 0, 1, 2), giveback: tally(0, 0, 1, 2), max_trades: tally(0, 0, 0, 3),
    }), 'Rules: no measured day (3 recorded: 1 not measured, 2 with no limit set) · daily stop not measured 1 no limit 2 · giveback not measured 1 no limit 2 · max trades no limit set');
    assert.equal(W.rulesLine({ ...RULES, days_recorded: 1, days_followed: 1, days_broken: 0, max_loss: tally(1, 0, 0, 1), giveback: tally(0, 0, 0, 1), max_trades: tally(0, 0, 0, 1) }),
      'Rules kept on 1 of 1 measured day · daily stop ✓1 no limit 1 · giveback no limit set · max trades no limit set');
    assert.equal(W.rulesLine({ ...RULES, days_recorded: 0, days_followed: 0, days_broken: 0 }), 'Rules: no post-close record this week');
    // Measured days are the denominator; the recorded days that weren't measured are counted beside it.
    assert.ok(W.rulesLine({ ...RULES, days_recorded: 4, days_followed: 0, days_broken: 2, days_unmeasured: 2 })
      .startsWith('Rules kept on 0 of 2 measured days (2 more recorded, not measured) · '));
  });

  test("dayRulesText: '✓', the broken rules by name, 'no limits set' apart from 'not measured'", () => {
    assert.equal(W.dayRulesText(dayRules({ recorded: false, as_of: null })), 'not recorded');
    assert.equal(W.dayRulesText(dayRules({ rules_followed: true, max_loss: true, max_loss_set: true })), '✓');
    assert.equal(W.dayRulesText(dayRules({ rules_followed: false, max_trades: false, max_trades_set: true })), '✗ max trades');
    assert.equal(W.dayRulesText(dayRules({ rules_followed: false, max_loss: false, giveback: false, max_loss_set: true, giveback_set: true })), '✗ daily stop, giveback');
    assert.equal(W.dayRulesText(dayRules({ rules_followed: null })), 'no limits set');
    assert.equal(W.dayRulesText(dayRules({ rules_followed: null, max_loss_set: true })), 'not measured');
  });

  test('lastWeekCardOf: "Week just ended" once the own week is complete, else "Last week"; nothing until the state is known', () => {
    // Fri 18:00, Sat, Sun 17:59 ET: the current weekly is still the week just ended (§4.10 case 38).
    assert.deepEqual(W.lastWeekCardOf('2026-11-16', 'complete'), { monday: '2026-11-16', own: true, title: 'Week just ended' });
    // Sun 18:01 (the new weekly, not started) and Mon 08:00 (in progress).
    assert.deepEqual(W.lastWeekCardOf('2026-11-23', 'not_started'), { monday: '2026-11-16', own: false, title: 'Last week' });
    assert.deepEqual(W.lastWeekCardOf('2026-11-23', 'in_progress'), { monday: '2026-11-16', own: false, title: 'Last week' });
    assert.equal(W.lastWeekCardOf('2026-11-23', null), null);
    assert.deepEqual(W.lastWeekCardOf('2027-01-04', 'in_progress'), { monday: '2026-12-28', own: false, title: 'Last week' }, 'across a year end');
  });

  test('tradeLineText', () => {
    assert.equal(W.tradeLineText(tradeLine({ display: 'AAA', net: 300, r: 2, setup_name: 'Pullback', grade: 'A' })), 'AAA +$300 (+2.00R · Pullback · A)');
    assert.equal(W.tradeLineText(tradeLine({ display: 'GGG', net: 100 })), 'GGG +$100');
    assert.equal(W.tradeLineText(tradeLine({ display: 'BBB', net: -100, r: -0.5, setup_name: 'Pullback', grade: 'B' })), 'BBB -$100 (-0.50R · Pullback · B)');
  });

  test('setupLineText: the expectancy after the week against before it, and the decay reading', () => {
    assert.equal(W.setupLineText(PULLBACK), 'Pullback: 4 closed this week, net +$450 · expectancy now +0.75R over all 4 (R on 2 of 4), none before the week · decay: needs 20');
    const changed: WeekSetupLine = {
      ...PULLBACK,
      before: { n: 30, r_count: 30, expectancy_r: 0.4, expectancy_usd: 80, decay: 'ok' },
      after: { n: 34, r_count: 32, expectancy_r: 0.35, expectancy_usd: 75, decay: 'decay' },
      decay_changed: true,
    };
    assert.ok(W.setupLineText(changed).endsWith(' · decay: ok → decay'));
    assert.equal(W.setupLineText(changed), 'Pullback: 4 closed this week, net +$450 · expectancy now +0.35R over all 34 (R on 32 of 34), was +0.40R over 30 before the week · decay: ok → decay');
    const noR: WeekSetupLine = {
      ...PULLBACK,
      after: { n: 4, r_count: 0, expectancy_r: null, expectancy_usd: 112.5, decay: 'insufficient' },
    };
    assert.equal(W.setupLineText(noR), 'Pullback: 4 closed this week, net +$450 · expectancy now +$113 over all 4, none before the week · decay: needs 20');
  });
});

// ── format.ts ──

describe("Stocks in Play's Suggested header (format.suggestedHeaderText)", () => {
  const rows = (...pairs: [SipSource, number][]): Pick<SipRow, 'source'>[] =>
    pairs.flatMap(([source, n]) => Array.from({ length: n }, () => ({ source })));

  test('by first source in its words, most first, ties in SIP_SOURCES order', () => {
    assert.equal(F.suggestedHeaderText(rows(['candidate', 5], ['gap', 2], ['flow', 1])), 'Suggested (8: candidate 5 · gap 2 · flow 1)');
    assert.equal(F.suggestedHeaderText(rows(['gap', 1], ['earnings', 1])), 'Suggested (2: earnings 1 · gap 1)');
    assert.equal(F.suggestedHeaderText(rows(['daily_five', 1], ['idea', 2])), 'Suggested (3: Idea Engine 2 · Daily Five 1)', 'SOURCE_WORD, never the raw key');
    assert.equal(F.suggestedHeaderText(rows(['setup_screen', 1], ['user', 1])), 'Suggested (2: you 1 · setup screen 1)', 'a tie: SIP_SOURCES order');
    assert.equal(F.suggestedHeaderText([]), 'Suggested (0)');
  });
});
