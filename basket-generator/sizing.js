'use strict';

/**
 * Core position-sizing logic for the basket generator.
 *
 * These are pure functions: given account equity, an allocation table, and a
 * set of live prices, they compute the share counts for each name. They do NOT
 * place orders and they do NOT touch the network — that separation is deliberate
 * so the sizing math can be tested and reviewed in isolation.
 */

// Exchange ID map for the trade-list file (TradeStation exchange codes).
// Extend as needed; UNKNOWN falls back to a routable default.
const EXCHANGE_IDS = {
  NASDAQ: 25,
  NYSE: 18,
  ARCA: 7,
  AMEX: 2,
  BATS: 4,
};

/**
 * Compute share quantities for a basket.
 *
 * @param {Object} params
 * @param {number} params.buyingPower      Dollars available to deploy (cash or cash+margin).
 * @param {Array}  params.allocations      [{ symbol, percent, exchange }] — percent is 0–100.
 * @param {Object} params.prices           { SYMBOL: lastPrice }
 * @param {string} [params.leftoverMode]   'none' | 'largest' — where to sweep rounding remainder.
 * @returns {Object} { rows, totals, warnings }
 */
function computeBasket({ buyingPower, allocations, prices, leftoverMode = 'none' }) {
  const warnings = [];

  if (!(buyingPower > 0)) {
    throw new Error(`Buying power must be positive. Got: ${buyingPower}`);
  }

  const totalPercent = allocations.reduce((s, a) => s + a.percent, 0);
  if (totalPercent > 100) {
    warnings.push(
      `Allocations sum to ${totalPercent.toFixed(1)}% (>100%). ` +
        `This deploys more than the stated buying power — check margin utilization.`
    );
  }

  const rows = allocations.map((a) => {
    const price = prices[a.symbol];
    if (!(price > 0)) {
      warnings.push(`No valid price for ${a.symbol} — skipped.`);
      return {
        symbol: a.symbol,
        exchange: a.exchange || 'UNKNOWN',
        percent: a.percent,
        price: null,
        targetDollars: 0,
        shares: 0,
        actualDollars: 0,
        skipped: true,
      };
    }

    const targetDollars = buyingPower * (a.percent / 100);
    const shares = Math.floor(targetDollars / price);
    const actualDollars = shares * price;

    if (shares === 0) {
      warnings.push(
        `${a.symbol}: target $${targetDollars.toFixed(0)} < 1 share at ` +
          `$${price.toFixed(2)} — 0 shares.`
      );
    }

    return {
      symbol: a.symbol,
      exchange: a.exchange || 'UNKNOWN',
      percent: a.percent,
      price,
      targetDollars,
      shares,
      actualDollars,
      skipped: false,
    };
  });

  // Optionally sweep the rounding remainder into the largest position.
  if (leftoverMode === 'largest') {
    const deployed = rows.reduce((s, r) => s + r.actualDollars, 0);
    const intended = rows.reduce((s, r) => s + r.targetDollars, 0);
    const leftover = intended - deployed;
    const biggest = rows
      .filter((r) => !r.skipped && r.price > 0)
      .sort((a, b) => b.actualDollars - a.actualDollars)[0];
    if (biggest && leftover > biggest.price) {
      const extra = Math.floor(leftover / biggest.price);
      biggest.shares += extra;
      biggest.actualDollars = biggest.shares * biggest.price;
    }
  }

  // Basket constraint: average order size must be >= 100 shares.
  const placeable = rows.filter((r) => r.shares > 0);
  const avgShares =
    placeable.length > 0
      ? placeable.reduce((s, r) => s + r.shares, 0) / placeable.length
      : 0;
  if (placeable.length > 0 && avgShares < 100) {
    warnings.push(
      `Average order size is ${avgShares.toFixed(0)} shares (<100). ` +
        `TradeStation baskets require the average across all orders to be >= 100 shares; ` +
        `this list may be rejected.`
    );
  }

  const totalDeployed = rows.reduce((s, r) => s + r.actualDollars, 0);
  const utilization = (totalDeployed / buyingPower) * 100;

  const totals = {
    buyingPower,
    totalDeployed,
    leftover: buyingPower - totalDeployed,
    utilizationPct: utilization,
    orderCount: placeable.length,
    avgShares,
  };

  return { rows, totals, warnings };
}

/**
 * Render the computed basket into a TradeStation trade-list (.txt) file body.
 * Format (per TradeStation docs):
 *   Symbol, ExchangeID, #Quantity, OrderType[, LimitCriteria]
 * We only emit market orders here.
 */
function renderTradeList(rows) {
  return rows
    .filter((r) => r.shares > 0)
    .map((r) => {
      const exId = EXCHANGE_IDS[r.exchange] ?? '';
      // Symbol, ExchangeID, #Qty, Market
      return `${r.symbol}, ${exId}, #${r.shares}, Market`;
    })
    .join('\n');
}

module.exports = { computeBasket, renderTradeList, EXCHANGE_IDS };
