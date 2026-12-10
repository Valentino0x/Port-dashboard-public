import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toMonthlyBars, toWeeklyBars, xAverage } from '../src/ideas/indicators';
import { tagDirection, tenEmaTag, tenEmaTagMonthly, tenEmaTagWeekly } from '../src/ideas/setups/ten-ema';
import type { DailyBar, SetupScanner, TradeLevels } from '../src/ideas/types';

type Tf = 'daily' | 'weekly' | 'monthly';

/** Weekday dates from 2023-01-02, n of them. */
function weekdays(n: number): string[] {
  const out: string[] = [];
  const d = new Date('2023-01-02T12:00:00Z');
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/**
 * A steady trend that rides clear of the timeframe's 10 EMA band, then one
 * tag bar that opens a new period (so the developing week/month is just that
 * bar), runs back into the band and closes `closeVsEma` beyond the EMA.
 */
function trendThenTag(tf: Tf, dailyPct: number, days: number, closeVsEma: number): DailyBar[] {
  const ds = weekdays(days + 40);
  const opensPeriod = (i: number) =>
    tf === 'daily' ||
    (tf === 'weekly' ? new Date(`${ds[i]}T12:00:00Z`).getUTCDay() === 1 : ds[i].slice(0, 7) !== ds[i - 1].slice(0, 7));
  let last = days;
  while (!opensPeriod(last)) last++;
  const bars: DailyBar[] = [];
  let c = 100;
  for (let i = 0; i < last; i++) {
    const open = c;
    c *= 1 + dailyPct;
    bars.push({ date: ds[i], open, high: Math.max(open, c) * 1.002, low: Math.min(open, c) * 0.998, close: c, volume: 1e6 });
  }
  const series = tf === 'daily' ? bars : tf === 'weekly' ? toWeeklyBars(bars) : toMonthlyBars(bars);
  const ema = xAverage(series.map((b) => b.close), 10);
  const close = ema[ema.length - 1] * (1 + closeVsEma);
  bars.push({ date: ds[last], open: c, high: Math.max(c, close) * 1.001, low: Math.min(c, close) * 0.999, close, volume: 1e6 });
  return bars;
}

const SCANNERS: Record<Tf, { scanner: SetupScanner; dailyPct: number; days: number }> = {
  daily: { scanner: tenEmaTag, dailyPct: 0.01, days: 60 },
  weekly: { scanner: tenEmaTagWeekly, dailyPct: 0.004, days: 150 },
  monthly: { scanner: tenEmaTagMonthly, dailyPct: 0.001, days: 400 },
};

function assertBracket(levels: TradeLevels, dir: 'long' | 'short', what: string): void {
  const { entry, stop, target } = levels;
  assert.ok(entry !== null && stop !== null && target !== null, `${what}: full bracket`);
  if (dir === 'long') assert.ok(stop < entry && entry < target, `${what}: long bracket stop < entry < target (${stop} ${entry} ${target})`);
  else assert.ok(target < entry && entry < stop, `${what}: short bracket target < entry < stop (${target} ${entry} ${stop})`);
}

// The 2026-10-19 defect: direction came from the tag bar's close vs the EMA,
// so PLAY / BLDR — weeks under a falling EMA, then a rally that closed a few
// cents above it — were armed as longs. Direction must follow the EMA's slope.
for (const tf of ['daily', 'weekly', 'monthly'] as const) {
  const { scanner, dailyPct, days } = SCANNERS[tf];
  for (const [trend, dir, side] of [['falling', 'short', 'below'], ['rising', 'long', 'above']] as const) {
    for (const closeVsEma of [0.002, -0.002]) {
      const closes = closeVsEma > 0 ? 'above' : 'below';
      test(`${tf} tag into a ${trend} 10 EMA is a ${dir}, with the tag bar closing ${closes} the EMA`, () => {
        const bars = trendThenTag(tf, trend === 'falling' ? -dailyPct : dailyPct, days, closeVsEma);
        const hit = scanner.scan('TEST', bars);
        assert.ok(hit, 'the tag fires');
        assert.equal(hit.stats['direction'], dir);
        assert.equal(hit.stats['side'], side);
        assert.equal(tagDirection(bars, tf), dir);
        assertBracket(hit.levels, dir, 'levels');
        if (hit.levelsConfirm) assertBracket(hit.levelsConfirm, dir, 'confirm levels');
      });
    }
  }
}

test('the uptrend score bonus follows the slope, not the tag close', () => {
  // Same falling trend, tag closes on either side of the EMA: same score.
  const { dailyPct, days } = SCANNERS.daily;
  const above = tenEmaTag.scan('TEST', trendThenTag('daily', -dailyPct, days, 0.002));
  const below = tenEmaTag.scan('TEST', trendThenTag('daily', -dailyPct, days, -0.002));
  assert.ok(above && below);
  assert.equal(above.score, below.score);
});

test('tagDirection is null without a tag', () => {
  const { dailyPct, days } = SCANNERS.daily;
  const bars = trendThenTag('daily', dailyPct, days, 0.002).slice(0, -1); // still riding the trend
  assert.equal(tagDirection(bars, 'daily'), null);
});

// Direction follows the streak, so an HTF long can close well under its band.
// Through the stop: no band-edge limit (it would book an instant stop-out at
// the open), the confirm stop-entry carries the tag. Short of the stop: the
// limit stands, already marketable (it fills at the next open).
for (const tf of ['weekly', 'monthly'] as const) {
  const { scanner, dailyPct, days } = SCANNERS[tf];
  test(`${tf} long tag that closes through its stop has no limit bracket, only the confirm`, () => {
    const bars = trendThenTag(tf, dailyPct, days, -0.1);
    const hit = scanner.scan('TEST', bars);
    assert.ok(hit, 'the tag fires');
    assert.equal(hit.stats['direction'], 'long');
    assert.deepEqual(hit.levels, { entry: null, stop: null, target: null, riskReward: null });
    assert.ok(hit.levelsConfirm, 'the daily bar retested the band');
    assertBracket(hit.levelsConfirm, 'long', 'confirm levels');
    const close = bars[bars.length - 1].close;
    assert.ok(hit.levelsConfirm.stop! < close && close < hit.levelsConfirm.entry!, 'confirm brackets the close');
  });
  test(`${tf} long tag that closes under the band but over its stop keeps a marketable limit`, () => {
    const bars = trendThenTag(tf, dailyPct, days, -0.006);
    const hit = scanner.scan('TEST', bars);
    assert.ok(hit, 'the tag fires');
    assertBracket(hit.levels, 'long', 'levels');
    const close = bars[bars.length - 1].close;
    assert.ok(hit.levels.stop! < close && close < hit.levels.entry!, `stop < close < limit (${hit.levels.stop} ${close} ${hit.levels.entry})`);
  });
}

// The confirm entry needs a retest: the daily bar must overlap the band. A
// long that has fallen clean through its band has none (it used to arm a
// stop-entry 18% under NESR's monthly band).
for (const tf of ['weekly', 'monthly'] as const) {
  const { scanner, dailyPct, days } = SCANNERS[tf];
  test(`${tf} long tag whose latest daily bar sits wholly under the band has no plan at all`, () => {
    const bars = trendThenTag(tf, dailyPct, days, -0.1);
    const tag = bars[bars.length - 1];
    const next = new Date(`${tag.date}T12:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1); // the tag bar is a Monday / first weekday: same period
    const close = tag.close * 0.95;
    bars.push({ date: next.toISOString().slice(0, 10), open: close, high: close * 1.002, low: close * 0.998, close, volume: 1e6 });
    const hit = scanner.scan('TEST', bars);
    assert.ok(hit, 'the period still carries its tag');
    assert.equal(hit.stats['direction'], 'long');
    assert.deepEqual(hit.levels, { entry: null, stop: null, target: null, riskReward: null });
    assert.equal(hit.levelsConfirm, null);
  });
}

// A bar that gaps clean past the band isn't a touch, so a streak can cross
// sides without one. With fewer than the minimum streak on its final side the
// slope into the tag is ambiguous: the tag prints, with no plan to arm.
test('a daily tag whose streak crossed the band on a gap is ambiguous and has no plan', () => {
  const { dailyPct, days } = SCANNERS.daily;
  const bars = trendThenTag('daily', -dailyPct, days, 0).slice(0, -1); // weeks under a falling EMA
  const ds = weekdays(days + 60).filter((d) => d > bars[bars.length - 1].date);
  const emaNow = () => xAverage(bars.map((b) => b.close), 10).at(-1)!;
  const gapClose = emaNow() * 1.06;
  bars.push({ date: ds[0], open: gapClose, high: gapClose * 1.01, low: gapClose * 0.995, close: gapClose, volume: 1e6 });
  const ema = xAverage([...bars.map((b) => b.close), emaNow()], 10).at(-1)!;
  bars.push({ date: ds[1], open: ema * 1.01, high: ema * 1.012, low: ema * 0.995, close: ema, volume: 1e6 });
  const hit = tenEmaTag.scan('TEST', bars);
  assert.ok(hit, 'the tag still prints');
  assert.match(String(hit.stats['direction ambiguous']), /gap: only its last 1 of \d+ bars were above it/);
  assert.deepEqual(hit.levels, { entry: null, stop: null, target: null, riskReward: null });
});
