import {
  AccountConfig,
  AccountSummary,
  DashboardSnapshot,
  PortfolioGreeks,
  UnifiedPosition,
} from '../brokers/types';
import { fetchAllTSPositions } from '../brokers/tradestation';
import { fetchAllTSBalancesDetailed, TSBalance } from '../brokers/tradestation';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchAllSchwabPositions } from '../brokers/schwab';
import { fetchAllSchwabBalances, SchwabBalance } from '../brokers/schwab';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { fetchAllIBKRPositions, fetchAllIBKRBalances, IBKRBalance } from '../brokers/ibkr';
import { isConnected as ibkrConnected } from '../brokers/ibkr/connection';
import { fetchCoinbasePositions, fetchCoinbaseCash, isConfigured as coinbaseConfigured } from '../brokers/coinbase';
import { fetchWalletPositions, isConfigured as walletConfigured, walletFeedDegraded } from '../brokers/wallet';
import { fetchOptionChain as schwabFetchChain, extractGreeks as schwabExtractGreeks } from '../brokers/schwab';
import { ACCOUNTS, getAccountById } from '../config/accounts';
import { CACHE_TTL, getFuturesMultiplier, getFuturesInitialMargin } from '../config/constants';
import { getAllManualFutures, getAllFuturesConfig } from '../db/manual-futures-db';
import { fetchQuotes as tsFetchQuotes } from '../brokers/tradestation';
import { resolveFuturesPrices } from './futures-quotes';
import { groupByAssetClass } from './grouper';
import { computeExposure } from './exposure';
import { aggregateGreeks, calculateBetaWeightedDelta } from './greeks';
import { computeAllocation, buildAccountSummaries } from './allocation';
import { totalMarketValue } from './pnl';
import { Cache } from './cache';
import { getTodayRealizedByAccount, getStartOfDay, getAccountNAVsForDate, getTodayDaytradePnL } from '../db/queries';
import { getSetting } from '../db/settings';
import { touchPositionsSeen, resetStaleFirstSeen } from '../db/position-plans';
import { getNetFlowsBetween } from '../db/cash-flows';
import { etToday } from '../util/market-hours';
import { singleFlight } from '../util/single-flight';

const positionCache = new Cache<UnifiedPosition[]>();
const balanceCache = new Cache<Map<string, BalanceInfo>>();

// Last-known-good per-broker data: used as fallback when API calls fail
// so the dashboard doesn't glitch between real values and zero.
let lastGoodTSPositions: UnifiedPosition[] = [];
let lastGoodSchwabPositions: UnifiedPosition[] = [];
let lastGoodIBKRPositions: UnifiedPosition[] = [];
let lastGoodCoinbasePositions: UnifiedPosition[] = [];
let lastGoodWalletPositions: UnifiedPosition[] = [];
let lastGoodTSBalances = new Map<string, TSBalance>();
let lastGoodSchwabBalances = new Map<string, SchwabBalance>();
let lastGoodIBKRBalances = new Map<string, IBKRBalance>();
let lastGoodCoinbaseCash = 0;

type Broker = 'tradestation' | 'schwab' | 'ibkr' | 'coinbase' | 'wallet';

// Per-broker fetch health. When a live fetch fails we keep serving last-good
// data so the dashboard doesn't glitch to zero — but we record that the data
// is stale and when it was last fresh, so the UI can flag it instead of
// presenting frozen numbers as live. `asOf` is the timestamp of the last
// successful fetch (null until the first success this process).
interface FetchHealth { stale: boolean; asOf: number | null; }
const newHealth = (): Record<Broker, FetchHealth> => ({
  tradestation: { stale: false, asOf: null },
  schwab: { stale: false, asOf: null },
  ibkr: { stale: false, asOf: null },
  coinbase: { stale: false, asOf: null },
  wallet: { stale: false, asOf: null },
});
const positionHealth = newHealth();
const balanceHealth = newHealth();

/** Update a feed's health after a fetch: mark stale on failure (preserving the
 *  last-fresh timestamp), or clear it and stamp `asOf` on success. */
function recordHealth(feed: FetchHealth, failed: boolean): void {
  if (failed) {
    feed.stale = true;
  } else {
    feed.stale = false;
    feed.asOf = Date.now();
  }
}

