'use strict';

/**
 * Minimal TradeStation WebAPI v3 client for the two reads we need:
 *   - account balances (to get buying power / equity)
 *   - quote snapshots (to get live prices)
 *
 * This client ONLY reads. It deliberately contains no order-placement calls.
 * Auth uses an OAuth access token you already obtain in your dashboard's
 * existing TradeStation flow — pass it in. We don't handle the token dance here
 * because your dashboard already has TradeStation MCP / API wiring.
 *
 * Base URLs:
 *   Live:       https://api.tradestation.com/v3
 *   Simulation: https://sim-api.tradestation.com/v3
 */

const BASE_URLS = {
  live: 'https://api.tradestation.com/v3',
  sim: 'https://sim-api.tradestation.com/v3',
};

function makeClient({ accessToken, environment = 'sim' }) {
  const base = BASE_URLS[environment] || BASE_URLS.sim;

  async function get(path) {
    const res = await fetch(`${base}${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(
        `TradeStation API ${res.status} on ${path}: ${body.slice(0, 300)}`
      );
    }
    return res.json();
  }

  /**
   * Returns the balances payload for one account.
   * Relevant fields (Equities): CashBalance, Equity, BuyingPower,
   * and BalanceDetail.DayTradingMarginableBuyingPower (intraday BP).
   */
  async function getBalances(accountId) {
    const data = await get(`/brokerage/accounts/${accountId}/balances`);
    return data.Balances || [];
  }

  /**
   * Returns quote snapshots for a list of symbols.
   * { SYMBOL: lastPrice } using the snapshot's Last field (falls back to Close).
   */
  async function getQuotes(symbols) {
    if (symbols.length === 0) return {};
    const joined = symbols.join(',');
    const data = await get(`/marketdata/quotes/${encodeURIComponent(joined)}`);
    const out = {};
    (data.Quotes || []).forEach((q) => {
      const last = parseFloat(q.Last ?? q.Close ?? q.PreviousClose);
      if (!Number.isNaN(last)) out[q.Symbol] = last;
    });
    return out;
  }

  return { getBalances, getQuotes, base };
}

/**
 * Pull a usable buying-power number from a balances payload, by sizing basis.
 *
 * TradeStation exposes three distinct figures for a margin account:
 *   - cash:     CashBalance (settled cash only)
 *   - overnight: BalanceDetail.OvernightBuyingPower (Reg-T, what you may hold
 *                past the close)
 *   - intraday: top-level BuyingPower (day-trade buying power, ~4x — must be
 *                flat by EOD or it becomes a margin call)
 *
 * @param {Array}  balances
 * @param {string} accountId
 * @param {('cash'|'overnight'|'intraday'|boolean)} basis  Sizing basis. A boolean
 *        is accepted for back-compat (true => 'intraday', false => 'cash').
 */
function extractBuyingPower(balances, accountId, basis = 'cash') {
  const acct =
    balances.find((b) => b.AccountID === accountId) || balances[0];
  if (!acct) throw new Error('No balances returned for account.');

  const detail = acct.BalanceDetail || {};
  const cash = parseFloat(acct.CashBalance ?? '0');
  const equity = parseFloat(acct.Equity ?? '0');
  // Top-level BuyingPower is the intraday/day-trade figure; overnight (Reg-T)
  // lives in BalanceDetail. Fall back sensibly if a field is missing.
  const intraday = parseFloat(acct.BuyingPower ?? acct.Equity ?? '0');
  const overnight = parseFloat(detail.OvernightBuyingPower ?? acct.BuyingPower ?? '0');

  // Back-compat: a boolean used to mean includeMargin.
  const normalized =
    basis === true ? 'intraday' : basis === false ? 'cash' : basis;
  const byBasis = { cash, overnight, intraday };
  if (!(normalized in byBasis)) {
    throw new Error(
      `Unknown sizing basis "${basis}". Use 'cash', 'overnight', or 'intraday'.`
    );
  }

  return {
    value: byBasis[normalized],
    basis: normalized,
    cash,
    overnight,
    intraday,
    equity,
    // Retained for back-compat with any caller still reading `buyingPower`.
    buyingPower: intraday,
  };
}

module.exports = { makeClient, extractBuyingPower, BASE_URLS };
