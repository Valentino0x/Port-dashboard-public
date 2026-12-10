/**
 * Read queries behind the panel: flow lines and raw tweets with the spec's
 * filters, each row joined to its source and tweet, flows annotated with the
 * cross-source confirmation and whether the ticker is on the watchlist or in
 * a position. Filters are parsed from the query string here so the router
 * stays thin; bad input is a SourceError(400).
 */
import { getDb } from '../db/schema';
import { CONFIRM_WINDOW_MS, confirmedIds } from './confirm';
import type { HighlightContext } from './context';
import type { FlowRow, TweetRow } from './db';
import { extractionsFor, newsAround, newsByTicker, NEWS_AFTER_MS, NEWS_BEFORE_MS, type Extraction, type NewsHit } from './news';
import type { MediaItem } from './normalize';
import type { TweetKind } from './parser';
import { parseHandle, SourceError } from './poller';

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;

export interface FlowFilters {
  /** Handles (any case); empty = every source. */
  sources: string[];
  ticker: string | null;
  right: 'C' | 'P' | null;
  side: 'buyer' | 'seller' | null;
  minPremium: number | null;
  /** ISO bounds on posted_at. */
  from: string | null;
  to: string | null;
  limit: number;
  offset: number;
}

export interface TweetFilters {
  sources: string[];
  kind: TweetKind | null;
  from: string | null;
  to: string | null;
  limit: number;
  offset: number;
}

/** A flow line as the panel shows it. */
export interface FlowView extends FlowRow {
  handle: string;
  display_name: string | null;
  url: string;
  kind: TweetKind;
  /** Another source posted the same ticker/right/direction within 30 min. */
  confirmed: boolean;
  on_watchlist: boolean;
  in_position: boolean;
  /** News / chart posts about the ticker in the two days before the flow (and six hours after), newest first, at most 3. */
  news: NewsHit[];
  /** A round trip in the trade journal is linked to this line (Phase 7). */
  traded: boolean;
}

/** (tweet_id|line_no) of every flow line a journal entry links to. */
export function tradedFlowKeys(): Set<string> {
  const rows = getDb().prepare('SELECT flow_tweet_id, flow_line_no FROM trade_journal WHERE flow_tweet_id IS NOT NULL AND flow_line_no IS NOT NULL').all() as { flow_tweet_id: string; flow_line_no: number }[];
  return new Set(rows.map((r) => `${r.flow_tweet_id}|${r.flow_line_no}`));
}

/** A tweet as the panel shows it: no raw_json, media parsed, flow count attached. */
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
  /** What the model read out of a news / chart post (Phase 7); null until extracted. */
  extraction: Extraction | null;
}

/** One query-string value, trimmed; null when absent or blank (the first of a repeated key). */
export const str = (q: Record<string, unknown>, key: string): string | null => {
  const v = q[key];
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : null;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
};

/** A comma list of handles, each validated; [] = every source. */
export function parseSources(raw: string | null): string[] {
  if (!raw) return [];
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean).map((s) => parseHandle(s)))];
}

