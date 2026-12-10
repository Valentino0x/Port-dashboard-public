/**
 * Client for the tweet feed module (src/server/tweet-feed.ts). Plain fetch to
 * the module's own paths (outside /api; the Vite proxy forwards them).
 */

export type TweetKind = 'flow' | 'news' | 'chart' | 'other';
export type HealthStatus = 'green' | 'amber' | 'red' | 'disabled';

export interface SourceHealth {
  id: number;
  handle: string;
  display_name: string | null;
  x_user_id: string | null;
  parser_profile: string;
  enabled: number;
  poll_priority: number;
  created_at: string;
  last_run_at: string | null;
  last_success_at: string | null;
  last_error: string | null;
  last_source: string | null;
  last_new_count: number;
  consecutive_fails: number;
  access: SourceAccess;
  tweets: number;
  flows: number;
  status: HealthStatus;
}

/** How an account is read: the backend's public paths, the desktop X reader, or the X API with your login. */
export type SourceAccess = 'public' | 'browser' | 'xapi';

export interface XStatus {
  configured: boolean;
  connected: boolean;
  user: { id: string; username: string; name: string | null } | null;
  expiresAt: string | null;
  hasRefreshToken: boolean;
  redirectUri: string;
  scopes: string[];
}

export interface ReaderStatus {
  loggedIn: boolean | null;
  lastSeenAt: string | null;
  lastError: string | null;
  machine: string | null;
}

export interface FeedHealth {
  enabled: boolean;
  pollSec: number;
  running: boolean;
  startedAt: string | null;
  lastTickAt: string | null;
  reader: ReaderStatus;
  xapi: XStatus;
  sources: SourceHealth[];
}

export interface FlowRow {
  id: number;
  tweet_id: string;
  source_id: number;
  line_no: number;
  raw_line: string;
  ticker: string;
  qty: number;
  expiry_text: string;
  expiry_date: string | null;
  strike: number;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  price: number;
  premium_usd: number | null;
  note: string | null;
  osi_symbol: string | null;
  posted_at: string;
}

export type Sentiment = 'bullish' | 'bearish' | 'neutral' | 'mixed';

/** A news / chart post about a ticker (Phase 7 extraction). */
export interface NewsHit {
  tweet_id: string;
  created_at: string;
  url: string;
  handle: string;
  sentiment: Sentiment;
  summary: string;
}

export interface Extraction {
  tickers: string[];
  sentiment: Sentiment;
  summary: string;
}

export interface FlowView extends FlowRow {
  handle: string;
  display_name: string | null;
  url: string;
  kind: TweetKind;
  confirmed: boolean;
  on_watchlist: boolean;
  in_position: boolean;
  /** News about the ticker in the two days before the flow (newest first, at most 3). */
  news: NewsHit[];
  /** A round trip in the trade journal is linked to this line. */
  traded: boolean;
}

export interface FlowTradesSummary {
  n: number;
  pnl: number;
  wins: number;
  winRate: number | null;
  avgR: number | null;
  rCount: number;
  avgPnl: number | null;
}

export interface MediaItem {
  type: string;
  url: string;
  thumbnail: string | null;
}

export interface TweetView {
  id: string;
  source_id: number;
  handle: string;
  author: string;
  text: string;
  created_at: string;
  url: string;
  kind: TweetKind;
  media: MediaItem[];
  source: string;
  ingested_at: string;
  flow_count: number;
  extraction: Extraction | null;
}

export interface NewsStatus {
  enabled: boolean;
  reason: string | null;
  model: string;
  ok: number;
  failed: number;
  pending: number;
  lastSweep: { at: string; considered: number; ok: number; failed: number; skipped: number; stopped: string | null; costUsd: number; durationMs: number } | null;
  sweeping: boolean;
}

export interface NewsTicker {
  ticker: string;
  n: number;
  bullish: number;
  bearish: number;
  latest: NewsHit;
}

export interface FeedContext {
  pollSec: number;
  reader: ReaderStatus;
  watchlist: string[];
  positions: string[];
  alertRelay: boolean;
  profiles: string[];
  stream: { clients: number };
  news: NewsStatus;
}

export interface StreamEvent {
  type: 'tweet';
  handle: string;
  tweet: TweetView;
  flows: FlowRow[];
}

export interface FlowFilters {
  /** Handles; empty = every source. */
  sources: string[];
  ticker: string;
  right: '' | 'C' | 'P';
  side: '' | 'buyer' | 'seller';
  /** Dollars as typed/selected; '' = any. */
  minPremium: string;
  /** YYYY-MM-DD or ''. */
  from: string;
  to: string;
}

export const EMPTY_FILTERS: FlowFilters = { sources: [], ticker: '', right: '', side: '', minPremium: '', from: '', to: '' };

