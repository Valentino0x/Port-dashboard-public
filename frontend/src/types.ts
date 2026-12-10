// Re-export shared types for the frontend.
// Mirrors the backend types in src/brokers/types.ts.

export type TabId = 'portfolio' | 'history' | 'macro' | 'risk' | 'finance' | 'reportcard' | 'playbook' | 'aifund' | 'brief' | 'ideas' | 'shadow' | 'sizer' | 'dojicoil' | 'chart' | 'jack' | 'tweetfeed';

// ── Watchlist ──

export interface WatchlistEntry {
  id: number;
  ticker: string;
  note: string | null;
  addedAt: string;
}

// ── Report Card ──

export interface RcTag { id: number; name: string; kind: 'good' | 'bad'; usage_count?: number; }
export interface RcSetup { id: number; name: string; active: number; }
export interface RcEntry {
  id: number;
  date: string;
  discipline_plan: number | null;
  discipline_risk: number | null;
  discipline_emotion: number | null;
  discipline_patience: number | null;
  discipline_process: number | null;
  discipline_notes: string | null;
  gross_pnl: number | null;
  num_trades: number | null;
  wins: number | null;
  losses: number | null;
  largest_winner: number | null;
  largest_loser: number | null;
  avg_r: number | null;
  setup_type: string | null;
  setup_grade: string | null;
  in_edge: string | null;
  market_regime: string | null;
  spy_direction: string | null;
  qqq_direction: string | null;
  vix_level: number | null;
  macro_notes: string | null;
  reflection: string | null;
  tags: RcTag[];
}

// ── AI Hedge Fund ──

export type HfSignal = 'bullish' | 'bearish' | 'neutral';
export type HfAction = 'buy' | 'sell' | 'short' | 'cover' | 'hold';

export interface HfAnalystSignal {
  signal: HfSignal;
  confidence: number;
  reasoning: string | object;
}

export interface HfRiskOutput {
  remaining_position_limit: number;
  current_price: number;
  volatility_metrics?: {
    daily: number;
    annualized: number;
    percentile: number;
    data_points: number;
  };
  correlation_metrics?: {
    avg_correlation: number;
    max_correlation: number;
    top_correlated: string[];
  };
  reasoning: string;
}

export interface HfDecision {
  action: HfAction;
  quantity: number;
  confidence: number;
  reasoning: string;
}

export interface HfResult {
  decisions: Record<string, HfDecision>;
  analyst_signals: Record<string, Record<string, HfAnalystSignal | HfRiskOutput>>;
  current_prices?: Record<string, number>;
}

export interface HfAgent {
  key: string;
  display_name: string;
  description: string;
  investing_style: string;
  order: number;
}

export interface HfLanguageModel {
  display_name: string;
  model_name: string;
  provider: string;
}

export type HfSseEvent =
  | { type: 'start'; timestamp?: string }
  | { type: 'progress'; agent: string; ticker?: string | null; status: string; analysis?: string | null; timestamp?: string }
  | { type: 'error'; message: string; timestamp?: string }
  | { type: 'complete'; data: HfResult; timestamp?: string; fromCache?: boolean };

export interface HfFlowSummary {
  id: number;
  name: string;
  description: string | null;
  is_template: boolean;
  tags: string[] | null;
  created_at: string;
  updated_at: string | null;
}

export interface HfFlow extends HfFlowSummary {
  nodes: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  viewport: Record<string, unknown> | null;
  data: Record<string, unknown> | null;
}

export type Broker = 'tradestation' | 'schwab' | 'ibkr';
export type AssetType = 'equity' | 'option' | 'future' | 'crypto';

export interface UnifiedPosition {
  id: string;
  accountId: string;
  accountTag: string;
  broker: Broker;
  assetType: AssetType;
  symbol: string;
  description: string;
  underlyingSymbol?: string;
  quantity: number;
  averageCost: number;
  currentPrice: number;
  marketValue: number;
  dayPnL: number;
  dayPnLPercent: number;
  openPnL: number;
  openPnLPercent: number;
  optionType?: 'call' | 'put';
  strikePrice?: number;
  expirationDate?: string;
  daysToExpiration?: number;
  greeks?: OptionGreeks;
  contractMultiplier?: number;
  notionalValue?: number;
  margin?: { initial: number; maintenance: number };
  chain?: string;
  costBasisAvailable?: boolean;
}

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

export interface AccountConfig {
  id: string;
  broker: Broker;
  type: string;
  label: string;
  tag: string;
  capabilities: AssetType[];
}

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
  positionCounts: { equities: number; options: number; futures: number; crypto: number };
  marginUsed?: number;
  maintenanceMargin?: number;
  /** True when this account's broker feed is serving stale last-good data. */
  stale?: boolean;
  /** ISO timestamp of when the stale data was last fresh. */
  staleSince?: string;
}

export interface PositioningRow {
  key: string;
  label: string;
  long: number;
  short: number;
  net: number;
}

export interface ExposureBreakdown {
  netLong: number;
  grossLong: number;
  grossShort: number;
  rows: PositioningRow[];
}

export interface DashboardSnapshot {
  timestamp: string;
  allocation: AllocationBreakdown;
  greeks: PortfolioGreeks;
  exposure: ExposureBreakdown;
  accounts: AccountSummary[];
  positions: UnifiedPosition[];
  /** Realized P&L on round trips opened AND closed today, plus the configured
   *  daily loss cap (null = off). */
  daytrade: { pnl: number; tradeCount: number; lossCap?: number | null };
  futuresCashCalibratedAt?: string;
}

// ── Settings / Alerts / Holding-period ──

