'use strict';

/**
 * Express router for the basket generator.
 *
 * Mount this in your existing dashboard:
 *   const basket = require('./basket-generator/route');
 *   app.use('/basket', basket({ getAccessToken, accountId, environment, tradeListDir }));
 *
 * SAFETY BOUNDARY:
 * This module computes share counts and WRITES a trade-list .txt file to disk.
 * It does NOT place orders. You load the generated file into TradeStation's
 * Basket Order window and click execute yourself. The single manual step in the
 * Basket Order window is the review checkpoint — keep it.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const { computeBasket, renderTradeList } = require('./sizing');
const { makeClient, extractBuyingPower } = require('./tradestation');

/**
 * @param {Object} cfg
 * @param {Function} cfg.getAccessToken  () => Promise<string>  current TS OAuth token
 * @param {string}   cfg.accountId       TradeStation account id
 * @param {string}   [cfg.environment]   'sim' | 'live' (default 'sim')
 * @param {string}   cfg.tradeListDir    where to write the .txt (TS TradeLists folder)
 */
// Human-readable label for the sizing basis, shown in the panel.
const BASIS_LABELS = {
  cash: 'cash only',
  overnight: 'overnight margin (Reg-T buying power)',
  intraday: 'intraday margin (day-trade buying power)',
};

/**
 * Resolve the sizing basis from a request body. Prefers an explicit `basis`
 * ('cash'|'overnight'|'intraday'); falls back to the legacy `includeMargin`
 * boolean (true => intraday, false => cash). Defaults to cash.
 */
function resolveBasis(body) {
  const b = body.basis;
  if (b === 'cash' || b === 'overnight' || b === 'intraday') return b;
  if (typeof body.includeMargin === 'boolean') {
    return body.includeMargin ? 'intraday' : 'cash';
  }
  return 'cash';
}

module.exports = function basketRouter(cfg) {
  const router = express.Router();
  const environment = cfg.environment || 'sim';

  /**
   * POST /basket/preview
   * Body: { allocations: [{symbol, percent, exchange}], includeMargin: bool, leftoverMode }
   * Returns the computed basket WITHOUT writing any file. Pure preview.
   */
  router.post('/preview', express.json(), async (req, res) => {
    try {
      const { allocations, leftoverMode = 'none' } = req.body;
      const basis = resolveBasis(req.body);

      if (!Array.isArray(allocations) || allocations.length === 0) {
        return res.status(400).json({ error: 'allocations required' });
      }

      const accessToken = await cfg.getAccessToken();
      const client = makeClient({ accessToken, environment });

      const balances = await client.getBalances(cfg.accountId);
      const bp = extractBuyingPower(balances, cfg.accountId, basis);

      const symbols = allocations.map((a) => a.symbol);
      const prices = await client.getQuotes(symbols);

      const result = computeBasket({
        buyingPower: bp.value,
        allocations,
        prices,
        leftoverMode,
      });

      res.json({
        environment,
        sizingBasis: BASIS_LABELS[basis],
        account: {
          cash: bp.cash,
          overnight: bp.overnight,
          intraday: bp.intraday,
          equity: bp.equity,
          usedForSizing: bp.value,
        },
        ...result,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  /**
   * POST /basket/write
   * Body: same as preview, plus { filename }.
   * Recomputes fresh (re-pulls prices + balances so the file matches current
   * market) and writes the trade-list .txt. Returns the path + the file body.
   * Still does NOT place orders.
   */
  router.post('/write', express.json(), async (req, res) => {
    try {
      const {
        allocations,
        leftoverMode = 'none',
        filename = `basket-${Date.now()}.txt`,
      } = req.body;
      const basis = resolveBasis(req.body);

      const accessToken = await cfg.getAccessToken();
      const client = makeClient({ accessToken, environment });

      const balances = await client.getBalances(cfg.accountId);
      const bp = extractBuyingPower(balances, cfg.accountId, basis);
      const prices = await client.getQuotes(allocations.map((a) => a.symbol));

      const result = computeBasket({
        buyingPower: bp.value,
        allocations,
        prices,
        leftoverMode,
      });

      const body = renderTradeList(result.rows);
      if (!body) {
        return res
          .status(400)
          .json({ error: 'No placeable orders (all 0 shares).', ...result });
      }

      const safeName = filename.replace(/[^\w.\-]/g, '_');
      const outPath = path.join(cfg.tradeListDir, safeName);
      fs.writeFileSync(outPath, body, 'utf8');

      res.json({
        written: outPath,
        fileBody: body,
        environment,
        sizingBasis: BASIS_LABELS[basis],
        account: {
          cash: bp.cash,
          overnight: bp.overnight,
          intraday: bp.intraday,
          equity: bp.equity,
          usedForSizing: bp.value,
        },
        note:
          'File written. Open TradeStation > Apps > Basket Order > load this ' +
          'trade list, review the orders, then execute. Orders are NOT placed by this tool.',
        ...result,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Serve the review panel
  router.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, 'panel.html'));
  });

  return router;
};
