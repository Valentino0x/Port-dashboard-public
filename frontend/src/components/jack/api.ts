/**
 * JACK API client + types (mirror src/jack/types.ts and src/server/jack.ts).
 */

export interface ScreenerRow {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  kind: 'stock' | 'etf';
  mcap: number | null;
  barDate: string | null;
  live: boolean;
  bars: number;
  last: number | null;
  chg1d: number | null;
  chg1w: number | null;
  chg1m: number | null;
  chg3m: number | null;
  chg6m: number | null;
  ytd: number | null;
  rsi14: number | null;
  atrPct: number | null;
  adrPct: number | null;
  rvol: number | null;
  avgVol: number | null;
  dollarVol: number | null;
  distSma20: number | null;
  distSma50: number | null;
  distSma200: number | null;
  distHigh52: number | null;
  distLow52: number | null;
  rs1m: number | null;
  rs3m: number | null;
  rs6m: number | null;
  rsRank: number | null;
  rsRank1m: number | null;
  rsRank3m: number | null;
  atRegime: number | null;
  atLine: number | null;
  heat: number;
  ai: number | null;
  screens: string[];
  lists: string[];
  /** Idea Engine setup keys, doji:/coil: states, shadow:open|armed. */
  setups: string[];
  /** Next earnings report: date, bmo / amc / null (not supplied), calendar days away. */
  erDate: string | null;
  erTime: ReportTime;
  daysToEr: number | null;
  /** Options flow posted in the last 48h / 7 days (hedges excluded): lines and net premium (bullish − bearish, $). */
  flow2d: number;
  flowNet2d: number;
  flow7d: number;
  flowNet7d: number;
}

export type ReportTime = 'bmo' | 'amc' | null;

export interface NextEarnings {
  date: string;
  time: ReportTime;
  days: number;
  /** The last session a position can be changed before the report. */
  lastSession: string;
  fiscalQuarter: string | null;
  epsForecast: number | null;
  source: 'nasdaq' | 'manual';
}

export interface EarningsReaction {
  date: string;
  time: ReportTime;
  session: string;
  inferred: boolean;
  gapPct: number;
  movePct: number;
  fiscalQuarter: string | null;
  epsActual: number | null;
  epsForecast: number | null;
  surprisePct: number | null;
}

export interface EarningsView {
  symbol: string;
  next: NextEarnings | null;
  reactions: EarningsReaction[];
  avgMove: { mean: number | null; n: number };
  unmatched: number;
  coverage: { from: string | null; days: number };
}

type FlowHorizons = { '1d': number | null; '5d': number | null; '20d': number | null };

export interface FlowLine {
  id: number;
  tweetId: string;
  url: string;
  handle: string;
  ticker: string;
  postedAt: string;
  qty: number;
  strike: number;
  right: 'C' | 'P';
  expiry: string | null;
  expiryText: string;
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  price: number;
  premium: number | null;
  note: string | null;
  hedge: boolean;
  entryPx: number | null;
  /** Direction-adjusted underlying return after the post, %. */
  ret: FlowHorizons;
  /** ret minus SPY's same-direction move, %. */
  excess: FlowHorizons;
  /** The contract's own return (buyer's view, flipped for sellers), %. */
  opt: FlowHorizons;
}

export interface FlowWindow { n: number; bullish: number; bearish: number; net: number }

export interface FlowSummary {
  ticker: string;
  total: number;
  hedges: number;
  first: string | null;
  last: string | null;
  d2: FlowWindow;
  d7: FlowWindow;
  record: { n: number; beatRate: number | null; meanExcess5d: number | null; nOpt: number; meanOpt5d: number | null };
}

export interface ListInfo {
  id: string;
  label: string;
  count: number;
  description?: string;
  kind: 'universe' | 'screen' | 'setup' | 'factor' | 'theme';
  /** Screens: the formula, and the field members are ranked by. */
  formula?: string;
  rankBy?: string | null;
  rankDesc?: boolean;
}

