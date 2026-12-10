import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-whatif-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { UnifiedPosition } from '../src/brokers/types';

type WhatIf = typeof import('../src/risk/whatif');
type B76 = typeof import('../src/vol/black76');
let W: WhatIf;
let black76: B76['black76'];
let impliedVol: B76['impliedVol'];

/** src/ modules load after DB_PATH is set (CLAUDE.md: tests await-import). */
async function load(): Promise<void> {
  if (W) return;
  W = await import('../src/risk/whatif');
  ({ black76, impliedVol } = await import('../src/vol/black76'));
}

const pos = (over: Partial<UnifiedPosition>): UnifiedPosition => ({
  id: Math.random().toString(36).slice(2), accountId: 'A1', accountTag: 'TS-T', broker: 'tradestation',
  assetType: 'equity', symbol: 'AAA', description: '', quantity: 100, averageCost: 100, currentPrice: 100,
  marketValue: 10_000, dayPnL: 0, dayPnLPercent: 0, openPnL: 0, openPnLPercent: 0, ...over,
});

const DAY = 86_400_000;
const NOW = new Date('2026-11-20T15:00:00Z');
const expiryIn = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString().slice(0, 10);

/** A call or put on AAA with a broker IV (percent, as Schwab sends it). */
const opt = (over: Partial<UnifiedPosition> & { days: number; ivPct?: number }): UnifiedPosition => {
  const { days, ivPct = 30, ...rest } = over;
  return pos({
    assetType: 'option', symbol: `AAA ${days}d`, underlyingSymbol: 'AAA', optionType: 'call', strikePrice: 100,
    expirationDate: `${expiryIn(days)}T00:00:00Z`, quantity: 1, currentPrice: 5, marketValue: 500,
    greeks: { delta: 0.5, gamma: 0.02, theta: -0.05, vega: 0.2, rho: 0, impliedVolatility: ivPct },
    ...rest,
  });
};

function inputs(positions: UnifiedPosition[], over: Partial<Parameters<WhatIf['computeWhatIf']>[0]> = {}) {
  return {
    positions,
    now: NOW,
    prices: new Map([['AAA', 100]]),
    betasQqq: new Map([['AAA', 1]]),
    betasGold: new Map<string, number>(),
    iv30: new Map<string, number>(),
    r: 0.04,
    // Day 0 = now; +1/+5/+20 sessions taken as 1/7/28 calendar days at the same hour.
    horizonMs: [NOW.getTime(), NOW.getTime() + DAY, NOW.getTime() + 7 * DAY, NOW.getTime() + 28 * DAY],
    expiryMs: (ymd: string) => Date.parse(`${ymd}T21:00:00Z`),
    ...over,
  };
}

const IV0 = 2; // index of the 0-point IV shift
const at = (moves: number[], pct: number) => moves.indexOf(pct);

test('Black-76 matches textbook values', async () => {
  await load();
  // Black-Scholes S=100 K=100 T=1 r=5% σ=20%: call 10.4506, put 5.5735 (F = S·e^{rT}).
  const F = 100 * Math.exp(0.05);
  assert.ok(Math.abs(black76(F, 100, 1, 0.2, 0.05, true) - 10.4506) < 1e-3);
  assert.ok(Math.abs(black76(F, 100, 1, 0.2, 0.05, false) - 5.5735) < 1e-3);
  // ATM forward, r = 0: F·(N(σ√T/2) − N(−σ√T/2)) = 7.9656.
  assert.ok(Math.abs(black76(100, 100, 1, 0.2, 0, true) - 7.9656) < 1e-3);
  // impliedVol inverts it.
  const iv = impliedVol(10.4506, F, 100, 1, 0.05, true);
  assert.ok(iv != null && Math.abs(iv - 0.2) < 1e-4);
});

test('day 0, no move, no IV shift is exactly zero', async () => {
  await load();
  const r = W.computeWhatIf(inputs([opt({ days: 60 }), pos({ symbol: 'AAA', quantity: 100 })]));
  for (const axis of ['qqq', 'gold'] as const) {
    const a = r.axes[axis];
    assert.equal(a.grid[IV0][0][at(a.moves, 0)], 0);
  }
  assert.deepEqual(r.axes.qqq.moves.slice(0, 2), [-15, -14]);
  assert.equal(r.axes.qqq.moves[r.axes.qqq.moves.length - 1], 10);
});

