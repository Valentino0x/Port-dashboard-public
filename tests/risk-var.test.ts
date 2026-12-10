import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-risk-var-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

import type { UnifiedPosition } from '../src/brokers/types';

const pos = (over: Partial<UnifiedPosition>): UnifiedPosition => ({
  id: Math.random().toString(36).slice(2), accountId: 'A1', accountTag: 'TS-T', broker: 'tradestation',
  assetType: 'equity', symbol: 'AAA', description: '', quantity: 100, averageCost: 100, currentPrice: 100,
  marketValue: 10_000, dayPnL: 0, dayPnLPercent: 0, openPnL: 0, openPnLPercent: 0, ...over,
});

const greeks = (delta: number, vega = 0) => ({ delta, gamma: 0, theta: 0, vega, rho: 0, impliedVolatility: 0.3 });

/** Deterministic pseudo-random returns in about ±2%. */
function noise(n: number, seed: number): number[] {
  let s = seed;
  return Array.from({ length: n }, () => {
    s = (s * 16807) % 2147483647;
    return (s / 2147483647 - 0.5) * 0.04;
  });
}
function pricesFrom(start: number, returns: number[]): number[] {
  const out = [start];
  for (const r of returns) out.push(out[out.length - 1] * (1 + r));
  return out;
}
function datesFor(n: number): string[] {
  const out: string[] = [];
  const d = new Date(Date.UTC(2026, 5, 1));
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

// 80 aligned sessions: SPY, AAA ≈ 1.5 × SPY + noise, ES tracks SPY with its own beta.
const N = 80;
const dates = datesFor(N);
const spyR = noise(N - 1, 7);
const aaaR = spyR.map((r, i) => 1.5 * r + noise(N - 1, 11)[i] * 0.3);
const esR = spyR.map((r, i) => 0.7 * r + noise(N - 1, 23)[i] * 0.2);
const closes = new Map<string, number[]>([
  ['SPY', pricesFrom(500, spyR)],
  ['AAA', pricesFrom(80, aaaR)],
  ['/ES', pricesFrom(6000, esR)],
]);
const history = { dates, closes };
const lastAAA = closes.get('AAA')![N - 1];

test('a long call: exposure is delta × qty × 100 × underlying price, and SPX −5% moves it by its beta', async () => {
  const { varFromHistory, positionNotional } = await import('../src/risk/var-math');
  const { betaOf } = await import('../src/discipline/rules');
  const call = pos({
    assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', strikePrice: 85,
    quantity: 3, currentPrice: 4.2, marketValue: 1_260, greeks: greeks(0.6),
  });

  // Dollar delta on the underlying, not on the premium.
  assert.ok(Math.abs(positionNotional(call, lastAAA) - 0.6 * 3 * 100 * lastAAA) < 1e-9);
  assert.notEqual(positionNotional(call, lastAAA), 0.6 * 3 * 100 * 4.2);

  const beta = betaOf(dates.map((date, i) => ({ date, close: closes.get('AAA')![i] })),
    dates.map((date, i) => ({ date, close: closes.get('SPY')![i] })))!;
  assert.ok(beta > 1.3 && beta < 1.7, `synthetic beta ≈ 1.5, got ${beta}`);

  const r = varFromHistory([call], history);
  const s5 = r.stressScenarios.find((s) => s.name === 'SPX -5%')!;
  const s10 = r.stressScenarios.find((s) => s.name === 'SPX -10%')!;
  const expected = 0.6 * 3 * 100 * lastAAA * beta * -0.05;
  assert.ok(Math.abs(s5.estimatedPnL - expected) <= 0.5, `${s5.estimatedPnL} vs ${expected}`);
  // −10% on delta alone (2 × expected ≈ −$2.4k) would lose more than the $1,260 paid: the premium floor binds.
  assert.ok(2 * expected < -1_260 && expected > -1_260);
  assert.equal(s10.estimatedPnL, -1_260);
  assert.equal(s5.affectedPositions, 1);
  assert.equal(s5.assumedDeltaCount, 0);
  assert.equal(s5.assumedBetaCount, 0);
  assert.equal(r.assumedDeltaCount, 0);
  assert.equal(r.assumedPriceCount, 0);
});

test('a held stock\'s live price beats the last close as the option\'s underlying price', async () => {
  const { underlyingPrices } = await import('../src/risk/var-math');
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', greeks: greeks(0.5) });
  assert.equal(underlyingPrices([call], closes).get('AAA'), lastAAA);
  assert.equal(underlyingPrices([call, pos({ symbol: 'AAA', currentPrice: 91.5 })], closes).get('AAA'), 91.5);
  // TradeStation's barcharts send Close as a string: still a price (it used to fall back to the strike).
  const strings = new Map([['AAA', closes.get('AAA')!.map((c) => String(c)) as unknown as number[]]]);
  assert.equal(underlyingPrices([call], strings).get('AAA'), lastAAA);
});

test('a missing delta reads ±0.5 by call/put and is counted', async () => {
  const { positionExposure, varFromHistory } = await import('../src/risk/var-math');
  const put = pos({ assetType: 'option', symbol: 'AAA 261218P75', underlyingSymbol: 'AAA', optionType: 'put', quantity: 2, currentPrice: 3 });
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', quantity: 1, currentPrice: 4 });
  const e1 = positionExposure(put, 100);
  const e2 = positionExposure(call, 100);
  assert.equal(e1.dollars, -0.5 * 2 * 100 * 100);
  assert.equal(e2.dollars, 0.5 * 1 * 100 * 100);
  assert.ok(e1.assumedDelta && e2.assumedDelta);

  const r = varFromHistory([put, call, pos({ symbol: 'AAA', quantity: 10, currentPrice: 90, marketValue: 900 })], history);
  assert.equal(r.assumedDeltaCount, 2);
  const s5 = r.stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.equal(s5.assumedDeltaCount, 2);
  assert.equal(s5.affectedPositions, 3);
  // Stock (90) is held: live price for the options. Net delta dollars = (−100 + 50 + 10) × 90.
  assert.equal(r.netExposure, Math.round((-100 + 50 + 10) * 90));
});

test('an unknown underlying price falls back to the strike and is counted', async () => {
  const { positionExposure } = await import('../src/risk/var-math');
  const call = pos({ assetType: 'option', symbol: 'ZZZ 261218C40', underlyingSymbol: 'ZZZ', optionType: 'call', strikePrice: 40, quantity: 5, greeks: greeks(0.3) });
  const e = positionExposure(call, null);
  assert.equal(e.dollars, 0.3 * 5 * 100 * 40);
  assert.equal(e.assumedPrice, true);
});

test('option multiplier: its own if carried, a futures underlying\'s, else 100', async () => {
  const { optionMultiplier, positionExposure } = await import('../src/risk/var-math');
  assert.equal(optionMultiplier(pos({ assetType: 'option', underlyingSymbol: 'AAA' })), 100);
  assert.equal(optionMultiplier(pos({ assetType: 'option', underlyingSymbol: '/ESZ26' })), 50);
  assert.equal(optionMultiplier(pos({ assetType: 'option', underlyingSymbol: '/ESZ26', contractMultiplier: 5 })), 5);
  const esCall = pos({ assetType: 'option', symbol: './ESZ26C6000', underlyingSymbol: '/ESZ26', optionType: 'call', quantity: 2, greeks: greeks(0.4) });
  assert.equal(positionExposure(esCall, 6000).dollars, 0.4 * 2 * 50 * 6000);
});

test('VaR of a single stock = the empirical percentile of its dollar P&L', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const qty = 200, price = 82;
  const stock = pos({ symbol: 'AAA', quantity: qty, currentPrice: price, marketValue: qty * price });
  const r = varFromHistory([stock], { dates, closes: new Map([['AAA', closes.get('AAA')!]]) });

  const c = closes.get('AAA')!;
  const pnl = c.slice(1).map((x, i) => qty * price * (x / c[i] - 1)).sort((a, b) => a - b);
  const pct = (p: number) => {
    const idx = (p / 100) * (pnl.length - 1), lo = Math.floor(idx), hi = Math.ceil(idx);
    return pnl[lo] + (pnl[hi] - pnl[lo]) * (idx - lo);
  };
  assert.equal(r.observations, N - 1);
  assert.equal(r.historicalVaR.confidence95, +pct(5).toFixed(0));
  assert.equal(r.historicalVaR.confidence99, +pct(1).toFixed(0));
  assert.equal(r.historicalVaR.confidence95Pct, +((pct(5) / (qty * price)) * 100).toFixed(2));
  assert.equal(r.portfolioValue, qty * price);
  assert.ok(r.historicalVaR.confidence95 < 0);
});

