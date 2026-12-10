export const FUTURES_MULTIPLIERS: Record<string, { name: string; multiplier: number; initialMargin: number }> = {
  '/ES':  { name: 'E-mini S&P 500',    multiplier: 50,    initialMargin: 15_500 },
  '/MES': { name: 'Micro E-mini S&P',  multiplier: 5,     initialMargin: 1_550 },
  '/NQ':  { name: 'E-mini NASDAQ 100', multiplier: 20,    initialMargin: 21_000 },
  '/MNQ': { name: 'Micro E-mini NQ',   multiplier: 2,     initialMargin: 2_100 },
  '/RTY': { name: 'E-mini Russell',    multiplier: 50,    initialMargin: 7_700 },
  '/GC':  { name: 'Gold',              multiplier: 100,   initialMargin: 11_000 },
  '/MGC': { name: 'Micro Gold',        multiplier: 10,    initialMargin: 1_100 },
  '/SI':  { name: 'Silver',            multiplier: 5000,  initialMargin: 16_500 },
  '/SIL': { name: 'Micro Silver',      multiplier: 1000,  initialMargin: 3_300 },
  '/PL':  { name: 'Platinum',          multiplier: 50,    initialMargin: 4_400 },
  '/HG':  { name: 'Copper',            multiplier: 25000, initialMargin: 7_700 },
  '/PA':  { name: 'Palladium',         multiplier: 100,   initialMargin: 20_000 },
  '/CL':  { name: 'Crude Oil',         multiplier: 1000,  initialMargin: 7_000 },
  '/MCL': { name: 'Micro Crude',       multiplier: 100,   initialMargin: 700 },
  '/NG':  { name: 'Natural Gas',       multiplier: 10000, initialMargin: 4_500 },
  '/ZB':  { name: 'T-Bond',            multiplier: 1000,  initialMargin: 4_400 },
  '/ZN':  { name: '10Y T-Note',        multiplier: 1000,  initialMargin: 2_200 },
  '/ZT':  { name: '2Y T-Note',         multiplier: 2000,  initialMargin: 1_100 },
  '/ZL':  { name: 'Soybean Oil',       multiplier: 600,   initialMargin: 2_200 },
  '/ZW':  { name: 'Wheat',             multiplier: 50,    initialMargin: 2_200 },
  '/ZC':  { name: 'Corn',              multiplier: 50,    initialMargin: 1_650 },
  '/ZS':  { name: 'Soybeans',          multiplier: 50,    initialMargin: 2_750 },

  // ── CME FX ──
  // Multiplier = contract size in units of the FOREIGN currency, because the
  // price is quoted in USD per unit (e.g. 6J at 0.006297 USD per yen ×
  // 12,500,000 yen = ~$78.7k notional per contract).
  // Keyed by the TradeStation legacy root (/JY); the CME/Schwab root (/6J)
  // resolves here via FUTURES_ROOT_ALIASES, since manual entry accepts either.
  // JPY quotes arrive pre-scaled from TradeStation; see TS_QUOTE_SCALE.
  '/JY':  { name: 'Japanese Yen',      multiplier: 12_500_000, initialMargin: 4_000 },
  '/EC':  { name: 'Euro FX',           multiplier: 125_000,    initialMargin: 3_000 },
  '/BP':  { name: 'British Pound',     multiplier: 62_500,     initialMargin: 2_200 },
  '/AD':  { name: 'Australian Dollar', multiplier: 100_000,    initialMargin: 1_700 },
  '/CD':  { name: 'Canadian Dollar',   multiplier: 100_000,    initialMargin: 1_400 },
  '/SF':  { name: 'Swiss Franc',       multiplier: 125_000,    initialMargin: 4_800 },
};

/**
 * Extracts the root symbol from a futures contract symbol (e.g., "/NQH26" → "/NQ").
 * Futures symbols follow the pattern: /ROOT + month code + year digits.
 */
export function getFuturesRootSymbol(contractSymbol: string): string {
  // Match /ROOT followed by a single month letter and 1-2 year digits (case-insensitive)
  const match = contractSymbol.toUpperCase().match(/^(\/\w+?)[FGHJKMNQUVXZ]\d{1,2}$/);
  return match ? match[1] : contractSymbol.toUpperCase();
}

/**
 * Same contract, two root conventions: TradeStation uses the legacy floor
 * codes (JY, EC, BP) while CME and Schwab use the numbered ones (6J, 6E, 6B).
 * Manual futures entry is free text, so accept either and resolve to the key
 * the spec tables actually use.
 *
 * Applied only in the spec lookups below — deliberately NOT inside
 * getFuturesRootSymbol, whose result toTSFuturesSymbol slices by length.
 */
export const FUTURES_ROOT_ALIASES: Record<string, string> = {
  '/6J': '/JY',
  '/6E': '/EC',
  '/6B': '/BP',
  '/6A': '/AD',
  '/6C': '/CD',
  '/6S': '/SF',
};