test('a long call P&L curve is convex in the move', async () => {
  await load();
  const r = W.computeWhatIf(inputs([opt({ days: 60, quantity: 2 })]));
  const curve = r.axes.qqq.grid[IV0][0];
  for (let i = 1; i < curve.length - 1; i++) {
    const second = curve[i + 1] - 2 * curve[i] + curve[i - 1];
    assert.ok(second >= -2, `second difference ${second} at ${r.axes.qqq.moves[i]}%`); // ±$1 rounding per point
  }
  // Losses capped by the premium: a −15% move can't lose more than the option's value.
  const value = r.positions[0].modelValue!;
  assert.ok(curve[0] >= -value * 200 - 1);
  // More vol, more value.
  assert.ok(r.axes.qqq.grid[4][0][at(r.axes.qqq.moves, 0)] > 0);
  assert.ok(r.axes.qqq.grid[0][0][at(r.axes.qqq.moves, 0)] < 0);
  // Time decay: +20 sessions at no move loses money.
  assert.ok(r.axes.qqq.grid[IV0][3][at(r.axes.qqq.moves, 0)] < 0);
});

test('a short put loses on a fall and gains a little on a rise', async () => {
  await load();
  const r = W.computeWhatIf(inputs([opt({ days: 45, optionType: 'put', strikePrice: 95, quantity: -3, currentPrice: 2 })]));
  const g = r.axes.qqq.grid[IV0][0];
  const m = r.axes.qqq.moves;
  assert.ok(g[at(m, -10)] < -500, `short put at −10%: ${g[at(m, -10)]}`);
  assert.ok(g[at(m, 5)] > 0);
  // The gain is capped by the premium received (3 × 100 × model value).
  assert.ok(g[at(m, 10)] <= r.positions[0].modelValue! * 300 + 1);
  // Short options gain from time decay and lose from a vol rise.
  assert.ok(r.axes.qqq.grid[IV0][3][at(m, 0)] > 0);
  assert.ok(r.axes.qqq.grid[4][0][at(m, 0)] < 0);
});

test('an option expired by the horizon is worth its intrinsic value', async () => {
  await load();
  const p = opt({ days: 2, strikePrice: 95, quantity: 1 });
  const r = W.computeWhatIf(inputs([p]));
  const base = r.positions[0].modelValue!;
  const m = r.axes.qqq.moves;
  // Horizon +5 (7 calendar days) is past a 2-day expiry: P&L = 100 × (max(S'−95, 0) − base),
  // never below −mark ($5) a share: an option can't be worth less than nothing.
  for (const pct of [-10, -5, 0, 5]) {
    const S1 = 100 * (1 + pct / 100);
    const expected = Math.round(100 * Math.max(Math.max(S1 - 95, 0) - base, -5));
    assert.equal(r.axes.qqq.grid[IV0][2][at(m, pct)], expected, `move ${pct}%`);
  }
  // IV shifts don't matter once expired.
  assert.equal(r.axes.qqq.grid[0][2][at(m, -5)], r.axes.qqq.grid[4][2][at(m, -5)]);
});

test('stocks and futures move linearly by beta; other futures sit out', async () => {
  await load();
  const r = W.computeWhatIf(inputs([
    pos({ symbol: 'TQQQ', quantity: 100, currentPrice: 50, marketValue: 5000 }),
    pos({ assetType: 'future', symbol: '/MGCG27', quantity: 3, currentPrice: 3600, marketValue: 0, contractMultiplier: 10 }),
    pos({ assetType: 'future', symbol: '/CLF27', quantity: 1, currentPrice: 60, marketValue: 0 }),
    pos({ assetType: 'future', symbol: '/MNQZ26', quantity: -2, currentPrice: 20_000, marketValue: 0 }),
  ], { betasQqq: new Map([['TQQQ', 3]]) }));
  const q = r.axes.qqq.grid[IV0][0];
  const g = r.axes.gold.grid[IV0][0];
  const m = r.axes.qqq.moves;
  // QQQ −10%: TQQQ 3 × −10% × $5,000 = −1,500; short 2 MNQ: −2 × 2 × 20,000 × −10% = +8,000; gold and crude 0.
  assert.equal(q[at(m, -10)], -1500 + 8000);
  // Gold −10%: 3 MGC × 10 oz × 3,600 × −10% = −10,800; nothing else moves.
  assert.equal(g[at(m, -10)], -10_800);
  // Same at every horizon (linear legs don't decay).
  assert.equal(r.axes.gold.grid[IV0][3][at(m, -10)], -10_800);
  const crude = r.positions.find((p) => p.symbol === '/CLF27')!;
  assert.deepEqual(crude.beta, { qqq: 0, gold: 0 });
  // A move never takes a price below zero: TQQQ at −15% × 3 = −45%, fine; beta 10 would floor at −100%.
  const r2 = W.computeWhatIf(inputs([pos({ symbol: 'LEV', quantity: 10, currentPrice: 10, marketValue: 100 })], { betasQqq: new Map([['LEV', 10]]) }));
  assert.equal(r2.axes.qqq.grid[IV0][0][at(m, -15)], -100);
});

