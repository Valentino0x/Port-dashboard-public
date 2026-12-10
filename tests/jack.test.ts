import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DailyBar } from '../src/ideas/types';
import { compileFormula, FormulaContext } from '../src/jack/formula';
import { alphaTrend, rsi } from '../src/jack/indicators';
import { BenchmarkCloses, computeRow, rankRows } from '../src/jack/metrics';
import { detectBarEvents, screenTransitionEvents } from '../src/jack/events';
import { compileScreen, evaluateScreen } from '../src/jack/screens';
import { parseFilingIndex, sanitizeFilingHtml, validFilingRef } from '../src/jack/filings';
import { ScreenerRow } from '../src/jack/types';

/** Weekday dates from 2024-01-02, n of them. */
function dates(n: number): string[] {
  const out: string[] = [];
  const d = new Date('2024-01-02T12:00:00Z');
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

function barsFrom(closes: number[], vol = 1_000_000): DailyBar[] {
  const ds = dates(closes.length);
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { date: ds[i], open: o, high: Math.max(o, c) * 1.01, low: Math.min(o, c) * 0.99, close: c, volume: vol };
  });
}

const trend = (n: number, start = 100, step = 0.5) => Array.from({ length: n }, (_, i) => start + i * step);

function ctx(bars: DailyBar[], extra: Partial<ScreenerRow> = {}): FormulaContext {
  const row = computeRow({ symbol: 'TEST', bars, live: false, meta: null, bench: null });
  return { bars, row: { ...row, ...extra } };
}

test('formula: arithmetic, comparisons, suffixes', () => {
  const c = ctx(barsFrom(trend(300)), { mcap: 12e9, sector: 'Technology' });
  const ok = (src: string) => {
    const f = compileFormula(src);
    assert.ok(f.ok, `compile ${src}: ${!f.ok ? f.error : ''}`);
    return f.ok && f.formula.test(c);
  };
  assert.equal(ok('1 + 2 * 3 == 7'), true);
  assert.equal(ok('mcap > 10b and mcap < 13b'), true);
  assert.equal(ok('sector == "technology"'), true, 'text compare is case-insensitive');
  assert.equal(ok('sector != "Finance" and not (last < 0)'), true);
  assert.equal(ok('close > sma(close, 50)'), true, 'uptrend is above its SMA');
  assert.equal(ok('rsi(close, 14) > 70'), true, 'monotonic rise pins RSI high');
  assert.equal(ok('highest(close, 20) == close'), true);
  assert.equal(ok('between(dist_sma50, -100, 100)'), true);
  assert.equal(ok('at.regime == 1'), true);
});

test('formula: compile errors point at the problem', () => {
  const bad = (src: string, re: RegExp) => {
    const f = compileFormula(src);
    assert.equal(f.ok, false, src);
    if (!f.ok) assert.match(f.error, re, src);
  };
  bad('closee > 5', /unknown name "closee"/);
  bad('sma(close) > 5', /takes 2 arguments/);
  bad('sma(last, 5) > 5', /needs a series/);
  bad('close > ', /ends early/);
  bad('1 < 2 < 3', /chain comparisons/);
  bad('sector > "A"', /text can only be compared/);
  bad('foo(close)', /unknown function/);
  const f = compileFormula('close > sma(close, 50) and rsi(close,14) >');
  assert.equal(f.ok, false);
  if (!f.ok) assert.equal(f.pos, 'close > sma(close, 50) and rsi(close,14) >'.length);
});

test('formula: missing data never passes', () => {
  const c = ctx(barsFrom(trend(10)));
  const f = compileFormula('dist_sma200 > -100');
  assert.ok(f.ok);
  if (f.ok) assert.equal(f.formula.test(c), false, 'NaN comparison is unknown, not true');
  const g = compileFormula('not (dist_sma200 > -100)');
  assert.ok(g.ok);
  if (g.ok) assert.equal(g.formula.test(c), false, 'not(unknown) stays unknown');
});