export const PREMIUM_CHOICES: { label: string; value: string }[] = [
  { label: 'Any premium', value: '' },
  { label: '≥ $100K', value: '100000' },
  { label: '≥ $250K', value: '250000' },
  { label: '≥ $1M', value: '1000000' },
  { label: '≥ $5M', value: '5000000' },
];

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers ?? {}) },
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error(json?.error ?? json?.detail ?? `HTTP ${res.status}`);
  return json as T;
}

export function flowQuery(f: FlowFilters, limit = 200, offset = 0): string {
  const q = new URLSearchParams();
  if (f.sources.length) q.set('source', f.sources.join(','));
  if (f.ticker.trim()) q.set('ticker', f.ticker.trim());
  if (f.right) q.set('right', f.right);
  if (f.side) q.set('side', f.side);
  if (f.minPremium) q.set('min_premium', f.minPremium);
  if (f.from) q.set('from', f.from);
  if (f.to) q.set('to', f.to);
  q.set('limit', String(limit));
  if (offset) q.set('offset', String(offset));
  return q.toString();
}

export const fetchHealth = () => api<FeedHealth>('/tweet-feed/health');
export const fetchContext = () => api<FeedContext>('/tweet-feed/api/context');
export const fetchFlows = (f: FlowFilters, limit = 200, offset = 0) =>
  api<{ rows: FlowView[]; total: number; limit: number; offset: number }>(`/tweet-feed/api/flows?${flowQuery(f, limit, offset)}`);

export function fetchTweets(sources: string[], kinds: TweetKind[], limit = 100) {
  // The API takes one kind; the feed wants news + chart, so ask per kind and merge.
  return Promise.all(kinds.map((kind) => {
    const q = new URLSearchParams({ kind, limit: String(limit) });
    if (sources.length) q.set('source', sources.join(','));
    return api<{ rows: TweetView[]; total: number }>(`/tweet-feed/api/tweets?${q}`);
  })).then((parts) => {
    const rows = parts.flatMap((p) => p.rows).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    return { rows: rows.slice(0, limit), total: parts.reduce((n, p) => n + p.total, 0) };
  });
}

export interface NewSource {
  handle: string;
  display_name?: string;
  parser_profile?: string;
  poll_priority?: number;
  access?: SourceAccess;
}

export interface SourcePatch {
  display_name?: string | null;
  parser_profile?: string;
  enabled?: boolean;
  poll_priority?: number;
  access?: SourceAccess;
}

export const addSource = (body: NewSource) =>
  api<{ source: SourceHealth; initial: unknown }>('/tweet-feed/api/sources', { method: 'POST', body: JSON.stringify(body) });
export const updateSource = (id: number, patch: SourcePatch) =>
  api<{ source: SourceHealth }>(`/tweet-feed/api/sources/${id}`, { method: 'PUT', body: JSON.stringify(patch) });
export const deleteSource = (id: number, purge: boolean) =>
  api<{ handle: string; purged: boolean; tweets?: number; flows?: number }>(`/tweet-feed/api/sources/${id}${purge ? '?purge=1' : ''}`, { method: 'DELETE' });
export const pollNow = (handle?: string) =>
  api<unknown>(handle ? `/tweet-feed/poll/${encodeURIComponent(handle)}` : '/tweet-feed/poll', { method: 'POST' });
export const reparse = (handle?: string) =>
  api<{ tweets: number; flows: number }>(`/tweet-feed/reparse${handle ? `?handle=${encodeURIComponent(handle)}` : ''}`, { method: 'POST' });
export const requestXLogin = () => api<unknown>('/tweet-feed/api/reader/login', { method: 'POST' });
export const fetchXStatus = () => api<XStatus>('/tweet-feed/api/x/status');
export const disconnectXApi = () => api<{ disconnected: boolean; status: XStatus }>('/tweet-feed/api/x/disconnect', { method: 'POST' });
export const fetchTraded = () => api<{ trades: import('../../types').RoundTrip[]; summary: FlowTradesSummary }>('/tweet-feed/api/traded');
export const fetchNewsTickers = (hours = 24) => api<{ hours: number; tickers: NewsTicker[] }>(`/tweet-feed/api/news-tickers?hours=${hours}`);
export const extractNow = (limit?: number) => api<NewsStatus['lastSweep']>(`/tweet-feed/extract${limit ? `?limit=${limit}` : ''}`, { method: 'POST' });

// ── Alerts (Phase 5) ───────────────────────────────────────────────────────

export type RuleKind = 'watchlist' | 'positions' | 'min_premium' | 'ticker' | 'keyword' | 'source_all' | 'confirmed';

export interface RuleRow {
  id: number;
  name: string;
  enabled: number;
  kind: RuleKind;
  value: string | null;
  source_id: number | null;
  push: number;
  created_at: string;
}

export interface RulesResponse {
  rules: RuleRow[];
  kinds: RuleKind[];
  help: Record<RuleKind, string>;
  /** The module's alert kind passes ALERT_WEBHOOK_KINDS. */
  relayed: boolean;
  relayConfigured: boolean;
}