test('IV order: broker, then mark, then 30-day reading, else linear by delta (flagged)', async () => {
  await load();
  const T = 60 / 365;
  const broker = W.pickIv(opt({ days: 60, ivPct: 30 }), 100, T, 0.04, 0.5);
  assert.deepEqual(broker, { iv: 0.3, source: 'broker' });
  const fromMark = W.pickIv(opt({ days: 60, ivPct: -999, currentPrice: 5 }), 100, T, 0.04, 0.5);
  assert.equal(fromMark.source, 'mark');
  assert.ok(fromMark.iv! > 0.1 && fromMark.iv! < 0.6);
  const vix = W.pickIv(opt({ days: 60, ivPct: 90, underlyingSymbol: '$VIX.X', currentPrice: 0 }), 18, T, 0.04, null);
  assert.equal(vix.source, 'delta'); // broker IV never used for VIX; no mark, no 30d reading
  const iv30 = W.pickIv(opt({ days: 60, ivPct: 0, currentPrice: 0 }), 100, T, 0.04, 0.42);
  assert.deepEqual(iv30, { iv: 0.42, source: 'iv30' });

  const r = W.computeWhatIf(inputs([opt({ days: 60, ivPct: 0, currentPrice: 0, quantity: 1, greeks: { delta: 0.6, gamma: 0, theta: 0, vega: 0, rho: 0, impliedVolatility: 0 } })]));
  assert.equal(r.positions[0].ivSource, 'delta');
  assert.ok(r.flagged.some((f) => /linearly by delta/.test(f.reason)));
  // Linear by delta: 0.6 × 1 × 100 × $100 × −10% = −600, at every horizon.
  const m = r.axes.qqq.moves;
  assert.equal(r.axes.qqq.grid[IV0][0][at(m, -10)], -600);
  assert.equal(r.axes.qqq.grid[IV0][3][at(m, -10)], -600);
});

test('axis betas: index futures 1, gold-linked names by beta, missing betas flagged', async () => {
  await load();
  const b = (p: UnifiedPosition, axis: 'qqq' | 'gold', q = new Map<string, number>(), g = new Map<string, number>()) => W.axisBeta(p, axis, q, g);
  assert.deepEqual(b(pos({ assetType: 'future', symbol: '/MNQH27' }), 'qqq'), { beta: 1, assumed: false });
  assert.deepEqual(b(pos({ assetType: 'future', symbol: '/ESZ26' }), 'qqq', new Map([['/ES', 0.8]])), { beta: 0.8, assumed: false });
  assert.deepEqual(b(pos({ assetType: 'future', symbol: '/GCZ26' }), 'qqq'), { beta: 0, assumed: false });
  assert.deepEqual(b(pos({ assetType: 'future', symbol: '/GCZ26' }), 'gold'), { beta: 1, assumed: false });
  assert.deepEqual(b(pos({ symbol: 'GDX' }), 'gold', undefined, new Map([['GDX', 1.9]])), { beta: 1.9, assumed: false });
  assert.deepEqual(b(pos({ symbol: 'GLD' }), 'gold'), { beta: 1, assumed: true });
  assert.deepEqual(b(pos({ symbol: 'NVDA' }), 'gold'), { beta: 0, assumed: false });
  assert.deepEqual(b(pos({ symbol: 'NVDA' }), 'qqq'), { beta: 1, assumed: true });
  const r = W.computeWhatIf(inputs([pos({ symbol: 'ZZZ' })], { betasQqq: new Map() }));
  assert.ok(r.flagged.some((f) => f.symbol === 'ZZZ' && /assumed 1/.test(f.reason)));
});

test('hedge line: N × multiplier × price × beta × move', async () => {
  await load();
  const mnq = { multiplier: 2, price: 20_000, beta: { qqq: 1, gold: 0 } };
  assert.equal(W.hedgePnl(-3, mnq, 'qqq', -10), 12_000);
  assert.equal(W.hedgePnl(-3, mnq, 'qqq', 5), -6_000);
  assert.equal(W.hedgePnl(-3, mnq, 'gold', -10), 0);
  const mgc = { multiplier: 10, price: 3_600, beta: { qqq: 0, gold: 1 } };
  assert.equal(W.hedgePnl(2, mgc, 'gold', -10), -7_200);
  assert.equal(W.hedgePnl(2, { ...mgc, price: null }, 'gold', -10), 0);
  // The result carries both hedge specs for the client.
  const r = W.computeWhatIf(inputs([], { hedgePrices: { MNQ: 20_000, MGC: 3_600 } }));
  assert.deepEqual(r.hedges.map((h) => [h.key, h.multiplier, h.price]), [['MNQ', 2, 20_000], ['MGC', 10, 3_600]]);
});