/**
 * Combined staleness for a broker across its position and balance feeds.
 * `stale` is true if either feed is currently serving last-good data.
 * `staleSince` (ms) is the oldest "last fresh" time among the stale feeds —
 * i.e. the data is at least that old.
 */
export function getBrokerStaleness(broker: Broker): { stale: boolean; staleSince: number | null } {
  const feeds = [positionHealth[broker], balanceHealth[broker]];
  const staleFeeds = feeds.filter((f) => f.stale);
  if (staleFeeds.length === 0) return { stale: false, staleSince: null };
  const times = staleFeeds.map((f) => f.asOf).filter((t): t is number => t != null);
  return { stale: true, staleSince: times.length ? Math.min(...times) : null };
}

interface BalanceInfo {
  cashBalance: number;
  /** Reg-T buying power — what may be carried past the close (~2x equity). */
  overnightBuyingPower: number;
  /** Day-trade buying power (~4x equity). Must be flat by the close or it
   *  becomes a margin call. */
  intradayBuyingPower: number;
  /** Broker-reported account total. Optional — when absent (e.g. TradeStation,
   *  whose Equity field uses stale Last prices), buildAccountSummaries falls
   *  back to live positions + cash. */
  totalValue?: number;
  marginUsed?: number;
  maintenanceMargin?: number;
  /** Broker-reported account-level Day P&L (includes closed trades). */
  brokerDayPnL?: number;
}

const positionsFetch = singleFlight(async (): Promise<UnifiedPosition[]> => {
  const cached = positionCache.get('all');
  if (cached) return cached;

  const FAILED = Symbol('failed');

  const [tsResult, schwabResult, ibkrResult, coinbaseResult, walletResult] = await Promise.all([
    tsAuthed() ? fetchAllTSPositions().catch(() => FAILED as any) : Promise.resolve([]),
    schwabAuthed() ? fetchAllSchwabPositions().catch(() => FAILED as any) : Promise.resolve([]),
    ibkrConnected() ? fetchAllIBKRPositions().catch(() => FAILED as any) : Promise.resolve([]),
    coinbaseConfigured() ? fetchCoinbasePositions().catch(() => FAILED as any) : Promise.resolve([]),
    walletConfigured() ? fetchWalletPositions().catch(() => FAILED as any) : Promise.resolve([]),
  ]);

  const tsPositions: UnifiedPosition[] = tsResult === FAILED ? lastGoodTSPositions : tsResult;
  const schwabPositions: UnifiedPosition[] = schwabResult === FAILED ? lastGoodSchwabPositions : schwabResult;
  const ibkrPositions: UnifiedPosition[] = ibkrResult === FAILED ? lastGoodIBKRPositions : ibkrResult;
  const coinbasePositions: UnifiedPosition[] = coinbaseResult === FAILED ? lastGoodCoinbasePositions : coinbaseResult;
  const walletPositions: UnifiedPosition[] = walletResult === FAILED ? lastGoodWalletPositions : walletResult;

  recordHealth(positionHealth.tradestation, tsResult === FAILED);
  recordHealth(positionHealth.schwab, schwabResult === FAILED);
  recordHealth(positionHealth.ibkr, ibkrResult === FAILED);
  recordHealth(positionHealth.coinbase, coinbaseResult === FAILED);
  // Degraded (some address served from cache) counts as stale: the number is part live,
  // part frozen, and the snapshot guard must not persist it as a real NAV.
  recordHealth(positionHealth.wallet, walletResult === FAILED || walletFeedDegraded());

  if (tsResult !== FAILED) lastGoodTSPositions = tsResult;
  if (schwabResult !== FAILED) lastGoodSchwabPositions = schwabResult;
  if (ibkrResult !== FAILED) lastGoodIBKRPositions = ibkrResult;
  if (coinbaseResult !== FAILED) lastGoodCoinbasePositions = coinbaseResult;
  if (walletResult !== FAILED) lastGoodWalletPositions = walletResult;

  const all = [...tsPositions, ...schwabPositions, ...ibkrPositions, ...coinbasePositions, ...walletPositions];
  positionCache.set('all', all, CACHE_TTL.POSITIONS);
  return all;
});

