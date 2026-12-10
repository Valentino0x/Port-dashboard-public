/**
 * Phase 7 — what the news and chart posts are about. Every post the parser
 * classified as `news` or `chart` goes through one small structured-output
 * call that reads out the tickers it concerns, a sentiment and a one-line
 * summary (`news_extractions`). The Flow panel then marks flow lines whose
 * ticker was in the news around the post ("tickers-in-news") and lists the
 * names in the news over the last day.
 *
 * Runs on every `tweet:new` for those kinds, with a sweep at startup and
 * every half hour for anything missed (backfills, failures). Each call is a
 * paid call: it is recorded in `jack_llm_spend` (purpose `tweet-news`) and
 * gated by the same daily / monthly caps as JACK's briefs, so a burst of
 * posts can never run up a bill. A failed call keeps a `failed` row and is
 * retried up to MAX_ATTEMPTS times; a cap block writes nothing and the sweep
 * picks the post up later. Tests swap the model call out with useExtractor().
 */
import { getDb } from '../db/schema';
import { getSetting } from '../db/settings';
import { callClaudeJson, estimateCostUsd, haveApiKey } from '../ideas/anthropic';
import { etClock } from '../util/market-hours';
import { tweetFeedConfig } from './config';
import type { TweetRow } from './db';
import { sleep } from './http';
import { tweetFeedEvents, TweetNewEvent } from './poller';

export const NEWS_KINDS = new Set(['news', 'chart']);
export const MAX_ATTEMPTS = 3;
export const SWEEP_LIMIT = 40;
const SWEEP_GAP_MS = 250;
const SWEEP_EVERY_MS = 30 * 60_000;
const STARTUP_SWEEP_MS = 60_000;
/** Rough per-call cost used for the cap check before the call is made. */
const EST_INPUT_TOKENS = 450;
const EST_OUTPUT_TOKENS = 90;

export type Sentiment = 'bullish' | 'bearish' | 'neutral' | 'mixed';
const SENTIMENTS: Sentiment[] = ['bullish', 'bearish', 'neutral', 'mixed'];

export interface Extraction {
  tickers: string[];
  sentiment: Sentiment;
  summary: string;
}

export interface ExtractionRow {
  tweet_id: string;
  status: 'ok' | 'failed';
  tickers_json: string;
  sentiment: Sentiment | null;
  summary: string | null;
  model: string | null;
  cost_usd: number;
  attempts: number;
  error: string | null;
  extracted_at: string;
}

// ── The prompt (pure) ──────────────────────────────────────────────────────

export const EXTRACTION_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    tickers: { type: 'array', items: { type: 'string' }, description: 'US-listed stock or ETF symbols the post is about, upper-case, no $ sign; [] when none' },
    sentiment: { type: 'string', enum: SENTIMENTS },
    summary: { type: 'string', description: 'one plain sentence, at most 140 characters' },
  },
  required: ['tickers', 'sentiment', 'summary'],
  additionalProperties: false,
};

export const SYSTEM_PROMPT = [
  'You read short posts from X (Twitter) accounts that cover the US stock market for an options trader, and extract what each post is about.',
  'Return only the tickers the post is actually about (companies, ETFs, indexes such as SPX or SPY); never guess a ticker from a company name you are not sure of, and skip tickers mentioned only in passing.',
  'sentiment is the post\'s read on those names: bullish, bearish, neutral (a fact with no tilt), or mixed (both).',
  'summary is one plain sentence a trader can scan in a second: what happened, to whom. No hashtags, no handles, no links.',
].join(' ');

export interface PromptInput {
  text: string;
  author: string;
  created_at: string;
  kind: string;
  mediaCount?: number;
}

export function buildPrompt(t: PromptInput): string {
  const clean = t.text.replace(/https?:\/\/t\.co\/\S+/g, '').trim();
  return [
    `Post by @${t.author} at ${t.created_at} (${t.kind}${t.mediaCount ? `, ${t.mediaCount} image(s) not shown` : ''}):`,
    '"""',
    clean || '(no text)',
    '"""',
  ].join('\n');
}

const TICKER = /^[A-Z][A-Z0-9.]{0,9}$/;

/** Cashtags written in the post ($ABC), the one thing the text proves. */
export function cashtagsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?<![A-Za-z0-9])\$([A-Za-z][A-Za-z0-9.]{0,9})\b/g)) {
    const t = m[1].toUpperCase();
    if (!/^\d/.test(t)) out.add(t);
  }
  return [...out];
}

