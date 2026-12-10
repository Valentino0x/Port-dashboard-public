import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chopIds, rarityWeights, scoreSymbols, DigestEvent } from '../src/jack/digest';

let nextId = 1;
const ev = (symbol: string, type: string, severity: number, dir = 1, key = ''): DigestEvent =>
  ({ id: nextId++, symbol, type, key, severity, title: type, dir });

const none = { chop: new Set<number>(), news: new Map<string, number>(), held: new Set<string>() };

test('digest: rarity weights frequent types down and rare types up, screens capped lower', () => {
  const r = rarityWeights([
    { type: 'lose_sma50', key: '', n: 1200 },      // 20/session — very common
    { type: 'volume_surge', key: '', n: 300 },     // 5/session
    { type: 'rsi_overbought', key: '', n: 360 },   // 6/session
    { type: 'golden_cross', key: '', n: 60 },      // 1/session — rare
    { type: 'screen_enter', key: 'leaders', n: 4 }, // rare screen
  ], { bar: 60, screen: 20 });
  assert.equal(r.get('lose_sma50'), 0.6, 'common type floors at the minimum');
  assert.ok(r.get('golden_cross')! > 1.2, 'rare type is boosted');
  assert.ok(r.get('golden_cross')! <= 1.6);
  assert.ok(r.get('screen_enter|leaders')! <= 1.2, 'screen events cap lower than bar events');
});

test('digest: rarity is keyed per screen, not per event type', () => {
  const r = rarityWeights([
    { type: 'screen_enter', key: 'churny', n: 400 },
    { type: 'screen_enter', key: 'stable', n: 4 },
    { type: 'lose_sma50', key: '', n: 600 },
  ], { bar: 60, screen: 20 });
  assert.ok(r.get('screen_enter|stable')! > r.get('screen_enter|churny')!);
});

test('digest: a cross is chop only after two prior crosses of the same line', () => {
  const once = ev('AAA', 'lose_sma50', 1);
  const twice = ev('BBB', 'reclaim_sma50', 1.5);
  const otherLine = ev('CCC', 'lose_sma200', 1.5);
  const notCross = ev('DDD', 'volume_surge', 2);
  const prior = [
    { symbol: 'AAA', type: 'reclaim_sma50' },
    { symbol: 'BBB', type: 'lose_sma50' }, { symbol: 'BBB', type: 'reclaim_sma50' },
    { symbol: 'CCC', type: 'lose_sma50' }, { symbol: 'CCC', type: 'reclaim_sma50' }, // different line
    { symbol: 'DDD', type: 'volume_surge' }, { symbol: 'DDD', type: 'volume_surge' },
  ];
  const chop = chopIds([once, twice, otherLine, notCross], prior);
  assert.ok(!chop.has(once.id), 'one prior cross is not chop');
  assert.ok(chop.has(twice.id), 'two prior crosses of the same line is chop');
  assert.ok(!chop.has(otherLine.id), 'crosses of a different line do not count');
  assert.ok(!chop.has(notCross.id), 'only line crosses can be chop');
});

test('digest: confluence beats a lone event of equal severity, with diminishing returns', () => {
  const rows = scoreSymbols([
    ev('ONE', 'gap_up', 2),
    ev('MANY', 'gap_up', 2), ev('MANY', 'volume_surge', 2), ev('MANY', 'big_up', 2),
  ], { ...none, rarity: new Map([['gap_up', 1], ['volume_surge', 1], ['big_up', 1]]) });
  const one = rows.find((r) => r.symbol === 'ONE')!;
  const many = rows.find((r) => r.symbol === 'MANY')!;
  assert.equal(rows[0].symbol, 'MANY');
  assert.equal(one.score, 2);
  // 2 + 2×0.6 + 2×0.36 = 3.92 — more than one event, less than three full ones.
  assert.equal(many.score, 3.9);
});

