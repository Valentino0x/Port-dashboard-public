/**
 * The Playbook Phase 2 frontend's pure helpers: the chart model (payload →
 * lightweight-charts series, markers and lines), the Review Inbox's keyboard
 * map, and the trade text rules (net never bare, prices as stored, ET times).
 * Also the entry form's "nothing written yet" rule (Phase 3: a server
 * pre-fill isn't writing). No React, no DOM, no network.
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ChartPanel, ChartMarker, TradeReview } from '../frontend/src/components/playbook/tradeTypes';
import type { PlaybookEntry } from '../frontend/src/components/playbook/types';

// One test loads src/playbook/chart (its note strings, which the UI must
// recognise); a scratch DB comes first, so no import can reach the live one.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-playbook-ui-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

let model: typeof import('../frontend/src/components/playbook/chartModel');
let keys: typeof import('../frontend/src/components/playbook/inboxKeys');
let text: typeof import('../frontend/src/components/playbook/tradeText');
let types: typeof import('../frontend/src/components/playbook/tradeTypes');
let draftMod: typeof import('../frontend/src/components/playbook/reviewDraft');
let values: typeof import('../frontend/src/components/playbook/entryValues');

before(async () => {
  values = await import('../frontend/src/components/playbook/entryValues');
  model = await import('../frontend/src/components/playbook/chartModel');
  keys = await import('../frontend/src/components/playbook/inboxKeys');
  text = await import('../frontend/src/components/playbook/tradeText');
  types = await import('../frontend/src/components/playbook/tradeTypes');
  draftMod = await import('../frontend/src/components/playbook/reviewDraft');
});

const marker = (m: Partial<ChartMarker>): ChartMarker => ({
  time: '2026-11-20T09:40', leg_key: 'E|1|NVDA|long|f1', side: 'buy', effect: 'open', action: 'buy',
  quantity: 200, price: 145.2, on_scale: true, count: 1, text: 'B 200 @145.20', ...m,
});

function panel(p: Partial<ChartPanel> = {}): ChartPanel {
  return {
    id: 'm5',
    series: {
      time: ['2026-11-20T09:35', '2026-11-20T09:40', '2026-11-20T09:45'],
      open: [145, 145.1, 146],
      high: [145.5, 146.2, 147.3],
      low: [144.8, 145, 145.9],
      close: [145.1, 146, 147.1],
      volume: [1000, 2000, 1500],
    },
    studies: { vwap: [145.1, null, 145.9] },
    markers: [],
    unplaced: 0,
    lines: [],
    focus: null,
    source: 'cache',
    ...p,
  };
}

describe('chart model', () => {
  test('bar times: intraday ET wall clock plotted as if UTC, daily at UTC midnight', () => {
    assert.equal(model.toChartTime('2026-11-20T09:30'), Date.UTC(2026, 10, 20, 9, 30) / 1000);
    assert.equal(model.toChartTime('2026-11-20'), Date.UTC(2026, 10, 20) / 1000);
  });

  test('candles keep every bar index: one with no prices is whitespace, so focus stays aligned', () => {
    const p = panel();
    (p.series.close as (number | null)[])[1] = null; // a JSON NaN arrives as null
    const m = model.buildChartModel(p);
    assert.equal(m.bars.length, 3);
    assert.ok('close' in m.bars[0]);
    assert.deepEqual(m.bars[1], { time: model.toChartTime('2026-11-20T09:40') });
    assert.equal(m.intraday, true);
    assert.equal(m.problem, null);
  });

  test('studies drop their nulls (never NaN); absent studies are left out', () => {
    const m = model.buildChartModel(panel());
    assert.deepEqual(m.studies.map((s) => s.key), ['vwap']);
    assert.deepEqual(m.studies[0].points.map((x) => x.value), [145.1, 145.9]);
    assert.equal(m.studies[0].color, '#f472b6');
  });

  test('markers: on-scale buys sit under their price, sells over it; off-scale ones above/below the bar', () => {
    const m = model.buildChartModel(panel({
      markers: [
        marker({ time: '2026-11-20T09:45', side: 'sell', effect: 'close', action: 'sell', price: 147.1, text: 'S 200 @147.10' }),
        marker({}),
        marker({ time: '2026-11-20T09:40', leg_key: 'E|1|NVDA 261120C150|short|f2', side: 'sell', action: 'sell_to_open', price: 3.1, on_scale: false, text: 'STO 2 C150 @3.10' }),
        marker({ time: '2026-11-20T09:45', side: 'buy', action: 'exercised', price: null, on_scale: true, text: 'EX 1' }),
      ],
    }));
    assert.deepEqual(m.markers.map((x) => x.time), [...m.markers.map((x) => x.time)].sort((a, b) => a - b), 'sorted by time');
    const at = m.markers.filter((x) => x.position === 'atPriceBottom' || x.position === 'atPriceTop');
    assert.deepEqual(at.map((x) => [x.position, 'price' in x ? x.price : null]), [['atPriceBottom', 145.2], ['atPriceTop', 147.1]]);
    const off = m.markers.filter((x) => x.position === 'aboveBar' || x.position === 'belowBar');
    assert.deepEqual(off.map((x) => [x.position, 'price' in x]), [['aboveBar', false], ['belowBar', false]], 'no price when off scale or null');
    const buy = m.markers.find((x) => x.position === 'atPriceBottom')!;
    assert.equal(buy.shape, 'arrowUp');
    assert.equal(buy.color, model.BUY_COLOR);
    const sell = m.markers.find((x) => x.position === 'atPriceTop')!;
    assert.equal(sell.shape, 'arrowDown');
    assert.equal(sell.color, model.SELL_COLOR);
  });

  test('a marker at its price drops " @price" from its label (it printed on the other fill\'s level); off-scale ones keep it', () => {
    // A losing /ES long: bought 7111.75, sold 7097.00 one bar later.
    const m = model.buildChartModel(panel({
      markers: [
        marker({ time: '2026-11-20T09:40', quantity: 1, price: 7111.75, text: 'B 1 @7111.75' }),
        marker({ time: '2026-11-20T09:45', side: 'sell', effect: 'close', action: 'sell', quantity: 1, price: 7097, text: 'S 1 @7097.00' }),
        marker({ time: '2026-11-20T09:35', leg_key: 'E|1|NVDA 261120C150|long|f3', action: 'buy_to_open', price: 3.1, on_scale: false, text: 'BTO 2 C150 @3.10' }),
        marker({ time: '2026-11-20T09:45', action: 'exercised', price: null, on_scale: true, text: 'EX 1' }),
      ],
    }));
    assert.deepEqual(m.markers.map((x) => [x.position, x.text]), [
      ['belowBar', 'BTO 2 C150 @3.10'],
      ['atPriceBottom', 'B 1'],
      ['atPriceTop', 'S 1'],
      ['belowBar', 'EX 1'],
    ]);
    assert.equal(model.onScaleLabel('STC 5 C180 @3.10'), 'STC 5 C180');
    assert.equal(model.onScaleLabel('B 0.5 @0.0062495'), 'B 0.5');
    assert.equal(model.onScaleLabel('S ×3'), 'S ×3', 'a merged marker has no price in its text');
    assert.equal(model.buildChartModel(panel({ markers: [marker({})] }), { labels: false }).markers[0].text, '', 'mini: no label at all');
  });

  test('volume: an index series (every bar 0) has none, so no volume pane is drawn', () => {
    assert.equal(model.buildChartModel(panel()).hasVolume, true);
    const index = panel();
    index.series.volume = [0, 0, 0];
    assert.equal(model.buildChartModel(index).hasVolume, false);
    const gaps = panel();
    (gaps.series.volume as (number | null)[]) = [null, 0, null];
    assert.equal(model.buildChartModel(gaps).hasVolume, false, 'nulls read as no volume');
  });

  test('fills outside the view: the panel\'s unplaced plus any marker whose time has no bar', () => {
    const m = model.buildChartModel(panel({ unplaced: 2, markers: [marker({}), marker({ time: '2026-11-20T16:05', count: 3 })] }));
    assert.equal(m.markers.length, 1);
    assert.equal(m.outside, 5);
  });

  test('lines: stop red dashed, target green dashed, averages grey dotted, day levels dotted; mini keeps stop / target only, unlabelled', () => {
    const lines: ChartPanel['lines'] = [
      { price: 144, kind: 'stop', label: 'stop', underlying_level: false },
      { price: 150, kind: 'target', label: 'target', underlying_level: false },
      { price: 145.2, kind: 'entry', label: 'avg in', underlying_level: false },
      { price: 146.5, kind: 'pdh', label: 'PDH', underlying_level: false },
    ];
    const full = model.buildChartModel(panel({ lines }));
    assert.deepEqual(full.lines.map((l) => [l.kind, l.style, l.title]), [
      ['stop', 'dashed', 'stop'], ['target', 'dashed', 'target'], ['entry', 'dotted', 'avg in'], ['pdh', 'dotted', 'PDH'],
    ]);
    assert.equal(full.lines[0].color, '#ef4444');
    assert.equal(full.lines[1].color, '#22c55e');
    const mini = model.buildChartModel(panel({ lines, markers: [marker({})] }), { labels: false, lines: 'trade' });
    assert.deepEqual(mini.lines.map((l) => [l.kind, l.title]), [['stop', ''], ['target', '']]);
    assert.equal(mini.markers[0].text, '');
  });

  test('focus is clamped to the bars and padded a little; none means fit everything', () => {
    assert.equal(model.buildChartModel(panel()).focus, null);
    assert.deepEqual(model.buildChartModel(panel({ focus: { from: 1, to: 9 } })).focus, { from: 0, to: 4 });
    // A wide view keeps about a tenth of it free on the right (the trade on the newest daily bar clears the line tags).
    const wide = (n: number) => ({ time: Array.from({ length: n }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10)), open: Array(n).fill(1), high: Array(n).fill(2), low: Array(n).fill(0.5), close: Array(n).fill(1.5), volume: Array(n).fill(0) });
    assert.deepEqual(model.buildChartModel(panel({ id: 'daily', series: wide(100), focus: { from: 0, to: 99 } })).focus, { from: -1, to: 109 });
  });

  test('bar times out of order are reported, not handed to the chart (it would throw)', () => {
    const p = panel();
    p.series.time = ['2026-11-20T09:40', '2026-11-20T09:35', '2026-11-20T09:45'];
    assert.match(model.buildChartModel(p).problem ?? '', /out of order/);
  });

  test('price precision follows the contract: /6J at 0.0062495 needs 7 decimals', () => {
    assert.equal(model.pricePrecision(145.2), 2);
    assert.equal(model.pricePrecision(4.0266), 3);
    assert.equal(model.pricePrecision(0.0062495), 7);
    assert.equal(model.pricePrecision(null), 2);
  });

  test('which panel opens: the asked one, else the default, else the first with bars; the mini needs bars', () => {
    const empty = panel({ id: 'm1', series: { time: [], open: [], high: [], low: [], close: [], volume: [] }, source: 'missing' });
    const payload = { default_panel: 'm5', panels: { m1: empty, daily: panel({ id: 'daily' }) } };
    const order = ['m1', 'm5', 'daily', 'weekly'] as const;
    assert.equal(model.initialPanel(payload, order), 'daily');
    assert.equal(model.initialPanel(payload, order, 'm1'), 'm1');
    assert.equal(model.initialPanel({ ...payload, panels: { ...payload.panels, m5: panel() } }, order), 'm5');
    assert.equal(model.miniPanelId(payload, order), 'daily');
    assert.equal(model.miniPanelId({ default_panel: 'm5', panels: { m1: empty } }, order), null);
  });

  test('an intraday trade with no minute bars opens on its daily chart, as the thumbnail does (contract §9)', () => {
    // What buildTradeChart sends then: m1 and m5 present but empty ('missing'), default m5, daily with bars.
    const empty = (id: 'm1' | 'm5') => panel({ id, series: { time: [], open: [], high: [], low: [], close: [], volume: [] }, source: 'missing' });
    const order = ['m1', 'm5', 'daily', 'weekly'] as const;
    const payload = { default_panel: 'm5', panels: { m1: empty('m1'), m5: empty('m5'), daily: panel({ id: 'daily' }) } };
    assert.equal(model.initialPanel(payload, order), 'daily');
    assert.equal(model.initialPanel(payload, order), model.miniPanelId(payload, order), 'the full chart and the thumbnail agree');
    assert.equal(model.initialPanel(payload, order, 'm5'), 'm5', 'a panel the reader picked stays picked, bars or not');
    const none = { default_panel: 'm5', panels: { m1: empty('m1'), m5: empty('m5') } };
    assert.equal(model.initialPanel(none, order), 'm5', 'nothing has bars: the default, with its "no bars" message');
    assert.equal(model.initialPanel({ default_panel: 'daily', panels: { m1: empty('m1') } }, order), 'm1', 'no default panel at all: the first there is');
    assert.equal(model.initialPanel({ default_panel: 'm5', panels: {} }, order), null);
  });

  test('an uncharted trade says why it has no chart, not the TradeStation or premium-stop note listed before it', async () => {
    const C = await import('../src/playbook/chart');
    assert.deepEqual([...model.DRAWING_NOTES], [C.C19_NOTE, C.UNDERLYING_NOTE], 'the frontend copies the backend\'s exact strings');
    for (const n of model.DRAWING_NOTES) assert.doesNotMatch(n, /\(C\d+\)/, 'the owner reads these: no contract tags');
    // The backend's order: C19 (a TradeStation leg), the premium-stop note (a review stop on an option), then the reason.
    const fop = C.chartSymbolFor('/LOX26_P95', 'option').note!;
    const nymex = C.chartSymbolFor('/CLX26', 'future').note!;
    const unread = C.chartSymbolFor('NOTANOPTION', 'option').note!;
    for (const n of [fop, nymex, unread]) assert.ok(n && !model.DRAWING_NOTES.includes(n), `a reason note: ${n}`);
    assert.equal(model.unchartedReason([C.C19_NOTE, C.UNDERLYING_NOTE, fop]), fop);
    assert.equal(model.unchartedReason([C.C19_NOTE, nymex]), nymex);
    assert.equal(model.unchartedReason([C.UNDERLYING_NOTE, unread]), unread);
    assert.equal(model.unchartedReason([unread, C.C19_NOTE]), unread, 'whatever the order');
    assert.equal(model.unchartedReason([C.C19_NOTE]), 'nothing to chart for this trade');
    assert.equal(model.unchartedReason([]), 'nothing to chart for this trade');
  });

  test('the chart is asked for again when the review\'s stop or target changes, and only then', () => {
    const rev = (planned_stop: number | null, planned_target: number | null) => model.chartRevOf({ review: { planned_stop, planned_target } });
    assert.equal(model.chartRevOf({ review: null }), rev(null, null), 'no review reads as no stop and no target');
    assert.notEqual(rev(143.5, null), rev(null, null));
    assert.notEqual(rev(143.5, null), rev(143.25, null));
    assert.notEqual(rev(143.5, null), rev(null, 143.5), 'a stop is not a target');
    assert.notEqual(rev(143.5, 150), rev(143.5, null));
    assert.equal(rev(143.5, 150), rev(143.5, 150));
  });
});

describe('inbox keyboard', () => {
  const body = { tagName: 'BODY' };
  const ev = (key: string, target: unknown = body, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean; repeat: boolean }> = {}) =>
    ({ key, target, ctrlKey: false, metaKey: false, altKey: false, repeat: false, ...mods });

  test('the keys map to their actions', () => {
    assert.deepEqual(keys.inboxKeyAction(ev('j')), { kind: 'next' });
    assert.deepEqual(keys.inboxKeyAction(ev('k')), { kind: 'prev' });
    assert.deepEqual(keys.inboxKeyAction(ev('1')), { kind: 'grade', grade: 'A' });
    assert.deepEqual(keys.inboxKeyAction(ev('2')), { kind: 'grade', grade: 'B' });
    assert.deepEqual(keys.inboxKeyAction(ev('3')), { kind: 'grade', grade: 'C' });
    assert.deepEqual(keys.inboxKeyAction(ev('p')), { kind: 'promote' });
    assert.deepEqual(keys.inboxKeyAction(ev('s')), { kind: 'stop' });
    assert.deepEqual(keys.inboxKeyAction(ev('d')), { kind: 'dismiss' });
    assert.deepEqual(keys.inboxKeyAction(ev('Enter')), { kind: 'open' });
    assert.deepEqual(keys.inboxKeyAction(ev('J')), { kind: 'next' }, 'caps lock still moves');
    assert.equal(keys.inboxKeyAction(ev('x')), null);
    assert.equal(keys.inboxKeyAction(ev('4')), null);
  });

  test('never while typing: inputs, text areas, selects and editable regions', () => {
    for (const target of [{ tagName: 'INPUT' }, { tagName: 'TEXTAREA' }, { tagName: 'SELECT' }, { tagName: 'DIV', isContentEditable: true }, { tagName: 'input' }]) {
      for (const key of ['j', 'k', '1', 'p', 's', 'd', 'Enter']) {
        assert.equal(keys.inboxKeyAction(ev(key, target)), null, `${key} in ${JSON.stringify(target)}`);
      }
    }
  });

  test('Esc leaves a field, and does nothing outside one', () => {
    assert.deepEqual(keys.inboxKeyAction(ev('Escape', { tagName: 'INPUT' })), { kind: 'blur' });
    assert.deepEqual(keys.inboxKeyAction(ev('Escape', { tagName: 'TEXTAREA' })), { kind: 'blur' });
    assert.equal(keys.inboxKeyAction(ev('Escape')), null);
  });

  test('never with ctrl / meta / alt held (Ctrl+S, Ctrl+V, the browser\'s own shortcuts)', () => {
    for (const mods of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      for (const key of ['j', '1', 's', 'd', 'p', 'Enter', 'Escape']) assert.equal(keys.inboxKeyAction(ev(key, body, mods)), null, `${key} ${JSON.stringify(mods)}`);
    }
  });

  test('Enter on a focused button, link or other control is the control\'s (it activates); letters still work there', () => {
    for (const target of [
      { tagName: 'BUTTON' }, { tagName: 'button' }, { tagName: 'A' }, { tagName: 'SUMMARY' },
      { tagName: 'DIV', attrs: { role: 'button' } }, { tagName: 'SPAN', attrs: { role: 'Checkbox ' } }, { tagName: 'LI', attrs: { role: 'tab' } },
    ]) {
      assert.equal(keys.inboxKeyAction(ev('Enter', target)), null, `Enter on ${JSON.stringify(target)}`);
    }
    assert.deepEqual(keys.inboxKeyAction(ev('j', { tagName: 'BUTTON' })), { kind: 'next' });
    assert.deepEqual(keys.inboxKeyAction(ev('1', { tagName: 'BUTTON' })), { kind: 'grade', grade: 'A' });
    assert.deepEqual(keys.inboxKeyAction(ev('d', { tagName: 'A' })), { kind: 'dismiss' });
  });

  test('Enter on the marked card header opens the selected trade (no re-click re-selecting an old card); on the page itself too', () => {
    const header = { tagName: 'BUTTON', attrs: { [keys.INBOX_OPEN_ATTR]: '' } };
    assert.deepEqual(keys.inboxKeyAction(ev('Enter', header)), { kind: 'open' });
    assert.deepEqual(keys.inboxKeyAction(ev('Enter')), { kind: 'open' }, 'focus on the body');
    assert.deepEqual(keys.inboxKeyAction(ev('Enter', { tagName: 'DIV' })), { kind: 'open' }, 'a plain element');
    assert.deepEqual(keys.inboxKeyAction(ev('Enter', {})), { kind: 'open' }, 'the window itself');
    assert.equal(keys.inboxKeyAction(ev('Enter', header, { repeat: true })), null, 'held: once per press');
    // A DOM element answers through getAttribute.
    const el = { tagName: 'BUTTON', getAttribute: (n: string) => (n === 'data-inbox-open' ? '' : null) };
    assert.deepEqual(keys.inboxKeyAction(ev('Enter', el)), { kind: 'open' });
    assert.equal(keys.opensOnEnter({ tagName: 'BUTTON', getAttribute: () => null }), false);
    assert.equal(keys.isInteractiveTarget({ tagName: 'DIV', getAttribute: (n: string) => (n === 'role' ? 'link' : null) }), true);
    assert.equal(keys.isInteractiveTarget(null), false);
  });

  test('a held key repeats only j / k: grading, dismissing, promoting and opening fire once per press', () => {
    assert.deepEqual(keys.inboxKeyAction(ev('j', body, { repeat: true })), { kind: 'next' });
    assert.deepEqual(keys.inboxKeyAction(ev('K', body, { repeat: true })), { kind: 'prev' });
    for (const key of ['1', '2', '3', 'd', 'D', 'p', 's', 'Enter']) {
      assert.notEqual(keys.inboxKeyAction(ev(key)), null, `${key} fires on the first press`);
      assert.equal(keys.inboxKeyAction(ev(key, body, { repeat: true })), null, `${key} held`);
      assert.equal(keys.inboxKeyAction(ev(key, { tagName: 'BUTTON' }, { repeat: true })), null, `${key} held on a button`);
    }
    assert.equal(keys.inboxKeyAction(ev('Escape', { tagName: 'INPUT' }, { repeat: true })), null);
  });

  test('a key name that is also an object property is no action', () => {
    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) assert.equal(keys.inboxKeyAction(ev(key)), null, key);
  });

  test('isTypingTarget reads plain objects safely', () => {
    assert.equal(keys.isTypingTarget(null), false);
    assert.equal(keys.isTypingTarget({}), false, 'the window itself has no tagName');
    assert.equal(keys.isTypingTarget({ tagName: 'TEXTAREA' }), true);
  });
});

describe('trade text', () => {
  test('fmtPrice is the backend\'s, copied verbatim: the contract\'s five examples', () => {
    assert.equal(types.fmtPrice(145.2), '145.20');
    assert.equal(types.fmtPrice(2.455), '2.455');
    assert.equal(types.fmtPrice(4.0266666667), '4.0267');
    assert.equal(types.fmtPrice(0.0062495), '0.0062495');
    assert.equal(types.fmtPrice(0), '0.00');
    assert.equal(types.fmtPrice(Number.NaN), '—');
  });

  test('etWall: UTC → ET wall clock on EST and EDT dates; the bare date when there is no time', () => {
    assert.equal(text.etWall('2026-11-20T14:41:00.000Z'), '2026-11-20 09:41');
    assert.equal(text.etWall('2026-07-01T20:00:00.000Z'), '2026-07-01 16:00');
    assert.equal(text.etWall('2026-11-20T04:30:00.000Z'), '2026-11-19 23:30');
    assert.equal(text.etWall(null, '2026-11-20'), '2026-11-20');
  });

  test('holdText', () => {
    assert.equal(text.holdText(45), '45m');
    assert.equal(text.holdText(60), '1h');
    assert.equal(text.holdText(190), '3h 10m');
    assert.equal(text.holdText(2 * 1440 + 240), '2d 4h');
    assert.equal(text.holdText(null), '');
  });

  test('net is never bare: the exercised flag carries the suffix and its title', () => {
    assert.equal(text.isExercised({ flags: ['exercised'] }), true);
    assert.equal(text.isExercised({ flags: ['expiry_assumed'] }), false);
    assert.equal(text.EXERCISED_SUFFIX, '+ exercise not counted');
    assert.equal(text.EXERCISED_TITLE, 'Exercised or assigned contracts are left out; check the statement.');
  });

  test('a linked entry\'s net waits for its trade\'s flags: never bare before they load, nor when they failed', () => {
    const linked = { trade_key: 'E|1|META 260427C675|long|f1', net_pnl: 900 };
    const other = { trade_key: 'E|1|NVDA|long|f2', net_pnl: 120 };
    const manual = { trade_key: null, net_pnl: 50 };
    const ex = new Set([linked.trade_key]);
    assert.equal(text.entryNetOf(linked, null, false), 'checking');
    assert.equal(text.entryNetOf(linked, null, true), 'unchecked');
    assert.equal(text.entryNetOf(linked, ex, false), 'exercised');
    assert.equal(text.entryNetOf(linked, ex, true), 'exercised', 'a set already in outlives a failed reload');
    assert.equal(text.entryNetOf(other, ex, false), 'plain');
    assert.equal(text.entryNetOf(manual, null, false), 'plain', 'an unlinked entry has no trade to wait for');
    assert.equal(text.entryNetOf(manual, null, true), 'plain');
    assert.equal(text.entryNetOf({ trade_key: linked.trade_key, net_pnl: null }, null, false), 'none');
  });

  test('every risk note, flag, state and action has words', () => {
    for (const n of ['no_stop', 'stop_beyond_entry', 'typed_only', 'pnl_incomplete'] as const) assert.ok(text.RISK_NOTE_WORD[n]);
    for (const f of ['expiry_assumed', 'expiry_unverified', 'exercised', 'orphan_close', 'fees_unknown', 'manual_group'] as const) assert.ok(text.FLAG_WORD[f].label);
    assert.equal(text.STATE_WORD.history, 'history, not reviewed');
    // A history trade graded or given a setup, never marked reviewed: 'history, graded'; one word for a narrow column.
    assert.equal(text.stateLabel('history', { grade: 'B', setup_id: null }).text, 'history, graded');
    assert.equal(text.stateLabel('history', { grade: null, setup_id: 4 }).text, 'history, graded');
    assert.equal(text.stateLabel('history', { grade: null, setup_id: null }).text, 'history, not reviewed');
    assert.equal(text.stateLabel('history', null).short, 'history');
    assert.equal(text.stateLabel('reviewed', { grade: 'A', setup_id: 1 }).text, 'reviewed');
    assert.equal(text.ACTION_WORD.short, 'Sell short');
    assert.equal(text.ACTION_WORD.exercised, 'Exercised/assigned (check statement)');
    assert.equal(text.ORPHAN_REASON_WORD.missing, "its trade's key fill was changed by the broker");
    assert.equal(text.ORPHAN_REASON_WORD.leg, 'its trade was joined to another');
  });

  test('the stop field: premium stop for an option, typed risk $ for a multi-leg trade', () => {
    assert.deepEqual(text.stopFieldOf({ leg_count: 1, asset_type: 'equity' }), { field: 'planned_stop', label: 'stop' });
    assert.deepEqual(text.stopFieldOf({ leg_count: 1, asset_type: 'future' }), { field: 'planned_stop', label: 'stop' });
    assert.deepEqual(text.stopFieldOf({ leg_count: 1, asset_type: 'option' }), { field: 'planned_stop', label: 'premium stop' });
    assert.deepEqual(text.stopFieldOf({ leg_count: 2, asset_type: 'option' }), { field: 'planned_risk_usd', label: 'typed risk $' });
  });

  test('episode keys parse back into account, symbol and direction (an orphan has no trade to read)', () => {
    assert.deepEqual(text.parseEpisodeKey('E|10000001|/NQZ26|long|tradestation-1324150541-0'),
      { account_id: '10000001', symbol: '/NQZ26', direction: 'long', fill_id: 'tradestation-1324150541-0' });
    assert.deepEqual(text.parseEpisodeKey('E|20000002|NVDA  261120C00200000|short|schwab-126634340025'),
      { account_id: '20000002', symbol: 'NVDA  261120C00200000', direction: 'short', fill_id: 'schwab-126634340025' });
    assert.equal(text.parseEpisodeKey('X|1|NVDA|long|f'), null);
    assert.equal(text.parseEpisodeKey('E|1|NVDA|sideways|f'), null);
    assert.equal(text.parseEpisodeKey('E|1|NVDA'), null);
  });

  test('merge needs two or more trades of one account and underlying', () => {
    const t = (account_id: string, underlying: string) => ({ account_id, underlying });
    assert.equal(text.canMerge([t('1', 'NBIS')]), false);
    assert.equal(text.canMerge([t('1', 'NBIS'), t('1', 'NBIS')]), true);
    assert.equal(text.canMerge([t('1', 'NBIS'), t('2', 'NBIS')]), false);
    assert.equal(text.canMerge([t('1', 'NBIS'), t('1', 'SNOW')]), false);
  });

  test('a delivery reads like the statement line to check', () => {
    assert.equal(text.deliveryText({ side: 'sell', quantity: 900, symbol: 'META', price: 672.77, et_date: '2026-04-28' }),
      'Sold 900 META @672.77 on 2026-04-28: no stored opening fill; check the statement');
    assert.equal(text.deliveryText({ side: 'buy', quantity: 100, symbol: 'MU', price: 2.455, et_date: '2026-05-01' }),
      'Bought 100 MU @2.455 on 2026-05-01: no stored opening fill; check the statement');
  });

  test('typed numbers: blank clears, $ and commas are fine, anything else is refused', () => {
    assert.equal(text.parseNumberField(''), null);
    assert.equal(text.parseNumberField('  '), null);
    assert.equal(text.parseNumberField(' 1,234.5 '), 1234.5);
    assert.equal(text.parseNumberField('$12'), 12);
    assert.equal(text.parseNumberField('0.0062495'), 0.0062495);
    assert.equal(text.parseNumberField('abc'), undefined);
    assert.equal(text.parseNumberField('1.2.3'), undefined);
  });

  test('averages print as stored; a multi-leg trade has none', () => {
    assert.equal(text.avgText({ avg_entry: 145.2, avg_exit: 147.1 }), '145.20 → 147.10');
    assert.equal(text.avgText({ avg_entry: 0.0062495, avg_exit: null }), '0.0062495 → …');
    assert.equal(text.avgText({ avg_entry: null, avg_exit: null }), '—');
    assert.equal(text.usd2(2.1), '$2.10');
    assert.equal(text.usd2(1234.5), '$1,234.50');
  });

  test('P&L is signed and to the cent at any size (gross -$1,950 sat beside fees $192.00)', () => {
    assert.equal(text.pnlText(-1399.8), '-$1,399.80');
    assert.equal(text.pnlText(-1950), '-$1,950.00');
    assert.equal(text.pnlText(1234567.891), '+$1,234,567.89');
    assert.equal(text.pnlText(12.5), '+$12.50');
    assert.equal(text.pnlText(-0.4), '-$0.40');
    assert.equal(text.pnlText(0), '$0.00');
    assert.equal(text.pnlText(-0.004), '$0.00', 'rounds to no cents: no sign');
    assert.equal(text.pnlText(null), '—');
    assert.equal(text.pnlText(Number.NaN), '—');
  });

  test('an open trade\'s net is its unrealized on the mark, labelled open, never a bare $0.00', () => {
    const mark = { price: 7105, unrealized: -332.5, at: '2026-11-20T20:59:00.000Z' };
    assert.deepEqual(text.netPartsOf({ status: 'closed', net: -1399.8 }), [{ value: -1399.8, label: null }]);
    assert.deepEqual(text.netPartsOf({ status: 'closed', net: 0 }), [{ value: 0, label: null }], 'a closed scratch is $0.00');
    assert.deepEqual(text.netPartsOf({ status: 'open', net: 0, mark }), [{ value: -332.5, label: 'open' }]);
    assert.deepEqual(text.netPartsOf({ status: 'open', net: 0, mark: null }), [], 'no mark: "—"');
    assert.deepEqual(text.netPartsOf({ status: 'open', net: 0.001 }), [], 'an open leg (no mark) with nothing realized');
    assert.deepEqual(text.netPartsOf({ status: 'open', net: 120, mark }), [{ value: 120, label: 'realized' }, { value: -332.5, label: 'open' }],
      'a partial close keeps what it realized');
    assert.deepEqual(text.netPartsOf({ status: 'open', net: 120 }), [{ value: 120, label: 'realized' }]);
  });

  test('a setup\'s A grades: entries and trades apart, a linked entry\'s grade counted once', () => {
    const tr = (key: string, grade: 'A' | 'B' | null, entry_uid: string | null = null) => ({ key, entry_uid, review: grade ? { grade } : null });
    // The QA case: no entry, one trade reviewed A under the setup.
    assert.deepEqual(text.aGradeCounts([], [tr('T1', 'A')]), { entries: 0, trades: 1 });
    // One count, as the stats' "Grade A" row counts them, with how many are written up.
    assert.equal(text.aGradeText({ entries: 0, trades: 1 }), '1 A-grade trade');
    assert.equal(text.aGradeText({ entries: 2, trades: 6 }), '8 A-grade trades (2 written up)');
    assert.equal(text.aGradeText({ entries: 0, trades: 0 }), 'no A-grade trades');
    // A promoted trade: its entry reads the review's A, and the trade is in the setup's trades too.
    const entries = [
      { uid: 'e1', grade: 'A' as const, trade_key: 'T1' },
      { uid: 'e2', grade: 'A' as const, trade_key: null },
      { uid: 'e3', grade: 'B' as const, trade_key: 'T3' },
    ];
    const trades = [tr('T1', 'A', 'e1'), tr('T2', 'A'), tr('T3', 'B', 'e3'), tr('T4', null), tr('T5', 'A', 'e9')];
    assert.deepEqual(text.aGradeCounts(entries, trades), { entries: 2, trades: 2 }, 'T1 is e1; T2 and T5 (its entry not in this setup) are trades');
  });

  test('the inbox start-date box: filled on the first load and every reload, the person\'s typing kept', () => {
    // What ReviewInbox.load does: the ref is replaced at once, the updater runs at the next render.
    let shown = '';
    const load = (cutoff: string) => {
      const prev = shown;
      shown = cutoff;
      return (cur: string) => text.cutoffDraftAfterLoad(cur, prev, cutoff);
    };
    let draft = '';
    draft = load('2026-11-20')(draft);
    assert.equal(draft, '2026-11-20', 'the first load fills the blank box (it stayed mm/dd/yyyy)');
    draft = load('2026-11-20')(draft);
    assert.equal(draft, '2026-11-20', 'a reload');
    draft = load('2026-11-23')(draft);
    assert.equal(draft, '2026-11-23', 'untouched: another window moved the start');
    draft = '2026-11-01';
    draft = load('2026-11-23')(draft);
    assert.equal(draft, '2026-11-01', 'being edited: kept');
    draft = '';
    draft = load('2026-11-23')(draft);
    assert.equal(draft, '', 'half typed (a date input reads blank): kept');
    // Two loads before one render: each updater carries its own previous date.
    shown = '2026-11-20';
    const a = load('2026-11-21');
    const b = load('2026-11-22');
    assert.equal(b(a('2026-11-20')), '2026-11-22');
    assert.equal(text.cutoffChanged('2026-11-20', '2026-11-20'), false, 'no Set while it shows the saved start');
    assert.equal(text.cutoffChanged('2026-11-01', '2026-11-20'), true);
    assert.equal(text.cutoffChanged('', '2026-11-20'), false, 'a blank or half-typed box is not a date');
    assert.equal(text.cutoffChanged('2026-11', '2026-11-20'), false);
  });

  test('an orphan\'s account tag comes from a loaded trade of that account, else the id', () => {
    const loaded = [{ account_id: '10000001', account_tag: 'TS-R' }];
    assert.equal(text.accountTagOf('10000001', loaded), 'TS-R');
    assert.equal(text.accountTagOf('99', loaded), '99');
  });

  test('a page past the end (fewer trades after a dismiss or merge) goes back to the last one there is', () => {
    assert.equal(text.clampPage(1, 200, 200), 0, '210 → 200 trades on page 2: page 1, not "201–200 of 200"');
    assert.equal(text.clampPage(1, 201, 200), 1);
    assert.equal(text.clampPage(5, 450, 200), 2);
    assert.equal(text.clampPage(3, 0, 200), 0, 'no trades: page 1');
    assert.equal(text.clampPage(0, 0, 200), 0);
    assert.equal(text.clampPage(-1, 10, 200), 0);
  });
});

describe('review form state', () => {
  const review = (r: Partial<TradeReview> = {}): { review: TradeReview } => ({
    review: {
      trade_key: 'E|1|NVDA|long|f1', status: 'inbox' as const, grade: null, setup_id: null, setup_name: null,
      planned_stop: null, planned_target: null, planned_risk_usd: null, stop_source: null, note: null, tags: [],
      reviewed_at: null, created_at: '2026-11-20T21:00:00.000Z', updated_at: '2026-11-20T21:00:00.000Z', ...r,
    },
  });
  const fresh = (r: Partial<TradeReview> = {}) => new draftMod.ReviewDraft(draftMod.reviewValuesOf(review(r)));

  test('values come from the review; no review reads as empty', () => {
    assert.deepEqual(draftMod.reviewValuesOf({ review: null }), {
      planned_stop: '', planned_target: '', planned_risk_usd: '', note: '', grade: '', setup_id: '', tag_ids: [],
    });
    const v = draftMod.reviewValuesOf(review({ grade: 'B', setup_id: 7, planned_stop: 105.2, note: 'x', tags: [{ id: 3, name: 'patient', kind: 'good' }] }));
    assert.equal(v.grade, 'B');
    assert.equal(v.setup_id, '7');
    assert.equal(v.planned_stop, '105.2');
    assert.deepEqual(v.tag_ids, [3]);
  });

  test('a failed grade save stays unsaved on screen and Save sends it again (never a silent loss)', () => {
    const d = fresh();
    d.change('grade', 'A');
    const first = d.take(['grade']).send!;
    assert.deepEqual(first.patch, { grade: 'A' });
    assert.deepEqual(d.unsaved(), ['grade'], 'sent and unanswered is still unsaved');
    assert.deepEqual(d.answered(first.id, false), ['grade'], 'the failure puts it back');
    assert.equal(d.values.grade, 'A', 'the choice stays on screen');
    assert.deepEqual(d.unsaved(), ['grade']);
    // The trade answering a different save (or a reload) must not paint it as saved, nor undo it.
    d.adopt(draftMod.reviewValuesOf(review({ grade: null })));
    assert.equal(d.values.grade, 'A');
    // Save (take with no field named) resends it.
    const again = d.take().send!;
    assert.deepEqual(again.patch, { grade: 'A' });
    d.answered(again.id, true);
    assert.deepEqual(d.unsaved(), []);
  });

  test('a setup and tags that failed resend on Save too; clearing a choice sends null', () => {
    const d = fresh({ grade: 'B' });
    d.change('setup_id', '12');
    const s1 = d.take(['setup_id']).send!;
    d.change('tag_ids', [4, 9]);
    const s2 = d.take(['tag_ids']).send!;
    d.answered(s1.id, false);
    d.answered(s2.id, false);
    assert.deepEqual(d.take().send!.patch, { setup_id: 12, tag_ids: [4, 9] });
    const d2 = fresh({ grade: 'B', setup_id: 12 });
    d2.change('grade', '');
    d2.change('setup_id', '');
    assert.deepEqual(d2.take().send!.patch, { grade: null, setup_id: null });
  });

  test('a failure a later save already carries is not put back: the later one decides', () => {
    const d = fresh();
    d.change('grade', 'A');
    const a = d.take(['grade']).send!;
    d.change('grade', 'B');
    const b = d.take(['grade']).send!;
    assert.deepEqual(d.answered(a.id, false), [], 'A failed after B went out');
    assert.deepEqual(d.unsaved(), ['grade'], 'B is still unanswered');
    d.answered(b.id, true);
    assert.deepEqual(d.unsaved(), []);
    assert.equal(d.take().send, null, 'nothing to resend');
    // The other way round: A saved, B failed → B goes again.
    d.change('grade', 'A');
    const a2 = d.take(['grade']).send!;
    d.change('grade', 'C');
    const c2 = d.take(['grade']).send!;
    d.answered(a2.id, true);
    d.answered(c2.id, false);
    assert.deepEqual(d.take().send!.patch, { grade: 'C' });
  });

  test('a refused number stays unsent and unsaved while the other fields go', () => {
    const d = fresh();
    d.change('planned_stop', '1o5.2');
    d.change('note', 'chased it');
    const { send, refused } = d.take();
    assert.deepEqual(send!.patch, { note: 'chased it' });
    assert.deepEqual(refused, [{ field: 'planned_stop', raw: '1o5.2', why: 'not_number' }]);
    d.answered(send!.id, true);
    assert.deepEqual(d.unsaved(), ['planned_stop']);
    d.change('planned_risk_usd', '0');
    assert.deepEqual(d.take(['planned_risk_usd']).refused, [{ field: 'planned_risk_usd', raw: '0', why: 'not_positive' }]);
    d.change('planned_stop', '');
    d.change('planned_risk_usd', '$1,250');
    assert.deepEqual(d.take().send!.patch, { planned_stop: null, planned_risk_usd: 1250 }, 'cleared → null; $ and commas are fine');
  });

  test('server values fill only the fields that are neither unsent nor unanswered', () => {
    const d = fresh();
    d.change('note', 'typing…');
    d.change('grade', 'A');
    const g = d.take(['grade']).send!;
    d.adopt(draftMod.reviewValuesOf(review({ grade: 'C', note: 'old', planned_target: 150, tags: [{ id: 2, name: 'late', kind: 'bad' }] })));
    assert.equal(d.values.note, 'typing…', 'being typed');
    assert.equal(d.values.grade, 'A', 'sent, not answered');
    assert.equal(d.values.planned_target, '150');
    assert.deepEqual(d.values.tag_ids, [2]);
    d.answered(g.id, true);
    d.adopt(draftMod.reviewValuesOf(review({ grade: 'B' })));
    assert.equal(d.values.grade, 'B', 'answered: the server (another window, the inbox\'s 1/2/3) is taken again');
    const before = d.values;
    d.adopt(draftMod.reviewValuesOf(review({ grade: 'B', note: 'old' })));
    assert.equal(d.values.note, 'typing…');
    d.adopt(draftMod.reviewValuesOf(review({ grade: 'B' })));
    assert.equal(d.values, before, 'nothing new: the same object (no re-render)');
  });

  test('the error line: each refusal, then the failed fields grouped by error; the inbox says why a card stayed', () => {
    const label = { grade: 'grade', setup_id: 'setup', planned_stop: 'stop', planned_target: 'target', planned_risk_usd: 'typed risk $', tag_ids: 'tags', note: 'note' };
    assert.equal(draftMod.refusalText({ field: 'planned_stop', raw: '1o5.2', why: 'not_number' }, label), 'stop: "1o5.2" is not a number');
    assert.equal(draftMod.refusalText({ field: 'planned_risk_usd', raw: '0', why: 'not_positive' }, label), 'typed risk $ must be more than 0');
    assert.equal(draftMod.problemText({}, label), null);
    assert.equal(draftMod.problemText({
      note: { kind: 'failed', error: 'network error' },
      planned_stop: { kind: 'refused', text: 'stop: "1o5.2" is not a number' },
      grade: { kind: 'failed', error: 'network error' },
    }, label), 'stop: "1o5.2" is not a number · grade, note not saved: network error (Save sends them again)');
    assert.equal(draftMod.problemText({ setup_id: { kind: 'failed', error: 'HTTP 502' } }, label), 'setup not saved: HTTP 502 (Save sends it again)');
    assert.equal(draftMod.unsavedText('NVDA', ['stop'], 'graded B'),
      'NVDA not graded B: its stop is not saved. Fix or clear it, or press Save, then try again.');
    assert.equal(draftMod.unsavedText('NVDA', ['stop', 'note'], null),
      'Still on NVDA: its stop, note are not saved. Fix or clear them, or press Save, then try again.');
  });
});

// ── A New entry nobody has written in (EntryForm's Back discards it) ──

function entry(o: Partial<PlaybookEntry> = {}): PlaybookEntry {
  return {
    id: 1, uid: 'e1', title: 'Untitled entry', trade_key: null, setup_id: null, setup_name: null, setup_active: null,
    timeframe: null, session_date: '2026-11-24', grade: null, symbol: null, direction: null, net_pnl: null, r: null,
    image_count: 0, cover_image_url: null, tags: [], regime: null, created_at: '2026-11-24T13:00:00.000Z', updated_at: '2026-11-24T13:00:00.000Z',
    trade: null, trade_missing: false,
    big_picture: null, intraday_fundamentals: null, ta_long: null, ta_short: null, tape: null, intuition: null,
    trade_management: null, trade_review: null, trade_idea: null,
    manual_symbol: null, manual_direction: null, manual_opened_on: null, manual_closed_on: null, manual_net_pnl: null, manual_r: null,
    images: [], ...o,
  };
}

describe('new entry: untouched', () => {
  // What createEntry writes after 07:30 once the daily checklist has a section-A reading (Phase 3, C2).
  const BIG = '*From the morning checklist, 2026-11-24*\n\n- **Indexes vs 20 / 50 / 200-day:** SPY: 702.10 · 20d −1.0%';

  test('created with a pre-filled Big Picture and not edited: untouched, so Back discards it', () => {
    const created = entry({ big_picture: BIG });
    const loaded = values.entryValuesOf({ ...created }); // the form's first GET returns the same entry
    assert.equal(values.untouchedSince(loaded, values.entryValuesOf(created)), true);
    // The Phase 1 rule this replaces read the pre-fill as writing.
    assert.notEqual(loaded.big_picture.trim(), '');
  });

  test("editing the pre-fill, or writing anywhere else, is the trader's own", () => {
    const base = values.entryValuesOf(entry({ big_picture: BIG }));
    const changed: Partial<typeof base>[] = [
      { big_picture: `${BIG}\n\nVIX bid into the open` }, { tape: 'absorbed at 145' }, { title: 'NVDA opening range' },
      { grade: 'A' }, { setup_id: '3' }, { timeframe: 'intraday' }, { manual_symbol: 'NVDA' }, { manual_net_pnl: '120' },
    ];
    for (const c of changed) assert.equal(values.untouchedSince({ ...base, ...c }, base), false, JSON.stringify(c));
  });

  test('clearing the pre-fill, the default or a blank title, trailing whitespace and the session date are not writing', () => {
    const base = values.entryValuesOf(entry({ big_picture: BIG }));
    for (const c of [{ big_picture: '' }, { big_picture: `${BIG}\n` }, { title: '' }, { title: ' Untitled entry ' }, { session_date: '2026-11-20' }]) {
      assert.equal(values.untouchedSince({ ...base, ...c }, base), true, JSON.stringify(c));
    }
  });

  test('with nothing pre-filled (no checklist that day), any non-blank field is writing, as before', () => {
    const plain = values.entryValuesOf(entry());
    assert.equal(values.untouchedSince(plain, plain), true);
    assert.equal(values.untouchedSince({ ...plain, big_picture: 'range day' }, plain), false);
    assert.equal(values.untouchedSince({ ...plain, intuition: ' ' }, plain), true);
  });
});
