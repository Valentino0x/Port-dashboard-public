/**
 * Options flow in JACK: the flow lines the Tweet feed parses from followed X
 * accounts (flow_alerts), each joined to what happened after it
 * (flow_outcomes, filled nightly) — for the Flow panel, the screener's Flow
 * column and flow_* formula fields, chart markers and the AI brief. Read-only
 * over the tweet feed's tables.
 *
 * Returns are the tweet feed's at-post basis (entry = the underlying's close
 * of the session the post landed in), direction-adjusted, in percent; excess
 * is net of SPY's same-direction move. Probable hedges (put buys on index /
 * sector ETFs or ≥ the premium bar in config/flow-hedge.json) are flagged and
 * left out of the per-symbol counts, net premium and track record.
 */
import { getDb } from '../db/schema';
import { HedgeConfig, isHedge, loadHedgeConfig } from '../tweet-feed/outcomes';
import { rowReturns } from '../tweet-feed/performance';

type Horizons = { '1d': number | null; '5d': number | null; '20d': number | null };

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
  /** The underlying's close the returns are measured from (null until the nightly job reaches it). */
  entryPx: number | null;
  /** Direction-adjusted underlying return after the post, %. */
  ret: Horizons;
  /** ret minus SPY's same-direction return, %. */
  excess: Horizons;
  /** The contract's own return (buyer's view, flipped for sellers), %, when its bars exist. */
  opt: Horizons;
}

interface JoinedDbRow {
  id: number;
  tweet_id: string;
  url: string;
  handle: string;
  ticker: string;
  posted_at: string;
  qty: number;
  strike: number;
  right: 'C' | 'P';
  expiry_date: string | null;
  expiry_text: string;
  side: 'buyer' | 'seller';
  direction: 'bullish' | 'bearish';
  price: number;
  premium_usd: number | null;
  note: string | null;
  flow_alert_id: number | null;
  hedge_flag: number | null;
  [k: string]: unknown;
}

let hedgeCfg: { at: number; cfg: HedgeConfig } | null = null;
function hedges(): HedgeConfig {
  if (!hedgeCfg || Date.now() - hedgeCfg.at > 60_000) hedgeCfg = { at: Date.now(), cfg: loadHedgeConfig() };
  return hedgeCfg.cfg;
}

const pct = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : v * 100);
const H3 = ['1d', '5d', '20d'] as const;

export function toFlowLine(r: JoinedDbRow, cfg: HedgeConfig): FlowLine {
  const hasOutcome = r.flow_alert_id !== null && r.flow_alert_id !== undefined;
  const o = r as unknown as Parameters<typeof rowReturns>[1];
  const und = hasOutcome ? rowReturns(r, o, 'at_post', 'underlying') : null;
  const opt = hasOutcome ? rowReturns(r, o, 'at_post', 'option') : null;
  const pick = (src: Record<string, number | null> | undefined): Horizons =>
    ({ '1d': pct(src?.['1d'] ?? null), '5d': pct(src?.['5d'] ?? null), '20d': pct(src?.['20d'] ?? null) });
  return {
    id: r.id,
    tweetId: r.tweet_id,
    url: r.url,
    handle: r.handle,
    ticker: r.ticker,
    postedAt: r.posted_at,
    qty: r.qty,
    strike: r.strike,
    right: r.right,
    expiry: r.expiry_date,
    expiryText: r.expiry_text,
    side: r.side,
    direction: r.direction,
    price: r.price,
    premium: r.premium_usd,
    note: r.note,
    hedge: hasOutcome ? r.hedge_flag === 1 : isHedge(r, cfg),
    entryPx: hasOutcome ? (r.entry_px as number | null) : null,
    ret: pick(und?.raw),
    excess: pick(und?.r),
    opt: pick(opt?.r),
  };
}

const SELECT = `
  SELECT f.*, s.handle, t.url, o.*
  FROM flow_alerts f
  JOIN feed_sources s ON s.id = f.source_id
  JOIN tweets t ON t.id = f.tweet_id
  LEFT JOIN flow_outcomes o ON o.flow_alert_id = f.id
`;

/** Flow lines on one ticker, newest first. */
export function flowLinesFor(ticker: string, opts: { since?: string; limit?: number } = {}): FlowLine[] {
  const cfg = hedges();
  const rows = getDb().prepare(`${SELECT} WHERE f.ticker = ? AND f.posted_at >= ? ORDER BY f.posted_at DESC, f.line_no LIMIT ?`)
    .all(ticker.toUpperCase(), opts.since ?? '0000', opts.limit ?? 500) as JoinedDbRow[];
  return rows.map((r) => toFlowLine(r, cfg));
}

/** The newest flow lines on every ticker. */
export function recentFlowLines(opts: { since?: string; limit?: number } = {}): FlowLine[] {
  const cfg = hedges();
  const rows = getDb().prepare(`${SELECT} WHERE f.posted_at >= ? ORDER BY f.posted_at DESC, f.line_no LIMIT ?`)
    .all(opts.since ?? '0000', opts.limit ?? 200) as JoinedDbRow[];
  return rows.map((r) => toFlowLine(r, cfg));
}

// ── Aggregates ───────────────────────────────────────────────────────────────