export interface Settings {
  daytradeLossCap: number | null;
  maxOpenRiskPct: number;
  maxPositionRiskPct: number;
  maxSingleNamePct: number;
  dailyLossCap: number | null;
  maxUnstoppedPositions: number;
  monthlyTurnoverCap?: number | null;
  maxFirstFill?: number | null;
  sameDayAllowed?: string[];
  flagMixedTrend?: boolean;
  maxBookBeta?: number | null;
  maxCommodityFuturesPct?: number | null;
  flagAveragingDown?: boolean;
  flagNearMoneyCalls?: boolean;
  maxFuturesNotionalNw?: number | null;
  flagFuturesAfterLoss?: boolean;
  // Morning checklist (Playbook Phase 3, src/db/settings.ts).
  /** Giveback rule: stop trading after giving back this % of the day's peak P&L. null = off. */
  givebackPct?: number | null;
  /** The giveback rule arms once the day's peak P&L reaches this, USD. */
  givebackMinPeak?: number;
  /** Playbook trades opened in a session before an alert. null = off. */
  maxTradesPerDay?: number | null;
  /** Stocks in Play: more A-list names than this shows a soft warning. */
  aListMax?: number;
  /** Portfolio check: a position within this % of its stop or target is listed. */
  nearStopPct?: number;
  /** One R in dollars, to show limits in R. null = R is shown as —. */
  riskUnitUsd?: number | null;
  /** Ask Claude for a suggested bias after the 9:25 refresh (under the JACK AI caps). */
  checklistAutoAiBias?: boolean;
  /** Playbook Review Inbox: trades closed before this ET date (YYYY-MM-DD) are history, not inbox. */
  playbookInboxFrom?: string;
}

// ── The day's discipline state (src/discipline/day-types.ts, Playbook Phase 3) ──
// The checklist (brief/checklist/types.ts) re-exports these, so there is one copy.

export interface GivebackState {
  /** settings.givebackPct: stop after giving back this % of the day's peak realized P&L; null = the rule is off. */
  pct: number | null;
  /** settings.givebackMinPeak: the rule arms once the realized peak reaches this, USD. */
  minPeak: number;
  /** Today's peak realized P&L (closed trades only, never open marks; since 2026-11-27): the highest "lower of two consecutive confirmed readings"; null before the first pair. */
  peak: number | null;
  peakAt: string | null;
  /** The last confirmed realized P&L reading (recorded only with every account reporting, 9:30 AM–8 PM ET). */
  last: number | null;
  lastAt: string | null;
  /** peak − last when peak > 0 (never below 0), else null. */
  givenBack: number | null;
  /** givenBack / peak as a percentage (30 = 30%), else null. */
  givenBackPct: number | null;
  /** pct is set and peak ≥ minPeak. */
  armed: boolean;
  /** When today's giveback alert fired (alerts dedupe key 'giveback:<ET date>'), else null. */
  hitAt: string | null;
  /** Set while the rule can't record: an account isn't reporting during 9:30 AM–8 PM ET; else null. */
  paused: string | null;
}

export interface TradeOpened {
  accountTag: string;
  symbol: string;
  side: 'buy' | 'sell';
  /** UTC ISO of the opening fill; null for a fill stored with a bare date. */
  time: string | null;
}

export interface TradesToday {
  /** Trades opened today: discipline's first entries (flat → open), the legs of one broker order counted once; futures by Globex session. */
  count: number;
  /** settings.maxTradesPerDay; null = no limit. */
  max: number | null;
  /** count > max. */
  over: boolean;
  trades: TradeOpened[];
}

export interface DisciplineDayState {
  /** ET date. */
  date: string;
  tradingDay: boolean;
  giveback: GivebackState;
  trades: TradesToday;
  /** The daily stop (dailyLossCap) and the last day P&L the monitor measured (null when it hasn't run in the last 3 minutes). */
  stop: { cap: number | null; pnl: number | null; hitAt: string | null };
  asOf: string;
}

// ── Discipline (src/discipline/monitor.ts) ──

export interface DisciplineEntry {
  fillId: string;
  date: string;
  time: string | null;
  accountId: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  dollars: number;
  first: boolean;
  /** Opening fills merged into this entry (orders seconds apart are one entry). */
  fills: number;
  /** An add's yardstick: the position's average entry just before it (null for a first entry or unknown cost). */
  avgBefore?: number | null;
  over?: boolean;
  trend?: 'up' | 'down' | 'mixed' | null;
  trendSession?: string | null;
}

export interface DisciplineMonth {
  month: string;
  dollars: number;
  sameDayDollars: number;
  sameDayShare: number | null;
  pnl: number;
  sameDayPnl: number;
  lots: number;
  futuresNotional: number;
}

export interface DisciplineSameDayTrip {
  key: string;
  date: string;
  accountTag: string;
  underlying: string;
  symbols: string[];
  lots: number;
  dollars: number;
  pnl: number;
  allowed: boolean;
}

/** The 11-19 money map's scoreboard numbers for one window (src/discipline/rules.ts scoreOf). */
export interface DisciplineScore {
  carriedPnl: number;
  carriedTrips: number;
  sameDayPnl: number;
  sameDayTrips: number;
  reentries: number;
  addsAbove: number;
  addsAboveDollars: number;
  addsBelow: number;
  addsBelowDollars: number;
  addsUnknownDollars: number;
}

export interface DisciplineReentry {
  entry: DisciplineEntry;
  lossSymbol: string;
  lossAccountTag: string;
  lossAt: string;
  loss: number;
  lossesBefore: number;
}

/** Rule 3: a call bought with 60+ days to expiry struck within 10% of the prior close. */
export interface DisciplineNearCall {
  entry: DisciplineEntry;
  strike: number;
  expiry: string;
  dte: number;
  close: number;
  closeDate: string;
  /** strike / close − 1; under 0 = in the money. */
  otm: number;
}

export interface DisciplineFuturesSize {
  family: string;
  notional: number;
  multiple: number;
  positions: { symbol: string; accountTag: string; quantity: number; notional: number }[];
}