test('model greeks are in the snapshot units (shares-equivalent delta)', async () => {
  await load();
  const r = W.computeWhatIf(inputs([opt({ days: 60, quantity: 10, strikePrice: 100 }), pos({ symbol: 'AAA', quantity: 100 })]));
  // An ATM 60-day call has Δ ≈ 0.55: 10 contracts × 100 ≈ 550 + 100 shares.
  assert.ok(r.greeks.model.delta > 580 && r.greeks.model.delta < 720, `delta ${r.greeks.model.delta}`);
  assert.ok(r.greeks.model.theta < 0);
  assert.ok(r.greeks.model.vega > 0);
  assert.equal(r.greeks.model.optionCount, 1);
});

test('an option on a future prices off the future (F = S, no carry) with the futures multiplier', async () => {
  await load();
  const p = opt({ days: 30, underlyingSymbol: '/GCZ26', strikePrice: 3600, ivPct: 20, quantity: -1, currentPrice: 80 });
  const r = W.computeWhatIf(inputs([p], { prices: new Map([['/GCZ26', 3600]]) }));
  const row = r.positions[0];
  const T = (Date.parse(`${expiryIn(30)}T21:00:00Z`) - NOW.getTime()) / (365 * DAY);
  assert.ok(Math.abs(row.modelValue! - black76(3600, 3600, T, 0.2, 0.04, true)) < 1e-9);
  assert.deepEqual(row.beta, { qqq: 0, gold: 1 });
  // Short 1 GC call (100 oz): a +5% gold move loses about Δ × 100 × 180.
  const m = r.axes.gold.moves;
  const loss = r.axes.gold.grid[IV0][0][at(m, 5)];
  assert.ok(loss < -5_000 && loss > -18_000, `loss ${loss}`);
  assert.equal(r.axes.qqq.grid[IV0][0][at(m, 5)], 0);
});

test('a broker IV that misprices the mark gives way to the mark\'s IV; a long never loses more than its mark', async () => {
  await load();
  // The 2026-11-20 case: a same-day QQQ call, broker IV 66.5%, priced 3.5 by the model vs a 1.32 mark.
  const now = new Date('2026-11-20T16:09:00Z');
  const call = pos({
    assetType: 'option', symbol: 'QQQ 261120C635', underlyingSymbol: 'QQQ', optionType: 'call', strikePrice: 635,
    expirationDate: '2026-11-20T00:00:00Z', quantity: 10, currentPrice: 1.32, marketValue: 1_320,
    greeks: { delta: 0.23, gamma: 0.031, theta: -1, vega: 0.1, rho: 0, impliedVolatility: 66.5 },
  });
  const close = (ymd: string) => Date.parse(`${ymd}T21:00:00Z`);
  const r = W.computeWhatIf(inputs([call], {
    now, prices: new Map([['QQQ', 634.2]]), betasQqq: new Map([['QQQ', 1]]),
    horizonMs: [now.getTime(), close('2026-11-23'), close('2026-11-27'), close('2026-12-18')], expiryMs: close,
  }));
  const row = r.positions[0];
  assert.equal(row.ivSource, 'mark');
  assert.ok(Math.abs(row.modelValue! - 1.32) < 0.01, `model ${row.modelValue}`);
  assert.ok(row.flags.some((f) => /IV from the mark .* broker IV 66\.5%/.test(f)), row.flags.join(' | '));
  // −10%: the call goes to ~0, so the loss is about the $1,320 it is worth — not the model's $3.5k.
  assert.ok(row.pnlMinus10.qqq >= -1_320 - 1 && row.pnlMinus10.qqq < -1_200, `${row.pnlMinus10.qqq}`);
  const m = r.axes.qqq.moves;
  for (let hi = 0; hi < 4; hi++) for (const g of r.axes.qqq.grid) assert.ok(g[hi][at(m, -15)] >= -1_320 - 1);

  // When the mark implies no IV (below intrinsic at a stale price) the broker IV stays, flagged, and the floor still holds.
  const stale = W.computeWhatIf(inputs([call], {
    now, prices: new Map([['QQQ', 645.04]]), horizonMs: [now.getTime(), close('2026-11-23'), close('2026-11-27'), close('2026-12-18')], expiryMs: close,
  }));
  assert.equal(stale.positions[0].ivSource, 'broker');
  assert.ok(stale.positions[0].flags.some((f) => /model .* vs mark 1\.32/.test(f)));
  assert.ok(stale.positions[0].pnlMinus10.qqq >= -1_320 - 1);
});