export interface FlowWindow {
  n: number;
  bullish: number;
  bearish: number;
  /** Bullish premium minus bearish premium, $. */
  net: number;
}

export interface FlowRecord {
  /** Non-hedge lines with a 5-session outcome. */
  n: number;
  /** Share whose direction-adjusted 5-session move beat SPY's. */
  beatRate: number | null;
  meanExcess5d: number | null;
  /** Lines whose contract has bars, and their mean 5-session option return. */
  nOpt: number;
  meanOpt5d: number | null;
}

export interface FlowSummary {
  ticker: string;
  total: number;
  hedges: number;
  first: string | null;
  last: string | null;
  d2: FlowWindow;
  d7: FlowWindow;
  record: FlowRecord;
}

const DAY_MS = 86_400_000;

export function windowOf(lines: Pick<FlowLine, 'postedAt' | 'direction' | 'premium' | 'hedge'>[], sinceMs: number): FlowWindow {
  const w: FlowWindow = { n: 0, bullish: 0, bearish: 0, net: 0 };
  for (const l of lines) {
    if (l.hedge || Date.parse(l.postedAt) < sinceMs) continue;
    w.n++;
    if (l.direction === 'bullish') { w.bullish++; w.net += l.premium ?? 0; } else { w.bearish++; w.net -= l.premium ?? 0; }
  }
  return w;
}

export function recordOf(lines: Pick<FlowLine, 'hedge' | 'excess' | 'opt'>[]): FlowRecord {
  const ex = lines.filter((l) => !l.hedge && l.excess['5d'] !== null).map((l) => l.excess['5d'] as number);
  const op = lines.filter((l) => !l.hedge && l.opt['5d'] !== null).map((l) => l.opt['5d'] as number);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return {
    n: ex.length,
    beatRate: ex.length ? ex.filter((x) => x > 0).length / ex.length : null,
    meanExcess5d: mean(ex),
    nOpt: op.length,
    meanOpt5d: mean(op),
  };
}

export function summarize(ticker: string, lines: FlowLine[], now = Date.now()): FlowSummary {
  const sorted = [...lines].sort((a, b) => (a.postedAt < b.postedAt ? -1 : 1));
  return {
    ticker: ticker.toUpperCase(),
    total: lines.length,
    hedges: lines.filter((l) => l.hedge).length,
    first: sorted[0]?.postedAt ?? null,
    last: sorted[sorted.length - 1]?.postedAt ?? null,
    d2: windowOf(lines, now - 2 * DAY_MS),
    d7: windowOf(lines, now - 7 * DAY_MS),
    record: recordOf(lines),
  };
}

export function flowFor(ticker: string, limit = 300): { summary: FlowSummary; lines: FlowLine[] } {
  const all = flowLinesFor(ticker, { limit: 5000 });
  return { summary: summarize(ticker, all), lines: all.slice(0, limit) };
}

/** Per-ticker 48-hour and 7-day windows for the screener rows, cached a minute. */
export interface FlowAgg { n2d: number; net2d: number; n7d: number; net7d: number }

let aggCache: { at: number; map: Map<string, FlowAgg> } | null = null;
const AGG_TTL_MS = 60_000;

export function aggregateFlows(lines: Pick<FlowLine, 'ticker' | 'postedAt' | 'direction' | 'premium' | 'hedge'>[], now: number): Map<string, FlowAgg> {
  const by = new Map<string, typeof lines>();
  for (const l of lines) {
    const k = l.ticker.toUpperCase();
    const arr = by.get(k);
    if (arr) arr.push(l); else by.set(k, [l]);
  }
  const out = new Map<string, FlowAgg>();
  for (const [k, ls] of by) {
    const d2 = windowOf(ls, now - 2 * DAY_MS), d7 = windowOf(ls, now - 7 * DAY_MS);
    if (d7.n) out.set(k, { n2d: d2.n, net2d: d2.net, n7d: d7.n, net7d: d7.net });
  }
  return out;
}

export function flowAggregates(): Map<string, FlowAgg> {
  if (aggCache && Date.now() - aggCache.at < AGG_TTL_MS) return aggCache.map;
  let map = new Map<string, FlowAgg>();
  try {
    const now = Date.now();
    map = aggregateFlows(recentFlowLines({ since: new Date(now - 7 * DAY_MS).toISOString(), limit: 20_000 }), now);
  } catch { /* tweet feed tables absent: no flow */ }
  aggCache = { at: Date.now(), map };
  return map;
}

/** "202× 197.5C 11/20 $133K" */
export function contractText(l: Pick<FlowLine, 'qty' | 'strike' | 'right' | 'expiry' | 'expiryText' | 'premium'>): string {
  const exp = l.expiry ? `${Number(l.expiry.slice(5, 7))}/${Number(l.expiry.slice(8, 10))}${l.expiry.slice(0, 4) !== new Date().toISOString().slice(0, 4) ? `/${l.expiry.slice(2, 4)}` : ''}` : l.expiryText;
  const prem = l.premium === null ? '' : ` $${l.premium >= 1e6 ? `${(l.premium / 1e6).toFixed(1)}M` : `${Math.round(l.premium / 1e3)}K`}`;
  return `${l.qty.toLocaleString('en-US')}× ${l.strike}${l.right} ${exp}${prem}`;
}
