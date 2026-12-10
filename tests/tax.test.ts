import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import (src/ modules
// are imported with await import() so nothing touches the live DB).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-tax-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { TaxFill } from '../src/tax/lots';
import type { TaxInputs, ClosedLotRow } from '../src/tax/summary';

const ACCT: Record<string, string> = { 'TS-R': '10000001', 'TS-M': '10000002', 'SC-4k': '20000001', 'SC-M': '20000002' };
let seq = 0;
/** A fill at 10 AM ET on `date` (or at `hhmm` UTC). */
function fill(id: string, tag: string, symbol: string, effect: 'open' | 'close', side: 'buy' | 'sell', qty: number, price: number, date: string, opts: { asset?: string; hhmm?: string; fees?: number } = {}): TaxFill {
  const time = `${date}T${opts.hhmm ?? '15:00'}:00.000Z`;
  return {
    fill_id: id, broker: tag.startsWith('TS') ? 'tradestation' : 'schwab', account_id: ACCT[tag], account_tag: tag, symbol,
    asset_type: opts.asset ?? (symbol.startsWith('/') ? 'future' : /\s\d{6}[CP]/.test(symbol) ? 'option' : 'equity'),
    effect, side, quantity: qty, price, time, et_date: date, fees: opts.fees ?? 0, seq: ++seq,
  };
}
const inputs = (fills: TaxFill[], extra: Partial<TaxInputs> = {}): TaxInputs => ({ year: 2026, asOf: '2026-11-20', fills, closedLots: [], lifo: [], prior: [], ...extra });

async function model(fills: TaxFill[], extra: Partial<TaxInputs> = {}) {
  const { buildTaxModel } = await import('../src/tax/summary');
  return buildTaxModel(inputs(fills, extra));
}

/** A TS-M loss: 100 XYZ bought 2/20 at 10, sold 3/31 at 8 (−$200). */
const lossXYZ = () => [
  fill('bf-o1', 'TS-M', 'XYZ', 'open', 'buy', 100, 10, '2026-02-20'),
  fill('bf-c1', 'TS-M', 'XYZ', 'close', 'sell', 100, 8, '2026-03-31'),
];

test('window: ±30 calendar days of the sale (ET dates), inclusive', async () => {
  for (const [date, washes] of [['2026-03-01', true], ['2026-02-28', false], ['2026-04-30', true], ['2026-05-01', false]] as const) {
    const m = await model([...lossXYZ(), fill('r-1', 'TS-R', 'XYZ', 'open', 'buy', 100, 9, date)]);
    const hits = m.wash.matches.filter((x) => x.strength === 'definite');
    assert.equal(hits.length, washes ? 1 : 0, `replacement bought ${date}`);
    if (washes) {
      assert.equal(hits[0].disallowed, 200);
      assert.equal(hits[0].location, 'roth');
      assert.equal(hits[0].offsetDays, date < '2026-03-31' ? -30 : 30);
    }
  }
});

test('own acquisition: other shares of the same fill never replace; a separate earlier fill still held does', async () => {
  // One fill of 200, half sold at a loss: no wash (Rev. Rul. 56-602).
  const one = await model([
    fill('a', 'TS-M', 'ABC', 'open', 'buy', 200, 10, '2026-03-01'),
    fill('b', 'TS-M', 'ABC', 'close', 'sell', 100, 9, '2026-03-10'),
  ]);
  assert.equal(one.wash.matches.length, 0);
  // Two fills: FIFO sells the 3/1 shares; the 3/2 shares, still held, replace them.
  const two = await model([
    fill('a', 'TS-M', 'ABC', 'open', 'buy', 100, 10, '2026-03-01'),
    fill('a2', 'TS-M', 'ABC', 'open', 'buy', 100, 10, '2026-03-02'),
    fill('b', 'TS-M', 'ABC', 'close', 'sell', 100, 9, '2026-03-10'),
  ]);
  assert.equal(two.wash.matches.length, 1);
  assert.equal(two.wash.matches[0].acqId, 'a2');
  assert.equal(two.wash.matches[0].location, 'same-account');
  // Bought and already sold before the loss sale: replaces nothing.
  const gone = await model([
    fill('p', 'TS-M', 'ABC', 'open', 'buy', 100, 10, '2026-03-01'),
    fill('q', 'TS-M', 'ABC', 'close', 'sell', 100, 11, '2026-03-02'),
    fill('a', 'TS-M', 'ABC', 'open', 'buy', 100, 10, '2026-03-05'),
    fill('b', 'TS-M', 'ABC', 'close', 'sell', 100, 9, '2026-03-10'),
  ]);
  assert.equal(gone.wash.matches.length, 0);
});

test('quantity: losses in sale order draw on one pool, earliest purchase first, partially', async () => {
  const m = await model([
    fill('o1', 'TS-M', 'QRS', 'open', 'buy', 300, 10, '2026-02-01'),
    fill('c1', 'TS-M', 'QRS', 'close', 'sell', 300, 9, '2026-03-10'), // −300 on 300 sh
    fill('o2', 'SC-M', 'QRS', 'open', 'buy', 200, 10, '2026-02-02'),
    fill('c2', 'SC-M', 'QRS', 'close', 'sell', 200, 8, '2026-03-12'), // −400 on 200 sh
    fill('r1', 'SC-M', 'QRS', 'open', 'buy', 100, 9, '2026-03-15'),
    fill('r2', 'TS-R', 'QRS', 'open', 'buy', 100, 9, '2026-03-20'),
    fill('r3', 'SC-4k', 'QRS', 'open', 'buy', 500, 9, '2026-03-25'),
  ]);
  const first = m.wash.matches.filter((x) => x.lossId.endsWith('|c1'));
  assert.deepEqual(first.map((x) => [x.acqId, x.shares, Math.round(x.disallowed)]), [['r1', 100, 100], ['r2', 100, 100], ['r3', 100, 100]]);
  assert.deepEqual(first.map((x) => x.location), ['other-taxable', 'roth', '401k']);
  const second = m.wash.matches.filter((x) => x.lossId.endsWith('|c2'));
  assert.deepEqual(second.map((x) => [x.acqId, x.shares, Math.round(x.disallowed)]), [['r3', 200, 400]], 'r1 and r2 are used up; 400 of r3 left');
  // The basis carried into SC-M's r1 is still there (r1 is held): deferred.
  assert.equal(Math.round(first[0].deferred), 100);
  assert.equal(first[1].basisCarried, 0, 'an IRA carries no basis');
});

test('short sales: a short-sale loss is washed by a new short sale, not by a buy', async () => {
  const fills = [
    fill('s1', 'TS-M', 'SHT', 'open', 'sell', 100, 10, '2026-04-01'),
    fill('s2', 'TS-M', 'SHT', 'close', 'buy', 100, 12, '2026-04-10'), // −200
  ];
  const buy = await model([...fills, fill('b', 'SC-M', 'SHT', 'open', 'buy', 100, 12, '2026-04-15')]);
  assert.equal(buy.wash.matches.length, 0);
  const reshort = await model([...fills, fill('ss', 'SC-M', 'SHT', 'open', 'sell', 100, 12, '2026-04-15')]);
  assert.equal(reshort.wash.matches.length, 1);
  assert.equal(reshort.wash.matches[0].strength, 'definite');
  assert.equal(reshort.wash.matches[0].disallowed, 200);
  const lot = reshort.fifo.lots.find((l) => l.openFillId === 's1')!;
  assert.equal(lot.side, 'short');
  assert.equal(lot.term, 'ST');
});

test('option symbols: a TradeStation and an OCC symbol are one contract; a call bought washes a stock loss (likely)', async () => {
  const { contractKey, is1256, underlyingName, instrumentKind } = await import('../src/tax/instruments');
  assert.equal(contractKey('NVDA 261120C200', 'option'), contractKey('NVDA  261120C00200000', 'option'));
  assert.equal(underlyingName('NVDA  261120C00200000', 'option'), 'NVDA');
  assert.equal(underlyingName('BRKB 260717C510', 'option'), underlyingName('BRK.B', 'equity'));
  assert.equal(instrumentKind('MSFT  261218P00490000', 'option'), 'put');
  assert.equal(is1256('NVDA 261120C200', 'option'), false);
  const m = await model([
    fill('o', 'TS-M', 'NVDA 261120C200', 'open', 'buy', 2, 5, '2026-06-01'),
    fill('c', 'TS-M', 'NVDA 261120C200', 'close', 'sell', 2, 3, '2026-06-10'), // −400 on 200 sh-eq
    fill('r', 'SC-M', 'NVDA  261120C00200000', 'open', 'buy', 1, 3, '2026-06-12'),
  ]);
  assert.equal(m.wash.matches.length, 1);
  assert.equal(m.wash.matches[0].strength, 'definite');
  assert.equal(m.wash.matches[0].shares, 100);
  assert.equal(m.wash.matches[0].disallowed, 200, 'one contract replaces half of two');
  const stock = await model([
    fill('o', 'TS-M', 'NVDA', 'open', 'buy', 100, 200, '2026-06-01'),
    fill('c', 'TS-M', 'NVDA', 'close', 'sell', 100, 190, '2026-06-10'),
    fill('r', 'TS-R', 'NVDA 261120C200', 'open', 'buy', 1, 3, '2026-06-12'),
  ]);
  assert.equal(stock.wash.matches[0].strength, 'likely');
  assert.equal(stock.wash.matches[0].location, 'roth');
  // A call loss and the stock bought: possible only, and it carries nothing.
  const possible = await model([
    fill('o', 'TS-M', 'NVDA 261120C200', 'open', 'buy', 1, 5, '2026-06-01'),
    fill('c', 'TS-M', 'NVDA 261120C200', 'close', 'sell', 1, 3, '2026-06-10'),
    fill('r', 'SC-M', 'NVDA', 'open', 'buy', 100, 190, '2026-06-12'),
  ]);
  assert.equal(possible.wash.matches[0].strength, 'possible');
  assert.equal(possible.wash.matches[0].basisCarried, 0);
});

test('TS-R: a replacement in the Roth loses the loss for good', async () => {
  const { washEffect } = await import('../src/tax/wash');
  const m = await model([...lossXYZ(), fill('r', 'TS-R', 'XYZ', 'open', 'buy', 100, 9, '2026-04-02')]);
  const e = washEffect(m.wash.matches, '2026-01-01', '2026-12-31');
  assert.equal(e.permanentRoth, 200);
  assert.equal(e.deferred, 0);
  const { accountClassOf } = await import('../src/tax/lots');
  assert.equal(accountClassOf('TS-R'), 'roth');
  assert.equal(accountClassOf('SC-4k'), '401k');
  assert.equal(accountClassOf('TS-M'), 'taxable');
  assert.equal(accountClassOf('TS-T'), 'taxable', 'closed accounts were personal taxable');
});

test('Section 1256: futures, futures options and broad index options are out of the wash finder; 60/40', async () => {
  const { is1256, contractMultiplier, futuresOptionParts } = await import('../src/tax/instruments');
  assert.equal(is1256('SPXW 260616C7535', 'option'), true);
  assert.equal(is1256('SPXW  261218C07800000', 'option'), true);
  assert.equal(is1256('VIX   260916C00016000', 'option'), true);
  assert.equal(is1256('/LOX26_P95', 'option'), true);
  assert.equal(is1256('/NQZ26', 'future'), true);
  assert.equal(is1256('SPY 261218C600', 'option'), false);
  assert.equal(futuresOptionParts('/LOX26_P95')?.futuresRoot, '/CL');
  assert.equal(contractMultiplier('/LOX26_P95', 'option'), 1000);
  assert.equal(contractMultiplier('/NQZ26', 'future'), 20);
  assert.equal(contractMultiplier('NVDA 261120C200', 'option'), 100);
  const m = await model([
    fill('f1', 'SC-M', '/NQZ26', 'open', 'buy', 1, 20000, '2026-09-01'),
    fill('f2', 'SC-M', '/NQZ26', 'close', 'sell', 1, 19900, '2026-09-02'),
    fill('f3', 'SC-M', '/NQZ26', 'open', 'buy', 1, 19900, '2026-09-03'),
    fill('x1', 'TS-M', 'SPXW 260616C7535', 'open', 'buy', 1, 10, '2026-06-01'),
    fill('x2', 'TS-M', 'SPXW 260616C7535', 'close', 'sell', 1, 5, '2026-06-02'),
    fill('x3', 'TS-M', 'SPXW 260616C7535', 'open', 'buy', 1, 5, '2026-06-03'),
  ]);
  assert.equal(m.wash.matches.length, 0);
  const fut = m.fifo.lots.find((l) => l.openFillId === 'f1')!;
  assert.equal(fut.treatment, '1256');
  assert.equal(fut.pnl, -2000);
  const { split6040 } = await import('../src/tax/lots');
  assert.deepEqual(split6040(-2000), { lt: -1200, st: -800 });
  const { realizedRows } = await import('../src/tax/summary');
  const sc = realizedRows(m).find((r) => r.accountTag === 'SC-M')!;
  assert.equal(sc.s1256, -2000);
  assert.equal(sc.s1256Lt, -1200);
  assert.equal(sc.s1256St, -800);
});

test('§1212(c): lesser of the 1256-only net capital loss and the carryover, both after the $3,000 allowance; earliest year first, each capped by its 1256 gain and capital gain net income', async () => {
  const { carrybackSheet } = await import('../src/tax/summary');
  const prior = [
    { year: 2023, net: 10_000, capital_gain_net: 8_000, source: 'manual' as const, note: null },
    { year: 2024, net: -5_000, capital_gain_net: 40_000, source: 'manual' as const, note: null },
    { year: 2025, net: 73_263, capital_gain_net: 100_000, source: 'manual' as const, note: null },
  ];
  const a = carrybackSheet(2026, -50_000, -30_000, prior);
  assert.equal(a.prong1256, 47_000, '§1222(10): a net capital loss is after the §1211(b) allowance');
  assert.equal(a.prongCarryover, 27_000);
  assert.equal(a.available, 27_000, 'capped by the carryover, not the raw $30k loss');
  assert.equal(a.complete, true);
  assert.deepEqual(a.steps.map((s) => s.room), [8_000, 0, 73_263], 'each year: the lesser of its 1256 gain and its capital gain net income');
  assert.deepEqual(a.steps.map((s) => s.applied), [8_000, 0, 19_000]);
  assert.equal(a.carriedForward, 0);
  assert.equal(carrybackSheet(2026, -50_000, -30_000, prior, { allowance: 1_500 }).available, 28_500, 'married filing separately: $1,500');
  assert.equal(carrybackSheet(2026, -2_000, -30_000, prior).available, 0, 'a 1256 loss inside the allowance carries nothing back');
  // A year not entered (or without its capital gain net income) leaves the split open: no per-year amounts.
  const b = carrybackSheet(2026, -100_000, -120_000, [{ year: 2025, net: 73_263, source: 'analyzer' as const, note: null }]);
  assert.equal(b.available, 97_000);
  assert.equal(b.complete, false);
  assert.deepEqual(b.steps.map((s) => s.applied), [null, null, null]);
  assert.equal(b.carriedBack, null);
  assert.ok(b.missing.some((m) => m.startsWith('2023')) && b.missing.some((m) => m.startsWith('2025: capital gain')));
  assert.equal(carrybackSheet(2026, -10_000, 5_000, prior).available, 0, 'no net capital loss, no carryback');
  assert.equal(carrybackSheet(2026, 10_000, -50_000, prior).available, 0, 'no net 1256 loss, no carryback');
});

test('FIFO vs LIFO: same net on a position that went flat, different lots', async () => {
  const { matchLifo, fillFromRow } = await import('../src/history/trade-sync');
  const { compareFifoLifo, fifoLots } = await import('../src/tax/lots');
  const fills = [
    fill('o1', 'TS-M', 'FLT', 'open', 'buy', 100, 10, '2026-05-01'),
    fill('o2', 'TS-M', 'FLT', 'open', 'buy', 100, 12, '2026-05-02'),
    fill('c1', 'TS-M', 'FLT', 'close', 'sell', 100, 11, '2026-05-03', { fees: 2 }),
    fill('c2', 'TS-M', 'FLT', 'close', 'sell', 100, 13, '2026-05-04', { fees: 2 }),
    // Still open at the end: the methods may differ here, and that's reported, not compared.
    fill('o3', 'TS-M', 'OPN', 'open', 'buy', 100, 10, '2026-05-01'),
    fill('o4', 'TS-M', 'OPN', 'open', 'buy', 100, 20, '2026-05-02'),
    fill('c3', 'TS-M', 'OPN', 'close', 'sell', 100, 15, '2026-05-03'),
  ];
  const fifo = fifoLots(fills, { asOf: '2026-11-20' });
  const flt = fifo.lots.filter((l) => l.symbol === 'FLT');
  assert.deepEqual(flt.map((l) => Math.round(l.pnl)), [98, 98], 'FIFO: 10→11 and 12→13, $2 fee each');
  const rows = fills.map((f) => ({ ...f, multiplier: 1, description: null, seq: f.seq ?? null })) as any[];
  const lifo = matchLifo(rows.map(fillFromRow), 'tradestation');
  assert.deepEqual(lifo.filter((r) => r.symbol === 'FLT').map((r) => Math.round(r.realizedPnL)).sort((a, b) => a - b), [-102, 298]);
  const cmp = compareFifoLifo(fifo, lifo.map((r) => ({ account_tag: r.accountTag, symbol: r.symbol, realized_pnl: r.realizedPnL })));
  const bf = cmp.find((c) => c.accountTag === 'TS-M')!;
  assert.equal(bf.flat.contracts, 1);
  assert.ok(Math.abs(bf.flat.diff) < 1e-9, 'flat contracts agree');
  assert.equal(bf.openContracts, 1);
  assert.equal(Math.round(bf.diff), 500 - (-500), 'OPN: FIFO +500 (10→15) vs LIFO −500 (20→15)');
});

test('LIFO matcher: a close takes lots on the other side only; options on futures use the future\'s multiplier', async () => {
  const { matchLifo } = await import('../src/history/trade-sync');
  const p = (fillId: string, effect: 'OPENING' | 'CLOSING', signedQty: number, price: number, time: string, symbol = '/NQU26', assetType = 'future') => ({
    fillId, accountId: ACCT['SC-M'], accountTag: 'SC-M', symbol, assetType, description: null, positionEffect: effect, price, signedQty, fees: 0, time,
  });
  // /NQU26 2026-08-17/18: short 1, then a flip stamped at one instant (open buy + close buy), then a sell.
  const flip = matchLifo([
    p('s', 'OPENING', -1, 30068.75, '2026-08-17T22:37:33.000Z'),
    p('ob', 'OPENING', 1, 29751, '2026-08-18T10:49:35.000Z'),
    p('cb', 'CLOSING', 1, 29750.75, '2026-08-18T10:49:35.000Z'),
    p('cs', 'CLOSING', -1, 29669.25, '2026-08-18T13:30:01.000Z'),
  ], 'schwab');
  assert.deepEqual(flip.map((r) => [r.tradeId, r.realizedPnL]), [['schwab-s-cb', 6360], ['schwab-ob-cs', -1635]]);
  const lo = matchLifo([
    p('lo1', 'OPENING', 2, 3.7, '2026-09-15T17:15:45.000Z', '/LOX26_P95', 'option'),
    { ...p('lo2', 'CLOSING', -2, 5.02, '2026-09-17T13:17:52.000Z', '/LOX26_P95', 'option'), fees: 15.04 },
  ], 'schwab');
  assert.equal(Math.round(lo[0].realizedPnL * 100) / 100, 2624.96, '(5.02 − 3.70) × 2 × 1,000 − $15.04 fees');
});

test('year end: a washed loss whose replacement is still held is deferred; sold, it comes off that sale', async () => {
  const base = [
    fill('o', 'TS-M', 'YE', 'open', 'buy', 100, 10, '2026-12-01'),
    fill('c', 'TS-M', 'YE', 'close', 'sell', 100, 9, '2026-12-20'), // −100
    fill('r', 'SC-M', 'YE', 'open', 'buy', 100, 9, '2026-12-28'),
  ];
  const held = await model(base, { asOf: '2026-12-31' });
  assert.equal(held.wash.matches.length, 1);
  assert.equal(held.wash.matches[0].deferred, 100);
  assert.equal(held.wash.matches[0].replacementHeld, true);
  const { washEffect } = await import('../src/tax/wash');
  assert.equal(washEffect(held.wash.matches, '2026-01-01', '2026-12-31').deferred, 100);
  const sold = await model([...base, fill('rc', 'SC-M', 'YE', 'close', 'sell', 100, 9.5, '2026-12-30')], { asOf: '2026-12-31' });
  assert.equal(sold.wash.matches[0].deferred, 0);
  const sale = [...sold.wash.sales.values()].find((s) => s.id === 'r|rc')!;
  assert.equal(sale.carriedIn, 100);
  assert.equal(sale.adjPnl, 50 - 100, 'a $50 gain carrying $100 of washed loss is a $50 loss');
});

test('expired options: no closing fill past expiry counts as expired worthless on the expiry date', async () => {
  const { fifoLots } = await import('../src/tax/lots');
  const r = fifoLots([fill('o', 'TS-M', 'SPXW 260603P7550', 'open', 'buy', 2, 3.5, '2026-06-03')], { asOf: '2026-11-20' });
  assert.equal(r.open.length, 0);
  assert.equal(r.lots[0].expiredAssumed, true);
  assert.equal(r.lots[0].sold, '2026-06-03');
  assert.equal(r.lots[0].pnl, -700);
});

test('harvest: a Roth buy in the last 30 days sets the first clean sale date', async () => {
  const { harvestList } = await import('../src/tax/summary');
  const m = await model([
    fill('o', 'TS-M', 'HRV', 'open', 'buy', 100, 50, '2026-10-01'),
    fill('r', 'TS-R', 'HRV', 'open', 'buy', 50, 45, '2026-11-10'),
  ]);
  const rows = harvestList(m, [{ accountId: ACCT['TS-M'], accountTag: 'TS-M', symbol: 'HRV', assetType: 'equity', quantity: 100, averageCost: 50, currentPrice: 40, marketValue: 4000, openPnL: -1000 }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].firstCleanSale, '2026-12-11');
  assert.equal(rows[0].noRebuyUntil, '2027-01-11');
  assert.equal(rows[0].permanentRisk, true);
  assert.equal(rows[0].replacements[0].accountTag, 'TS-R');
  // Selling the Roth shares doesn't clear it (§1091(a) has no held-at-sale condition); the convention's date is shown apart.
  const sold = await model([
    fill('o', 'TS-M', 'HRV', 'open', 'buy', 100, 50, '2026-10-01'),
    fill('r', 'TS-R', 'HRV', 'open', 'buy', 50, 45, '2026-11-10'),
    fill('rc', 'TS-R', 'HRV', 'close', 'sell', 50, 44, '2026-11-12'),
  ]);
  const h = harvestList(sold, [{ accountId: ACCT['TS-M'], accountTag: 'TS-M', symbol: 'HRV', assetType: 'equity', quantity: 100, averageCost: 50, currentPrice: 40, marketValue: 4000, openPnL: -1000 }]);
  assert.equal(h[0].firstCleanSale, '2026-12-11');
  assert.equal(h[0].firstCleanSaleHeldOnly, '2026-11-20');
  assert.equal(h[0].replacements[0].held, 0);
});

test('closed accounts: analyzer legs map to lots (IBKR undated, Main wash legs only)', async () => {
  const { mapLegs } = await import('../src/history/closed-accounts');
  const leg = (id: number, account: string, rec: string, extra: Record<string, unknown> = {}) => ({
    leg_id: id, position_id: 'p', account_id: account, symbol: 'DELL', full_name: null, asset_type: 'Stock', expiry: null, strike: null,
    trade_date: '2026-03-20', open_date: '2026-03-17', quantity: 100, proceeds: 1000, cost: 1100, pnl: -100, rec_type: rec, ...extra,
  });
  const lots = mapLegs([
    leg(1, 'ts_10000000', 'Long'),
    leg(2, 'ts_10000000', 'Long', { asset_type: 'Call', expiry: '2026-04-17', strike: 150 }),
    leg(3, 'ibkr_U00000001', 'Long', { trade_date: '2026-08-28', open_date: '2026-01-01', quantity: 0, cost: 0, proceeds: -100 }),
    leg(4, 'ts_10000002', 'Long'),
    leg(5, 'ts_10000002', 'WS_Adj', { pnl: 100, proceeds: 0, cost: 0 }),
    leg(6, 'schwab_pcra', 'Long'),
  ]);
  assert.deepEqual(lots.map((l) => [l.accountTag, l.recType]), [['TS-T', 'Long'], ['TS-T', 'Long'], ['IB-T', 'Long'], ['TS-M', 'WS_Adj']]);
  assert.equal(lots[1].symbol, 'DELL 260417C150');
  assert.equal(lots[1].assetType, 'option');
  assert.equal(lots[1].quantity, 1, 'TradeStation statements give option legs in shares: 100 = one contract');
  assert.equal(lots[0].quantity, 100, 'stock stays in shares');
  // Schwab statements give option legs in contracts.
  const sc = mapLegs([leg(7, 'schwab_equity', 'Long', { asset_type: 'Call', expiry: '2026-04-17', strike: 150, quantity: 2 })]);
  assert.equal(sc[0].quantity, 2);
  assert.deepEqual([lots[2].saleDate, lots[2].openDate, lots[2].quantity, lots[2].dateApprox], ['2026-07-20', null, null, true]);
});

const closedRow = (key: string, symbol: string, open: string | null, sale: string, qty: number | null, pnl: number, rec = 'Long', extra: Partial<ClosedLotRow> = {}): ClosedLotRow => ({
  source_key: key, account_tag: 'TS-T', symbol, asset_type: 'equity', open_date: open, sale_date: sale, quantity: qty,
  proceeds: null, cost: null, pnl, rec_type: rec, date_approx: 0, ...extra,
});

test('closed accounts: a loss the broker washed (WS_Adj) is not washed again elsewhere; one it did not is the CPA\'s', async () => {
  // TS-T CRWD 2/23: five 100-share legs at a loss, each washed by the broker against the 2/23 rebuy
  // (WS_Adj, same amounts), then the rebuy's 500 shares sold at a loss; TS-R buys calls 3/18.
  const legs: ClosedLotRow[] = [];
  for (const [i, pnl] of [-319, -324, -336, -466, -489].entries()) {
    legs.push(closedRow(`l${i}`, 'CRWD', '2026-02-10', '2026-02-23', 100, pnl));
    legs.push(closedRow(`w${i}`, 'CRWD', '2026-02-23', '2026-02-23', 100, -pnl, 'WS_Adj'));
  }
  legs.push(closedRow('l5', 'CRWD', '2026-02-23', '2026-02-23', 500, -3086));
  const m = await model([fill('roth', 'TS-R', 'CRWD 260417C480', 'open', 'buy', 10, 20, '2026-03-18')], { closedLots: legs });
  const matched = m.wash.matches.filter((x) => x.strength !== 'possible');
  assert.deepEqual(matched.map((x) => [x.lossId, x.acqAccountTag, x.shares, Math.round(x.disallowed)]), [['l5', 'TS-R', 500, 3086]],
    'only the 500-share leg (its cost carries the broker\'s $1,934); the five washed legs are not washed twice');
  for (const i of [0, 1, 2, 3, 4]) assert.equal(m.wash.sales.get(`l${i}`)!.loss, 0);
  const { washEffect } = await import('../src/tax/wash');
  assert.equal(Math.round(washEffect(m.wash.matches, '2026-01-01', '2026-12-31').permanentRoth), 3086);

  // No WS_Adj leg: a same-account repurchase the broker didn't wash is not on the statement.
  const n = await model([fill('bf', 'TS-M', 'CE', 'open', 'buy', 100, 50, '2026-03-25')], {
    closedLots: [closedRow('t1', 'CE', '2026-03-17', '2026-03-20', 100, -300), closedRow('t2', 'CE', '2026-03-23', '2026-04-01', 100, 50)],
  });
  assert.deepEqual(n.wash.matches.map((x) => [x.lossId, x.acqAccountTag, x.location, x.shares, Math.round(x.disallowed)]), [
    ['t1', 'TS-T', 'same-account-adjust', 100, 300],
    ['t2', 'TS-M', 'other-taxable', 100, 250],
  ], 'the earliest replacement (TS-T 3/23, held at the sale) takes it and the desk carries it: t2\'s +50 becomes −250, washed by the TS-M buy');
  assert.equal(n.wash.sales.get('t2')!.carriedIn, 300);
});

test('same account: only an identical replacement is broker-reported; a call after a stock loss is the CPA\'s', async () => {
  const m = await model([
    fill('o', 'TS-M', 'BE', 'open', 'buy', 100, 50, '2026-07-01'),
    fill('c', 'TS-M', 'BE', 'close', 'sell', 100, 40, '2026-07-29'),
    fill('r', 'TS-M', 'BE 260918C200', 'open', 'buy', 1, 3, '2026-08-24'),
  ]);
  assert.equal(m.wash.matches[0].strength, 'likely');
  assert.equal(m.wash.matches[0].location, 'same-account-adjust');
  assert.equal(m.wash.matches[0].basisCarried, 1000);
  const { buildSummary } = await import('../src/tax/summary');
  const s = buildSummary(m, []);
  assert.equal(s.reconcile.brokerWash.length, 0, 'not in the broker reconciliation');
});

test('§1091(e): a short-sale loss is washed by a sale of the same stock within 30 days, each sold share once', async () => {
  const m = await model([
    fill('lo', 'TS-M', 'ARM', 'open', 'buy', 300, 100, '2026-06-01'),
    fill('lc', 'TS-M', 'ARM', 'close', 'sell', 300, 105, '2026-06-29'), // a long sale (a gain)
    fill('so', 'TS-M', 'ARM', 'open', 'sell', 500, 100, '2026-07-01'),
    fill('sc', 'TS-M', 'ARM', 'close', 'buy', 500, 110, '2026-07-23'), // short-sale loss −5,000, 24 days after the sale
  ]);
  const e = m.wash.matches.filter((x) => x.rule === 'sale');
  assert.deepEqual(e.map((x) => [x.acqId, x.shares, Math.round(x.disallowed), x.location]), [['lo|lc', 300, 3000, 'same-account-adjust']]);
  assert.equal(e[0].basisCarried, 0);
  const { washEffect } = await import('../src/tax/wash');
  assert.equal(washEffect(m.wash.matches, '2026-01-01', '2026-12-31').total, 0, 'left out of the net capital readings: the CPA\'s call');
  // A long-stock loss is not washed by another sale.
  const long = await model([
    fill('a', 'TS-M', 'ARM', 'open', 'buy', 100, 100, '2026-06-01'),
    fill('b', 'TS-M', 'ARM', 'close', 'sell', 100, 90, '2026-06-10'),
    fill('c', 'SC-M', 'ARM', 'open', 'buy', 100, 80, '2026-04-01'),
    fill('d', 'SC-M', 'ARM', 'close', 'sell', 100, 95, '2026-06-12'),
  ]);
  assert.equal(long.wash.matches.filter((x) => x.rule === 'sale').length, 0);
});

test('net capital readings: the 401k and calls bought are separate readings, never in the base', async () => {
  const { buildSummary } = await import('../src/tax/summary');
  const m = await model([
    ...lossXYZ(), // −200, 3/31
    fill('k', 'SC-4k', 'XYZ', 'open', 'buy', 50, 9, '2026-04-02'),
    fill('r', 'TS-R', 'XYZ 260918C10', 'open', 'buy', 1, 1, '2026-04-03'),
  ]);
  const s = buildSummary(m, []);
  const by = Object.fromEntries(s.netCapital.readings.map((r) => [r.key, Math.round(r.net)]));
  assert.deepEqual(by, { before: -200, identical: -200, 'identical+401k': -100, options: -100, 'options+401k': 0 });
  assert.equal(Math.round(s.netCapital.definite), -200, 'the base leaves the 401k out');
  assert.equal(Math.round(s.wash.effectDefinite.possibly401k), 100);
});

test('options past expiry: worthless only when out of the money at the close; in the money = exercised (equity) or intrinsic (index)', async () => {
  const { fifoLots } = await import('../src/tax/lots');
  const closes: Record<string, number> = { 'META|2026-04-27': 678.62, 'SPXW|2026-06-03': 7500, 'SPXW|2026-06-04': 7600 };
  const closeOn = (u: string, d: string) => closes[`${u}|${d}`] ?? null;
  const r = fifoLots([
    fill('m', 'TS-R', 'META 260427C675', 'open', 'buy', 9, 4, '2026-04-20'),
    fill('p', 'TS-M', 'SPXW 260603P7550', 'open', 'buy', 2, 3.5, '2026-06-03'),
    fill('q', 'TS-M', 'SPXW 260604P7550', 'open', 'buy', 1, 3.5, '2026-06-04'),
    fill('u', 'TS-M', 'ZZZ 260605C10', 'open', 'buy', 1, 1, '2026-06-01'),
  ], { asOf: '2026-11-20', closeOn });
  assert.equal(r.exercised.length, 1);
  assert.deepEqual([r.exercised[0].symbol, r.exercised[0].quantity, r.exercised[0].close], ['META 260427C675', 9, 678.62]);
  assert.equal(r.lots.some((l) => l.symbol.startsWith('META')), false, 'left out of realized');
  const itm = r.lots.find((l) => l.openFillId === 'p')!;
  assert.equal(itm.cashSettledAt, 50);
  assert.equal(itm.pnl, (50 - 3.5) * 2 * 100, 'SPXW 7550P at 7500: cash-settled at $50');
  const otm = r.lots.find((l) => l.openFillId === 'q')!;
  assert.equal(otm.pnl, -350);
  assert.equal(otm.expiryClose, 7600);
  const unknown = r.lots.find((l) => l.openFillId === 'u')!;
  assert.equal(unknown.expiryClose, null, 'no close on file: worthless, unverified');
});

test('alert tax-wash: buys and losing sales that wash a loss off the 1099-Bs, one per account, name, day and side, in-app only, never twice', async () => {
  const { getDb } = await import('../src/db/schema');
  const db = getDb();
  const ins = db.prepare(`INSERT INTO fills (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier, time, et_date, fees, seq)
    VALUES (@fill_id, @broker, @account_id, @account_tag, @symbol, @asset_type, @effect, @side, @quantity, @price, 1, @time, @et_date, @fees, @seq)`);
  for (const f of [...lossXYZ(), fill('roth-buy', 'TS-R', 'XYZ', 'open', 'buy', 100, 9, '2026-04-02'), fill('other', 'TS-R', 'ZZZ', 'open', 'buy', 10, 9, '2026-04-02')]) ins.run(f);
  const { checkWashFills, washAlerts } = await import('../src/tax/alerts');
  const first = checkWashFills(['roth-buy', 'other']);
  assert.equal(first.length, 1, 'ZZZ has no loss');
  assert.equal(first[0].kind, 'tax-wash');
  assert.equal(first[0].severity, 'warn');
  assert.match(first[0].title, /lost for good/);
  assert.equal(checkWashFills(['roth-buy']).length, 0, 'never twice');
  const { relaysToWebhook } = await import('../src/alerts/engine');
  assert.equal(relaysToWebhook('tax-wash'), false, 'not in ALERT_WEBHOOK_KINDS');

  // Pure: an entry in 7 orders is one alert; an identical same-account rebuy (the broker's) raises none;
  // a losing sale after a Roth buy alerts on the sale.
  const seven = await model([
    fill('bo', 'TS-M', 'XYZ', 'open', 'buy', 700, 10, '2026-02-20'),
    fill('bc', 'TS-M', 'XYZ', 'close', 'sell', 700, 8, '2026-03-31'),
    ...[1, 2, 3, 4, 5, 6, 7].map((i) => fill(`r${i}`, 'TS-R', 'XYZ', 'open', 'buy', 100, 9, '2026-04-02', { hhmm: `15:0${i}` })),
  ]);
  assert.equal(washAlerts(seven, ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']).length, 1);
  const same = await model([...lossXYZ(), fill('s', 'TS-M', 'XYZ', 'open', 'buy', 100, 9, '2026-04-02')]);
  assert.equal(washAlerts(same, ['s']).length, 0);
  const sale = await model([
    fill('o', 'TS-M', 'NVDA', 'open', 'buy', 700, 140, '2026-11-01'),
    fill('rb', 'TS-R', 'NVDA', 'open', 'buy', 500, 137, '2026-11-18', { hhmm: '15:12' }),
    fill('c', 'TS-M', 'NVDA', 'close', 'sell', 700, 137, '2026-11-18', { hhmm: '16:03' }),
  ]);
  const a = washAlerts(sale, ['c']);
  assert.equal(a.length, 1);
  assert.match(a[0].title, /TS-M sold NVDA at a loss; \$1,500 washed by TS-R/);
  assert.equal(a[0].severity, 'warn');
});

test('pre-trade: what a buy today would wash', async () => {
  const { washExposure } = await import('../src/tax/summary');
  const m = await model([...lossXYZ()], { asOf: '2026-04-10' });
  const buy = washExposure(m, 'XYZ', { kind: 'stock', side: 'buy' }, '2026-04-10');
  assert.equal(buy.length, 1);
  assert.equal(buy[0].unwashed, 200);
  assert.equal(buy[0].accountTag, 'TS-M');
  assert.equal(washExposure(m, 'XYZ', { kind: 'call', side: 'buy' }, '2026-04-10')[0].strength, 'likely');
  assert.equal(washExposure(m, 'XYZ', { kind: 'stock', side: 'sell' }, '2026-04-10').length, 0, 'a short does not wash a long loss');
  assert.equal(washExposure(m, 'XYZ', { kind: 'stock', side: 'buy' }, '2026-05-01').length, 0, 'outside 30 days');
  // Already washed by a later buy: nothing left to wash.
  const done = await model([...lossXYZ(), fill('r', 'SC-M', 'XYZ', 'open', 'buy', 100, 9, '2026-04-05')], { asOf: '2026-04-10' });
  assert.equal(washExposure(done, 'XYZ', { kind: 'stock', side: 'buy' }, '2026-04-10').length, 0);
  // Only the ticket's shares: 10 shares wash a tenth of a 100-share loss; an option = 100 shares; size unknown = all.
  const { washOnBuy } = await import('../src/tax/summary');
  assert.deepEqual([washOnBuy(buy, 10).amount, washOnBuy(buy, 10).capped], [20, true]);
  assert.equal(washOnBuy(buy, 100).amount, 200);
  assert.equal(washOnBuy(buy, 1 * 100).amount, 200);
  assert.deepEqual([washOnBuy(buy, null).amount, washOnBuy(buy, null).capped], [200, false]);
});