test('VaR of a call runs its dollar delta through the underlying\'s returns', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', quantity: 4, currentPrice: 3, marketValue: 1_200, greeks: greeks(0.5) });
  const r = varFromHistory([call], history);
  const c = closes.get('AAA')!;
  const exposure = 0.5 * 4 * 100 * lastAAA;
  const pnl = c.slice(1).map((x, i) => exposure * (x / c[i] - 1)).sort((a, b) => a - b);
  const idx = 0.05 * (pnl.length - 1), lo = Math.floor(idx), hi = Math.ceil(idx);
  assert.equal(r.historicalVaR.confidence95, +(pnl[lo] + (pnl[hi] - pnl[lo]) * (idx - lo)).toFixed(0));
  assert.equal(r.grossExposure, Math.round(exposure));
});

test('futures: notional unchanged; /ES moves by the scenario %, rates and commodities as before', async () => {
  const { positionNotional, varFromHistory } = await import('../src/risk/var-math');
  const es = pos({ assetType: 'future', symbol: '/ESZ26', quantity: 2, currentPrice: 6000, contractMultiplier: 50, marketValue: 31_000 });
  const zn = pos({ assetType: 'future', symbol: '/ZNZ26', quantity: -3, currentPrice: 110, contractMultiplier: 1000, marketValue: 6_600 });
  const gc = pos({ assetType: 'future', symbol: '/GCZ26', quantity: 1, currentPrice: 4000, contractMultiplier: 100, marketValue: 11_000 });
  const cl = pos({ assetType: 'future', symbol: '/CLZ26', quantity: 1, currentPrice: 60, contractMultiplier: 1000, marketValue: 7_000 });

  // The old formula: price × qty × multiplier.
  assert.equal(positionNotional(es), 6000 * 2 * 50);
  assert.equal(positionNotional(zn), 110 * -3 * 1000);
  // A future without a carried multiplier takes its root's.
  assert.equal(positionNotional(pos({ assetType: 'future', symbol: '/MESZ26', quantity: 1, currentPrice: 6000 })), 6000 * 5);

  const r = varFromHistory([es, zn, gc, cl], history);
  const by = (name: string) => r.stressScenarios.find((s) => s.name === name)!;
  // /ES has its own beta vs SPY in the history (≈ 0.7) — not used: the S&P itself moves by the scenario % straight.
  assert.equal(by('SPX -5%').estimatedPnL, -30_000);
  assert.equal(by('SPX -5%').affectedPositions, 1);
  assert.equal(by('SPX -10%').estimatedPnL, -60_000);
  assert.equal(by('Rates +50bp').estimatedPnL, Math.round(-7 * 0.005 * 110 * -3 * 1000));
  assert.equal(by('Commodities -15%').estimatedPnL, -(4000 * 100 + 60 * 1000) * 0.15);
  assert.equal(by('Commodities -15%').affectedPositions, 2);
  // Portfolio value: futures at |notional|.
  assert.equal(r.portfolioValue, 600_000 + 330_000 + 400_000 + 60_000);
  // Only /ES has history: the rest is uncovered, and VaR = /ES notional × its returns.
  assert.equal(r.uncoveredExposure, 330_000 + 400_000 + 60_000);
  const c = closes.get('/ES')!;
  const pnl = c.slice(1).map((x, i) => 600_000 * (x / c[i] - 1)).sort((a, b) => a - b);
  const idx = 0.01 * (pnl.length - 1), lo = Math.floor(idx), hi = Math.ceil(idx);
  assert.equal(r.historicalVaR.confidence99, +(pnl[lo] + (pnl[hi] - pnl[lo]) * (idx - lo)).toFixed(0));
});