/**
 * Validate and tidy what the model returned: upper-case symbols that look
 * like symbols, the post's own cashtags added, 12 at most, a known sentiment,
 * a trimmed summary. Pure; never throws on junk — junk becomes an empty list.
 */
export function normalizeExtraction(data: unknown, text: string): Extraction {
  const o = (typeof data === 'object' && data !== null ? data : {}) as Record<string, unknown>;
  const tickers = new Set<string>();
  for (const t of cashtagsIn(text)) tickers.add(t);
  if (Array.isArray(o.tickers)) {
    for (const raw of o.tickers) {
      const t = String(raw ?? '').trim().toUpperCase().replace(/^\$/, '');
      if (TICKER.test(t) && !/^\d/.test(t)) tickers.add(t);
    }
  }
  const sentiment = SENTIMENTS.includes(o.sentiment as Sentiment) ? (o.sentiment as Sentiment) : 'neutral';
  let summary = typeof o.summary === 'string' ? o.summary.replace(/\s+/g, ' ').trim() : '';
  if (summary.length > 200) summary = `${summary.slice(0, 199)}…`;
  return { tickers: [...tickers].slice(0, 12), sentiment, summary };
}

// ── The model call (swapped out in tests) ──────────────────────────────────

export interface ExtractorResult {
  data: unknown | null;
  model: string;
  stopReason: string | null;
  usage: { input_tokens: number; output_tokens: number; estimated_cost_usd: number };
}
export type Extractor = (args: { system: string; prompt: string; model: string }) => Promise<ExtractorResult>;

const defaultExtractor: Extractor = async ({ system, prompt, model }) => {
  const r = await callClaudeJson<unknown>({ model, system, prompt, schema: EXTRACTION_SCHEMA, effort: 'low', maxTokens: 400, timeoutMs: 45_000 });
  return { data: r.data, model: r.model, stopReason: r.stopReason, usage: r.usage };
};
let extractor: Extractor = defaultExtractor;

/** Tests: replace the model call (null restores the real one). */
export function useExtractor(fn: Extractor | null): void {
  extractor = fn ?? defaultExtractor;
}

// ── Spend ──────────────────────────────────────────────────────────────────

/** Null when a call costing `estimate` fits under the JACK AI caps, else why not. */
export function newsCapBlock(estimate: number): string | null {
  const { ymd } = etClock();
  const db = getDb();
  const today = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM jack_llm_spend WHERE et_date = ?').get(ymd) as { s: number };
  const month = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM jack_llm_spend WHERE et_date >= ?').get(`${ymd.slice(0, 7)}-01`) as { s: number };
  const daily = getSetting('jackLlmDailyCap');
  const monthly = getSetting('jackLlmMonthlyCap');
  if (daily !== null && today.s + estimate > daily) return `daily AI cap reached ($${today.s.toFixed(3)} of $${daily.toFixed(2)})`;
  if (monthly !== null && month.s + estimate > monthly) return `monthly AI cap reached ($${month.s.toFixed(2)} of $${monthly.toFixed(2)})`;
  return null;
}

function recordSpend(tweetId: string, model: string, usage: ExtractorResult['usage']): void {
  getDb().prepare(`
    INSERT INTO jack_llm_spend (at, et_date, purpose, symbol, model, input_tokens, output_tokens, cost_usd)
    VALUES (?, ?, 'tweet-news', ?, ?, ?, ?, ?)
  `).run(new Date().toISOString(), etClock().ymd, tweetId, model, usage.input_tokens, usage.output_tokens, usage.estimated_cost_usd);
}

// ── Storage ────────────────────────────────────────────────────────────────

export function getExtraction(tweetId: string): ExtractionRow | null {
  return (getDb().prepare('SELECT * FROM news_extractions WHERE tweet_id = ?').get(tweetId) as ExtractionRow | undefined) ?? null;
}

function saveOk(tweetId: string, e: Extraction, model: string, cost: number, attempts: number): void {
  getDb().prepare(`
    INSERT INTO news_extractions (tweet_id, status, tickers_json, sentiment, summary, model, cost_usd, attempts, error, extracted_at)
    VALUES (@tweet_id, 'ok', @tickers, @sentiment, @summary, @model, @cost, @attempts, NULL, @at)
    ON CONFLICT(tweet_id) DO UPDATE SET status = 'ok', tickers_json = excluded.tickers_json, sentiment = excluded.sentiment,
      summary = excluded.summary, model = excluded.model, cost_usd = excluded.cost_usd, attempts = excluded.attempts, error = NULL, extracted_at = excluded.extracted_at
  `).run({ tweet_id: tweetId, tickers: JSON.stringify(e.tickers), sentiment: e.sentiment, summary: e.summary, model, cost, attempts, at: new Date().toISOString() });
}