export type FactorWindow = 'd1' | 'w1' | 'm1' | 'm3' | 'y1';
export type FactorReturns = Record<FactorWindow, number | null>;

export interface BasketMember { symbol: string; today: number | null; m1: number | null }

export interface BasketLeg {
  label: string;
  count: number;
  /** Screener list id for this leg, e.g. factor:momentum:long / theme:3. */
  listId: string | null;
  /** Fractions (0.012 = +1.2%). */
  returns: FactorReturns;
  today: number | null;
  members: BasketMember[];
}

export interface Basket {
  key: string;
  kind: 'factor' | 'theme';
  themeId: number | null;
  label: string;
  description: string;
  rebalance: string;
  formedOn: string | null;
  long: BasketLeg;
  /** The short leg (factors) or SPY (themes). */
  short: BasketLeg;
  /** Long minus short: the gap between the two baskets' returns. */
  spread: { returns: FactorReturns; today: number | null };
  /** Cumulative % from the start of the window; spread = long − short in points. */
  series: { dates: string[]; long: number[]; short: number[]; spread: number[] };
}

/** A benchmark (QQQ, SMH) over the same sessions as every basket's series. */
export interface Reference { symbol: string; returns: FactorReturns; today: number | null; series: number[] }

export interface FactorsData { asOf: string | null; computeMs: number; baskets: Basket[]; references: Reference[] }

export interface Theme { id: number; name: string; symbols: string[] }

export interface JackEvent {
  id: number;
  symbol: string;
  date: string;
  type: string;
  severity: number;
  title: string;
  data: { dir?: number; screen?: string } & Record<string, unknown> | null;
}

export interface MonitorQuote {
  symbol: string;
  label: string;
  kind: 'equity' | 'future' | 'index' | 'yield';
  /** Yields are in percent; everything else is a price. */
  last: number | null;
  prevClose: number | null;
  change: number | null;
  changePct: number | null;
  changeBp: number | null;
}

export interface Breadth {
  names: number;
  advancers: number;
  decliners: number;
  above20: number | null;
  above50: number | null;
  above200: number | null;
  atUp: number | null;
  nearHighs: number;
  nearLows: number;
  medianChg: number | null;
}

export interface BreadthPoint { date: string; above50: number | null; above200: number | null; up: number | null }

export interface EtfHoldingRow {
  symbol: string;
  name: string;
  /** Percent of the fund. */
  weight: number;
  last: number | null;
  changePct: number | null;
  /** Percentage points of the fund's move from this name: weight × change. */
  contrib: number | null;
}

export interface EtfHoldings {
  etf: string;
  available: boolean;
  source: string | null;
  asOf: string | null;
  fetchedAt: string | null;
  count: number;
  shownWeight: number;
  holdings: EtfHoldingRow[];
  error: string | null;
}

export interface MarketData {
  phase: 'pre' | 'rth' | 'post' | 'closed';
  quotesAt: string | null;
  groups: { id: string; label: string; quotes: MonitorQuote[] }[];
  breadth: Breadth;
  history: BreadthPoint[];
  errors: string[];
  error: string | null;
}

export interface DigestItem {
  type: string;
  /** Screen name for screen events, '' otherwise. */
  key: string;
  title: string;
  severity: number;
  dir: number;
  weight: number;
  chop: boolean;
}

export interface DigestRow {
  symbol: string;
  score: number;
  dir: number;
  held: boolean;
  news24h: number;
  items: DigestItem[];
}

export interface Digest {
  date: string | null;
  positions: DigestRow[];
  top: DigestRow[];
  /** Held, not yet tracked — the backend adds these automatically within ~10 min. */
  untrackedHeld: string[];
  /** Held but paused in the Idea Engine universe — deliberately left out. */
  pausedHeld: string[];
  totalEvents: number;
  totalSymbols: number;
}

export interface SymbolHeader {
  symbol: string;
  name: string | null;
  sector: string | null;
  industry: string | null;
  kind: string | null;
  mcap: number | null;
  tracked: boolean;
  last: number | null;
  change: number | null;
  changePct: number | null;
  quoteTime: string | null;
  screens: string[];
  lists: string[];
  setups: SetupTag[];
  row: ScreenerRow | null;
}