export interface DisciplineReport {
  asOf: string;
  today: string;
  tradingDay: boolean;
  scoreboard: {
    target: { perMonth: number; perWeek: number; perTrip: number };
    week: string;
    /** Oldest first; the last is the current week. */
    weeks: (DisciplineScore & { week: string })[];
    ytd: DisciplineScore & { from: string; months: number };
  };
  reentries: { today: DisciplineReentry[] };
  /** The money map's rules 2–4 at entry. */
  playbook?: {
    averagingDown: { today: DisciplineEntry[]; ytd: number; ytdDollars: number };
    nearMoneyCalls: { today: DisciplineNearCall[]; ytd: number; ytdDollars: number };
    futuresAfterLoss: { today: { entry: DisciplineEntry; family: string; weekPnl: number }[]; ytd: number };
    futuresSize: { limit: number | null; nav: number; instruments: DisciplineFuturesSize[] };
  };
  limits: {
    dailyLossCap: number | null; daytradeLossCap: number | null; monthlyTurnoverCap: number | null; maxFirstFill: number | null;
    sameDayAllowed: string[]; flagMixedTrend: boolean; maxBookBeta: number | null; maxCommodityFuturesPct: number | null;
    flagAveragingDown?: boolean; flagNearMoneyCalls?: boolean; maxFuturesNotionalNw?: number | null; flagFuturesAfterLoss?: boolean;
    /** Playbook Phase 3; absent from an older backend. */
    givebackPct?: number | null; givebackMinPeak?: number; maxTradesPerDay?: number | null;
  };
  day: {
    /** The daily stop's reading: realized P&L today since 2026-12-04 (NAV day P&L before). */
    pnl: number; bookPnl: number;
    /** Day P&L by NAV over the reporting accounts: context, never the stop; absent from an older backend. */
    navPnl?: number;
    /** Realized P&L today, the daily stop's and the giveback rule's reading; absent from an older backend. */
    realized?: number;
    stop: number | null; used: number | null; stopHitAt: string | null; missingAccounts: string[];
    daytradePnl: number; daytradeCount: number; daytradeCap: number | null; entriesAfterStop: DisciplineEntry[];
    /** The giveback rule and the trades opened today (Playbook Phase 3); absent from an older backend. */
    giveback?: GivebackState;
    trades?: TradesToday;
  };
  turnover: {
    month: string; dollars: number; cap: number | null; projected: number | null; sessions: { total: number; elapsed: number };
    sameDayShare: number | null; sameDayDollars: number; futuresNotional: number; pnl: number; sameDayPnl: number; history: DisciplineMonth[];
  };
  sameDay: {
    today: DisciplineSameDayTrip[];
    month: { trips: number; pnl: number; outsideTrips: number; outsidePnl: number; outsideDollars: number };
  };
  firstFills: { today: DisciplineEntry[]; month: { count: number; median: number | null; over: number; mixedTrend: number } };
  beta: {
    value: number | null; limit: number | null; qqqDollars: number; uncoveredDollars: number;
    top: { symbol: string; underlying: string; deltaDollars: number; beta: number | null; qqqDollars: number | null; approx: boolean }[];
  };
  commodities: { notional: number; pct: number; limit: number | null; positions: { symbol: string; notional: number }[] };
}

export type AlertSeverity = 'info' | 'warn' | 'critical';

export interface AlertRow {
  id: number;
  kind: string;
  dedupe_key: string | null;
  severity: AlertSeverity;
  title: string;
  body: string | null;
  created_at: string;
  acknowledged_at: string | null;
}

// ── Portfolio heat ──

export type StopSource = 'broker' | 'plan' | 'premium' | 'spread' | 'covered' | null;
export type BreachKind = 'position-risk' | 'no-stop' | 'single-name' | 'open-risk' | 'unstopped-count';

export interface PositionPlan {
  accountId: string;
  symbol: string;
  stopPrice: number | null;
  targetPrice: number | null;
  note: string | null;
  setup: string | null;
  updatedAt: string;
}

export interface PositionHeat {
  id: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: AssetType;
  side: 'long' | 'short';
  quantity: number;
  currentPrice: number;
  averageCost: number;
  multiplier: number;
  exposure: number;
  exposurePct: number;
  stop: number | null;
  stopSource: StopSource;
  stopCoveredQty: number | null;
  target: number | null;
  targetSource: 'broker' | 'plan' | null;
  riskIfStopped: number | null;
  riskPct: number | null;
  initialRisk: number | null;
  rNow: number | null;
  rToTarget: number | null;
  daysHeld: number | null;
  daysHeldApprox: boolean;
  openPnL: number;
  dayPnL: number;
  plan: PositionPlan | null;
  breaches: BreachKind[];
}

export interface Breach {
  kind: BreachKind;
  label: string;
  value: number;
  limit: number;
  unit: '%' | 'n' | '$';
  symbol?: string;
  positionId?: string;
}

export interface HeatData {
  asOf: string;
  nav: number;
  limits: Settings;
  totals: {
    openRisk: number;
    openRiskPct: number;
    stoppedRisk: number;
    premiumRisk: number;
    unstoppedCount: number;
    unstoppedExposure: number;
    unstoppedExposurePct: number;
    positionsTracked: number;
    brokerStops: number;
    planStops: number;
  };
  singleName: { underlying: string; exposure: number; pct: number; positions: number; breach: boolean }[];
  positions: PositionHeat[];
  breaches: Breach[];
  workingOrdersAsOf: string | null;
}

export type HoldBucket = 'intraday' | 'short' | 'swing' | 'position';

export interface BucketStats {
  bucket: HoldBucket;
  label: string;
  n: number;
  pnl: number;
  wins: number;
  losses: number;
  winRate: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  grossWin: number;
  grossLoss: number;
}

export interface HoldingPeriodStats {
  year: number;
  asOf: string;
  buckets: BucketStats[];
  byMonth: { month: string; intraday: number; overnight: number; intradayN: number; overnightN: number }[];
  byAccount: {
    accountTag: string;
    intraday: { n: number; pnl: number; winRate: number };
    overnight: { n: number; pnl: number; winRate: number };
  }[];
  recent: { intraday20: number; intraday20N: number; overnight20: number };
}