function saveFailed(tweetId: string, error: string, model: string, cost: number, attempts: number): void {
  getDb().prepare(`
    INSERT INTO news_extractions (tweet_id, status, tickers_json, sentiment, summary, model, cost_usd, attempts, error, extracted_at)
    VALUES (@tweet_id, 'failed', '[]', NULL, NULL, @model, @cost, @attempts, @error, @at)
    ON CONFLICT(tweet_id) DO UPDATE SET status = 'failed', model = excluded.model, cost_usd = news_extractions.cost_usd + excluded.cost_usd,
      attempts = excluded.attempts, error = excluded.error, extracted_at = excluded.extracted_at
  `).run({ tweet_id: tweetId, model, cost, attempts, error: error.slice(0, 500), at: new Date().toISOString() });
}

// ── Extraction ─────────────────────────────────────────────────────────────

export type ExtractOutcome =
  | { status: 'ok'; extraction: Extraction; costUsd: number }
  | { status: 'failed'; error: string; attempts: number }
  | { status: 'skipped'; reason: 'kind' | 'disabled' | 'no-api-key' | 'done' | 'given-up' | 'cap'; detail?: string };

/** Whether the module will make calls at all. */
export function newsExtractionEnabled(): boolean {
  return tweetFeedConfig.enabled && tweetFeedConfig.newsExtraction && haveApiKey();
}

/**
 * Extract one post. Idempotent: a post already extracted is skipped, a post
 * that failed fewer than MAX_ATTEMPTS times is retried. Never throws.
 */
export async function extractTweet(tweet: Pick<TweetRow, 'id' | 'text' | 'author' | 'created_at' | 'kind' | 'media_json'>, opts: { force?: boolean } = {}): Promise<ExtractOutcome> {
  if (!NEWS_KINDS.has(tweet.kind)) return { status: 'skipped', reason: 'kind' };
  if (!tweetFeedConfig.newsExtraction) return { status: 'skipped', reason: 'disabled' };
  if (!haveApiKey()) return { status: 'skipped', reason: 'no-api-key' };
  const existing = getExtraction(tweet.id);
  if (existing && !opts.force) {
    if (existing.status === 'ok') return { status: 'skipped', reason: 'done' };
    if (existing.attempts >= MAX_ATTEMPTS) return { status: 'skipped', reason: 'given-up', detail: existing.error ?? undefined };
  }
  const model = tweetFeedConfig.newsModel;
  const block = newsCapBlock(estimateCostUsd(model, EST_INPUT_TOKENS, EST_OUTPUT_TOKENS));
  if (block) return { status: 'skipped', reason: 'cap', detail: block };

  const attempts = (existing?.status === 'failed' ? existing.attempts : 0) + 1;
  let mediaCount = 0;
  try { mediaCount = tweet.media_json ? (JSON.parse(tweet.media_json) as unknown[]).length : 0; } catch { /* none */ }
  const prompt = buildPrompt({ text: tweet.text, author: tweet.author, created_at: tweet.created_at, kind: tweet.kind, mediaCount });
  try {
    const r = await extractor({ system: SYSTEM_PROMPT, prompt, model });
    const cost = r.usage.estimated_cost_usd;
    try { recordSpend(tweet.id, r.model, r.usage); } catch (err) { console.warn('[tweet-feed] news spend not recorded:', String(err)); }
    if (r.data === null) {
      const error = `model returned no data (${r.stopReason ?? 'unknown stop'})`;
      saveFailed(tweet.id, error, r.model, cost, attempts);
      return { status: 'failed', error, attempts };
    }
    const extraction = normalizeExtraction(r.data, tweet.text);
    saveOk(tweet.id, extraction, r.model, cost, attempts);
    return { status: 'ok', extraction, costUsd: cost };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    try { saveFailed(tweet.id, error, model, 0, attempts); } catch (dbErr) { console.warn('[tweet-feed] news failure not recorded:', String(dbErr)); }
    return { status: 'failed', error, attempts };
  }
}

export interface SweepSummary {
  at: string;
  considered: number;
  ok: number;
  failed: number;
  skipped: number;
  /** Why the sweep stopped early, if it did (the cap). */
  stopped: string | null;
  costUsd: number;
  durationMs: number;
}

let sweeping = false;
let lastSweep: SweepSummary | null = null;