test('SPX rows: a stock with too little history takes beta 1 and is counted', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const short = new Map(closes);
  short.set('BBB', []); // no bars
  const r = varFromHistory([pos({ symbol: 'BBB', quantity: 100, currentPrice: 50, marketValue: 5_000 })], { dates, closes: short });
  const s5 = r.stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.equal(s5.estimatedPnL, -250);
  assert.equal(s5.assumedBetaCount, 1);
  assert.equal(r.uncoveredExposure, 5_000);
  assert.equal(r.observations, 0);
});

test('vol spike uses vega × qty × the option multiplier × 10', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', quantity: 2, greeks: greeks(0.5, 0.12) });
  const r = varFromHistory([call], history);
  assert.equal(r.stressScenarios.find((s) => s.name === 'Vol Spike +10pt')!.estimatedPnL, Math.round(0.12 * 2 * 100 * 10));
});

test('stress rows: an option the model can\'t price moves by delta alone, never past the premium either way', async () => {
  const { optionMovePnl, varFromHistory } = await import('../src/risk/var-math');
  const opt = (over: Partial<UnifiedPosition>) =>
    pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', ...over });

  // 10 calls, Δ 0.2, Γ 0.01, S 300, premium $3, no expiry (can't be repriced): −10% is dS −30 → Δ alone −$6 a
  // share, floored at the $3 premium. No gamma term: delta + ½·gamma·dS² is what turned SPX −10% into a gain.
  const convex = opt({ quantity: 10, currentPrice: 3, marketValue: 3_000, greeks: { ...greeks(0.2), gamma: 0.01 } });
  assert.equal(optionMovePnl(convex, 300, -0.1), -3_000);
  assert.ok(Math.abs(optionMovePnl(convex, 300, -0.01) - -600) < 1e-9);
  // Delta alone would say −$18 a share on a $1 option: the loss stops at the premium.
  const long = opt({ quantity: 4, currentPrice: 1, marketValue: 400, greeks: greeks(0.6) });
  assert.equal(optionMovePnl(long, 300, -0.1), -400);
  // Short (Schwab-style negative price): the gain stops at the premium received.
  const short = opt({ quantity: -1, currentPrice: -2, marketValue: -200, greeks: greeks(0.6) });
  assert.equal(optionMovePnl(short, 300, -0.1), 200);
  const s10 = varFromHistory([short], history).stressScenarios.find((s) => s.name === 'SPX -10%')!;
  assert.equal(s10.estimatedPnL, 200);
  assert.equal(s10.linearOptionCount, 1);
});

