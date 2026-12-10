import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directionFor, fmtLevel, reached } from '../src/jack/price-alerts';
import { relaysToWebhook } from '../src/alerts/engine';

test('price alerts: direction comes from where price is when the alert is set', () => {
  assert.equal(directionFor(262.5, 259.83), 'above');
  assert.equal(directionFor(250, 259.83), 'below');
  assert.equal(directionFor(259.83, 259.83), null, 'a level at the current price is rejected');
});

test('price alerts: fire when price trades to the level, inclusive, in the set direction only', () => {
  const up = { price: 262.5, direction: 'above' as const };
  assert.equal(reached(up, 262.49), false);
  assert.equal(reached(up, 262.5), true);
  assert.equal(reached(up, 270), true, 'a gap through the level still fires');
  assert.equal(reached(up, 240), false, 'falling away from an above-level never fires it');

  const down = { price: 250, direction: 'below' as const };
  assert.equal(reached(down, 250.01), false);
  assert.equal(reached(down, 250), true);
  assert.equal(reached(down, 231), true);
  assert.equal(reached(down, 280), false);
});

test('price alerts: level text uses the chart\'s decimals', () => {
  assert.equal(fmtLevel(262.5), '262.50');
  assert.equal(fmtLevel(5.075), '5.075');
  assert.equal(fmtLevel(0.41234), '0.4123');
});

test('webhook filter: only the listed kinds go to the phone; empty list sends everything', () => {
  const only = new Set(['price-alert']);
  assert.equal(relaysToWebhook('price-alert', only), true);
  assert.equal(relaysToWebhook('shadow-fill', only), false);
  assert.equal(relaysToWebhook('test', only), true, 'the test button always reaches the phone');
  assert.equal(relaysToWebhook('shadow-fill', new Set()), true);
});