/** Posts of the news kinds with no extraction yet, or a failed one with attempts left. Newest first. */
export function pendingTweets(limit: number): TweetRow[] {
  return getDb().prepare(`
    SELECT t.* FROM tweets t LEFT JOIN news_extractions e ON e.tweet_id = t.id
    WHERE t.kind IN ('news', 'chart') AND (e.tweet_id IS NULL OR (e.status = 'failed' AND e.attempts < ?))
    ORDER BY t.created_at DESC, t.id DESC LIMIT ?
  `).all(MAX_ATTEMPTS, limit) as TweetRow[];
}

/** Extract everything pending, up to `limit` posts, stopping at the cap. Null while another sweep runs. Never throws. */
export async function sweepNews(limit = SWEEP_LIMIT): Promise<SweepSummary | null> {
  if (sweeping) return null;
  sweeping = true;
  const t0 = Date.now();
  const summary: SweepSummary = { at: new Date().toISOString(), considered: 0, ok: 0, failed: 0, skipped: 0, stopped: null, costUsd: 0, durationMs: 0 };
  try {
    if (!newsExtractionEnabled()) {
      summary.stopped = !tweetFeedConfig.newsExtraction ? 'disabled (TWEET_FEED_NEWS_EXTRACTION)' : !haveApiKey() ? 'ANTHROPIC_API_KEY not set' : 'tweet feed disabled';
    } else {
      const rows = pendingTweets(limit);
      for (let i = 0; i < rows.length; i++) {
        if (i > 0) await sleep(SWEEP_GAP_MS);
        summary.considered++;
        const out = await extractTweet(rows[i]);
        if (out.status === 'ok') { summary.ok++; summary.costUsd += out.costUsd; }
        else if (out.status === 'failed') summary.failed++;
        else {
          summary.skipped++;
          if (out.reason === 'cap') { summary.stopped = out.detail ?? 'cap'; break; }
        }
      }
    }
  } catch (err) {
    summary.stopped = `sweep failed: ${err instanceof Error ? err.message : String(err)}`;
    console.error('[tweet-feed] news sweep failed:', String(err));
  }
  summary.durationMs = Date.now() - t0;
  lastSweep = summary;
  sweeping = false;
  if (summary.considered) {
    console.log(`[tweet-feed] news extraction: ${summary.ok} ok, ${summary.failed} failed, ${summary.skipped} skipped of ${summary.considered}${summary.stopped ? ` — stopped: ${summary.stopped}` : ''} ($${summary.costUsd.toFixed(4)})`);
  }
  return summary;
}

// ── Reads for the panel ────────────────────────────────────────────────────

export interface NewsHit {
  tweet_id: string;
  created_at: string;
  url: string;
  handle: string;
  sentiment: Sentiment;
  summary: string;
}

/** Hours of news before a flow (and after it) that count as "in the news" for its ticker. */
export const NEWS_BEFORE_MS = 48 * 60 * 60_000;
export const NEWS_AFTER_MS = 6 * 60 * 60_000;

/** News posts mentioning each ticker, posted between `lo` and `hi` (ISO). Newest first per ticker. */
export function newsByTicker(lo: string, hi: string): Map<string, NewsHit[]> {
  const rows = getDb().prepare(`
    SELECT e.tweet_id, t.created_at, t.url, s.handle, e.sentiment, e.summary, j.value AS ticker
    FROM news_extractions e
    JOIN tweets t ON t.id = e.tweet_id
    JOIN feed_sources s ON s.id = t.source_id
    JOIN json_each(e.tickers_json) j
    WHERE e.status = 'ok' AND t.created_at BETWEEN ? AND ?
    ORDER BY t.created_at DESC, t.id DESC
  `).all(lo, hi) as (NewsHit & { ticker: string })[];
  const out = new Map<string, NewsHit[]>();
  for (const r of rows) {
    const { ticker, ...hit } = r;
    const g = out.get(ticker);
    if (g) g.push(hit);
    else out.set(ticker, [hit]);
  }
  return out;
}

/** The news posts around a flow for its ticker (at most `max`), from a map built for the page's time span. */
export function newsAround(byTicker: Map<string, NewsHit[]>, ticker: string, postedAt: string, max = 3): NewsHit[] {
  const t = Date.parse(postedAt);
  if (Number.isNaN(t)) return [];
  const hits = byTicker.get(ticker.toUpperCase()) ?? [];
  return hits.filter((h) => { const x = Date.parse(h.created_at); return x >= t - NEWS_BEFORE_MS && x <= t + NEWS_AFTER_MS; }).slice(0, max);
}

export interface NewsTicker {
  ticker: string;
  n: number;
  bullish: number;
  bearish: number;
  latest: NewsHit;
}