test('an underlying from an old last close is flagged; hedge prices carry their source', async () => {
  await load();
  const r = W.computeWhatIf(inputs([opt({ days: 60 })], {
    priceInfo: new Map([['AAA', { source: 'close' as const, asOf: '2026-11-19', stale: true }]]),
    hedgePrices: { MNQ: { price: 26_600.25, source: 'close' as const, asOf: '2026-11-19', stale: true }, MGC: 3_600 },
  }));
  assert.deepEqual(r.staleUnderlyings, [{ key: 'AAA', asOf: '2026-11-19' }]);
  assert.ok(r.positions[0].flags.some((f) => /from the last close 2026-11-19/.test(f)));
  assert.deepEqual(r.positions[0].underlyingSource, { source: 'close', asOf: '2026-11-19', stale: true });
  const [mnq, mgc] = r.hedges;
  assert.deepEqual([mnq.price, mnq.priceSource, mnq.priceAsOf, mnq.stale], [26_600.25, 'close', '2026-11-19', true]);
  assert.deepEqual([mgc.priceSource, mgc.stale], ['quote', false]);
  // A live quote (no price info) is not flagged.
  assert.deepEqual(W.computeWhatIf(inputs([opt({ days: 60 })])).staleUnderlyings, []);
});

test('VIX options: priced on the expiry\'s forward, never by a spot-based delta', async () => {
  await load();
  const exp = expiryIn(26);
  const vixCall = opt({
    days: 26, symbol: 'VIX 261216C20', underlyingSymbol: '$VIX.X', strikePrice: 20, currentPrice: 1.5, quantity: 5, ivPct: 95,
    greeks: { delta: 0.45, gamma: 0.05, theta: -0.02, vega: 0.03, rho: 0, impliedVolatility: 95 },
  });
  const base = { prices: new Map([['$VIX.X', 23]]), betasQqq: new Map([['$VIX.X', -4]]) };
  // No forward: left out, flagged, no linear leg from Schwab's delta.
  const out = W.computeWhatIf(inputs([vixCall], base));
  assert.equal(out.positions[0].modelValue, null);
  assert.ok(out.flagged.some((f) => /VIX option without the .* forward: left out/.test(f.reason)));
  assert.equal(out.axes.qqq.grid[IV0][0][at(out.axes.qqq.moves, -10)], 0);
  assert.equal(out.greeks.model.delta, 0);
  // With the forward (19.5, below spot): F = forward, IV from the mark (never the broker's), moves with VIX's beta.
  const fwd = W.computeWhatIf(inputs([vixCall], { ...base, vixForwards: new Map([[exp, 19.5]]) }));
  const row = fwd.positions[0];
  assert.equal(row.ivSource, 'mark');
  assert.equal(row.underlyingPx, 19.5);
  const T = (Date.parse(`${exp}T21:00:00Z`) - NOW.getTime()) / (365 * DAY);
  assert.ok(Math.abs(black76(19.5, 20, T, row.iv!, 0.04, true) - 1.5) < 1e-6);
  // QQQ −10% → VIX forward +40% → the call gains.
  assert.ok(fwd.axes.qqq.grid[IV0][0][at(fwd.axes.qqq.moves, -10)] > 0);
});

test('an option moved linearly by delta never loses more than its mark', async () => {
  await load();
  // No IV anywhere (broker sentinel, no 30-day reading) and a mark below intrinsic: linear by delta.
  const p = opt({ days: 30, ivPct: -999, strikePrice: 80, currentPrice: 2, quantity: 3, greeks: { delta: 0.9, gamma: 0, theta: 0, vega: 0, rho: 0, impliedVolatility: -999 } });
  const r = W.computeWhatIf(inputs([p]));
  assert.equal(r.positions[0].ivSource, 'delta');
  // Δ 0.9 × $100 × −15% = −$13.5 a share, floored at the $2 mark: −2 × 3 × 100.
  assert.equal(r.axes.qqq.grid[IV0][0][at(r.axes.qqq.moves, -15)], -600);
  // −1%: −0.9 a share, above the floor.
  assert.equal(r.axes.qqq.grid[IV0][0][at(r.axes.qqq.moves, -1)], -270);
});