/** Fetch all positions from both brokers, using cache (single-flight on miss). */
export async function getAllPositions(): Promise<UnifiedPosition[]> {
  const cached = positionCache.get('all');
  if (cached) return cached;
  return positionsFetch.run();
}

const balancesFetch = singleFlight(async (): Promise<Map<string, BalanceInfo>> => {
  const cached = balanceCache.get('all');
  if (cached) return cached;

  const FAILED = Symbol('failed');

  const [tsResult, schwabResult, ibkrResult, coinbaseResult] = await Promise.all([
    tsAuthed() ? fetchAllTSBalancesDetailed().catch(() => FAILED as any) : Promise.resolve({ balances: new Map(), failed: [] }),
    schwabAuthed() ? fetchAllSchwabBalances().catch(() => FAILED as any) : Promise.resolve(new Map()),
    ibkrConnected() ? fetchAllIBKRBalances().catch(() => FAILED as any) : Promise.resolve(new Map()),
    coinbaseConfigured() ? fetchCoinbaseCash().catch(() => FAILED as any) : Promise.resolve(0),
  ]);

  // An account whose balance call failed keeps its last good balance and the
  // feed reads stale (so the daily stop leaves it out) — never "no cash".
  let tsPartial = false;
  let tsFresh: Map<string, TSBalance> | null = null;
  if (tsResult !== FAILED) {
    const r = tsResult as { balances: Map<string, TSBalance>; failed: string[] };
    tsFresh = r.balances;
    for (const id of r.failed) {
      tsPartial = true;
      const prev = lastGoodTSBalances.get(id);
      if (prev) tsFresh.set(id, prev);
    }
  }
  const tsBalances = tsFresh ?? lastGoodTSBalances;
  const schwabBalances = schwabResult === FAILED ? lastGoodSchwabBalances : schwabResult;
  const ibkrBalances = ibkrResult === FAILED ? lastGoodIBKRBalances : ibkrResult;
  const coinbaseCash: number = coinbaseResult === FAILED ? lastGoodCoinbaseCash : coinbaseResult;

  recordHealth(balanceHealth.tradestation, tsResult === FAILED || tsPartial);
  recordHealth(balanceHealth.schwab, schwabResult === FAILED);
  recordHealth(balanceHealth.ibkr, ibkrResult === FAILED);
  recordHealth(balanceHealth.coinbase, coinbaseResult === FAILED);

  if (tsFresh) lastGoodTSBalances = tsFresh;
  if (schwabResult !== FAILED) lastGoodSchwabBalances = schwabResult as Map<string, SchwabBalance>;
  if (ibkrResult !== FAILED) lastGoodIBKRBalances = ibkrResult as Map<string, IBKRBalance>;
  if (coinbaseResult !== FAILED) lastGoodCoinbaseCash = coinbaseResult as number;

  const balances = new Map<string, BalanceInfo>();

  for (const [id, bal] of tsBalances) {
    // TS reports CashBalance as settled cash only. Unsettled funds (e.g. recent
    // option premium credits, T+1 transfers) sit in BalanceDetail.UnsettledFunds
    // and need to be added to get the true cash position.
    const settledCash = parseFloat(bal.CashBalance) || 0;
    const unsettled = parseFloat(bal.BalanceDetail?.UnsettledFunds ?? '0') || 0;
    // Top-level BuyingPower is TS's intraday day-trade figure; the Reg-T number
    // lives in BalanceDetail. Cash/IRA accounts omit the latter — there the two
    // are the same thing, so fall back to the top-level value.
    const intradayBP = parseFloat(bal.BuyingPower) || 0;
    const overnightBP = parseFloat(bal.BalanceDetail?.OvernightBuyingPower ?? '');
    balances.set(id, {
      cashBalance: settledCash + unsettled,
      overnightBuyingPower: Number.isNaN(overnightBP) ? intradayBP : overnightBP,
      intradayBuyingPower: intradayBP,
      // TradeStation's account-level day P&L. It already includes realized P&L
      // from positions sold today — unlike open-position marks alone, which drop
      // a sold winner's gain the moment it closes.
      brokerDayPnL: parseFloat(bal.TodaysProfitLoss) || 0,
      // No totalValue — TS Equity uses stale Last prices and excludes
      // unsettled funds. Account total is recomputed downstream from
      // live positions + cash (incl. unsettled).
    });
  }

  for (const [id, bal] of schwabBalances) {
    balances.set(id, {
      cashBalance: bal.cashBalance,
      // Schwab's `buyingPower` is already the Reg-T overnight figure;
      // `dayTradingBuyingPower` is the separate 4x intraday number, absent on
      // non-margin accounts.
      overnightBuyingPower: bal.buyingPower,
      intradayBuyingPower: bal.dayTradingBuyingPower ?? bal.buyingPower,
      totalValue: bal.liquidationValue,
      maintenanceMargin: bal.maintenanceRequirement,
    });
  }

  for (const [id, bal] of ibkrBalances) {
    balances.set(id, {
      cashBalance: bal.totalCashValue,
      // TWS exposes no overnight buying power tag, and this account fits no
      // clean identity: measured against live values, BuyingPower/AvailableFunds
      // is 4.25 (Reg-T would be exactly 4), /ExcessLiquidity 3.86, /SMA 7.44.
      // It's an LLC account holding futures, whose margin steps up at the close.
      // Halving is therefore a deliberate approximation, not a derivation —
      // treat it as indicative. LookAheadAvailableFunds is the figure that
      // actually bounds what can be carried past the next margin change.
      overnightBuyingPower: bal.buyingPower / 2,
      intradayBuyingPower: bal.buyingPower,
      totalValue: bal.netLiquidation,
      maintenanceMargin: bal.maintenanceMargin,
    });
  }

  // Coinbase: USD fiat counts as cash. Account total (cash + crypto positions)
  // is recomputed downstream by buildAccountSummaries.
  if (coinbaseConfigured()) {
    balances.set('coinbase', {
      cashBalance: coinbaseCash,
      overnightBuyingPower: 0,
      intradayBuyingPower: 0,
    });
  }

  balanceCache.set('all', balances, CACHE_TTL.BALANCES);
  return balances;
});