export interface SetupTag { tag: string; source: 'idea' | 'doji' | 'shadow'; detail: string }

export interface ChartPayload {
  symbol: string;
  tf: '1' | '5' | '15' | '60' | '240' | 'D' | 'W' | 'M';
  live: boolean;
  time: string[];
  open: (number | null)[];
  high: (number | null)[];
  low: (number | null)[];
  close: (number | null)[];
  volume: number[];
  studies: Record<string, (number | null)[]>;
  atRegime: number[];
  events: { time: string; date: string; type: string; severity: number; title: string; dir: number }[];
  /** Intraday only: prior day, premarket (1m/5m), opening range. */
  levels: IntradayLevels | null;
  /** Your equity fills in this symbol, on the bar they happened in. */
  fills: { time: string; price: number; action: 'buy' | 'sell'; quantity: number; kind: 'open' | 'close' }[];
  /** Earnings reports in range, on the bar the market reacted in. */
  earnings: { time: string; date: string; label: string; gapPct: number; movePct: number; surprisePct: number | null; inferred: boolean }[];
  nextEarnings: { date: string; time: ReportTime; days: number; label: string } | null;
  /** Options flow lines (Tweet feed), on the bar they were posted in. */
  flows: { time: string; postedAt: string; direction: 'bullish' | 'bearish'; side: 'buyer' | 'seller'; premium: number | null; text: string; hedge: boolean; handle: string }[];
}

export interface IntradayLevels {
  session: string;
  prevHigh: number | null;
  prevLow: number | null;
  prevClose: number | null;
  pmHigh: number | null;
  pmLow: number | null;
  orHigh: number | null;
  orLow: number | null;
  orMinutes: number;
}

export interface PipelineProgress {
  running: boolean;
  phase: string;
  done: number;
  total: number;
  detail: string;
  startedAt: string | null;
}

export interface JackStatus {
  tracked: number;
  withBars: number;
  barLatest: string | null;
  events: number;
  lastRun: {
    id: number; trigger: string; startedAt: string; finishedAt: string | null; status: string;
    barDate: string | null; barsUpdated: number; eventsAdded: number; detail: string | null;
  } | null;
  lastDetect: string | null;
  lastDetectAt: string | null;
  pipeline: PipelineProgress;
  quotes: { count: number; lastPollAt: string | null; polling: boolean; phase: string; error: string | null };
  tsAuthed: boolean;
  serverStartedAt: string;
  spend: SpendSummary;
  secDocuments: boolean;
  newsEnabled: boolean;
  earnings?: { running: boolean; lastRunAt: string | null; lastDoneAt: string | null; fetchedThisRun: number; pending: number; daysStored: number; lastError: string | null };
}

export type FilterResult =
  | { ok: true; symbols: string[]; count: number; evaluated: number; errors: number; ms: number }
  | { ok: false; error: string; pos: number };

export interface FormulaHelp {
  series: string[];
  fields: string[];
  text: string[];
  functions: string[];
}

export interface StudyRegime { n: number; beatPct: number; z: number | null }

export interface StudyStat {
  n: number;
  sessions: number;
  months: number;
  meanExcess: number;
  tMean: number | null;
  beatPct: number;
  zBeat: number | null;
  top10: number;
  bot10: number;
  byYear: { year: string; beatPct: number; n: number }[];
  spyUp: StudyRegime | null;
  spyDown: StudyRegime | null;
  signal: -1 | 0 | 1;
}

export interface StudyRow {
  key: string;
  type: string;
  screen: string | null;
  dir: number;
  first: string;
  last: string;
  byHorizon: Record<string, StudyStat | null>;
}

export interface EventStudy {
  version: number;
  asOf: string;
  computedAt: string;
  from: string;
  symbols: number;
  events: number;
  horizons: number[];
  control: Record<string, StudyStat | null>;
  rows: StudyRow[];
}

export interface EventStudyResponse { study: EventStudy | null; running: boolean }

