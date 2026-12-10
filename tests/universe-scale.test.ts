import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withTsBackoff } from '../src/brokers/tradestation/throttle';
import { rthCycleFloorMs } from '../src/jack/quotes';

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, headers: {} } });

test('TS backoff: a throttled request waits and retries until it succeeds', async () => {
  let calls = 0;
  const v = await withTsBackoff(async () => {
    calls++;
    if (calls < 3) throw httpError(429);
    return 'bars';
  }, [1, 1, 1]);
  assert.equal(v, 'bars');
  assert.equal(calls, 3);
});

test('TS backoff: other errors fail at once; a 429 that outlasts every pause is thrown', async () => {
  let calls = 0;
  await assert.rejects(withTsBackoff(async () => { calls++; throw httpError(404); }, [1, 1]), /404/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withTsBackoff(async () => { calls++; throw httpError(429); }, [1, 1]), /429/);
  assert.equal(calls, 3, 'first try + one retry per pause');
});

test('quote poll: big universes stretch the session cycle, small ones keep 30s', () => {
  assert.ok(rthCycleFloorMs(776) <= 30_000, 'the old ~800-name universe still polls every 30s');
  assert.equal(rthCycleFloorMs(2_402), 62_500);
});