test('digest: chop keeps a fraction of its weight and sinks the symbol', () => {
  const c = ev('CHOP', 'lose_sma50', 2, -1);
  const rows = scoreSymbols([c, ev('REAL', 'lose_sma50', 2, -1)], {
    ...none, rarity: new Map([['lose_sma50', 1]]), chop: new Set([c.id]),
  });
  assert.equal(rows[0].symbol, 'REAL');
  const chop = rows.find((r) => r.symbol === 'CHOP')!;
  assert.equal(chop.score, 0.6);
  assert.equal(chop.items[0].chop, true);
});

test('digest: direction is net of weights, mixed when neither side carries it', () => {
  const rarity = new Map([['big_up', 1], ['big_down', 1], ['gap_up', 1], ['gap_down', 1]]);
  const rows = scoreSymbols([
    ev('UP', 'big_up', 2, 1), ev('UP', 'gap_up', 1, 1),
    ev('MIX', 'big_up', 2, 1), ev('MIX', 'big_down', 2, -1),
  ], { ...none, rarity });
  assert.equal(rows.find((r) => r.symbol === 'UP')!.dir, 1);
  // 2 up, then 2×0.6 down: lean 0.8 of score 3.2 — still clearly up.
  assert.equal(rows.find((r) => r.symbol === 'MIX')!.dir, 1);
  // 2 up vs 1.2 + 0.72 down: lean 0.08 of score 3.92 — neither side carries it.
  const even = scoreSymbols([
    ev('EVEN', 'big_up', 2, 1), ev('EVEN', 'big_down', 2, -1), ev('EVEN', 'gap_down', 2, -1),
  ], { ...none, rarity });
  assert.equal(even[0].dir, 0);
});

test('digest: headlines add a capped bonus, and held names are flagged', () => {
  const rarity = new Map([['gap_up', 1]]);
  const rows = scoreSymbols([ev('NEWS', 'gap_up', 1), ev('QUIET', 'gap_up', 1)], {
    ...none, rarity, news: new Map([['NEWS', 50]]), held: new Set(['QUIET']),
  });
  assert.equal(rows.find((r) => r.symbol === 'NEWS')!.score, 2, '1 + 0.25 × cap of 4');
  assert.equal(rows.find((r) => r.symbol === 'QUIET')!.held, true);
  assert.equal(rows.find((r) => r.symbol === 'NEWS')!.news24h, 50);
});

test('digest: an event type absent from the base rates counts as rare', () => {
  const rows = scoreSymbols([ev('NEW', 'brand_new_type', 1), ev('SCR', 'screen_enter', 1, 1, 'x')], {
    ...none, rarity: new Map(),
  });
  assert.equal(rows.find((r) => r.symbol === 'NEW')!.score, 1.6);
  assert.equal(rows.find((r) => r.symbol === 'SCR')!.score, 1.2);
});

test('holdings: only held names missing from the universe are added, and non-tickers are dropped', async () => {
  const { holdingsToTrack } = await import('../src/jack/service');
  const { isIndexSymbol } = await import('../src/jack/universe');
  assert.ok(isIndexSymbol('$SPX.X') && isIndexSymbol('SPXW') && !isIndexSymbol('SPXC') && !isIndexSymbol('VIXY'), 'roots match exactly, not by prefix');
  const tracked = new Set(['AMZN', 'GOOGL', 'SPY']);
  assert.deepEqual(
    holdingsToTrack(['AMZN', 'CRM', 'VST', '$SPX', 'CRM', 'BRK.B', 'googl'], tracked),
    ['CRM', 'VST', 'BRK.B'],
    'tracked names skipped, $-index underlyings dropped, duplicates and case folded',
  );
  // Index-option underlyings arrive in several shapes; none is a stock.
  assert.deepEqual(holdingsToTrack(['$SPX', '$SPXW.X', 'SPXW', 'NDX', '^VIX', 'XSP', 'RUTW'], tracked), []);
  assert.deepEqual(holdingsToTrack([], tracked), []);
});