export interface YtdPnLSummary {
  asOf: string;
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

/** A manual external cash flow. Amount is signed: deposit > 0, withdrawal < 0. */
export interface CashFlow {
  id: number;
  date: string;
  amount: number;
  note: string | null;
  account_tag: string | null;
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

// ── Manual Futures Admin ──

export interface ManualFuturesPosition {
  id: number;
  account_id: string;
  symbol: string;
  quantity: number;
  average_cost: number;
  created_at: string;
  updated_at: string;
}

export interface FuturesConfig {
  account_id: string;
  cash_allocation: number;
  calibrated_at: string;
}

export interface FuturesAuditEntry {
  id: number;
  action: string;
  account_id: string | null;
  symbol: string | null;
  details: string | null;
  timestamp: string;
}

export interface FuturesAdminData {
  positions: ManualFuturesPosition[];
  config: FuturesConfig[];
  audit: FuturesAuditEntry[];
}

export interface RecalibrateResult {
  accountId: string;
  accountTotal: number;
  apiLiquidationValue: number;
  manualOpenPnL: number;
  computedOffset: number;
  config: FuturesConfig;
}

// ── Markets: Term Structure Curves ──

export interface CurvePoint {
  label: string;
  symbol: string;
  price: number;
  value: number;
}

export interface CurvesData {
  timestamp: string;
  crudeOil: CurvePoint[];
  vix: CurvePoint[];
  sofr: CurvePoint[];
  treasury: CurvePoint[];
  move: CurvePoint[];
  creditHY: CurvePoint[];
  creditIG: CurvePoint[];
}

// ── Macro: STIR ──

export interface ImpliedPathPoint {
  label: string;
  date: string;
  impliedRate: number;
  isMeeting: boolean;
}

export interface RangeProb {
  lowerBps: number; // lower bound of the 25bp target range, in bps
  label: string;    // "350-375"
  prob: number;     // 0–100
}

export interface MeetingProbs {
  date: string;
  label: string;
  impliedRate: number;
  preRate: number;
  postRate: number;
  change: number;    // bps vs previous meeting's post rate
  cumChange: number; // cumulative bps vs current FFR
  rangeDist: RangeProb[]; // FedWatch-style target-range distribution
}

export interface StirData {
  currentFFR: number;
  currentRangeBps: number;
  terminalRate: number;
  spreads: {
    frontToTerminal: number;
    terminalTo6M: number;
    terminalTo12M: number;
  };
  impliedPath: ImpliedPathPoint[];
  meetings: MeetingProbs[];
  asOf: string;
}

// ── Macro: Inflation ──

export interface InflationDataPoint {
  date: string;
  index: number;
  mom: number | null;
  yoy: number | null;
  ann1m: number | null;
  ann2m: number | null;
  ann3m: number | null;
}

export interface InflationSeries {
  name: string;
  seriesId: string;
  latest: InflationDataPoint | null;
  history: InflationDataPoint[];
}

export interface ExpectationPoint {
  date: string;
  value: number;
}

export interface InflationExpectations {
  breakeven5y: ExpectationPoint[];
  breakeven10y: ExpectationPoint[];
  forward5y5y: ExpectationPoint[];
  michigan1y: ExpectationPoint[];
  clevelandFed1y: ExpectationPoint[];
  clevelandFed10y: ExpectationPoint[];
}

export interface InflationResponse {
  cpi: InflationSeries;
  coreCpi: InflationSeries;
  pce: InflationSeries;
  corePce: InflationSeries;
  ppi: InflationSeries;
  corePpi: InflationSeries;
  expectations: InflationExpectations;
  asOf: string;
}

// ── Macro: Regimes ──

export type RegimeLabel =
  | 'S↑ R↑ D↑' | 'S↑ R↑ D↓' | 'S↑ R↓ D↑' | 'S↑ R↓ D↓'
  | 'S↓ R↑ D↑' | 'S↓ R↑ D↓' | 'S↓ R↓ D↑' | 'S↓ R↓ D↓';

export interface RegimeTimelinePoint {
  date: string;
  regime: RegimeLabel;
  spxZ: number;
  tnxZ: number;
  dxyZ: number;
  linkage: number;
}

export interface RegimeFrequency {
  regime: RegimeLabel;
  count: number;
  avgDuration: number;
  medianSpxReturn: number;
  medianTnxReturn: number;
  medianDxyReturn: number;
}

export interface RegimeData {
  currentRegime: RegimeLabel;
  zScores: { spx: number; tnx: number; dxy: number };
  linkage: number;
  timeline: RegimeTimelinePoint[];
  frequencies: RegimeFrequency[];
  liveQuotes: {
    spx: { price: number; change: number; changePct: number };
    tnx: { price: number; change: number; changePct: number };
    dxy: { price: number; change: number; changePct: number };
  };
  asOf: string;
}

// ── Macro: Factor Monitor ──

export interface FactorRow {
  name: string;
  category: string;
  tickers: string[];
  asOf: string | null;
  /** Trailing 20-session basket return as a fraction. */
  r20: number | null;
  z20: number | null;
  obs: number;
  missing: string[];
}

export interface FactorRegimeIndicator {
  factor: string;
  direction: 1 | -1;
  core: boolean;
  label: string;
  z20: number | null;
  aligned: number | null;
}

export type FactorRegimeQuality = 'High' | 'Med' | 'Low';

export interface FactorRegime {
  name: string;
  tagline: string;
  indicators: FactorRegimeIndicator[];
  available: number;
  confirming: number;
  diverging: number;
  strong: number;
  strength: number | null;
  probability: number | null;
  quality: FactorRegimeQuality | null;
}

export type RegimeViewChoice = 'agree' | 'disagree';

export interface RegimeView {
  date: string;
  regime: string;
  probability: number;
  myView: RegimeViewChoice;
  updatedAt: string;
}

export interface FactorMonitorData {
  asOf: string | null;
  factors: FactorRow[];
  regimes: FactorRegime[];
  headline: string | null;
  problems: string[];
  computedAt: string;
  /** Background bar fetch in flight (first load of new tickers). */
  loadingBars: { done: number; total: number } | null;
  views: RegimeView[];
}

// ── Vol regime (Macro → Vol; src/vol/monitor.ts) ──

export interface VolIndexReading {
  key: string;
  label: string;
  symbol: string;
  tenorDays: number | null;
  last: number | null;
  prevClose: number | null;
  changePct: number | null;
  /** Where `last` sits in the trailing year of closes (0–1). */
  pct1y: number | null;
}

export interface VolSmilePoint {
  strike: number;
  moneyness: number;
  iv: number;
  delta: number;
  isCall: boolean;
}

export interface VolExpiry {
  expiry: string;
  root: string;
  monthly: boolean;
  days: number;
  forward: number;
  atmIv: number | null;
  put25Iv: number | null;
  call25Iv: number | null;
  /** call25Iv − put25Iv; decimal (0.25 = 25 vol points). */
  rr25: number | null;
  smile: VolSmilePoint[];
}

export interface VolSignal {
  key: string;
  label: string;
  on: boolean | null;
  detail: string;
}

export interface VolForwardStats {
  events: number;
  pending: number;
  horizons: { days: number; n: number; mean: number | null; positive: number | null }[];
  meanWorst: number | null;
  lowerLow: number | null;
}

export interface VolScoreRow {
  key: string;
  label: string;
  description: string;
  recent: string[];
  stats: VolForwardStats;
}

export interface VolDated {
  date: string;
  value: number;
}

export interface VolRegimeData {
  session: string;
  live: boolean;
  indices: VolIndexReading[];
  skew: {
    rr25: number | null;
    atmIv: number | null;
    put25Iv: number | null;
    call25Iv: number | null;
    rate: number;
    expiries: VolExpiry[];
  } | null;
  term: {
    vixVix3m: number | null;
    vix9dVix: number | null;
    front: { expiry: string; days: number; forward: number; spotMinusForward: number | null } | null;
  };
  signals: VolSignal[];
  history: {
    ratio: VolDated[];
    vvix: VolDated[];
    vix: VolDated[];
    recorded: { date: string; rr25: number | null; atmIv: number | null; vix: number | null; vvix: number | null }[];
  };
  scorecard: { from: string | null; to: string | null; rows: VolScoreRow[]; baseline: VolForwardStats };
  problems: string[];
  computedAt: string;
  loadingBars: { done: number; total: number } | null;
}

// ── Stretch strip (Macro tab, /api/stretch) ──

export interface StretchDistribution {
  n: number;
  mean: number;
  median: number;
  up: number;
  medianWorst: number;
  worse10: number;
}

export interface StretchOutcome {
  date: string;
  close: number;
  stretch: number;
  ret: number | null;
  worst: number | null;
  sessions: number;
  pending: boolean;
}

export interface StretchFlagRecord {
  from: string | null;
  to: string | null;
  episodes: StretchDistribution;
  baseline: StretchDistribution;
  meanWithoutBest3: number;
  worst: StretchOutcome[];
  recent: StretchOutcome[];
}

export interface StretchRsi2Trade {
  entryDate: string;
  entry: number;
  nextOpen: number | null;
  exitDate: string | null;
  exit: number | null;
  ret: number | null;
  retNextOpen: number | null;
  sessions: number;
}

export interface StretchRsi2Stats { n: number; mean: number; meanNextOpen: number; win: number; worst: number; t: number; perYear: number }

export interface StretchData {
  asOf: string | null;
  qqq: {
    date: string;
    close: number;
    ema10: number;
    atr14: number;
    stretch: number;
    washoutClose: number;
    state: { flagged: boolean; fresh: boolean; start: string | null; closeNo: number };
    washout: StretchFlagRecord;
    stretchedUp: { episodes: StretchDistribution; baseline: StretchDistribution };
  } | null;
  rsi2: {
    date: string;
    close: number;
    rsi2: number;
    sma200: number;
    sma5: number;
    exitAbove: number;
    open: (StretchRsi2Trade & { mark: number }) | null;
    lastTrade: StretchRsi2Trade | null;
    since2009: StretchRsi2Stats;
    all: StretchRsi2Stats;
    allFrom: string;
  } | null;
  vol: {
    date: string;
    vix: number;
    rv20: number;
    band: { n: number; median: number; p10: number; p90: number } | null;
    typicalMedian: number;
    typicalMean: number;
    vixMae: number;
    from: string;
  } | null;
  correlation: {
    date: string;
    value: number;
    pct1y: number;
    pctAll: number;
    since: string;
    record: { episodes: number; mean: number; baseline: number; from: string; to: string } | null;
  } | null;
  provisional: {
    at: string;
    /** After the 4:00 PM bell: the official close, settling at 4:30. */
    closed: boolean;
    qqq: { last: number; stretch: number } | null;
    spy: { last: number; rsi2: number; above200: boolean; signal: boolean } | null;
    vix: number | null;
  } | null;
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}

// ── Crash Risk Index (Macro tab; src/crash-risk). NaN from the backend arrives as null. ──

export type CrashBand = 'low' | 'elevated' | 'high' | 'critical';

export interface CrashValues {
  spy: number | null;
  sma100: number | null;
  /** −(close / SMA100 − 1): positive under the average. */
  belowMa: number | null;
  rv20: number | null;
  vix: number | null;
  vixRoc5: number | null;
  vvix: number | null;
  cor1m: number | null;
  cor1mChg5: number | null;
}

export interface CrashComponent {
  key: 'vix' | 'vvix' | 'corr' | 'momentum';
  score: number;
  /** The 0–1 reading behind it: the ramp position (fixed scoring, the headline) or the percentile (the alternative). */
  pct: number;
}

export interface CrashScore {
  total: number;
  band: CrashBand;
  components: CrashComponent[];
}

export interface CrashReading {
  date: string;
  live: boolean;
  at: string | null;
  closed: boolean;
  /** Each series' quote time (ISO) on a live reading; null when settled. */
  times: { spy: string | null; vix: string | null; vvix: string | null; cor1m: string | null } | null;
  /** The headline: fixed-threshold scoring. */
  score: CrashScore | null;
  /** Each series' percentile in its own history (momentum's two apart): the percentile alternative's inputs. */
  pct: { vix: number | null; vvix: number | null; corr: number | null; belowMa: number | null; vixRoc: number | null };
  values: CrashValues;
  prev: CrashValues | null;
  triggers: { spyBelowMa: boolean; rvAbove: boolean; corrAbove: boolean; all: boolean };
}

export interface CrashBandStat {
  band: CrashBand | 'all';
  n: number;
  share: number | null;
  medianFwd: number | null;
  medianWorst: number | null;
  crashRate: number | null;
  /** The n days in clusters (a new one after 10+ sessions without). */
  episodes: number;
  /** Clusters holding a fall of 10% or more. */
  crashEpisodes: number;
}

export interface CrashBandRecord {
  from: string | null;
  to: string | null;
  scored: number;
  measured: number;
  measuredTo: string | null;
  bands: CrashBandStat[];
  all: CrashBandStat;
}

export interface CrashTriggerRecord {
  from: string | null;
  to: string | null;
  sessions: number;
  held: { spyBelowMa: number; rvAbove: number; corrAbove: number; all: number };
  episodes: { date: string; score: number | null; outcome: { fwd: number; worst: number } | null }[];
  n: number;
  medianFwd: number | null;
  medianWorst: number | null;
  crashRate: number | null;
  maxCor1m: { value: number; date: string } | null;
}

type CrashRamp = { from: number; to: number };
/** 0 points at `from`, 25 at `to`, linear, clamped; belowMa is a fraction (0.1 = 10% under the 100-day). */
export type CrashAnchors = { vix: CrashRamp; vvix: CrashRamp; cor1m: CrashRamp; belowMa: CrashRamp };

/** One scoring's readings and records. */
export interface CrashScoringView {
  settled: CrashScore | null;
  live: CrashScore | null;
  /** The same scoring without COR1M, today. */
  exCorr: { settled: CrashScore | null; live: CrashScore | null };
  /** Full index, from COR1M's 252nd session (2023-03). */
  record: CrashBandRecord | null;
  /** Without COR1M (VIX, VVIX, momentum × 100/3), from VVIX's 252nd session (2013-03). */
  recordLong: CrashBandRecord | null;
}

export interface CrashRiskData {
  asOf: string | null;
  /** The headline's scoring: fixed thresholds, matched to one reference reading, not fitted. */
  scoring: { method: 'fixed'; anchors: CrashAnchors };
  /** Readings: `score` is the headline (fixed), `pct` the percentiles behind the alternative. */
  settled: CrashReading | null;
  live: CrashReading | null;
  /** Settled headline scores over the last year. */
  history: { date: string; score: number }[];
  /** Headline, full index: from COR1M's first bar (2022-03-18); fixed levels need no warm-up. */
  record: CrashBandRecord | null;
  /** Headline without COR1M (VIX, VVIX, momentum × 100/3): from VVIX's first bar (2012-03-14). */
  recordExCorr: CrashBandRecord | null;
  /** Headline on VIX and momentum only (each × 50): from SPY's first 100-day average (1993-06). */
  recordLongest: CrashBandRecord | null;
  triggerRecord: CrashTriggerRecord | null;
  /** Today's headline without COR1M, for recordExCorr's marker. */
  exCorr: { settled: CrashScore | null; live: CrashScore | null };
  /** Today's headline on VIX and momentum only, for recordLongest's marker. */
  vixMom: { settled: CrashScore | null; live: CrashScore | null };
  alternatives: {
    /** The percentile scoring: each series ranked in its own history, its records on its own (warmed-up) sessions. */
    percentile: CrashScoringView;
  };
  since: { spy: string | null; vix: string | null; vvix: string | null; cor1m: string | null } | null;
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}

// ── Personal Finance: Plaid ──

export interface PlaidItem {
  id: number;
  institution_name: string;
  enrolled_at: string;
  last_synced: string | null;
  active: number;
}

export interface FinanceBalance {
  account_id: string;
  available: string | null;
  ledger: string | null;
  name: string;
  type: string;
  subtype: string;
  institution: string;
  last_four: string;
}

export interface FinanceTransaction {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  description: string;
  details: {
    category: string;
    counterparty: { name: string; type: string };
    processing_status: string;
  };
  status: string;
  type: string;
}

// ── Risk: Correlation ──

export interface CrossAssetCorrelation {
  assets: string[];
  symbols: string[];
  matrix: (number | null)[][];
  lookbackDays: number;
}

export interface CorrelationData {
  symbols: string[];
  matrix: (number | null)[][];
  crossAsset: CrossAssetCorrelation;
  lookbackDays: number;
  asOf: string;
}

// ── Risk: VaR & Stress ──

export interface StressScenario {
  name: string;
  description: string;
  estimatedPnL: number;
  estimatedPnLPercent: number;
  affectedPositions: number;
}

export interface VarData {
  portfolioValue: number;
  historicalVaR: {
    confidence95: number | null;
    confidence99: number | null;
    confidence95Pct: number | null;
    confidence99Pct: number | null;
  };
  parametricVaR: {
    confidence95: number;
    confidence99: number;
    confidence95Pct: number;
    confidence99Pct: number;
    dailyVolatility: number;
  };
  stressScenarios: StressScenario[];
  returnDistribution: { bucket: number; count: number }[];
  asOf: string;
  /** Option positions priced with an assumed ±0.5 delta (no usable greek). */
  assumedDeltaCount?: number;
  /** Options whose underlying price had to be assumed. */
  assumedPriceCount?: number;
  /** $ exposure on underlyings with no price history (left out of VaR). */
  uncoveredExposure?: number;
}

// ── Report Card: auto-fill + trends ──

export interface RcAutoStats {
  date: string;
  trades: {
    grossPnl: number;
    lots: number;
    wins: number;
    losses: number;
    largestWinner: number | null;
    largestLoser: number | null;
    intradayPnl: number;
    intradayLots: number;
    bySymbol: { symbol: string; pnl: number; lots: number }[];
  };
  nav: { dayPnl: number | null; totalValue: number | null };
  market: {
    spyDirection: 'up' | 'flat' | 'down' | null;
    qqqDirection: 'up' | 'flat' | 'down' | null;
    spyChangePct: number | null;
    qqqChangePct: number | null;
    vixLevel: number | null;
  };
}

export interface RcTrendPoint {
  date: string;
  disciplineAvg: number | null;
  discipline: { plan: number | null; risk: number | null; emotion: number | null; patience: number | null; process: number | null };
  setupGrade: string | null;
  inEdge: string | null;
  regime: string | null;
  tags: { id: number; name: string; kind: 'good' | 'bad' }[];
  realized: number;
  lots: number;
  intradayPnl: number;
  navDayPnl: number | null;
  nextNavDayPnl: number | null;
  journaledPnl: number | null;
}

export interface RcTrendBucket { key: string; n: number; avgNav: number | null; avgRealized: number; sumRealized: number; winDays: number; }

export interface RcTrends {
  points: RcTrendPoint[];
  byDiscipline: RcTrendBucket[];
  byTag: (RcTrendBucket & { kind: 'good' | 'bad' })[];
  byGrade: RcTrendBucket[];
  byEdge: RcTrendBucket[];
  byRegime: RcTrendBucket[];
  byDimension: { dimension: string; high: RcTrendBucket; low: RcTrendBucket }[];
  correlation: { disciplineVsNav: number | null; disciplineVsRealized: number | null; n: number };
  journalCoverage: { tradingDays: number; journaled: number; missingDates: string[] };
}

// ── Round trips + trade journal ──

/** A tweet-feed flow line, by post id + line (stable across a reparse). */
export interface FlowRef {
  tweetId: string;
  lineNo: number;
}

export interface FlowLink extends FlowRef {
  handle: string;
  url: string;
  ticker: string;
  strike: number;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  premiumUsd: number | null;
  expiryDate: string | null;
  postedAt: string;
}

export interface TradeJournal {
  tripKey: string;
  setup: string | null;
  grade: 'A' | 'B' | 'C' | 'D' | null;
  note: string | null;
  tags: string[];
  riskUsd: number | null;
  ideaHitId: number | null;
  /** The flow line this trade was taken on (tweet feed Phase 7). */
  flowRef: FlowRef | null;
  updatedAt: string;
}

export interface RoundTrip {
  key: string;
  accountId: string;
  accountTag: string;
  broker: string;
  symbol: string;
  underlying: string;
  description: string | null;
  assetType: string;
  openDate: string;
  closeDate: string;
  daysHeld: number;
  lots: number;
  quantity: number;
  proceeds: number;
  costBasis: number;
  pnl: number;
  pnlPct: number;
  rMultiple: number | null;
  journal: TradeJournal | null;
  suggestedSetup: string | null;
  suggestedFrom: 'plan' | 'idea' | 'chart' | null;
  /** Phase 4 (A1): the Playbook review's setup across this trip's Playbook trades: the one name every reviewed trade that names a setup agrees on; null when none names one, or they differ (playbookMixed). Absent from a pre-Phase 4 backend. */
  playbookSetup?: string | null;
  /** The same for the process grade. */
  playbookGrade?: 'A' | 'B' | 'C' | null;
  /** Reviewed Playbook trades in this trip name different setups or grades. */
  playbookMixed?: boolean;
  /** The Playbook trades whose lots sit in this trip, earliest opened first; [] when none does or the trade book couldn't be read. */
  playbookKeys?: string[];
  ideaHit: { id: number; setupName: string; setupKey: string; scanDate: string } | null;
  /** The tweet-feed flow line the journal links this trip to. */
  flow: FlowLink | null;
  side: 'long' | 'short' | 'mixed' | null;
  entryTime: string | null;
  exitTime: string | null;
  /** What was true at entry, computed from fills, bars and signals (src/db/trip-context.ts). */
  context?: TripContext | null;
}

export type TripSession = 'pre' | 'open' | 'morning' | 'midday' | 'afternoon' | 'close' | 'after';
export type TripPattern = 'breakout' | 'pullback' | 'extended' | 'counter-trend' | 'trend' | 'choppy';

export interface NearbyFlow {
  tweetId: string;
  lineNo: number;
  handle: string;
  strike: number;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  premiumUsd: number | null;
  postedAt: string;
  hoursBefore: number;
}

export interface TripContext {
  entryEt: { date: string; minutes: number } | null;
  session: TripSession | null;
  weekday: string;
  afterLoss: boolean | null;
  reentryAfterLoss: boolean | null;
  /** The re-entry lots alone — the trip's P&L also holds the stop-out before them. */
  reentryPnl: number | null;
  entryOfDay: number | null;
  dayPnlAtEntry: number | null;
  closesBefore: number | null;
  sizeVsUsual: number | null;
  bias: 'bullish' | 'bearish' | null;
  chart: {
    session: string;
    trend: 'up' | 'down' | 'mixed';
    withTrend: 'with' | 'against' | 'mixed' | null;
    extensionAtr: number | null;
    gapPct: number | null;
    rsVsSpy: number | null;
    nearExtreme: boolean | null;
    pattern: TripPattern | null;
  } | null;
  market: { spyAbove50: boolean | null; vix: number | null } | null;
  idea: { id: number; setupName: string; scanDate: string } | null;
  ideaCovered: boolean;
  screens: string[] | null;
  flow: NearbyFlow | null;
  flowCovered: boolean;
}

// ── Edge finder (real money sliced by trip context) ──

export interface EdgeFilter { dim: string; value: string }
export interface EdgeBucket extends SetupStats { value: string; na: boolean }
export interface EdgeCell extends SetupStats { dim: string; dimLabel: string; value: string }

export interface EdgeReport {
  year: number;
  /** outcome = decided after entry (holding period, re-entry): browsable, never ranked. */
  dims: { key: string; label: string; group: 'Trade' | 'Behavior' | 'Chart' | 'Market' | 'Signals'; multi: boolean; outcome: boolean }[];
  filters: EdgeFilter[];
  minN: number;
  total: SetupStats;
  slice: SetupStats;
  dim: string;
  buckets: EdgeBucket[];
  leaks: EdgeCell[];
  edges: EdgeCell[];
  reentries: { trips: number; pnl: number; wins: number };
  trips: RoundTrip[];
  coverage: { ideasFrom: string | null; screensFrom: string | null; flowFrom: string | null };
}

export interface SetupStats {
  key: string;
  n: number;
  wins: number;
  winRate: number;
  pnl: number;
  avgPnl: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number | null;
  avgR: number | null;
  rCount: number;
  avgDaysHeld: number;
}

export interface SetupStatsData {
  bySetup: SetupStats[];
  byGrade: SetupStats[];
  byTag: SetupStats[];
  untagged: SetupStats;
  all: SetupStats;
  fromIdeas: SetupStats;
}

// ── P&L contribution ──

export interface NameContribution {
  underlying: string;
  pnl: number;
  lots: number;
  wins: number;
  winRate: number;
  grossWin: number;
  grossLoss: number;
  cumulativeShare: number;
}

export interface ContributionStats {
  year: number;
  total: number;
  winners: NameContribution[];
  losers: NameContribution[];
  top5Share: number;
  worst10LotsShare: number;
  namesTraded: number;
  namesProfitable: number;
  byWeekday: { weekday: string; pnl: number; lots: number; winRate: number }[];
  byCloseWeekday: { weekday: string; pnl: number; lots: number; winRate: number }[];
  byAccount: { accountTag: string; pnl: number; lots: number; winRate: number; grossWin: number; grossLoss: number }[];
}

// ── Tax desk (History → Tax; src/tax/, /api/tax/*) ──

export type TaxStrength = 'definite' | 'likely' | 'possible';
export type TaxWashLocation = 'same-account' | 'same-account-adjust' | 'other-taxable' | 'roth' | '401k';
/** 'acquisition' = a purchase replaces the loss; 'sale' = §1091(e), a sale of the same stock washes a short-sale loss. */
export type TaxWashRule = 'acquisition' | 'sale';

export interface TaxRealizedRow {
  accountTag: string;
  label: string;
  accountClass: string;
  source: 'fills' | 'statement';
  lots: number;
  st: number;
  lt: number;
  s1256: number;
  s1256Lt: number;
  s1256St: number;
  untaxed: number;
  total: number;
  brokerWashAddBack: number;
  expiredAssumed: { lots: number; pnl: number; unverified: number; cashSettled: number };
  exercised: { lots: number; premium: number };
}

export interface TaxWashTotals {
  strength: TaxStrength;
  location: TaxWashLocation;
  rule: TaxWashRule;
  matches: number;
  losses: number;
  shares: number;
  disallowed: number;
  deferred: number;
}

export interface TaxWashEffect { permanentRoth: number; possibly401k: number; deferred: number; total: number; totalWith401k: number }

export interface TaxMethodCompare {
  accountTag: string;
  fifo: number;
  lifo: number;
  diff: number;
  flat: { contracts: number; fifo: number; lifo: number; diff: number };
  openContracts: number;
  expiredAssumed: { lots: number; pnl: number };
  differences: { symbol: string; fifo: number; lifo: number; diff: number }[];
}

export interface TaxPrior1256 {
  year: number;
  net: number;
  /** That year's capital gain net income (Schedule D line 16), null when not entered. */
  capital_gain_net?: number | null;
  source: 'analyzer' | 'manual';
  note: string | null;
  updated_at?: string | null;
}

export interface TaxCarryback {
  net1256Loss: number;
  netCapitalLoss: number;
  allowance: number;
  prong1256: number;
  prongCarryover: number;
  available: number;
  complete: boolean;
  missing: string[];
  steps: {
    year: number; prior1256: number | null; capitalGainNet: number | null; source: string | null;
    room: number | null; applied: number | null; remaining: number | null;
  }[];
  carriedBack: number | null;
  carriedForward: number | null;
}

export interface TaxNetCapitalReading {
  key: 'before' | 'identical' | 'identical+401k' | 'options' | 'options+401k';
  label: string;
  options: boolean;
  with401k: boolean;
  net: number;
  carryback: number;
}

export interface Tax1256Sheet {
  year: number;
  realized: { accountTag: string; pnl: number }[];
  realizedTotal: number;
  open: { accountTag: string; symbol: string; assetType: string; quantity: number; openPnl: number }[];
  openTotal: number | null;
  net: number;
  lt: number;
  st: number;
  prior: TaxPrior1256[];
  carryback: TaxCarryback;
}

export interface TaxSummary {
  disclaimer: string;
  year: number;
  asOf: string;
  realized: TaxRealizedRow[];
  taxable: { st: number; lt: number; s1256Realized: number; s1256Open: number | null; s1256: number; untaxed: number };
  wash: { totals: TaxWashTotals[]; effect: TaxWashEffect; effectDefinite: TaxWashEffect };
  netCapital: { beforeWash: number; definite: number; likely: number; readings: TaxNetCapitalReading[] };
  sheet1256: Tax1256Sheet;
  compare: TaxMethodCompare[];
  reconcile: {
    brokerWash: {
      accountTag: string; source: 'fills' | 'statement'; broker: number; brokerThrough: string | null;
      desk: number; deskThrough: number; deskDeferred: number; deskSale: number; deskSaleThrough: number;
    }[];
  };
  unmatchedCloses: { accountTag: string; count: number; quantity: number }[];
  notes: string[];
}

export interface TaxWashMatch {
  lossId: string;
  lossAccountTag: string;
  lossSymbol: string;
  lossSide: 'long' | 'short';
  saleDate: string;
  lossPnl: number;
  lossShares: number;
  acqId: string;
  acqAccountTag: string;
  acqAccountClass: string;
  acqSymbol: string;
  acqSide: 'buy' | 'sell';
  acqDate: string;
  shares: number;
  disallowed: number;
  strength: TaxStrength;
  location: TaxWashLocation;
  rule: TaxWashRule;
  basisCarried: number;
  deferred: number;
  replacementHeld: boolean;
  offsetDays: number;
  lossAccountLabel: string;
  acqAccountLabel: string;
  who: string;
}

export interface TaxWashResponse {
  disclaimer: string;
  year: number;
  asOf: string;
  totals: TaxWashTotals[];
  effect: TaxWashEffect;
  count: number;
  matches: TaxWashMatch[];
}

export interface TaxHarvestRow {
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  quantity: number;
  marketValue: number;
  openPnl: number;
  acquired: string | null;
  term: 'ST' | 'LT' | null;
  replacements: { accountTag: string; symbol: string; date: string; shares: number; held: number; strength: 'definite' | 'likely' }[];
  firstCleanSale: string;
  firstCleanSaleHeldOnly: string;
  noRebuyUntil: string;
  permanentRisk: boolean;
}

// ── Bottom Watch (Macro → Crash Risk, under the index; src/bottom-watch/) ──

export type BottomState = 'fired' | 'near' | 'armed' | 'no' | 'na';
export interface BottomStatus { kind: BottomState; date: string | null }
/** NaN medians arrive as null. */
export interface BottomHStats { n: number; median: number | null; up: number | null; dip: number | null }
export interface BottomHorizonRecord { h: number; ep: BottomHStats; base: BottomHStats }
export interface BottomRecord {
  from: string;
  to: string;
  episodes: number;
  pending: number;
  /** Completed episodes whose 20-session windows don't overlap: the verdict's n. Absent from an older backend. */
  independent?: number;
  horizons: BottomHorizonRecord[];
  verdict: 'none' | 'too-few' | 'no-better' | 'better' | 'worse';
  z: number | null;
  text: string;
  recent: { date: string; r: (number | null)[]; dip: number | null }[];
  note: string | null;
}
export interface BottomRow {
  id: string;
  num: string;
  horizon: 'short' | 'long';
  signal: string;
  source: string;
  status: BottomStatus;
  line: string;
  asOf: string | null;
  live: { status: BottomStatus; line: string } | null;
  record: BottomRecord | null;
  note: string | null;
}
export interface BottomWatchData {
  asOf: string | null;
  fxAsOf: string | null;
  /** note: e.g. "official close, settles 4:30; FX settles 5:15" (absent from an older backend). */
  live: { at: string; closed: boolean; provisional: string[]; note?: string } | null;
  /** long.armed counts armed and near rows. */
  header: { short: { fired: number; near: number }; long: { fired: number; armed: number } };
  rows: BottomRow[];
  sources: {
    aaii: { weeks: number; from: string | null; latest: string | null; lastFetch: string | null; error: string | null };
    oas: { from: string | null; latest: string | null; error: string | null };
    breadth: { from: string | null; latest: string | null; building: boolean };
  };
  config: { file: string; problems: string[] };
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}
