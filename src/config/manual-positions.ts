/**
 * Seed values for manual futures positions — accounts the Schwab Trader API
 * cannot see (the futures division, SC-F / SCHFUT01). Live state lives in
 * SQLite (manual_futures / futures_config, managed via the dashboard's
 * Futures Admin panel); this file only seeds an empty database on first run.
 */
export interface ManualFuturesPosition {
  accountId: string;
  symbol: string;          // Contract symbol, e.g., '/ZWK26'
  quantity: number;         // Positive = long, negative = short
  averageCost: number;      // Per-unit entry price
}

export const MANUAL_FUTURES: ManualFuturesPosition[] = [];

/**
 * Cash allocated to futures per account — the slice of the Schwab-website
 * account total (which aggregates the linked futures division) that the
 * API's securities-level liquidationValue can't see.
 *
 * account total = API liquidationValue + cash allocation + live open P&L
 *
 * Recalibrate from the dashboard panel whenever futures cash moves
 * (transfers, settlements) — enter the Schwab-website account total and
 * the offset is computed automatically.
 */
export const FUTURES_CASH_ALLOCATION: Record<string, number> = {
  '20000002': 0, // SC-M — set via the Recalibrate tool in the Futures Admin panel
};