test('formula: cross_above fires on the crossing bar only', () => {
  const closes = [...Array(60).fill(100), 90, 90, 90, 110];
  const bars = barsFrom(closes);
  const f = compileFormula('cross_above(close, sma(close, 20))');
  assert.ok(f.ok);
  if (!f.ok) return;
  assert.equal(f.formula.test(ctx(bars)), true);
  assert.equal(f.formula.test(ctx(bars.slice(0, -1))), false);
});

test('rsi matches Wilder on a textbook series', () => {
  // Wilder's example closes (New Concepts, 1978) — RSI(14) ≈ 70.53 at bar 15.
  const c = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42, 45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28];
  const r = rsi(c, 14);
  assert.ok(Math.abs(r[14] - 70.53) < 0.1, `got ${r[14]}`);
});

test('alphaTrend rises in an uptrend and flips in a crash', () => {
  const up = barsFrom(trend(120));
  const at = alphaTrend(up);
  assert.equal(at.regime[at.regime.length - 1], 1);
  const crash = barsFrom([...trend(120), ...Array.from({ length: 30 }, (_, i) => 159 - i * 3)]);
  const at2 = alphaTrend(crash);
  assert.equal(at2.regime[at2.regime.length - 1], -1);
});

test('metrics: returns, RS vs benchmark, ranks', () => {
  const sym = barsFrom(trend(300, 100, 1));
  const spy = barsFrom(trend(300, 100, 0.2));
  const row = computeRow({ symbol: 'X', bars: sym, live: false, meta: null, bench: new BenchmarkCloses(spy) });
  assert.ok(row.chg1d! > 0 && row.chg1m! > row.chg1w!);
  assert.ok(row.rs1m! > 0, 'outperforming the benchmark');
  assert.ok(row.distHigh52! <= 0 && row.distLow52! >= 0);
  const weak = computeRow({ symbol: 'Y', bars: barsFrom(trend(300, 100, 0.05)), live: false, meta: null, bench: new BenchmarkCloses(spy) });
  rankRows([row, weak]);
  assert.equal(row.rsRank, 100);
  assert.equal(weak.rsRank, 0);
});

test('events: SMA50 reclaim, 52w high, volume surge, gap', () => {
  // Slow decline, then a sharp reclaim day on heavy volume with a gap.
  const closes = [...trend(260, 100, 0.2), ...Array.from({ length: 20 }, (_, i) => 151 - i * 1.2)];
  const bars = barsFrom(closes);
  const last = bars[bars.length - 1];
  bars.push({ date: '2099-01-01', open: last.high * 1.05, high: 200, low: last.high * 1.04, close: 160, volume: 5_000_000 });
  const i = bars.length - 1;
  const ev = detectBarEvents('X', bars, [i]);
  const types = ev.map((e) => e.type).sort();
  assert.ok(types.includes('reclaim_sma50'), types.join(','));
  assert.ok(types.includes('volume_surge'), types.join(','));
  assert.ok(types.includes('gap_up'), types.join(','));
  assert.ok(types.includes('new_high_52w'), types.join(','));
  const nh = ev.find((e) => e.type === 'new_high_52w')!;
  assert.equal(nh.severity, 2.5, 'heavy volume upgrades the high');
});