test('stress rows reprice options with Black-76: a same-day call loses at most its premium on SPX −10%', async () => {
  const { varFromHistory, optionMovePnl, priceForStress } = await import('../src/risk/var-math');
  const { black76 } = await import('../src/vol/black76');
  const now = new Date('2026-11-20T16:09:00Z');
  const close = (ymd: string) => Date.parse(`${ymd}T21:00:00Z`);
  // The live book's 0DTE QQQ 635 call (Δ 0.23, Γ 0.031): delta-gamma said +$68k on SPX −10%.
  const qqq = pricesFrom(634.2 / 1.0, spyR.map((r) => 1.2 * r));
  qqq[qqq.length - 1] = 634.2;
  const h = { dates, closes: new Map([['SPY', closes.get('SPY')!], ['QQQ', qqq]]) };
  const call = pos({
    assetType: 'option', symbol: 'QQQ 261120C635', underlyingSymbol: 'QQQ', optionType: 'call', strikePrice: 635,
    expirationDate: '2026-11-20T00:00:00Z', quantity: 10, currentPrice: 1.32, marketValue: 1_320,
    greeks: { delta: 0.233, gamma: 0.031, theta: -1, vega: 0.1, rho: 0, impliedVolatility: 66.5 },
  });
  const r = varFromHistory([call], h, now, null, { r: 0.04, expiryMs: close });
  const s10 = r.stressScenarios.find((s) => s.name === 'SPX -10%')!;
  assert.ok(s10.estimatedPnL < 0, `SPX −10%: ${s10.estimatedPnL}`);
  assert.ok(s10.estimatedPnL >= -1_320, `never past the premium: ${s10.estimatedPnL}`);
  assert.equal(s10.linearOptionCount, 0);
  // The old approximation, for the record: Δ·dS + ½Γ·dS² on dS ≈ −75 is a gain.
  const dS = -0.1 * 1.2 * 634.2;
  assert.ok((0.233 * dS + 0.5 * 0.031 * dS * dS) * 1_000 > 50_000);

  // Repricing = model(S′) − model(S) at the same time to expiry and vol (the mark's IV: the broker's misprices it).
  const p = priceForStress(call, 634.2, { nowMs: now.getTime(), r: 0.04, expiryMs: close })!;
  assert.ok(p.pricing);
  const { model, base, T0 } = p.pricing!;
  assert.ok(Math.abs(base - 1.32) < 0.01);
  const v = (S: number) => black76(S * Math.exp(0.04 * T0), 635, T0, model.sigma, 0.04, true);
  assert.ok(Math.abs(optionMovePnl(call, 634.2, 0.01, p.pricing) - (v(634.2 * 1.01) - base) * 1_000) < 1e-6);
});

