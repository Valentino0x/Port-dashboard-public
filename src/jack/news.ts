/**
 * Headlines from Massive's reference-news endpoint (the Polygon news feed:
 * Benzinga, Zacks, Motley Fool, GlobeNewswire, … with per-ticker sentiment).
 * Articles are cached in jack_news so a panel re-render or a second window
 * never re-hits the API; each symbol (and the market-wide feed) is refetched
 * at most every few minutes. A failed fetch serves what's cached.
 */
import axios, { AxiosError } from 'axios';
import { getDb } from '../db/schema';
import { sessionPhase } from './quotes';

const BASE = () => (process.env.MASSIVE_BASE_URL || 'https://api.massive.com').replace(/\/+$/, '');
const SYMBOL_TTL_MS = 10 * 60_000;
const MARKET_TTL_MS = 5 * 60_000;
/** After a 429, every caller serves cache for this long. */
const RATE_LIMIT_BACKOFF_MS = 2 * 60_000;
const lastFetch = new Map<string, number>();
const inflight = new Map<string, Promise<void>>();
let lastError: string | null = null;
/** When the last request of any kind went out — the prefetcher spaces itself off it. */
let lastRequestAt = 0;
let backoffUntil = 0;

export interface NewsInsight { ticker: string; sentiment: string; sentiment_reasoning?: string }

export interface NewsItem {
  id: string;
  publishedAt: string;
  publisher: string | null;
  title: string;
  url: string | null;
  description: string | null;
  tickers: string[];
  insights: NewsInsight[];
}

interface MassiveArticle {
  id: string;
  publisher?: { name?: string };
  title: string;
  published_utc: string;
  article_url?: string;
  tickers?: string[];
  description?: string;
  insights?: NewsInsight[];
}

export function newsAvailable(): boolean {
  return !!process.env.MASSIVE_API_KEY;
}

function store(articles: MassiveArticle[]): void {
  const db = getDb();
  const now = new Date().toISOString();
  const up = db.prepare(`
    INSERT INTO jack_news (id, published_at, publisher, title, url, description, insights_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET insights_json = excluded.insights_json, fetched_at = excluded.fetched_at
  `);
  const tag = db.prepare('INSERT OR IGNORE INTO jack_news_tickers (news_id, symbol) VALUES (?, ?)');
  db.transaction(() => {
    for (const a of articles) {
      if (!a.id || !a.title || !a.published_utc) continue;
      up.run(a.id, a.published_utc, a.publisher?.name ?? null, a.title, a.article_url ?? null, a.description ?? null,
        a.insights?.length ? JSON.stringify(a.insights) : null, now);
      for (const t of a.tickers ?? []) tag.run(a.id, t.toUpperCase());
    }
  })();
}

function isFresh(key: string): boolean {
  const ttl = key === '*' ? MARKET_TTL_MS : SYMBOL_TTL_MS;
  return Date.now() - (lastFetch.get(key) ?? 0) < ttl;
}