/** 'YYYY-MM-DD' widens to the whole day; anything else must be a parseable instant. */
export function parseBound(raw: string | null, end: boolean): string | null {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T${end ? '23:59:59.999' : '00:00:00.000'}Z`;
  const t = new Date(raw);
  if (Number.isNaN(t.getTime())) throw new SourceError(400, `${end ? 'to' : 'from'} is not a date: ${raw}`);
  return t.toISOString();
}

function parsePaging(q: Record<string, unknown>): { limit: number; offset: number } {
  const limitRaw = str(q, 'limit');
  const offsetRaw = str(q, 'offset');
  const limit = limitRaw === null ? DEFAULT_LIMIT : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (!Number.isInteger(limit) || limit < 1) throw new SourceError(400, 'limit must be a positive whole number');
  if (!Number.isInteger(offset) || offset < 0) throw new SourceError(400, 'offset must be a whole number');
  return { limit: Math.min(limit, MAX_LIMIT), offset };
}

export function parseFlowFilters(q: Record<string, unknown>): FlowFilters {
  const rightRaw = str(q, 'right')?.toUpperCase() ?? null;
  const right = rightRaw === null ? null : /^C(ALLS?)?$/.test(rightRaw) ? 'C' : /^P(UTS?)?$/.test(rightRaw) ? 'P' : undefined;
  if (right === undefined) throw new SourceError(400, "right must be 'C' or 'P'");
  const sideRaw = str(q, 'side')?.toLowerCase() ?? null;
  const side = sideRaw === null ? null : /^buyers?$/.test(sideRaw) ? 'buyer' : /^sellers?$/.test(sideRaw) ? 'seller' : undefined;
  if (side === undefined) throw new SourceError(400, "side must be 'buyer' or 'seller'");
  const premRaw = str(q, 'min_premium');
  const minPremium = premRaw === null ? null : Number(premRaw.replace(/[$,_]/g, ''));
  if (minPremium !== null && !(Number.isFinite(minPremium) && minPremium >= 0)) throw new SourceError(400, 'min_premium must be a number of dollars');
  const tickerRaw = str(q, 'ticker');
  const ticker = tickerRaw ? tickerRaw.replace(/^\$/, '').toUpperCase() : null;
  if (ticker !== null && !/^[A-Z0-9.\-]{1,10}$/.test(ticker)) throw new SourceError(400, 'ticker must be a symbol');
  return {
    sources: parseSources(str(q, 'source')),
    ticker,
    right,
    side,
    minPremium,
    from: parseBound(str(q, 'from'), false),
    to: parseBound(str(q, 'to'), true),
    ...parsePaging(q),
  };
}

const KINDS: TweetKind[] = ['flow', 'news', 'chart', 'other'];

export function parseTweetFilters(q: Record<string, unknown>): TweetFilters {
  const kindRaw = str(q, 'kind')?.toLowerCase() ?? null;
  if (kindRaw !== null && !KINDS.includes(kindRaw as TweetKind)) throw new SourceError(400, `kind must be one of ${KINDS.join(', ')}`);
  return {
    sources: parseSources(str(q, 'source')),
    kind: (kindRaw as TweetKind | null),
    from: parseBound(str(q, 'from'), false),
    to: parseBound(str(q, 'to'), true),
    ...parsePaging(q),
  };
}

function sourceClause(sources: string[], params: Record<string, unknown>): string {
  if (!sources.length) return '';
  sources.forEach((h, i) => { params[`h${i}`] = h; });
  return ` AND s.handle IN (${sources.map((_, i) => `@h${i}`).join(', ')})`;
}

export function queryFlows(f: FlowFilters, ctx: HighlightContext): { rows: FlowView[]; total: number } {
  const db = getDb();
  const params: Record<string, unknown> = { limit: f.limit, offset: f.offset };
  let where = 'WHERE 1 = 1' + sourceClause(f.sources, params);
  if (f.ticker) { where += ' AND f.ticker = @ticker'; params.ticker = f.ticker; }
  if (f.right) { where += ' AND f.right = @right'; params.right = f.right; }
  if (f.side) { where += ' AND f.side = @side'; params.side = f.side; }
  if (f.minPremium !== null) { where += ' AND f.premium_usd >= @minPremium'; params.minPremium = f.minPremium; }
  if (f.from) { where += ' AND f.posted_at >= @from'; params.from = f.from; }
  if (f.to) { where += ' AND f.posted_at <= @to'; params.to = f.to; }
  const base = `FROM flow_alerts f JOIN tweets t ON t.id = f.tweet_id JOIN feed_sources s ON s.id = f.source_id ${where}`;

  const total = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get(params) as { n: number }).n;
  const rows = db.prepare(`
    SELECT f.*, s.handle, s.display_name, t.url, t.kind ${base}
    ORDER BY f.posted_at DESC, f.tweet_id DESC, f.line_no ASC LIMIT @limit OFFSET @offset
  `).all(params) as (FlowRow & { handle: string; display_name: string | null; url: string; kind: TweetKind })[];

  const confirmed = confirmFlows(rows);
  const news = newsForFlows(rows);
  const traded = tradedFlowKeys();
  return {
    total,
    rows: rows.map((r) => ({
      ...r,
      confirmed: confirmed.has(r.id),
      on_watchlist: ctx.watchlist.has(r.ticker.toUpperCase()),
      in_position: ctx.positions.has(r.ticker.toUpperCase()),
      news: newsAround(news, r.ticker, r.posted_at),
      traded: traded.has(`${r.tweet_id}|${r.line_no}`),
    })),
  };
}

/** The news posts that could be "around" any of these flows, keyed by ticker (one query for the page). */
function newsForFlows(rows: Pick<FlowRow, 'posted_at'>[]): Map<string, NewsHit[]> {
  const times = rows.map((r) => Date.parse(r.posted_at)).filter((t) => !Number.isNaN(t));
  if (!times.length) return new Map();
  const lo = new Date(Math.min(...times) - NEWS_BEFORE_MS).toISOString();
  const hi = new Date(Math.max(...times) + NEWS_AFTER_MS).toISOString();
  return newsByTicker(lo, hi);
}

/**
 * Which of these flow rows another source confirmed. Candidates are every
 * flow line posted within the window around the page's time span, so a
 * counterpart outside the page (or filtered out of it) still counts.
 */
export function confirmFlows(rows: FlowRow[]): Set<number> {
  if (!rows.length) return new Set();
  const times = rows.map((r) => Date.parse(r.posted_at)).filter((t) => !Number.isNaN(t));
  if (!times.length) return new Set();
  const lo = new Date(Math.min(...times) - CONFIRM_WINDOW_MS).toISOString();
  const hi = new Date(Math.max(...times) + CONFIRM_WINDOW_MS).toISOString();
  const candidates = getDb().prepare(`
    SELECT id, source_id, ticker, right, direction, posted_at FROM flow_alerts WHERE posted_at BETWEEN ? AND ?
  `).all(lo, hi) as Pick<FlowRow, 'id' | 'source_id' | 'ticker' | 'right' | 'direction' | 'posted_at'>[];
  const byId = new Map<number, Pick<FlowRow, 'id' | 'source_id' | 'ticker' | 'right' | 'direction' | 'posted_at'>>();
  for (const c of candidates) byId.set(c.id, c);
  for (const r of rows) byId.set(r.id, r);
  const all = confirmedIds([...byId.values()]);
  return new Set(rows.filter((r) => all.has(r.id)).map((r) => r.id));
}

export function tweetView(t: TweetRow & { handle: string; flow_count?: number; extraction?: Extraction | null }): TweetView {
  let media: MediaItem[] = [];
  if (t.media_json) {
    try {
      const parsed: unknown = JSON.parse(t.media_json);
      if (Array.isArray(parsed)) media = parsed.filter((m): m is MediaItem => typeof m === 'object' && m !== null && typeof (m as MediaItem).url === 'string');
    } catch { /* keep [] */ }
  }
  return {
    id: t.id,
    source_id: t.source_id,
    handle: t.handle,
    author: t.author,
    text: t.text,
    created_at: t.created_at,
    url: t.url,
    kind: t.kind,
    media,
    source: t.source,
    ingested_at: t.ingested_at,
    flow_count: t.flow_count ?? 0,
    extraction: t.extraction ?? null,
  };
}

export function queryTweets(f: TweetFilters): { rows: TweetView[]; total: number } {
  const db = getDb();
  const params: Record<string, unknown> = { limit: f.limit, offset: f.offset };
  let where = 'WHERE 1 = 1' + sourceClause(f.sources, params);
  if (f.kind) { where += ' AND t.kind = @kind'; params.kind = f.kind; }
  if (f.from) { where += ' AND t.created_at >= @from'; params.from = f.from; }
  if (f.to) { where += ' AND t.created_at <= @to'; params.to = f.to; }
  const base = `FROM tweets t JOIN feed_sources s ON s.id = t.source_id ${where}`;
  const total = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get(params) as { n: number }).n;
  const rows = db.prepare(`
    SELECT t.id, t.source_id, t.author, t.text, t.created_at, t.url, t.kind, t.media_json, t.source, t.ingested_at, s.handle,
      (SELECT COUNT(*) FROM flow_alerts fa WHERE fa.tweet_id = t.id) AS flow_count
    ${base} ORDER BY t.created_at DESC, t.id DESC LIMIT @limit OFFSET @offset
  `).all(params) as (TweetRow & { handle: string; flow_count: number })[];
  const extractions = extractionsFor(rows.map((r) => r.id));
  return { total, rows: rows.map((r) => tweetView({ ...r, extraction: extractions.get(r.id) ?? null })) };
}