/** Tickers in the news over the trailing `hours`, most-mentioned first. */
export function tickersInNews(hours = 24, now = Date.now()): NewsTicker[] {
  const lo = new Date(now - hours * 60 * 60_000).toISOString();
  const hi = new Date(now + 60 * 60_000).toISOString();
  const out: NewsTicker[] = [];
  for (const [ticker, hits] of newsByTicker(lo, hi)) {
    out.push({
      ticker, n: hits.length,
      bullish: hits.filter((h) => h.sentiment === 'bullish').length,
      bearish: hits.filter((h) => h.sentiment === 'bearish').length,
      latest: hits[0],
    });
  }
  return out.sort((a, b) => b.n - a.n || b.latest.created_at.localeCompare(a.latest.created_at) || a.ticker.localeCompare(b.ticker));
}

/** Successful extractions for a set of posts (the feed list shows them). */
export function extractionsFor(tweetIds: string[]): Map<string, Extraction> {
  const out = new Map<string, Extraction>();
  if (!tweetIds.length) return out;
  const db = getDb();
  for (let i = 0; i < tweetIds.length; i += 500) {
    const chunk = tweetIds.slice(i, i + 500);
    const rows = db.prepare(`SELECT tweet_id, tickers_json, sentiment, summary FROM news_extractions WHERE status = 'ok' AND tweet_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as ExtractionRow[];
    for (const r of rows) {
      let tickers: string[] = [];
      try { tickers = JSON.parse(r.tickers_json) as string[]; } catch { tickers = []; }
      out.set(r.tweet_id, { tickers, sentiment: r.sentiment ?? 'neutral', summary: r.summary ?? '' });
    }
  }
  return out;
}

export interface NewsStatus {
  enabled: boolean;
  /** Why not, when not. */
  reason: string | null;
  model: string;
  ok: number;
  failed: number;
  pending: number;
  lastSweep: SweepSummary | null;
  sweeping: boolean;
}

export function newsStatus(): NewsStatus {
  const db = getDb();
  const c = db.prepare("SELECT SUM(status = 'ok') AS ok, SUM(status = 'failed' AND attempts >= ?) AS failed FROM news_extractions").get(MAX_ATTEMPTS) as { ok: number | null; failed: number | null };
  const pending = (db.prepare(`
    SELECT COUNT(*) AS n FROM tweets t LEFT JOIN news_extractions e ON e.tweet_id = t.id
    WHERE t.kind IN ('news', 'chart') AND (e.tweet_id IS NULL OR (e.status = 'failed' AND e.attempts < ?))
  `).get(MAX_ATTEMPTS) as { n: number }).n;
  const enabled = newsExtractionEnabled();
  return {
    enabled,
    reason: enabled ? null : !tweetFeedConfig.newsExtraction ? 'off (TWEET_FEED_NEWS_EXTRACTION)' : !haveApiKey() ? 'ANTHROPIC_API_KEY not set' : 'tweet feed disabled',
    model: tweetFeedConfig.newsModel,
    ok: c.ok ?? 0, failed: c.failed ?? 0, pending, lastSweep, sweeping,
  };
}

// ── Lifecycle ──────────────────────────────────────────────────────────────

let listener: ((e: TweetNewEvent) => void) | null = null;
let sweepTimer: NodeJS.Timeout | null = null;
let startupTimer: NodeJS.Timeout | null = null;

export function startNewsExtraction(): void {
  if (listener) return;
  listener = (e) => {
    if (!NEWS_KINDS.has(e.tweet.kind) || !newsExtractionEnabled()) return;
    extractTweet(e.tweet).catch((err) => console.warn('[tweet-feed] news extraction failed:', String(err)));
  };
  tweetFeedEvents.on('tweet:new', listener);
  startupTimer = setTimeout(() => { startupTimer = null; void sweepNews(); }, STARTUP_SWEEP_MS);
  startupTimer.unref();
  sweepTimer = setInterval(() => { void sweepNews(); }, SWEEP_EVERY_MS);
  sweepTimer.unref();
  if (newsExtractionEnabled()) console.log(`[tweet-feed] news extraction on (${tweetFeedConfig.newsModel})`);
  else console.log(`[tweet-feed] news extraction off: ${newsStatus().reason}`);
}

export function stopNewsExtraction(): void {
  if (listener) tweetFeedEvents.off('tweet:new', listener);
  listener = null;
  if (sweepTimer) clearInterval(sweepTimer);
  if (startupTimer) clearTimeout(startupTimer);
  sweepTimer = null;
  startupTimer = null;
}