export interface SavedLayout { name: string; layout: unknown; updatedAt: string }

export interface MacroStrip {
  regime: {
    name: string;
    tagline: string;
    probability: number;
    quality: 'High' | 'Med' | 'Low' | null;
    confirming: number;
    available: number;
    asOf: string | null;
    next: { name: string; probability: number } | null;
  } | null;
  vol: {
    live: boolean;
    vix: number | null;
    vixChangePct: number | null;
    vixPct1y: number | null;
    vixVix3m: number | null;
    vvix: number | null;
    rr25: number | null;
  } | null;
  problems: string[];
}

export interface OptionExpiry {
  expiry: string;
  days: number;
  forward: number;
  atmIv: number | null;
  put25Iv: number | null;
  call25Iv: number | null;
  rr25: number | null;
  straddle: { strike: number; price: number; pct: number } | null;
  callVolume: number;
  putVolume: number;
  callOi: number;
  putOi: number;
  monthly: boolean;
  holdsEarnings: boolean;
}

export interface OptionSide {
  occ: string;
  bid: number;
  ask: number;
  last: number | null;
  volume: number;
  oi: number;
  iv: number | null;
  delta: number | null;
}

export interface OptionChainRow { strike: number; call: OptionSide | null; put: OptionSide | null }

export interface OptionsEarnings {
  date: string;
  time: 'bmo' | 'amc' | null;
  days: number;
  before: string | null;
  after: string | null;
  impliedMove: number | null;
  straddleMove: number | null;
  pastMove: number | null;
  pastN: number;
  ratio: number | null;
}

export interface OptionsView {
  symbol: string;
  spot: number | null;
  delayed: boolean;
  computedAt: string;
  iv30: { spot: number | null; atmIv: number | null; put25Iv: number | null; call25Iv: number | null; rr25: number | null };
  hv20: number | null;
  rank: { n: number; from: string | null; rank: number | null; percentile: number | null; low: number | null; high: number | null };
  earnings: OptionsEarnings | null;
  term: OptionExpiry[];
  expiry: string | null;
  chain: OptionChainRow[];
}

export async function jackApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api/jack${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok && !(body && typeof body === 'object' && 'ok' in body)) {
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  return body;
}

