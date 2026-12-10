import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFuturesPriceResolver, NOT_ENTITLED_TTL_MS } from '../src/engine/futures-quotes';
import type { TSQuote, TSQuoteError } from '../src/brokers/tradestation/quotes';
import type { SchwabQuote } from '../src/brokers/schwab/quotes';

const tsQuote = (Symbol: string, Last: number, PreviousClose: number): TSQuote =>
  ({ Symbol, Last, PreviousClose, Close: Last } as unknown as TSQuote);

const schwabQuote = (symbol: string, lastPrice: number, closePrice: number): SchwabQuote =>
  ({ symbol, lastPrice, closePrice, mark: lastPrice } as unknown as SchwabQuote);

const notEntitled = (Symbol: string): TSQuoteError => ({ Symbol, Error: 'FAILED, NOT ENTITLED' });

function harness(opts: {
  ts?: (symbols: string[]) => { quotes: TSQuote[]; errors: TSQuoteError[] };
  schwab?: (symbols: string[]) => SchwabQuote[];
  tsAuthed?: boolean;
  schwabAuthed?: boolean;
}) {
  const tsCalls: string[][] = [];
  const schwabCalls: string[][] = [];
  const logs: string[] = [];
  let clock = 1_000_000;
  const resolve = createFuturesPriceResolver({
    ts: async (symbols) => { tsCalls.push(symbols); return opts.ts ? opts.ts(symbols) : { quotes: [], errors: [] }; },
    schwab: async (symbols) => { schwabCalls.push(symbols); return opts.schwab ? opts.schwab(symbols) : []; },
    tsAuthed: () => opts.tsAuthed ?? true,
    schwabAuthed: () => opts.schwabAuthed ?? true,
    now: () => clock,
    log: (m) => logs.push(m),
  });
  return { resolve, tsCalls, schwabCalls, logs, advance: (ms: number) => { clock += ms; } };
}

test('symbol TS is not entitled to is priced by Schwab; the rest stay on TS', async () => {
  const h = harness({
    ts: (symbols) => ({
      quotes: symbols.includes('NQZ26') ? [tsQuote('NQZ26', 30931.25, 30784.75)] : [],
      errors: symbols.includes('CLX26') ? [notEntitled('CLX26')] : [],
    }),
    schwab: () => [schwabQuote('/CLX26', 91.07, 92.37)],
  });

  const prices = await h.resolve(['/CLX26', '/NQZ26']);

  assert.deepEqual(prices.get('/NQZ26'), { last: 30931.25, prevClose: 30784.75, source: 'tradestation' });
  assert.deepEqual(prices.get('/CLX26'), { last: 91.07, prevClose: 92.37, source: 'schwab' });
  assert.deepEqual(h.schwabCalls, [['/CLX26']], 'Schwab is asked only for the symbol TS could not price');
  // No @CL continuous retry for a NOT ENTITLED symbol — same exchange, same answer.
  assert.equal(h.tsCalls.some((c) => c.includes('@CL')), false);
  assert.equal(h.logs.filter((l) => l.includes('/CLX26')).length, 1);
});

test('not-entitled symbols are skipped on TS for the memo window, then re-tried', async () => {
  const h = harness({
    ts: (symbols) => ({ quotes: [], errors: symbols.includes('CLX26') ? [notEntitled('CLX26')] : [] }),
    schwab: () => [schwabQuote('/CLX26', 91, 92)],
  });

  await h.resolve(['/CLX26']);
  await h.resolve(['/CLX26']);
  assert.equal(h.tsCalls.length, 1, 'second call does not re-ask TS');
  assert.equal(h.schwabCalls.length, 2);

  h.advance(NOT_ENTITLED_TTL_MS + 1);
  await h.resolve(['/CLX26']);
  assert.equal(h.tsCalls.length, 2, 'TS re-tried after the memo expires');
});

test('TS quotes are normalized to CME convention; Schwab quotes are used as-is', async () => {
  const h = harness({
    ts: (symbols) => ({
      quotes: symbols.includes('JYZ26') ? [tsQuote('JYZ26', 0.6298, 0.63)] : [],
      errors: symbols.includes('GCZ26') ? [notEntitled('GCZ26')] : [],
    }),
    schwab: () => [schwabQuote('/GCZ26', 2650.5, 2640)],
  });

  const prices = await h.resolve(['/JYZ26', '/GCZ26']);
  assert.ok(Math.abs(prices.get('/JYZ26')!.last - 0.006298) < 1e-9);
  assert.ok(Math.abs(prices.get('/JYZ26')!.prevClose - 0.0063) < 1e-9);
  assert.deepEqual(prices.get('/GCZ26'), { last: 2650.5, prevClose: 2640, source: 'schwab' });
});

test('continuous-contract retry still runs for a TS miss that is not an entitlement problem', async () => {
  const h = harness({
    ts: (symbols) => ({
      quotes: symbols[0] === '@ES' ? [tsQuote('@ES', 6500, 6480)] : [],
      errors: [],
    }),
  });

  const prices = await h.resolve(['/ESZ26']);
  assert.deepEqual(prices.get('/ESZ26'), { last: 6500, prevClose: 6480, source: 'tradestation' });
  assert.deepEqual(h.tsCalls, [['ESZ26'], ['@ES']]);
  assert.equal(h.schwabCalls.length, 0);
});

test('nothing resolves when neither broker can quote; callers fall back to cost basis', async () => {
  const h = harness({ tsAuthed: false, schwabAuthed: false });
  const prices = await h.resolve(['/CLX26']);
  assert.equal(prices.size, 0);
  assert.equal(h.tsCalls.length, 0);
  assert.equal(h.schwabCalls.length, 0);
});

test('a TS request failure (quota, network) falls through to Schwab', async () => {
  const h = harness({ schwab: () => [schwabQuote('/NQZ26', 30900, 30800)] });
  const resolve = createFuturesPriceResolver({
    ts: async () => { throw new Error('403 quota exceeded'); },
    schwab: async (s) => h.schwabCalls.push(s) && [schwabQuote('/NQZ26', 30900, 30800)],
    tsAuthed: () => true,
    schwabAuthed: () => true,
    now: () => 0,
    log: (m) => h.logs.push(m),
  });
  const prices = await resolve(['/NQZ26']);
  assert.deepEqual(prices.get('/NQZ26'), { last: 30900, prevClose: 30800, source: 'schwab' });
  assert.ok(h.logs.some((l) => l.includes('quota exceeded')));
});