/** Fetch all balances from both brokers, using cache (single-flight on miss). */
export async function getAllBalances(): Promise<Map<string, BalanceInfo>> {
  const cached = balanceCache.get('all');
  if (cached) return cached;
  return balancesFetch.run();
}

/**
 * Enrich option positions with Greeks and live mark prices using Schwab's
 * option chain API.  Greeks are properties of the contract itself, not
 * broker-specific, so Schwab's chain works for both Schwab and TradeStation
 * positions.  The chain also provides live bid/ask/mark which we use to
 * update currentPrice and marketValue — the TS positions endpoint returns
 * stale Last prices for illiquid options.
 */
async function enrichWithGreeks(positions: UnifiedPosition[]): Promise<void> {
  const optionPositions = positions.filter((p) => p.assetType === 'option');
  if (optionPositions.length === 0) return;

  // Group by underlying symbol across all brokers
  const byUnderlying = new Map<string, UnifiedPosition[]>();
  for (const pos of optionPositions) {
    const underlying = pos.underlyingSymbol ?? pos.symbol;
    const list = byUnderlying.get(underlying) ?? [];
    list.push(pos);
    byUnderlying.set(underlying, list);
  }

  // Fetch full chain from Schwab for each underlying
  const promises: Promise<void>[] = [];

  for (const [underlying, positions] of byUnderlying) {
    // Compute date range from positions to limit chain size (critical for $SPX)
    const expirations = positions
      .map((p) => p.expirationDate?.slice(0, 10))
      .filter(Boolean) as string[];
    const chainOpts: { fromDate?: string; toDate?: string; strikeCount?: number } = {};
    if (expirations.length > 0) {
      const sorted = [...expirations].sort();
      chainOpts.fromDate = sorted[0];
      chainOpts.toDate = sorted[sorted.length - 1];
    } else {
      // No expiration info — limit strikes to keep response size manageable
      chainOpts.strikeCount = 50;
    }
    promises.push(
      schwabFetchChain(underlying, chainOpts).then((chain) => {
        for (const pos of positions) {
          // Try exact symbol match first (works for Schwab positions)
          let matched = chain.find((c) => c.symbol === pos.symbol);

          // Fall back to matching by strike + expiry + type (for TS positions)
          if (!matched && pos.strikePrice && pos.optionType) {
            matched = chain.find((c) =>
              c.strikePrice === pos.strikePrice &&
              c.putCall?.toLowerCase() === pos.optionType &&
              pos.expirationDate && c.expirationDate &&
              c.expirationDate.startsWith(pos.expirationDate.slice(0, 10))
            );
          }

          if (matched) {
            pos.greeks = schwabExtractGreeks(matched);

            // Update price with live mark from the chain.  Store the
            // TS-reported Last price so the account-total adjustment can
            // compute the delta without losing the broker baseline.
            if (matched.mark > 0) {
              // Only record TS Last on first enrichment — cached positions
              // already have currentPrice set to the previous Schwab mark.
              if ((pos as any)._tsLast == null) {
                (pos as any)._tsLast = pos.currentPrice;
              }
              pos.currentPrice = matched.mark;
              // Signed, like both brokers report it: a short option is a
              // liability. Math.abs here once counted every short call as an
              // asset, overstating the account by twice the short's value.
              pos.marketValue = matched.mark * pos.quantity * 100;
              pos.openPnL = (matched.mark - pos.averageCost) * pos.quantity * 100;
              pos.openPnLPercent = pos.averageCost !== 0
                ? ((matched.mark - pos.averageCost) / pos.averageCost) * 100
                : 0;
            }
          }
        }
      }).catch((err) => {
        // Surface status + Schwab's error body — a dead Schwab refresh token
        // shows up here as a 400 invalid_grant, not a chains-params problem.
        const status = (err as any)?.response?.status;
        const body = (err as any)?.response?.data;
        const detail = typeof body === 'string' ? body : JSON.stringify(body);
        console.warn(`[portfolio] Greeks failed for ${underlying}: status=${status} ${(detail ?? String(err)).slice(0, 200)}`);
      })
    );
  }

  await Promise.all(promises);
}

