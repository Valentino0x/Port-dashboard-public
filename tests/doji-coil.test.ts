import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import { DEFAULT_CONFIG as cfg } from '../src/scans/doji-coil/config';
import { isCoil, isDoji, resolve } from '../src/scans/doji-coil/signals';
import { toMonthly, toTwoDay, toWeekly } from '../src/scans/doji-coil/resample';
import { FIXTURE_SYMBOLS, makeFixtureBars } from '../src/scans/doji-coil/fixture';
import { scan } from '../src/scans/doji-coil/scan';
import { withDevelopingBar } from '../src/scans/doji-coil/bars';
import { renderPage } from '../src/scans/doji-coil/render';

const bar = (open: number, high: number, low: number, close: number, date = '2026-09-01'): DailyBar =>
  ({ date, open, high, low, close, volume: 1 });

// Filler bars: clear directional bodies so they're never doji, never inside.
function filler(n: number, start = 100): DailyBar[] {
  const out: DailyBar[] = [];
  let p = start;
  for (let i = 0; i < n; i++) {
    const o = p, c = p + 2;
    out.push(bar(o, c + 1, o - 1, c));
    p = c;
  }
  return out;
}

const dojiDetector = (bars: DailyBar[], i: number) => isDoji(bars, i, cfg, null);

test('doji: body <= 10% of range', () => {
  assert.equal(isDoji([bar(100, 104, 96, 100.3)], 0, cfg, null), true);
  assert.equal(isDoji([bar(100, 104, 96, 102)], 0, cfg, null), false);
});

test('doji: ATR range filter rejects micro bars when ATR exists', () => {
  const atrArr = [NaN, 10];
  const bars = [bar(100, 110, 90, 105), bar(105, 106, 104, 105.05)];
  assert.equal(isDoji(bars, 1, cfg, atrArr), false);
  assert.equal(isDoji(bars, 1, cfg, null), true);
});

test('coil: NR4 inside bar', () => {
  const b = [bar(100, 110, 90, 105), bar(105, 112, 95, 98), bar(98, 108, 92, 104), bar(104, 106, 102, 103)];
  assert.equal(isCoil(b, 3, cfg), true);
});

test('resolve: pattern on current bar -> Watch', () => {
  const b = [...filler(10), bar(120, 124, 116, 120.2)];
  assert.equal(resolve(b, dojiDetector, cfg).state, 'Watch');
});

test('resolve: close above pattern high on next bar -> Trigger', () => {
  const b = [...filler(10), bar(120, 124, 116, 120.2), bar(121, 127, 120, 126)];
  const r = resolve(b, dojiDetector, cfg);
  assert.equal(r.state, 'Trigger');
  assert.equal(r.hi, 124);
  assert.equal(r.lo, 116);
});

test('resolve: trigger then retest into range holding above low -> Pullback', () => {
  const b = [...filler(10), bar(120, 124, 116, 120.2), bar(121, 127, 120, 126), bar(126, 127, 123, 124.5)];
  assert.equal(resolve(b, dojiDetector, cfg).state, 'Pullback');
});

test('resolve: trigger bar then a bar holding above the high stays Trigger', () => {
  const b = [...filler(10), bar(120, 124, 116, 120.2), bar(121, 127, 120, 126), bar(126, 129, 125, 128)];
  assert.equal(resolve(b, dojiDetector, cfg).state, 'Trigger');
});

test('resolve: close below pattern low invalidates', () => {
  const b = [...filler(10), bar(120, 124, 116, 120.2), bar(120, 121, 112, 113)];
  assert.equal(resolve(b, dojiDetector, cfg).state, null);
});

test('resolve: unresolved watch expires', () => {
  const d = bar(120, 124, 116, 120.2);
  const flat = () => bar(120, 123, 117, 121.5); // inside doji range, not a doji itself
  const b = [...filler(10), d, flat(), flat(), flat(), flat()];
  assert.equal(resolve(b, dojiDetector, cfg).state, null);
});

test('two-day resample anchors from the end', () => {
  const days = ['2026-09-10', '2026-09-11', '2026-09-14', '2026-09-15', '2026-09-16'];
  const b = days.map((t, i) => bar(i, i + 1, i - 1, i + 0.5, t));
  const two = toTwoDay(b);
  assert.equal(two.length, 3);
  assert.equal(two[two.length - 1].n, 2);   // newest two sessions pair together
  assert.equal(two[two.length - 1].date, '2026-09-15');
  assert.equal(two[0].n, 1);                // the odd bar falls at the oldest end
});

test('weekly and monthly keys', () => {
  const days = ['2026-09-11', '2026-09-14', '2026-09-18', '2026-09-21', '2026-10-01'];
  const b = days.map((t) => bar(10, 12, 8, 11, t));
  assert.equal(toWeekly(b).length, 4);   // W37, W38, W39, W40
  assert.equal(toMonthly(b).length, 2);
});

test('developing bar is rebuilt from intraday bars newer than the cache', () => {
  const daily = [bar(10, 12, 8, 11, '2026-09-17')];
  const intraday = [
    bar(11, 11.5, 10.8, 11.2, '2026-09-17'),
    bar(11.2, 12.5, 11.0, 12.0, '2026-09-18'),
    bar(12.0, 12.2, 11.6, 11.9, '2026-09-18'),
  ];
  const out = withDevelopingBar(daily, intraday);
  assert.equal(out.length, 2);
  assert.deepEqual(out[1], { date: '2026-09-18', open: 11.2, high: 12.5, low: 11.0, close: 11.9, volume: 2 });
  assert.equal(withDevelopingBar(daily, intraday.slice(0, 1)).length, 1);
});

test('scan over the fixture reproduces the sculpted states', async () => {
  const result = await scan({ symbols: FIXTURE_SYMBOLS, getBars: makeFixtureBars(), config: { dailyBarsBack: 450 } });
  const row = (s: string) => result.rows.find((r) => r.symbol === s);
  assert.equal(result.asOf, '2026-09-18');
  assert.equal(result.errors.length, 0);
  assert.ok(row('IAG')?.doji.some((s) => s.tf === 'WK' && s.state === 'Trigger'), 'IAG weekly doji trigger');
  assert.ok(row('CAT')?.doji.some((s) => s.tf === '2D' && s.state === 'Pullback'), 'CAT 2D doji pullback');
  assert.ok(row('SEI')?.doji.some((s) => s.tf === 'MO' && s.state === 'Watch'), 'SEI monthly doji watch');
  assert.ok(row('MO')?.coil.some((s) => s.tf === '2D' && s.state === 'Watch'), 'MO 2D coil watch');
  // Strongest signals sort first, and rows carry a rank the UI can rely on.
  for (let i = 1; i < result.rows.length; i++) assert.ok(result.rows[i - 1].rank >= result.rows[i].rank);
  // Top row carries a Trigger on the highest timeframe present in the fixture.
  const top = [...result.rows[0].doji, ...result.rows[0].coil];
  assert.ok(top.some((s) => s.state === 'Trigger'), 'top row is a Trigger');
  // The HTML report renders every row.
  const html = renderPage(result);
  for (const r of result.rows) assert.ok(html.includes(`<td class="sym">${r.symbol}</td>`));
});