test('a long-delta book loses on SPX −10%: stock linear, calls repriced', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const { betaOf } = await import('../src/discipline/rules');
  const now = new Date('2026-11-20T16:00:00Z');
  const close = (ymd: string) => Date.parse(`${ymd}T21:00:00Z`);
  const stock = pos({ symbol: 'AAA', quantity: 200, currentPrice: lastAAA, marketValue: 200 * lastAAA });
  const call = pos({
    assetType: 'option', symbol: 'AAA 270115C85', underlyingSymbol: 'AAA', optionType: 'call', strikePrice: 85,
    expirationDate: '2027-01-15T00:00:00Z', quantity: 5, currentPrice: 6, marketValue: 3_000,
    greeks: { delta: 0.55, gamma: 0.04, theta: -0.03, vega: 0.12, rho: 0, impliedVolatility: 40 },
  });
  const r = varFromHistory([stock, call], history, now, null, { r: 0.04, expiryMs: close });
  const beta = betaOf(dates.map((date, i) => ({ date, close: closes.get('AAA')![i] })), dates.map((date, i) => ({ date, close: closes.get('SPY')![i] })))!;
  const s10 = r.stressScenarios.find((s) => s.name === 'SPX -10%')!;
  const s5 = r.stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.ok(s10.estimatedPnL < s5.estimatedPnL && s5.estimatedPnL < 0, `${s5.estimatedPnL} / ${s10.estimatedPnL}`);
  // The stock leg alone is −10% × beta × value; the calls add a loss no bigger than their $3,000.
  const stockLeg = 200 * lastAAA * beta * -0.1;
  assert.ok(s10.estimatedPnL < stockLeg && s10.estimatedPnL >= stockLeg - 3_000 - 1, `${s10.estimatedPnL} vs stock ${stockLeg}`);
  // Vol +10 points reprices the calls (σ + 0.10 at the same price and time): a gain, on the one option.
  const vol = r.stressScenarios.find((s) => s.name === 'Vol Spike +10pt')!;
  assert.ok(vol.estimatedPnL > 0 && vol.affectedPositions === 1);
});

