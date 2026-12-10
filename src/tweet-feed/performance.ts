/**
 * Phase 6 — the "is there alpha?" read side. Joins flow lines to their
 * outcomes (outcomes.ts) and the panel's filters, computes each row's
 * returns for the chosen entry basis and return kind, and aggregates them
 * into the spec's slices: by source, side, right, direction, premium
 * bucket, days-to-expiry bucket, ticker (top 20 by count) and cross-source
 * confirmation. Every cell carries its N — the panel greys out N < 10.
 *
 * Headline metric per row:
 *   underlying → excess return: the direction-adjusted underlying return minus
 *                SPY's direction-adjusted return over the same sessions;
 *   option     → the contract's return from the buyer's side (sign-flipped for
 *                sellers); no benchmark.
 * Entry basis at_post uses the entry-session close (the posted fill price for
 * options); next_open the next session's open. Horizon prices are shared.
 */
import { getDb } from '../db/schema';
import { confirmedIds } from './confirm';
import type { FlowRow } from './db';
import { adjReturn, HORIZON_KEYS, type HorizonKey, type OutcomeRow } from './outcomes';
import { SourceError } from './poller';
import { parseBound, parseSources, str } from './queries';

export type Basis = 'at_post' | 'next_open';
export type ReturnKind = 'underlying' | 'option';

export interface PerfFilters {
  /** Handles (any case); empty = every source. */
  sources: string[];
  basis: Basis;
  excludeHedge: boolean;
  returns: ReturnKind;
  /** ISO bounds on posted_at. */
  from: string | null;
  to: string | null;
  /** Horizon the best/worst lists rank on. */
  rank: HorizonKey;
  /** Rows in each of the best and worst lists. */
  top: number;
}

export const DEFAULT_TOP = 10;
export const MAX_TOP = 50;

export function parsePerfFilters(q: Record<string, unknown>): PerfFilters {
  const basis = (str(q, 'basis') ?? 'at_post') as Basis;
  if (basis !== 'at_post' && basis !== 'next_open') throw new SourceError(400, "basis must be 'at_post' or 'next_open'");
  const returns = (str(q, 'returns') ?? 'underlying') as ReturnKind;
  if (returns !== 'underlying' && returns !== 'option') throw new SourceError(400, "returns must be 'underlying' or 'option'");
  const hedgeRaw = str(q, 'exclude_hedge')?.toLowerCase() ?? null;
  if (hedgeRaw !== null && !['0', '1', 'true', 'false'].includes(hedgeRaw)) throw new SourceError(400, 'exclude_hedge must be 0 or 1');
  const rank = (str(q, 'rank') ?? '20d') as HorizonKey;
  if (!HORIZON_KEYS.includes(rank)) throw new SourceError(400, `rank must be one of ${HORIZON_KEYS.join(', ')}`);
  const topRaw = str(q, 'top');
  const top = topRaw === null ? DEFAULT_TOP : Number(topRaw);
  if (!Number.isInteger(top) || top < 1) throw new SourceError(400, 'top must be a positive whole number');
  return {
    sources: parseSources(str(q, 'source')),
    basis,
    excludeHedge: hedgeRaw === '1' || hedgeRaw === 'true',
    returns,
    from: parseBound(str(q, 'from'), false),
    to: parseBound(str(q, 'to'), true),
    rank,
    top: Math.min(top, MAX_TOP),
  };
}

// ── Rows ───────────────────────────────────────────────────────────────────

type OutcomeCols = Omit<OutcomeRow, 'flow_alert_id'>;

/** A flow line joined to its source, tweet and outcome (outcome columns null when the job hasn't reached it). */
export interface JoinedRow extends FlowRow {
  handle: string;
  url: string;
  outcome: OutcomeCols | null;
}

/** One row as the panel's best/worst list shows it. */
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
  /** Calendar days from the entry session to expiry; null without an expiry. */
  dte: number | null;
  /** The entry price the basis uses (underlying or option mark). */
  entry: number | null;
  /** The headline metric per horizon (excess for underlying, return for option). */
  r: Record<HorizonKey, number | null>;
  /** Direction-adjusted raw return per horizon (underlying mode); same as r for options. */
  raw: Record<HorizonKey, number | null>;
}

const EMPTY: Record<HorizonKey, number | null> = { '1d': null, '5d': null, '20d': null, expiry: null };

