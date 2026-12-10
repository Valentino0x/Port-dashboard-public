import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyBarToArmed, applyQuoteToArmed, validBracket, BracketPlan } from '../src/shadow/simulator';
import { isBeforeOpen } from '../src/util/market-hours';

const longLimit: BracketPlan = { side: 'long', entryKind: 'limit', entry: 23.67, stop: 22.33, target: 33.63 };

test('a bracket whose stop the scan close already breached is not armable', () => {
  const levels = { entry: 23.67, stop: 22.33, target: 33.63, riskReward: 7.4 };
  assert.equal(validBracket(levels, 'long', 18.98), null); // NESR 2026-10-19
  assert.equal(validBracket(levels, 'long', 22.33), null); // at the stop
  assert.deepEqual(validBracket(levels, 'long', 23), { entry: 23.67, stop: 22.33, target: 33.63 });
  assert.deepEqual(validBracket(levels, 'long', null), { entry: 23.67, stop: 22.33, target: 33.63 });
  const short = { entry: 20, stop: 21, target: 17.5, riskReward: 2.5 };
  assert.equal(validBracket(short, 'short', 21.2), null);
  assert.ok(validBracket(short, 'short', 20.4));
});

test('a bracket missing a leg, or ordered for the other side, is not armable', () => {
  assert.equal(validBracket(null, 'long', 10), null);
  assert.equal(validBracket({ entry: null, stop: null, target: null, riskReward: null }, 'long', 10), null);
  assert.equal(validBracket({ entry: 20, stop: 21, target: 17.5, riskReward: 2.5 }, 'long', 20), null);
});

test('a resting limit gapped through at the open fills at the open, like the bar rule', () => {
  // Marketable buy limit: the open prints under it but over the stop.
  assert.deepEqual(applyQuoteToArmed(longLimit, 23.1, true), { kind: 'fill', fillPrice: 23.1 });
  assert.deepEqual(
    applyBarToArmed(longLimit, { date: '2026-10-20', open: 23.1, high: 23.5, low: 22.9, close: 23.2, volume: 1 }),
    { kind: 'fill', fillPrice: 23.1 },
  );
  // Mid-session crossings still fill at the level, never better.
  assert.deepEqual(applyQuoteToArmed(longLimit, 23.1), { kind: 'fill', fillPrice: 23.67 });
  // An open through the stop as well is a scratch at the open.
  assert.deepEqual(applyQuoteToArmed(longLimit, 22, true), { kind: 'fill-exit', fillPrice: 22, exitPrice: 22, reason: 'stop' });
  // Shorts mirror.
  const shortLimit: BracketPlan = { side: 'short', entryKind: 'limit', entry: 20, stop: 21, target: 17.5 };
  assert.deepEqual(applyQuoteToArmed(shortLimit, 20.4, true), { kind: 'fill', fillPrice: 20.4 });
});

test('isBeforeOpen compares against 9:30 ET of the session date', () => {
  assert.equal(isBeforeOpen('2026-10-20T02:50:49Z', '2026-10-20'), true); // 10-19 22:50 ET
  assert.equal(isBeforeOpen('2026-10-20T13:29:00Z', '2026-10-20'), true); // 9:29 ET
  assert.equal(isBeforeOpen('2026-10-20T13:30:00Z', '2026-10-20'), false); // 9:30 ET
  assert.equal(isBeforeOpen('2026-10-20T19:35:00Z', '2026-10-20'), false);
  assert.equal(isBeforeOpen('not a date', '2026-10-20'), false);
});