/** Root symbol normalized to the key used by the spec tables. */
export function canonicalFuturesRoot(contractSymbol: string): string {
  const root = getFuturesRootSymbol(contractSymbol);
  return FUTURES_ROOT_ALIASES[root] ?? root;
}

export function getFuturesMultiplier(contractSymbol: string): number {
  const root = canonicalFuturesRoot(contractSymbol);
  return FUTURES_MULTIPLIERS[root]?.multiplier ?? 1;
}

/**
 * TradeStation quotes some futures on a different scale than the CME
 * convention a position's average cost is recorded in. JPY is the live case:
 * CME prices 6J around 0.006298 (USD per yen) while TradeStation returns
 * 0.6298 (USD per 100 yen) — a clean 100x. Differencing a TS quote against a
 * CME-convention average cost without this produces garbage P&L.
 *
 * Verified empirically against the TS quote feed: @JY 0.6298 implies USD/JPY
 * 158.78 only after dividing by 100, whereas @EC 1.1559, @BP 1.3511,
 * @AD 0.7053, @CD 0.71885 and @SF 1.23875 are already spot-consistent and
 * need no adjustment.
 */
export const TS_QUOTE_SCALE: Record<string, number> = {
  '/JY': 100,
};

/** Convert a raw TradeStation futures price into CME quoting convention. */
export function tsFuturesPriceToCme(contractSymbol: string, tsPrice: number): number {
  const root = canonicalFuturesRoot(contractSymbol);
  return tsPrice / (TS_QUOTE_SCALE[root] ?? 1);
}

export function getFuturesInitialMargin(contractSymbol: string): number {
  const root = canonicalFuturesRoot(contractSymbol);
  return FUTURES_MULTIPLIERS[root]?.initialMargin ?? 10_000;
}

/**
 * Map Schwab/CME futures root symbols to TradeStation symbols.
 * Only needed where they differ (e.g., /ZW → W, /ZC → C).
 */
export const SCHWAB_TO_TS_SYMBOL: Record<string, string> = {
  '/ZW': 'W',    // Wheat
  '/ZC': 'C',    // Corn
  '/ZS': 'S',    // Soybeans
  '/ZL': 'BO',   // Soybean Oil
  '/ZB': 'US',   // T-Bond
  '/ZN': 'TY',   // 10Y T-Note
  '/ZT': 'TU',   // 2Y T-Note
};

/**
 * Convert a Schwab-style futures contract symbol to TradeStation format.
 * e.g., '/ZWK26' → 'WK26', '/GCJ26' → 'GCJ26' (unchanged if not in map)
 */
export function toTSFuturesSymbol(schwabSymbol: string): string {
  const upper = schwabSymbol.toUpperCase();
  const root = getFuturesRootSymbol(upper);
  const suffix = upper.slice(root.length); // e.g., 'K26'
  const tsRoot = SCHWAB_TO_TS_SYMBOL[root];
  if (tsRoot) return tsRoot + suffix;
  // Default: strip leading '/'
  return upper.replace(/^\//, '');
}

/**
 * The symbol to send TradeStation's market-data endpoints for a JACK/Schwab
 * symbol. Stocks pass through. A futures contract becomes TradeStation's
 * contract symbol ('/ZWK26' → 'WK26'); a bare root becomes the continuous
 * series ('/NQ' → '@NQ', '/ZW' → '@W', '/6J' → '@JY').
 */
export function tsMarketSymbol(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (!upper.startsWith('/')) return upper;
  if (getFuturesRootSymbol(upper) !== upper) return toTSFuturesSymbol(upper);
  const root = FUTURES_ROOT_ALIASES[upper] ?? upper;
  return `@${(SCHWAB_TO_TS_SYMBOL[root] ?? root).replace(/^\//, '')}`;
}

// Cache TTLs (milliseconds)
export const CACHE_TTL = {
  POSITIONS: 5_000,
  QUOTES: 1_000,
  GREEKS: 5_000,
  BALANCES: 5_000,
};

// WebSocket push interval (milliseconds)
export const WS_PUSH_INTERVAL = 2_000;

// Shadow trade engine (Phase 1 — bracket simulation only, no orders ever)
export const SHADOW = {
  TOP_N: 40,                  // top-scored scan hits armed per night
  POLL_MS: 3_000,             // quote poll cadence during regular hours
  RISK_USD: 1_000,            // hypothetical 1R risked per trade
  MAX_NOTIONAL_USD: 100_000,  // size cap so tight stops don't imply absurd share counts
  // Long-only. Replaying every setup over the 2024–26 bar cache
  // (scripts/shadow-backtest.ts) with directions from the 10 EMA's slope
  // (re-run 2026-10-19 after the direction fix; the 2026-09-15 run that set
  // this flag had ~1/3 of tags on the wrong side) leaves each long variant
  // positive (+0.04…+0.27R/trade, 5 of 6 half-years; 2026-H2 −0.21R) and each
  // short variant negative (−0.21…−0.35R, 6 of 6). A rally into a falling
  // 10 EMA is a reclaim as often as a rejection — the mirror-image logic
  // doesn't hold in equities. Shorts stay off until a setup earns it.
  LONG_ONLY: true,
};