test('Schwab sentinels (−999) are not greeks: delta reads ±0.5 and is counted, vega leaves the vol row', async () => {
  const { optionGamma, positionExposure, varFromHistory } = await import('../src/risk/var-math');
  const bad = { delta: -999, gamma: -999, theta: -999, vega: -999, rho: -999, impliedVolatility: -999 };
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', quantity: 1, currentPrice: 4, marketValue: 400, greeks: bad });
  const e = positionExposure(call, 100);
  assert.equal(e.dollars, 0.5 * 1 * 100 * 100);
  assert.equal(e.assumedDelta, true);
  assert.equal(optionGamma(call), 0);
  // |Δ| > 1 is not a delta either.
  assert.equal(positionExposure(pos({ ...call, greeks: greeks(1.7) }), 100).assumedDelta, true);

  const r = varFromHistory([call], history);
  assert.equal(r.assumedDeltaCount, 1);
  const vol = r.stressScenarios.find((s) => s.name === 'Vol Spike +10pt')!;
  assert.equal(vol.affectedPositions, 0);
  assert.equal(vol.estimatedPnL, 0);
});

test('a Schwab short (negative price from its negative market value) is short exposure', async () => {
  const { positionExposure, underlyingPrices, varFromHistory } = await import('../src/risk/var-math');
  const short = pos({ broker: 'schwab', symbol: 'AAA', quantity: -100, currentPrice: -50, marketValue: -5_000 });
  assert.equal(positionExposure(short).dollars, -5_000);
  // A TradeStation-style short (positive price) agrees.
  assert.equal(positionExposure(pos({ symbol: 'AAA', quantity: -100, currentPrice: 50, marketValue: -5_000 })).dollars, -5_000);
  assert.equal(positionExposure(pos({ assetType: 'future', symbol: '/ESZ26', quantity: -1, currentPrice: -6000, contractMultiplier: 50 })).dollars, -300_000);
  // Its price still serves an option on it.
  const call = pos({ assetType: 'option', symbol: 'AAA 261218C85', underlyingSymbol: 'AAA', optionType: 'call', greeks: greeks(0.5) });
  assert.equal(underlyingPrices([call, short], closes).get('AAA'), 50);

  const r = varFromHistory([short], history);
  assert.equal(r.netExposure, -5_000);
  assert.ok(r.stressScenarios.find((s) => s.name === 'SPX -5%')!.estimatedPnL > 0);
});

test('index options key on the cash index whatever root the broker reports', async () => {
  const { indexUnderlying, positionKey, varFromHistory } = await import('../src/risk/var-math');
  for (const s of ['SPXW', 'SPX', '$SPX', '$SPX.X', '$SPXW.X', 'spxw']) assert.equal(indexUnderlying(s), '$SPX.X', s);
  assert.equal(indexUnderlying('NDXP'), '$NDX.X');
  assert.equal(indexUnderlying('RUTW'), '$RUT.X');
  assert.equal(indexUnderlying('XND'), null); // NDX / 100: another scale
  assert.equal(indexUnderlying('AAPL'), null);

  const spx = pricesFrom(6600, spyR);
  const h = { dates, closes: new Map([['SPY', closes.get('SPY')!], ['$SPX.X', spx]]) };
  // TradeStation: "SPXW 261218P6500" with the bare root as its underlying.
  const put = pos({ assetType: 'option', symbol: 'SPXW 261218P6500', underlyingSymbol: 'SPXW', optionType: 'put', strikePrice: 6500, quantity: -1, currentPrice: 40, marketValue: -4_000, greeks: greeks(-0.3) });
  assert.equal(positionKey(put), '$SPX.X');
  const r = varFromHistory([put], h);
  const last = spx[N - 1];
  assert.equal(r.assumedPriceCount, 0);
  assert.equal(r.uncoveredExposure, 0);
  assert.equal(r.observations, N - 1);
  assert.ok(Math.abs(r.netExposure - -0.3 * -1 * 100 * last) <= 0.5);
  assert.ok(r.historicalVaR.confidence95 < 0);
  const s5 = r.stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.equal(s5.assumedBetaCount, 0); // the S&P itself: beta 1
  assert.ok(Math.abs(s5.estimatedPnL - -0.3 * (last * -0.05) * -1 * 100) <= 0.5);
});