export function jackPost<T>(path: string, body: unknown): Promise<T> {
  return jackApi<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export interface NewsItem {
  id: string;
  publishedAt: string;
  publisher: string | null;
  title: string;
  url: string | null;
  description: string | null;
  tickers: string[];
  insights: { ticker: string; sentiment: string; sentiment_reasoning?: string }[];
}

export interface NewsResponse {
  items: NewsItem[];
  error: string | null;
  available: boolean;
}

export interface Filing {
  accession: string;
  form: string;
  filingDate: string;
  reportDate: string | null;
  acceptedAt: string | null;
  items: string | null;
  primaryDocument: string;
  description: string | null;
  size: number | null;
}

export interface FilingsResponse {
  symbol: string;
  cik: number | null;
  name: string | null;
  filings: Filing[];
  documentsEnabled: boolean;
}

export interface FilingDoc {
  seq: string;
  description: string;
  document: string;
  type: string;
  size: string;
}

export interface Brief {
  verdict: 'bullish' | 'mixed' | 'bearish';
  score: number;
  headline: string;
  cause: string;
  narrative: string;
  risks: string[];
  catalysts: string[];
  peers: string;
  next_check: string;
  dilution_risk: 'low' | 'medium' | 'high' | 'unknown';
}

export interface BriefRecord {
  id: number;
  symbol: string;
  createdAt: string;
  model: string;
  verdict: string | null;
  score: number | null;
  brief: Brief | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number;
  trigger: string;
  mdPath: string | null;
}

export interface SpendSummary {
  todayUsd: number;
  monthUsd: number;
  callsToday: number;
  dailyCap: number | null;
  monthlyCap: number | null;
  apiKey: boolean;
}

export interface BriefState {
  symbol: string;
  latest: BriefRecord | null;
  history: { id: number; createdAt: string; verdict: string | null; score: number | null; costUsd: number; model: string }[];
  skip: { wouldSkip: boolean; reason: string; lastBriefAt: string | null };
  note: { note: string; updatedAt: string } | null;
  spend: SpendSummary;
}

export interface DryRun {
  symbol: string;
  model: string;
  system: string;
  prompt: string;
  promptChars: number;
  estInputTokens: number;
  estCostUsd: number;
  skip: { wouldSkip: boolean; reason: string; lastBriefAt: string | null };
  capBlock: string | null;
}

export interface ConsoleResult {
  lines: string[];
  publish?: string;
  refresh?: boolean;
}

export interface PositionHeat {
  id: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: 'equity' | 'option' | 'future' | 'crypto';
  side: 'long' | 'short';
  quantity: number;
  currentPrice: number;
  averageCost: number;
  exposure: number;
  exposurePct: number;
  stop: number | null;
  stopSource: string | null;
  target: number | null;
  riskIfStopped: number | null;
  riskPct: number | null;
  initialRisk: number | null;
  rNow: number | null;
  rToTarget: number | null;
  daysHeld: number | null;
  daysHeldApprox: boolean;
  openPnL: number;
  dayPnL: number;
  breaches: string[];
}

export interface TradeStats {
  trips: number;
  wins: number;
  losses: number;
  winRate: number | null;
  totalPnl: number;
  avgPnl: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  avgR: number | null;
  rTrips: number;
  avgDaysHeld: number | null;
  streak: number;
  best: number | null;
  worst: number | null;
}

export interface RecentTrip {
  closeDate: string;
  openDate: string;
  accountTag: string;
  assetType: string;
  symbol: string;
  quantity: number;
  pnl: number;
  pnlPct: number;
  rMultiple: number | null;
  daysHeld: number;
  setup: string | null;
  grade: string | null;
  note: string | null;
}

export interface PositionView {
  symbol: string;
  asOf: string;
  positions: PositionHeat[];
  nav: number | null;
  history: TradeStats;
  recent: RecentTrip[];
  note: { note: string; updatedAt: string } | null;
}

// ── Phase 3: movers, alert rules, review ────────────────────────────────────

export interface Mover {
  symbol: string;
  name: string | null;
  last: number;
  chgPct: number;
  gapPct: number | null;
  fromOpenPct: number | null;
  rvol: number | null;
  rangePos: number | null;
  atHigh: boolean;
  atLow: boolean;
  volume: number;
  dollarVol: number | null;
  held: boolean;
  setups: string[];
}

export interface Movers {
  phase: 'pre' | 'rth' | 'post' | 'closed';
  asOf: string;
  universe: number;
  priced: number;
  gainers: Mover[];
  losers: Mover[];
  gaps: Mover[];
  rvol: Mover[];
  highs: Mover[];
  lows: Mover[];
}

export interface AlertRule {
  id: number;
  name: string;
  formula: string;
  list: string;
  severity: 'info' | 'warn' | 'critical';
  enabled: boolean;
  fireCount: number;
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
  status: { at: string; matches: number; error: string | null; armed: boolean } | null;
}

export interface PriceAlert {
  id: number;
  symbol: string;
  price: number;
  /** Fires when price trades up to (above) or down to (below) the level. */
  direction: 'above' | 'below';
  status: 'active' | 'triggered';
  createdPrice: number;
  createdAt: string;
  triggeredAt: string | null;
  triggerPrice: number | null;
  last: number | null;
}

export interface DashboardAlert {
  id: number;
  kind: string;
  severity: 'info' | 'warn' | 'critical';
  title: string;
  body: string | null;
  created_at: string;
  acknowledged_at: string | null;
}

export interface ReviewFill {
  openTime: string | null;
  closeTime: string | null;
  side: 'long' | 'short' | null;
  quantity: number;
  entry: number | null;
  exit: number | null;
  pnl: number;
}

export interface ReviewTrip {
  key: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  openDate: string;
  closeDate: string;
  daysHeld: number;
  quantity: number;
  pnl: number;
  pnlPct: number;
  rMultiple: number | null;
  side: 'long' | 'short' | 'mixed' | null;
  entryTime: string | null;
  exitTime: string | null;
  journal: { setup: string | null; grade: string | null; note: string | null; riskUsd: number | null } | null;
  suggestedSetup: string | null;
  /** Phase 4 (A1, src/db/round-trips.ts RoundTrip): the Playbook review's setup and grade across this trip's Playbook trades. Absent from a pre-Phase 4 backend. */
  playbookSetup?: string | null;
  playbookGrade?: 'A' | 'B' | 'C' | null;
  playbookMixed?: boolean;
  /** The Playbook trades whose lots sit in this trip, earliest opened first. */
  playbookKeys?: string[];
  fills: ReviewFill[];
  daytrade: boolean;
}

export interface DayReview {
  date: string | null;
  trips: ReviewTrip[];
  summary: {
    trips: number;
    net: number;
    wins: number;
    losses: number;
    winRate: number | null;
    grossWin: number;
    grossLoss: number;
    largestWin: number | null;
    largestLoss: number | null;
    daytrades: { count: number; net: number };
    swings: { count: number; net: number };
    untagged: number;
  } | null;
}

// ── Pre-trade check, held winners, futures (src/jack/precheck.ts, winners.ts, futures.ts) ──

export type CheckStatus = 'ok' | 'info' | 'warn' | 'breach';
export type CheckKind = 'stock' | 'option' | 'future';

export interface CheckLine { id: string; label: string; status: CheckStatus; detail: string }

export interface PreTradeCheck {
  asOf: string;
  symbol: string;
  kind: CheckKind;
  side: 'buy' | 'short';
  price: number | null;
  priceSource: 'quote' | 'close' | null;
  quantity: number | null;
  dollars: number | null;
  pointValue: number | null;
  nav: number | null;
  verdict: CheckStatus;
  counts: Record<CheckStatus, number>;
  lines: CheckLine[];
  held: { side: 'long' | 'short'; exposure: number; openPnl: number; accounts: string[] } | null;
  problems: string[];
}

export type WinnerStatus = 'top-decile' | 'ahead' | 'behind' | 'new' | 'unranked' | 'no-data';

export interface WinnerRow {
  underlying: string;
  kind: 'stock' | 'option' | 'future' | 'mixed';
  bias: 'bullish' | 'bearish';
  accounts: string[];
  legs: string[];
  entryDate: string | null;
  entryApprox: boolean;
  sessionsHeld: number | null;
  startDate: string | null;
  startClose: number | null;
  endDate: string | null;
  last: number | null;
  move: number | null;
  peers: { n: number; median: number | null; pctile: number | null; decile: number | null };
  excess: number | null;
  status: WinnerStatus;
  openPnl: number;
  exposure: number;
  exposurePct: number;
  rNow: number | null;
  adds: { pyramids: number; averagingDown: number };
}

export interface WinnersView { asOf: string; nav: number; rows: WinnerRow[]; universe: number }

export interface FutureRow {
  symbol: string;
  name: string;
  group: 'Index' | 'Metals' | 'Rates' | 'Grains' | 'FX';
  contract: string | null;
  last: number | null;
  chgPct: number | null;
  chg1w: number | null;
  chg1m: number | null;
  atr: number | null;
  atrPct: number | null;
  atrDollars: number | null;
  pointValue: number;
  notional: number | null;
  contractsPerNw: number | null;
  trend: 'up' | 'down' | 'mixed' | null;
  distHigh52: number | null;
  commodity: boolean;
  held: { contracts: number; notional: number; nwMultiple: number | null; openPnl: number; accounts: string[]; legs: string[] } | null;
  barDate: string | null;
  error: string | null;
}

export interface FuturesView {
  asOf: string;
  open: boolean;
  session: string | null;
  nav: number | null;
  rows: FutureRow[];
  commodities: { notional: number; pct: number | null; limit: number | null };
  notEntitled: string[];
}