/**
 * Build UnifiedPositions from manual futures in the DB using live quotes
 * (TradeStation, then Schwab — see engine/futures-quotes).
 * Schwab's Trader API never returns futures-division accounts (SC-F), so
 * these rows are user-maintained via the dashboard's Futures Admin panel.
 * Returns per-account adjustments: static cash allocation + live open P&L.
 */
export async function getManualFuturesPositions(): Promise<{
  positions: UnifiedPosition[];
  adjustments: Map<string, { cashAlloc: number; openPnL: number }>;
}> {
  const manualFutures = getAllManualFutures();
  const futuresConfig = getAllFuturesConfig();

  const positions: UnifiedPosition[] = [];
  const pnlByAccount = new Map<string, number>();

  if (manualFutures.length > 0) {
    // TradeStation first (Schwab-style symbols converted, prices normalized
    // to CME convention), Schwab for anything TS can't quote — e.g. NYMEX
    // contracts the TS account isn't entitled to. See engine/futures-quotes.
    const prices = await resolveFuturesPrices(manualFutures.map((f) => f.symbol));

    for (const manual of manualFutures) {
      const account = getAccountById(manual.account_id);
      if (!account) continue;
      // No live quote from either broker: fall back to average_cost, which is
      // already CME convention, so the row shows flat rather than garbage.
      const price = prices.get(manual.symbol.toUpperCase());
      const currentPrice = price?.last ?? manual.average_cost;
      const prevClose = price?.prevClose ?? manual.average_cost;
      const multiplier = getFuturesMultiplier(manual.symbol);
      const initialMargin = getFuturesInitialMargin(manual.symbol);

      const openPnL = (currentPrice - manual.average_cost) * manual.quantity * multiplier;
      const dayPnL = (currentPrice - prevClose) * manual.quantity * multiplier;

      positions.push({
        id: `manual-${manual.account_id}-${manual.symbol}`,
        accountId: manual.account_id,
        accountTag: account.tag,
        broker: 'schwab',
        assetType: 'future',
        symbol: manual.symbol,
        description: manual.symbol,
        quantity: manual.quantity,
        averageCost: manual.average_cost,
        currentPrice,
        marketValue: initialMargin * Math.abs(manual.quantity),
        notionalValue: currentPrice * multiplier * Math.abs(manual.quantity),
        dayPnL,
        dayPnLPercent: 0,
        openPnL,
        openPnLPercent: manual.average_cost !== 0
          ? ((currentPrice - manual.average_cost) / manual.average_cost) * 100
          : 0,
        contractMultiplier: multiplier,
      });

      pnlByAccount.set(manual.account_id, (pnlByAccount.get(manual.account_id) ?? 0) + openPnL);
    }
  }

  // Per-account adjustment = static cash allocation + live open P&L. A config
  // row with zero positions still contributes its cash; positions in an
  // account without a config row still contribute their P&L.
  const adjustments = new Map<string, { cashAlloc: number; openPnL: number }>();
  for (const c of futuresConfig) {
    adjustments.set(c.account_id, { cashAlloc: c.cash_allocation, openPnL: pnlByAccount.get(c.account_id) ?? 0 });
  }
  for (const [accountId, openPnL] of pnlByAccount) {
    if (!adjustments.has(accountId)) adjustments.set(accountId, { cashAlloc: 0, openPnL });
  }

  return { positions, adjustments };
}