/** Per-row returns for a basis and return kind. Pure. */
export function rowReturns(
  flow: Pick<FlowRow, 'direction' | 'side'>,
  o: OutcomeCols,
  basis: Basis,
  kind: ReturnKind,
): { entry: number | null; r: Record<HorizonKey, number | null>; raw: Record<HorizonKey, number | null> } {
  const r: Record<HorizonKey, number | null> = { ...EMPTY };
  const raw: Record<HorizonKey, number | null> = { ...EMPTY };
  if (kind === 'option') {
    const sign: 1 | -1 = flow.side === 'seller' ? -1 : 1;
    // A posted fill price exists for every flow; without the contract's bars it can never produce a return.
    const entry = o.opt_bars !== 1 ? null : basis === 'at_post' ? o.opt_entry_mark : o.opt_entry_mark_next_open;
    for (const k of HORIZON_KEYS) {
      const mark = o[`opt_mark_${k}` as keyof OutcomeCols] as number | null;
      r[k] = adjReturn(entry, mark, sign);
      raw[k] = r[k];
    }
    return { entry, r, raw };
  }
  const sign: 1 | -1 = flow.direction === 'bearish' ? -1 : 1;
  const entry = basis === 'at_post' ? o.entry_px : o.entry_px_next_open;
  const spyEntry = basis === 'at_post' ? o.spy_entry_px : o.spy_entry_px_next_open;
  for (const k of HORIZON_KEYS) {
    const px = o[`px_${k}` as keyof OutcomeCols] as number | null;
    const spy = o[`spy_px_${k}` as keyof OutcomeCols] as number | null;
    const ret = adjReturn(entry, px, sign);
    const spyRet = adjReturn(spyEntry, spy, sign);
    raw[k] = ret;
    r[k] = ret !== null && spyRet !== null ? ret - spyRet : null;
  }
  return { entry, r, raw };
}

/** Calendar days between two YYYY-MM-DD dates. */
export function calendarDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const OUTCOME_COLUMNS = [
  'entry_session', 'next_session', 'expiry_session', 'entry_px', 'entry_px_next_open',
  'px_1d', 'px_5d', 'px_20d', 'px_expiry', 'ret_1d', 'ret_5d', 'ret_20d', 'ret_expiry',
  'spy_entry_px', 'spy_entry_px_next_open', 'spy_px_1d', 'spy_px_5d', 'spy_px_20d', 'spy_px_expiry',
  'spy_ret_1d', 'spy_ret_5d', 'spy_ret_20d', 'spy_ret_expiry', 'excess_1d', 'excess_5d', 'excess_20d', 'excess_expiry',
  'opt_entry_mark', 'opt_entry_mark_next_open', 'opt_mark_1d', 'opt_mark_5d', 'opt_mark_20d', 'opt_mark_expiry',
  'opt_ret_1d', 'opt_ret_5d', 'opt_ret_20d', 'opt_ret_expiry', 'opt_bars', 'hedge_flag', 'next_due', 'error',
] as const;

/** Flow lines in the filters' sources and dates, each with its outcome when one exists. */
export function loadJoinedRows(f: Pick<PerfFilters, 'sources' | 'from' | 'to'>): JoinedRow[] {
  const params: Record<string, unknown> = {};
  const where: string[] = [];
  if (f.sources.length) {
    where.push(`s.handle IN (${f.sources.map((_, i) => `@h${i}`).join(', ')})`);
    f.sources.forEach((h, i) => { params[`h${i}`] = h; });
  }
  if (f.from) { where.push('f.posted_at >= @from'); params.from = f.from; }
  if (f.to) { where.push('f.posted_at <= @to'); params.to = f.to; }
  const rows = getDb().prepare(`
    SELECT f.*, s.handle, t.url, ${OUTCOME_COLUMNS.map((c) => `o.${c} AS o_${c}`).join(', ')}
    FROM flow_alerts f
    JOIN feed_sources s ON s.id = f.source_id
    JOIN tweets t ON t.id = f.tweet_id
    LEFT JOIN flow_outcomes o ON o.flow_alert_id = f.id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY f.posted_at, f.id
  `).all(params) as Record<string, unknown>[];
  return rows.map((r) => {
    const outcome: Record<string, unknown> = {};
    for (const c of OUTCOME_COLUMNS) outcome[c] = r[`o_${c}`];
    const base: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) if (!k.startsWith('o_')) base[k] = v;
    return { ...base, outcome: r.o_entry_session === null || r.o_entry_session === undefined ? null : (outcome as unknown as OutcomeCols) } as JoinedRow;
  });
}