test('one short-history holding no longer resets every beta: betas read each symbol\'s own bars', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const { betaOf } = await import('../src/discipline/rules');
  const M = 30;
  const tail = dates.slice(N - M);
  const ccc = pricesFrom(20, noise(M - 1, 31));
  const own = (sym: string) => dates.map((date, i) => ({ date, close: closes.get(sym)![i] }));
  // What fetchAlignedHistory returns with a 30-session listing in the book.
  const aligned = {
    dates: tail,
    closes: new Map([['SPY', closes.get('SPY')!.slice(N - M)], ['AAA', closes.get('AAA')!.slice(N - M)], ['CCC', ccc]]),
  };
  const book = [
    pos({ symbol: 'AAA', quantity: 100, currentPrice: 80, marketValue: 8_000 }),
    pos({ symbol: 'CCC', quantity: 100, currentPrice: 20, marketValue: 2_000 }),
  ];

  // Aligned closes only: 29 returns < 40, so both read beta 1.
  const before = varFromHistory(book, aligned).stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.equal(before.assumedBetaCount, 2);
  assert.equal(before.estimatedPnL, -500);

  const bars = new Map([['SPY', own('SPY')], ['AAA', own('AAA')], ['CCC', tail.map((date, i) => ({ date, close: ccc[i] }))]]);
  const after = varFromHistory(book, { ...aligned, bars }).stressScenarios.find((s) => s.name === 'SPX -5%')!;
  const betaAAA = betaOf(own('AAA'), own('SPY'))!;
  assert.equal(after.assumedBetaCount, 1); // CCC alone: 29 returns of its own
  assert.ok(Math.abs(after.estimatedPnL - (8_000 * betaAAA * -0.05 + 2_000 * -0.05)) <= 0.5);
});

test('SPX rows: /NQ moves by its own beta vs SPY, /ES by the scenario %', async () => {
  const { varFromHistory } = await import('../src/risk/var-math');
  const { betaOf } = await import('../src/discipline/rules');
  const nqR = spyR.map((r, i) => 1.3 * r + noise(N - 1, 41)[i] * 0.2);
  const nqCloses = pricesFrom(21_000, nqR);
  const h = { dates, closes: new Map([['SPY', closes.get('SPY')!], ['/NQ', nqCloses], ['/ES', closes.get('/ES')!]]) };
  const nq = pos({ assetType: 'future', symbol: '/NQZ26', quantity: 1, currentPrice: 21_000, contractMultiplier: 20, marketValue: 30_000 });
  const es = pos({ assetType: 'future', symbol: '/ESZ26', quantity: 1, currentPrice: 6_000, contractMultiplier: 50, marketValue: 25_000 });
  const betaNQ = betaOf(dates.map((date, i) => ({ date, close: nqCloses[i] })), dates.map((date, i) => ({ date, close: closes.get('SPY')![i] })))!;
  assert.ok(betaNQ > 1.15 && betaNQ < 1.45, `synthetic beta ≈ 1.3, got ${betaNQ}`);

  const s5 = varFromHistory([nq, es], h).stressScenarios.find((s) => s.name === 'SPX -5%')!;
  assert.equal(s5.affectedPositions, 2);
  assert.equal(s5.assumedBetaCount, 0);
  assert.ok(Math.abs(s5.estimatedPnL - (21_000 * 20 * betaNQ * -0.05 + 6_000 * 50 * -0.05)) <= 0.5);
});