export interface RuleInput {
  name?: string;
  kind?: RuleKind;
  value?: string | null;
  source_id?: number | null;
  push?: boolean;
  enabled?: boolean;
}

export interface AlertLogView {
  id: number;
  tweet_id: string;
  rule_id: number | null;
  rule_name: string | null;
  channel: 'toast' | 'ntfy';
  title: string | null;
  body: string | null;
  severity: string | null;
  sent_at: string;
  error: string | null;
  handle: string | null;
  url: string | null;
}

export const fetchRules = () => api<RulesResponse>('/tweet-feed/api/rules');
export const createRule = (input: RuleInput) => api<{ rule: RuleRow }>('/tweet-feed/api/rules', { method: 'POST', body: JSON.stringify(input) });
export const updateRule = (id: number, input: RuleInput) => api<{ rule: RuleRow }>(`/tweet-feed/api/rules/${id}`, { method: 'PUT', body: JSON.stringify(input) });
export const deleteRule = (id: number) => api<{ deleted: number }>(`/tweet-feed/api/rules/${id}`, { method: 'DELETE' });
export const fetchAlertLog = (limit = 100) => api<{ alerts: AlertLogView[] }>(`/tweet-feed/api/alerts?limit=${limit}`);

// ── Performance (Phase 6) ──────────────────────────────────────────────────

export type HorizonKey = '1d' | '5d' | '20d' | 'expiry';
export const HORIZON_KEYS: HorizonKey[] = ['1d', '5d', '20d', 'expiry'];
export type Basis = 'at_post' | 'next_open';
export type ReturnKind = 'underlying' | 'option';

export interface PerfFilters {
  sources: string[];
  basis: Basis;
  excludeHedge: boolean;
  returns: ReturnKind;
  from: string;
  to: string;
  rank: HorizonKey;
}

export const DEFAULT_PERF_FILTERS: PerfFilters = { sources: [], basis: 'at_post', excludeHedge: false, returns: 'underlying', from: '', to: '', rank: '20d' };

export interface Stat {
  n: number;
  mean: number | null;
  median: number | null;
}

export interface Cell {
  key: string;
  label: string;
  n: number;
  hit: { n: number; rate: number | null };
  h: Record<HorizonKey, Stat>;
}

export interface PerfRow {
  id: number;
  tweet_id: string;
  handle: string;
  url: string;
  ticker: string;
  right: 'C' | 'P';
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  strike: number;
  expiry_date: string | null;
  premium_usd: number | null;
  price: number;
  posted_at: string;
  entry_session: string;
  hedge_flag: number;
  confirmed: boolean;
  dte: number | null;
  entry: number | null;
  r: Record<HorizonKey, number | null>;
  raw: Record<HorizonKey, number | null>;
}

export interface RunSummary {
  at: string;
  trigger: string;
  lastSession: string;
  considered: number;
  updated: number;
  complete: number;
  pending: number;
  errored: number;
  optionContractsFetched: number;
  optionContractsQuoted: number;
  failures: { symbol: string; error: string }[];
  durationMs: number;
}

export interface OutcomesStatus {
  running: boolean;
  lastRun: RunSummary | null;
  lastSession: string | null;
  nextRunAt: string | null;
  flows: number;
  rows: number;
  complete: number;
  pending: number;
  errored: number;
  optionMarked: number;
  withEntry: number;
  hedge: { indexTickers: string[]; premiumUsd: number; file: string };
}

export interface Performance {
  summary: Cell;
  slices: Record<'source' | 'side' | 'right' | 'direction' | 'premium' | 'dte' | 'ticker' | 'confirmed', Cell[]>;
  best: PerfRow[];
  worst: PerfRow[];
  coverage: {
    flows: number;
    withOutcome: number;
    tracked: number;
    horizons: Record<HorizonKey, number>;
    pending: number;
    errored: number;
    optionTracked: number;
    hedgeFlagged: number;
  };
  job: OutcomesStatus;
}

export function perfQuery(f: PerfFilters, top = 10): string {
  const q = new URLSearchParams({ basis: f.basis, returns: f.returns, rank: f.rank, top: String(top) });
  if (f.sources.length) q.set('source', f.sources.join(','));
  if (f.excludeHedge) q.set('exclude_hedge', '1');
  if (f.from) q.set('from', f.from);
  if (f.to) q.set('to', f.to);
  return q.toString();
}

export const fetchPerformance = (f: PerfFilters, top = 10) => api<Performance>(`/tweet-feed/api/performance?${perfQuery(f, top)}`);
export const fetchOutcomesStatus = () => api<OutcomesStatus>('/tweet-feed/api/outcomes/status');
export const runOutcomes = (force = false) => api<RunSummary>(`/tweet-feed/outcomes/run${force ? '?force=1' : ''}`, { method: 'POST' });