/** Build the full dashboard snapshot. */
export async function getDashboardSnapshot(): Promise<DashboardSnapshot> {
  const [apiPositions, balances, manualFutures] = await Promise.all([
    getAllPositions(),
    getAllBalances(),
    getManualFuturesPositions().catch((err) => {
      console.warn('[portfolio] Manual futures failed:', String(err));
      return { positions: [], adjustments: new Map<string, { cashAlloc: number; openPnL: number }>() };
    }),
  ]);

  // Merge API positions with manual futures (clone objects so enrichWithGreeks
  // never mutates the cached UnifiedPosition instances shared with other callers).
  const positions = [...apiPositions.map((p) => ({ ...p })), ...manualFutures.positions.map((p) => ({ ...p }))];

  // Days-held ledger: brokers don't report an open date, so record sightings
  // (throttled inside) and drop rows for positions that went flat.
  try {
    touchPositionsSeen(positions);
    resetStaleFirstSeen(new Set(positions.map((p) => `${p.accountId}-${p.symbol}`)));
  } catch (err) {
    console.warn('[portfolio] first-seen ledger update failed:', String(err));
  }

  const adjBalances = new Map(balances);
  // Only accounts with NO API feed get a synthesized balance (cash allocation
  // + live futures P&L). API-fed Schwab accounts are NOT bumped: their
  // liquidationValue comes from aggregatedBalance, which already includes the
  // linked futures division's cash and P&L — adding the manual offset on top
  // would double-count. Manual position rows still provide the per-contract
  // display, exposure, and P&L attribution.
  for (const [accountId, adj] of manualFutures.adjustments) {
    if (!adjBalances.has(accountId)) {
      adjBalances.set(accountId, {
        cashBalance: adj.cashAlloc,
        overnightBuyingPower: 0,
        intradayBuyingPower: 0,
        totalValue: adj.cashAlloc + adj.openPnL,
      });
    }
  }

  // Enrich options with Greeks AND live mark prices from Schwab chain
  // (non-fatal — dashboard works without Greeks/live marks)
  try {
    await enrichWithGreeks(positions);
  } catch (err) {
    console.warn('[portfolio] Failed to enrich Greeks, skipping:', String(err));
  }

  // Group by asset class
  const grouped = groupByAssetClass(positions);

  // Aggregate Greeks across all positions (options + equities)
  const greeks: PortfolioGreeks = aggregateGreeks([
    ...grouped.equities,
    ...grouped.options,
  ]);

  // Beta-weighted delta: normalize all delta exposure to SPY equivalent
  try {
    const optionsWithGreeks = grouped.options.filter((p) => p.greeks);
    if (optionsWithGreeks.length > 0) {
      // Collect unique underlyings that need price quotes
      const underlyings = new Set<string>();
      for (const p of optionsWithGreeks) {
        underlyings.add(p.underlyingSymbol ?? p.symbol);
      }
      // Fetch SPY + underlying prices via TS quotes
      const quotesNeeded = ['SPY', ...underlyings].map((s) => s.replace(/^\$/, ''));
      const quotes = await tsFetchQuotes(quotesNeeded).catch(() => []);
      const priceMap = new Map<string, number>();
      let spyPrice = 0;
      for (const q of quotes) {
        priceMap.set(q.Symbol, q.Last);
        // Also map with $ prefix for index symbols like $SPX
        if (underlyings.has('$' + q.Symbol)) {
          priceMap.set('$' + q.Symbol, q.Last);
        }
      }
      spyPrice = priceMap.get('SPY') ?? 0;
      // Default beta = 1 for all underlyings (a reasonable approximation)
      const betaMap = new Map<string, number>();
      for (const u of underlyings) betaMap.set(u, 1);
      greeks.betaWeightedDelta = calculateBetaWeightedDelta(
        optionsWithGreeks, betaMap, priceMap, spyPrice
      );
    }
  } catch (err) {
    console.warn('[portfolio] Beta-weighted delta failed:', String(err));
  }

  // Build cash breakdown by account
  const cashByAccount = ACCOUNTS.map((acct) => ({
    accountTag: acct.tag,
    balance: adjBalances.get(acct.id)?.cashBalance ?? 0,
  }));

  // Day P&L methodology (uniform across accounts): current NAV − start-of-day NAV.
  // Per-account uses the same start-of-day snapshot date as the portfolio total,
  // so the account rows sum to the headline total. Falls back to broker figure /
  // marks + realized for an account that has no start-of-day snapshot yet.
  const startOfDay = getStartOfDay();
  const priorAccountNAVs = startOfDay ? getAccountNAVsForDate(startOfDay.date) : new Map<string, number>();
  const realizedByTag = getTodayRealizedByAccount();
  // External deposits/withdrawals recorded since the baseline snapshot move
  // NAV without being P&L — strip them from the day figures (portfolio-level
  // always; per-account when the flow carries an account tag).
  const flows = startOfDay
    ? getNetFlowsBetween(startOfDay.date, etToday())
    : { total: 0, byTag: new Map<string, number>() };
  const accounts: AccountSummary[] = buildAccountSummaries(
    positions,
    adjBalances,
    ACCOUNTS,
    realizedByTag,
    priorAccountNAVs,
    flows.byTag
  );

  // Flag accounts whose broker feed is currently serving last-good (stale)
  // data, so the UI shows "as of HH:MM" instead of presenting frozen values
  // as live. Most common cause: an expired Schwab refresh token.
  for (const acct of accounts) {
    const { stale, staleSince } = getBrokerStaleness(acct.config.broker as Broker);
    if (stale) {
      acct.stale = true;
      acct.staleSince = staleSince != null ? new Date(staleSince).toISOString() : undefined;
    }
  }

  // Portfolio total = sum of per-account totals (uses broker-reported values)
  const accountLiquidationTotal = accounts.reduce((sum, a) => sum + a.totalValue, 0);

  // Portfolio day P&L = current NAV − start-of-day NAV (prior day's close). This
  // is the only complete figure: it captures realized + unrealized automatically,
  // unlike summing per-position marks — which miss profits/losses taken by selling
  // (broker "Today's P/L" fields are unrealized-only). Falls back to the per-account
  // mark sum until a prior daily snapshot exists.
  const navDayPnL = startOfDay != null
    ? accountLiquidationTotal - startOfDay.totalValue - flows.total
    : accounts.reduce((sum, a) => sum + a.dayPnL, 0);
  const allocation = computeAllocation(grouped, cashByAccount, accountLiquidationTotal, navDayPnL);

  return {
    timestamp: new Date(),
    allocation,
    greeks,
    exposure: computeExposure(positions),
    accounts,
    positions,
    daytrade: { ...getTodayDaytradePnL(), lossCap: getSetting('daytradeLossCap') },
  };
}

/** Invalidate all caches (force fresh data on next request). */
export function invalidateCaches(): void {
  positionCache.clear();
  balanceCache.clear();
}