async function fetchFeed(symbol: string | null): Promise<void> {
  const key = symbol ?? '*';
  if (isFresh(key) || Date.now() < backoffUntil) return;
  const running = inflight.get(key);
  if (running) return running;
  const p = (async () => {
    lastRequestAt = Date.now();
    try {
      const res = await axios.get<{ results?: MassiveArticle[] }>(`${BASE()}/v2/reference/news`, {
        params: { ...(symbol ? { ticker: symbol } : {}), limit: symbol ? 50 : 100, order: 'desc', sort: 'published_utc', apiKey: process.env.MASSIVE_API_KEY },
        timeout: 15_000,
      });
      store(res.data.results ?? []);
      lastFetch.set(key, Date.now());
      lastError = null;
    } catch (e) {
      const status = (e as AxiosError).response?.status;
      lastError = status ? `news HTTP ${status}` : `news: ${(e as Error).message}`;
      // A rate limit is account-wide: back everyone off, not just this key.
      if (status === 429) backoffUntil = Date.now() + RATE_LIMIT_BACKOFF_MS;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}

interface NewsRow {
  id: string;
  published_at: string;
  publisher: string | null;
  title: string;
  url: string | null;
  description: string | null;
  insights_json: string | null;
  tickers: string | null;
}

/** Newest headlines for `symbol` (or the whole market when null). */
export async function newsFor(symbol: string | null, limit = 60): Promise<{ items: NewsItem[]; error: string | null; available: boolean }> {
  if (!newsAvailable()) return { items: [], error: 'MASSIVE_API_KEY is not set', available: false };
  // Futures ('/NQ') have no ticker news; don't spend a rate-limited request finding that out.
  if (symbol?.startsWith('/')) return { items: [], error: null, available: true };
  await fetchFeed(symbol);
  const rows = getDb().prepare(`
    SELECT n.id, n.published_at, n.publisher, n.title, n.url, n.description, n.insights_json,
           (SELECT GROUP_CONCAT(symbol) FROM jack_news_tickers t2 WHERE t2.news_id = n.id) AS tickers
    FROM jack_news n
    ${symbol ? 'JOIN jack_news_tickers t ON t.news_id = n.id AND t.symbol = @symbol' : ''}
    ORDER BY n.published_at DESC
    LIMIT @limit
  `).all({ symbol, limit: Math.min(Math.max(limit, 1), 300) }) as NewsRow[];
  return {
    available: true,
    error: lastError,
    items: rows.map((r) => ({
      id: r.id,
      publishedAt: r.published_at,
      publisher: r.publisher,
      title: r.title,
      url: r.url,
      description: r.description,
      tickers: r.tickers ? r.tickers.split(',') : [],
      insights: r.insights_json ? (JSON.parse(r.insights_json) as NewsInsight[]) : [],
    })),
  };
}

/** Headlines for a symbol since a time — the AI brief's news context. */
export function cachedNewsSince(symbol: string, sinceIso: string, limit = 15): NewsItem[] {
  const rows = getDb().prepare(`
    SELECT n.id, n.published_at, n.publisher, n.title, n.url, n.description, n.insights_json, NULL AS tickers
    FROM jack_news n JOIN jack_news_tickers t ON t.news_id = n.id AND t.symbol = ?
    WHERE n.published_at >= ? ORDER BY n.published_at DESC LIMIT ?
  `).all(symbol, sinceIso, limit) as NewsRow[];
  return rows.map((r) => ({
    id: r.id, publishedAt: r.published_at, publisher: r.publisher, title: r.title, url: r.url,
    description: r.description, tickers: [], insights: r.insights_json ? (JSON.parse(r.insights_json) as NewsInsight[]) : [],
  }));
}

// ── Background prefetch ──────────────────────────────────────────────────────
//
// Headlines used to be fetched only when a panel asked, so the cache held
// whatever happened to have been looked at (50 articles after weeks of use).
// The prefetcher keeps the market feed and the names that matter — held
// positions and the session digest's top movers — warm, so news is already
// there when a panel opens and the digest can count headlines per name.
//
// The Massive plan's rate limit isn't known here, so it is paced for the
// free tier: one request per PREFETCH_GAP_MS at most, measured from the last
// request of ANY kind so it yields to someone clicking around, and a 429
// pauses it with everyone else.

const PREFETCH_GAP_MS = 12_000;
/** Between passes: market hours (pre through post) vs overnight and weekends. */
const ACTIVE_INTERVAL_MS = 5 * 60_000;
const IDLE_INTERVAL_MS = 30 * 60_000;

let prefetchTimer: NodeJS.Timeout | null = null;
let prefetchSymbols: () => Promise<string[]> = async () => [];
const prefetchStats = { lastPassAt: null as string | null, symbols: 0, requests: 0, running: false };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One pass over the market feed and every wanted symbol that's gone stale. */
async function prefetchPass(): Promise<void> {
  if (!newsAvailable() || prefetchStats.running) return;
  prefetchStats.running = true;
  try {
    let symbols: string[] = [];
    try { symbols = await prefetchSymbols(); } catch (err) { console.warn('[jack] news prefetch: symbol list failed:', String(err)); }
    const keys: (string | null)[] = [null, ...new Set(symbols.map((s) => s.toUpperCase()))];
    prefetchStats.symbols = keys.length - 1;
    for (const s of keys) {
      if (Date.now() < backoffUntil) break;
      if (isFresh(s ?? '*')) continue;
      const wait = lastRequestAt + PREFETCH_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      await fetchFeed(s);
      prefetchStats.requests++;
    }
    prefetchStats.lastPassAt = new Date().toISOString();
  } finally {
    prefetchStats.running = false;
  }
}

function schedulePrefetch(ms: number): void {
  if (prefetchTimer) clearTimeout(prefetchTimer);
  prefetchTimer = setTimeout(() => {
    void prefetchPass().finally(() => schedulePrefetch(sessionPhase() === 'closed' ? IDLE_INTERVAL_MS : ACTIVE_INTERVAL_MS));
  }, ms);
}

/** Start keeping headlines warm for `symbols()` (re-read every pass). */
export function startNewsPrefetch(symbols: () => Promise<string[]>, firstPassInMs = 30_000): void {
  prefetchSymbols = symbols;
  schedulePrefetch(firstPassInMs);
}

export function stopNewsPrefetch(): void {
  if (prefetchTimer) clearTimeout(prefetchTimer);
  prefetchTimer = null;
}

export function newsPrefetchStatus() {
  return {
    ...prefetchStats,
    cached: (getDb().prepare('SELECT COUNT(*) AS n FROM jack_news').get() as { n: number }).n,
    backedOffUntil: Date.now() < backoffUntil ? new Date(backoffUntil).toISOString() : null,
    error: lastError,
  };
}
