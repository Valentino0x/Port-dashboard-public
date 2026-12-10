// ── Broker & Account ──

export type Broker = 'tradestation' | 'schwab' | 'ibkr' | 'coinbase' | 'wallet';

export type AccountType = 'taxable' | 'roth_ira' | '401k' | 'futures' | 'crypto';

export interface AccountConfig {
  id: string;
  broker: Broker;
  type: AccountType;
  label: string;
  tag: string;
  capabilities: AssetType[];
}

// ── Asset Types ──

export type AssetType = 'equity' | 'option' | 'future' | 'crypto';

// ── Unified Position ──

export interface UnifiedPosition {
  id: string;
  accountId: string;
  accountTag: string;
  broker: Broker;
  assetType: AssetType;

  // Identity
  symbol: string;
  description: string;
  underlyingSymbol?: string;

  // Position
  quantity: number;
  averageCost: number;
  currentPrice: number;
  marketValue: number;

  // P&L
  dayPnL: number;
  dayPnLPercent: number;
  openPnL: number;
  openPnLPercent: number;

  // Options fields (populated when assetType === 'option')
  optionType?: 'call' | 'put';
  strikePrice?: number;
  expirationDate?: string;
  daysToExpiration?: number;
  greeks?: OptionGreeks;

  // Futures fields (populated when assetType === 'future')
  contractMultiplier?: number;
  notionalValue?: number;
  margin?: {
    initial: number;
    maintenance: number;
  };

  // Crypto fields (populated when assetType === 'crypto')
  chain?: string;               // 'ethereum' | 'base' | 'arbitrum' | 'solana' | 'coinbase' ...
  costBasisAvailable?: boolean; // false for on-chain wallets — no cost basis, so openPnL is not meaningful
}

// ── Greeks ──

export interface OptionGreeks {
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  impliedVolatility: number;
}

export interface PortfolioGreeks {
  totalDelta: number;
  totalGamma: number;
  totalTheta: number;
  totalVega: number;
  betaWeightedDelta: number;
}

// ── Allocation ──

export interface AllocationBreakdown {
  equities: AssetClassSummary;
  options: AssetClassSummary;
  futures: AssetClassSummary;
  crypto: AssetClassSummary;
  cash: CashSummary;
  total: TotalSummary;
}

export interface AssetClassSummary {
  value: number;
  percent: number;
  dayPnL: number;
  positionCount: number;
  positions: UnifiedPosition[];
}

export interface CashSummary {
  value: number;
  percent: number;
  dayPnL: number;
  byAccount: { accountTag: string; balance: number }[];
}

export interface TotalSummary {
  value: number;
  percent: number;
  dayPnL: number;
  dayPnLPercent: number;
  openPnL: number;
}

// ── Account Summary ──

export interface AccountSummary {
  config: AccountConfig;
  totalValue: number;
  cashBalance: number;
  /** Reg-T buying power — what may be carried past the close. */
  overnightBuyingPower: number;
  /** Day-trade buying power (~4x equity), must be flat by the close. */
  intradayBuyingPower: number;
  dayPnL: number;
  dayPnLPercent: number;
  positionCounts: {
    equities: number;
    options: number;
    futures: number;
    crypto: number;
  };
  marginUsed?: number;
  maintenanceMargin?: number;
  /** True when this account's broker feed is serving last-good (stale) data
   *  because a live fetch is currently failing. */
  stale?: boolean;
  /** ISO timestamp of when the stale data was last fresh (best effort). */
  staleSince?: string;
}

// ── Long/Short Exposure (positioning) ──

/** One asset-class row in the positioning view (notional, in USD). */
export interface PositioningRow {
  key: string;     // 'stocks' | 'options' | 'crypto' | 'index_futures' | 'gold' | 'rates' | 'commodities'
  label: string;
  long: number;    // long notional (>= 0)
  short: number;   // short notional magnitude (>= 0)
  net: number;     // long - short
}

export interface ExposureBreakdown {
  netLong: number;    // grossLong - grossShort (signed)
  grossLong: number;
  grossShort: number; // positive magnitude
  rows: PositioningRow[];
}

// ── Full Dashboard Snapshot ──

export interface DashboardSnapshot {
  timestamp: Date;
  allocation: AllocationBreakdown;
  greeks: PortfolioGreeks;
  exposure: ExposureBreakdown;
  accounts: AccountSummary[];
  positions: UnifiedPosition[];
  /** Realized P&L on round trips opened AND closed today, plus the configured
   *  daily loss cap (null = off) so the tile can show distance-to-cap. */
  daytrade: { pnl: number; tradeCount: number; lossCap?: number | null };
  futuresCashCalibratedAt?: string;
}

// ── Historical / YTD ──

export interface YtdPnLSummary {
  asOf: Date;
  realized: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
    byAssetClass: { equities: number; options: number; futures: number };
    tradeCount: number;
    winCount: number;
    lossCount: number;
  };
  unrealized: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
  };
  combined: {
    total: number;
    byAccount: { accountTag: string; pnl: number }[];
  };
  /** Closed accounts counted in realized (imported from the trading-analyzer database). */
  closedAccounts?: { accountTag: string; label: string; pnl: number; trades: number; lastClose: string | null }[];
}

export interface EquityCurvePoint {
  date: string;
  totalValue: number;
  dayPnL: number;
  cumulativePnL: number;
}

export interface ClosedTrade {
  tradeId: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  description: string;
  assetType: AssetType;
  quantity: number;
  closeDate: string;
  proceeds: number;
  costBasis: number;
  realizedPnL: number;
  realizedPnLPercent: number;
}