test('screens: rank, top-N and transitions', () => {
  const spy = new BenchmarkCloses(barsFrom(trend(300, 100, 0.2)));
  const mk = (s: string, step: number, mcap: number) => {
    const bars = barsFrom(trend(300, 100, step));
    return { bars, row: computeRow({ symbol: s, bars, live: false, meta: { symbol: s, name: s, sector: 'Technology', industry: null, marketCap: mcap, country: null, ipoYear: null, kind: 'stock' }, bench: spy }) };
  };
  const inputs = [mk('A', 1, 20e9), mk('B', 0.5, 20e9), mk('C', 2, 5e9), mk('D', 0.8, 50e9)];
  rankRows(inputs.map((x) => x.row));
  const sc = compileScreen({ name: 'lc', description: 'large caps', formula: 'mcap > 10b', rankBy: 'rs6m', rankDesc: true, topN: 2, builtin: false, enabled: true });
  assert.ok(!('error' in sc));
  if ('error' in sc) return;
  const members = evaluateScreen(sc, inputs);
  assert.deepEqual(members.map((m) => m.symbol), ['A', 'D']);
  assert.equal(members[0].universeSize, 3);
  const bd = () => new Set(['B', 'D']);
  const ev = screenTransitionEvents({ name: 'lc', description: 'large caps' }, '2026-09-22', [bd(), bd(), bd()], members);
  assert.deepEqual(ev.map((e) => `${e.type}:${e.symbol}`).sort(), ['screen_enter:A', 'screen_exit:B']);
  assert.match(ev.find((e) => e.symbol === 'A')!.title, /joined screen 'lc': large caps \(rank 1 of 3\)/);

  // Hysteresis: A was a member 3 sessions ago (re-entry is quiet) and B only
  // joined last session (a one-day stay leaving is quiet).
  const quiet = screenTransitionEvents({ name: 'lc', description: 'large caps' }, '2026-09-22',
    [new Set(['B', 'D']), new Set(['D']), new Set(['A', 'D'])], members);
  assert.deepEqual(quiet, []);
});

test('filings: EDGAR index table → documents', () => {
  const html = `<html><body><table class="tableFile" summary="Document Format Files">
    <tr><th>Seq</th><th>Description</th><th>Document</th><th>Type</th><th>Size</th></tr>
    <tr class="evenRow"><td scope="row">1</td><td scope="row">10-Q</td>
      <td scope="row"><a href="/ix?doc=/Archives/edgar/data/1736297/000173629726000035/alab-20260630.htm">alab-20260630.htm</a> &nbsp;&nbsp;<span class="mobilenone">iXBRL</span></td>
      <td scope="row">10-Q</td><td scope="row">1234567</td></tr>
    <tr><td scope="row">2</td><td scope="row">EX-31.1</td>
      <td scope="row"><a href="/Archives/edgar/data/1736297/000173629726000035/alab-ex31_1.htm">alab-ex31_1.htm</a></td>
      <td scope="row">EX-31.1</td><td scope="row">12345</td></tr>
  </table><table class="tableFile" summary="Data Files"><tr><td>3</td><td>x</td><td><a href="/a/b.xml">b.xml</a></td><td>EX-101.SCH</td><td>1</td></tr></table></body></html>`;
  const docs = parseFilingIndex(html);
  assert.deepEqual(docs.map((d) => `${d.type}:${d.document}`), ['10-Q:alab-20260630.htm', 'EX-31.1:alab-ex31_1.htm']);
});

test('filings: sanitizer strips active content and pins the base', () => {
  const out = sanitizeFilingHtml(
    '<html><head><title>x</title></head><body onload="evil()"><script>alert(1)</script><a href="javascript:evil()">x</a><iframe src="https://e.vil"></iframe><b>Item 1.</b></body></html>',
    'https://www.sec.gov/Archives/edgar/data/1/000000000126000001/',
  );
  assert.ok(!/script>alert/i.test(out));
  assert.ok(!/onload=/i.test(out));
  assert.ok(!/javascript:/i.test(out));
  assert.ok(!/<iframe/i.test(out));
  assert.match(out, /<base href="https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1\/000000000126000001\/" target="_blank">/);
  assert.match(out, /<b>Item 1\.<\/b>/);
  // Plain text filings become preformatted, escaped.
  assert.match(sanitizeFilingHtml('SECURITIES AND EXCHANGE COMMISSION <x>', 'https://x/'), /<pre[^>]*>SECURITIES AND EXCHANGE COMMISSION &lt;x&gt;<\/pre>/);
  assert.equal(validFilingRef(1736297, '0001736297-26-000035', 'alab-20260630.htm'), true);
  assert.equal(validFilingRef(1736297, '0001736297-26-000035', '../../etc/passwd'), false);
  assert.equal(validFilingRef(1736297, '1736297-26-35'), false);
});