// ── Aggregation ────────────────────────────────────────────────────────────

export interface Stat {
  n: number;
  mean: number | null;
  median: number | null;
}

export interface Cell {
  key: string;
  label: string;
  /** Rows in the cell with an entry price. */
  n: number;
  /** Share of rows with the 5-session metric above zero, over the rows that have it. */
  hit: { n: number; rate: number | null };
  h: Record<HorizonKey, Stat>;
}

export function stat(values: (number | null)[]): Stat {
  const xs = values.filter((v): v is number => v !== null && Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return { n: 0, mean: null, median: null };
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const mid = xs.length >> 1;
  const median = xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
  return { n: xs.length, mean, median };
}

export function cellOf(key: string, label: string, rows: PerfRow[]): Cell {
  const h = {} as Record<HorizonKey, Stat>;
  for (const k of HORIZON_KEYS) h[k] = stat(rows.map((r) => r.r[k]));
  const five = rows.map((r) => r.r['5d']).filter((v): v is number => v !== null);
  return {
    key, label, n: rows.length,
    hit: { n: five.length, rate: five.length ? five.filter((v) => v > 0).length / five.length : null },
    h,
  };
}

export const PREMIUM_BUCKETS: { key: string; label: string; min: number; max: number }[] = [
  { key: 'lt250k', label: '< $250K', min: 0, max: 250_000 },
  { key: '250k-1m', label: '$250K–1M', min: 250_000, max: 1_000_000 },
  { key: '1m-5m', label: '$1–5M', min: 1_000_000, max: 5_000_000 },
  { key: 'gt5m', label: '> $5M', min: 5_000_000, max: Infinity },
];

export function premiumBucket(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return 'unknown';
  return PREMIUM_BUCKETS.find((b) => usd >= b.min && usd < b.max)?.key ?? 'unknown';
}

export const DTE_BUCKETS: { key: string; label: string; min: number; max: number }[] = [
  { key: 'lt7', label: '< 7 days', min: -Infinity, max: 7 },
  { key: '7-30', label: '7–30 days', min: 7, max: 30 },
  { key: '30-90', label: '30–90 days', min: 30, max: 90 },
  { key: 'gt90', label: '> 90 days', min: 90, max: Infinity },
];

export function dteBucket(dte: number | null): string {
  if (dte === null || !Number.isFinite(dte)) return 'unknown';
  return DTE_BUCKETS.find((b) => dte >= b.min && dte < b.max)?.key ?? 'unknown';
}

function groupBy(rows: PerfRow[], key: (r: PerfRow) => string): Map<string, PerfRow[]> {
  const out = new Map<string, PerfRow[]>();
  for (const r of rows) {
    const k = key(r);
    const g = out.get(k);
    if (g) g.push(r);
    else out.set(k, [r]);
  }
  return out;
}

function cells(rows: PerfRow[], key: (r: PerfRow) => string, label: (k: string) => string, order?: string[]): Cell[] {
  const groups = groupBy(rows, key);
  const keys = order
    ? order.filter((k) => groups.has(k)).concat([...groups.keys()].filter((k) => !order.includes(k)).sort())
    : [...groups.keys()].sort((a, b) => groups.get(b)!.length - groups.get(a)!.length || a.localeCompare(b));
  return keys.map((k) => cellOf(k, label(k), groups.get(k)!));
}

export const TOP_TICKERS = 20;

export interface Slices {
  source: Cell[];
  side: Cell[];
  right: Cell[];
  direction: Cell[];
  premium: Cell[];
  dte: Cell[];
  ticker: Cell[];
  confirmed: Cell[];
}

export interface Coverage {
  /** Flow lines in the filters (hedge exclusion applied). */
  flows: number;
  /** With an outcome row. */
  withOutcome: number;
  /** With an entry price for the basis — the rows the stats use. */
  tracked: number;
  /** Rows with each horizon's metric. */
  horizons: Record<HorizonKey, number>;
  /** Flows waiting on a future session / with a recorded data error. */
  pending: number;
  errored: number;
  /** Rows whose contract has daily bars (the option view's reach). */
  optionTracked: number;
  hedgeFlagged: number;
}

export interface Performance {
  filters: PerfFilters;
  summary: Cell;
  slices: Slices;
  best: PerfRow[];
  worst: PerfRow[];
  coverage: Coverage;
}

/** Turn joined rows into panel rows (only rows with an outcome), marking cross-source confirmation. */
export function perfRows(joined: JoinedRow[], f: Pick<PerfFilters, 'basis' | 'returns'>, confirmed: Set<number>): PerfRow[] {
  const out: PerfRow[] = [];
  for (const j of joined) {
    if (!j.outcome) continue;
    const { entry, r, raw } = rowReturns(j, j.outcome, f.basis, f.returns);
    out.push({
      id: j.id, tweet_id: j.tweet_id, handle: j.handle, url: j.url, ticker: j.ticker, right: j.right, side: j.side,
      direction: j.direction, strike: j.strike, expiry_date: j.expiry_date, premium_usd: j.premium_usd, price: j.price,
      posted_at: j.posted_at, entry_session: j.outcome.entry_session, hedge_flag: j.outcome.hedge_flag,
      confirmed: confirmed.has(j.id),
      dte: j.expiry_date ? calendarDays(j.outcome.entry_session, j.expiry_date) : null,
      entry, r, raw,
    });
  }
  return out;
}

export function aggregate(rows: PerfRow[], f: Pick<PerfFilters, 'rank' | 'top'>): { summary: Cell; slices: Slices; best: PerfRow[]; worst: PerfRow[] } {
  const tracked = rows.filter((r) => r.entry !== null);
  const summary = cellOf('all', 'All flows', tracked);
  const slices: Slices = {
    source: cells(tracked, (r) => r.handle, (k) => `@${k}`),
    side: cells(tracked, (r) => r.side, (k) => (k === 'buyer' ? 'Buyers' : 'Sellers'), ['buyer', 'seller']),
    right: cells(tracked, (r) => r.right, (k) => (k === 'C' ? 'Calls' : 'Puts'), ['C', 'P']),
    direction: cells(tracked, (r) => r.direction, (k) => (k === 'bullish' ? 'Bullish' : 'Bearish'), ['bullish', 'bearish']),
    premium: cells(tracked, (r) => premiumBucket(r.premium_usd), (k) => PREMIUM_BUCKETS.find((b) => b.key === k)?.label ?? 'Unknown', PREMIUM_BUCKETS.map((b) => b.key)),
    dte: cells(tracked, (r) => dteBucket(r.dte), (k) => DTE_BUCKETS.find((b) => b.key === k)?.label ?? 'Unknown', DTE_BUCKETS.map((b) => b.key)),
    ticker: cells(tracked, (r) => r.ticker, (k) => `$${k}`).slice(0, TOP_TICKERS),
    confirmed: cells(tracked, (r) => (r.confirmed ? 'confirmed' : 'single'), (k) => (k === 'confirmed' ? 'Confirmed by another source' : 'One source'), ['confirmed', 'single']),
  };
  const ranked = tracked.filter((r) => r.r[f.rank] !== null).sort((a, b) => b.r[f.rank]! - a.r[f.rank]!);
  const best = ranked.slice(0, f.top);
  const worst = ranked.slice(Math.max(f.top, ranked.length - f.top)).reverse();
  return { summary, slices, best, worst };
}

/** The whole panel payload for a set of filters. */
export function performance(f: PerfFilters): Performance {
  // Confirmation is cross-source, so it is judged over every source in the date range, then applied to the filtered rows.
  const all = loadJoinedRows({ sources: [], from: f.from, to: f.to });
  const confirmed = confirmedIds(all);
  const wanted = new Set(f.sources.map((h) => h.toLowerCase()));
  const joined = all
    .filter((j) => !wanted.size || wanted.has(j.handle.toLowerCase()))
    .filter((j) => !f.excludeHedge || !j.outcome || j.outcome.hedge_flag === 0);
  const rows = perfRows(joined, f, confirmed);
  const tracked = rows.filter((r) => r.entry !== null);
  const horizons = {} as Record<HorizonKey, number>;
  for (const k of HORIZON_KEYS) horizons[k] = tracked.filter((r) => r.r[k] !== null).length;
  const coverage: Coverage = {
    flows: joined.length,
    withOutcome: rows.length,
    tracked: tracked.length,
    horizons,
    pending: joined.filter((j) => !j.outcome || j.outcome.next_due !== null).length,
    errored: joined.filter((j) => j.outcome?.error).length,
    optionTracked: joined.filter((j) => j.outcome?.opt_bars === 1).length,
    hedgeFlagged: joined.filter((j) => j.outcome?.hedge_flag === 1).length,
  };
  return { filters: f, ...aggregate(rows, f), coverage };
}
