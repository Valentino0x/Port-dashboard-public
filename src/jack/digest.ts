/**
 * Event digest: one row per symbol for a session, ranked by how much that
 * session's events matter — the "top of today" view. The raw feed prints
 * ~140 events a session across the universe, and severity alone can't sort
 * it: the most common event (screen_enter, ~25/session) also carries the
 * highest severity. Three corrections turn it into a readable list:
 *
 *  - Rarity. Each event type (per screen, for screen events) is weighted by
 *    how often it fires relative to the median type over the base window, so
 *    a golden cross outranks the twentieth 50-day loss of the session.
 *  - Chop. A moving-average or AlphaTrend cross on a symbol that already
 *    crossed the same line twice in the prior 20 sessions is whipsaw, not
 *    news; it keeps a fraction of its weight.
 *  - Confluence. A symbol's events add with diminishing returns, so three
 *    events on one name beat one event on three names without letting a
 *    pile-up of weak ones dominate.
 *
 * Held names are split out into their own section — every one of them with
 * an event shows, regardless of score.
 *
 * The score ranks what's unusual, not what's predictive, and that's deliberate.
 * Replayed over five years (2026-11-04, bar events only), the top 20 beat
 * same-day stocks of similar volatility only about 49-50% of the time, at 5, 10
 * and 20 sessions. Weights calibrated on the event study (event-study.ts) over
 * 2021-24 did no better on 2025-26 than these. Chop crosses did no worse than
 * clean ones either, so that discount is for readability, not edge.
 */
import { getDb } from '../db/schema';
import { positionSymbols, trackedSymbols } from './universe';

/** Sessions of history the rarity base rates are measured over. */
const BASE_WINDOW_SESSIONS = 60;
/** Look-back for whipsaw detection, and how many prior crosses make it chop. */
const CHOP_LOOKBACK_SESSIONS = 20;
const CHOP_MIN_PRIOR = 2;
/** Weight a chop event keeps. */
const CHOP_WEIGHT = 0.3;
/** Rarity multiplier bounds and slope (per doubling of rarity vs the median). */
const RARITY_MIN = 0.6;
const RARITY_MAX = 1.6;
/**
 * Screen events cap lower: a screen is derived from the same price features
 * the bar detectors fire on (joining `new_highs` on the day of a new_high_52w
 * is one fact, not two), and screen_enter already carries the top severity —
 * without this a lone entry into a rare screen outranks real confluence.
 */
const SCREEN_RARITY_MAX = 1.2;
const RARITY_SLOPE = 0.35;
/** Each additional event on a symbol counts this much of the one before it. */
const CONFLUENCE = 0.6;
/** Score added per headline in the last 24h (capped) — context, not a driver. */
const NEWS_BONUS = 0.25;
const NEWS_CAP = 4;

/** Event types that are crosses of a line, by the line they cross. */
const CROSS_FAMILY: Record<string, string> = {
  reclaim_sma50: 'sma50', lose_sma50: 'sma50',
  reclaim_sma200: 'sma200', lose_sma200: 'sma200',
  at_flip_up: 'at', at_flip_down: 'at',
  golden_cross: 'gx', death_cross: 'gx',
};

const isScreenType = (t: string) => t === 'screen_enter' || t === 'screen_exit';

export interface DigestEvent {
  id: number;
  symbol: string;
  type: string;
  /** Screen name for screen events, '' otherwise. */
  key: string;
  severity: number;
  title: string;
  dir: number;
}

export interface DigestItem {
  type: string;
  /** Screen name for screen events, '' otherwise. */
  key: string;
  title: string;
  severity: number;
  dir: number;
  /** severity × rarity × (chop ? CHOP_WEIGHT : 1) */
  weight: number;
  chop: boolean;
}

export interface DigestRow {
  symbol: string;
  score: number;
  /** Net direction of the session's events: 1 bullish, −1 bearish, 0 mixed. */
  dir: number;
  held: boolean;
  news24h: number;
  items: DigestItem[];
}

export interface Digest {
  date: string | null;
  /** Held symbols with events this session, best first. */
  positions: DigestRow[];
  /** Best non-held symbols. */
  top: DigestRow[];
  /** Held symbols not yet in the tracked universe — added automatically within a cycle. */
  untrackedHeld: string[];
  /** Held symbols paused in the Idea Engine universe — left paused on purpose, so no events. */
  pausedHeld: string[];
  totalEvents: number;
  totalSymbols: number;
}

export const rarityKey = (type: string, key: string) => (isScreenType(type) ? `${type}|${key}` : type);

/**
 * type (or type|screen) → rarity multiplier. `counts` are occurrences over
 * the base window; `sessions` is how many sessions each family could have
 * fired on (screen events only exist where screen membership was recorded).
 */
export function rarityWeights(
  counts: { type: string; key: string; n: number }[],
  sessions: { bar: number; screen: number },
): Map<string, number> {
  const freq = new Map<string, number>();
  for (const c of counts) {
    const s = isScreenType(c.type) ? sessions.screen : sessions.bar;
    if (s <= 0) continue;
    const k = rarityKey(c.type, c.key);
    freq.set(k, (freq.get(k) ?? 0) + c.n / s);
  }
  const sorted = [...freq.values()].sort((a, b) => a - b);
  if (sorted.length === 0) return new Map();
  const mid = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  const out = new Map<string, number>();
  for (const [k, f] of freq) {
    const r = 1 + RARITY_SLOPE * Math.log2(median / f);
    const max = k.startsWith('screen_') ? SCREEN_RARITY_MAX : RARITY_MAX;
    out.set(k, Math.min(max, Math.max(RARITY_MIN, r)));
  }
  return out;
}

/**
 * Ids of cross events that are whipsaw: the symbol crossed the same line at
 * least CHOP_MIN_PRIOR times in the look-back before this session.
 */
export function chopIds(today: DigestEvent[], prior: { symbol: string; type: string }[]): Set<number> {
  const priorCount = new Map<string, number>();
  for (const p of prior) {
    const fam = CROSS_FAMILY[p.type];
    if (!fam) continue;
    const k = `${p.symbol}|${fam}`;
    priorCount.set(k, (priorCount.get(k) ?? 0) + 1);
  }
  const out = new Set<number>();
  for (const e of today) {
    const fam = CROSS_FAMILY[e.type];
    if (fam && (priorCount.get(`${e.symbol}|${fam}`) ?? 0) >= CHOP_MIN_PRIOR) out.add(e.id);
  }
  return out;
}

/** Collapse a session's events into one scored row per symbol, best first. */
export function scoreSymbols(
  events: DigestEvent[],
  opts: { rarity: Map<string, number>; chop: Set<number>; news: Map<string, number>; held: Set<string> },
): DigestRow[] {
  const bySym = new Map<string, DigestItem[]>();
  for (const e of events) {
    const chop = opts.chop.has(e.id);
    // A type missing from the base rates is one the window never saw: rare.
    const rarity = opts.rarity.get(rarityKey(e.type, e.key)) ?? (isScreenType(e.type) ? SCREEN_RARITY_MAX : RARITY_MAX);
    const item: DigestItem = {
      type: e.type, key: e.key, title: e.title, severity: e.severity, dir: e.dir, chop,
      weight: e.severity * rarity * (chop ? CHOP_WEIGHT : 1),
    };
    const cur = bySym.get(e.symbol);
    if (cur) cur.push(item); else bySym.set(e.symbol, [item]);
  }

  const rows: DigestRow[] = [];
  for (const [symbol, items] of bySym) {
    items.sort((a, b) => b.weight - a.weight);
    let score = 0;
    let lean = 0;
    items.forEach((it, i) => {
      const w = it.weight * CONFLUENCE ** i;
      score += w;
      lean += it.dir * w;
    });
    const news24h = opts.news.get(symbol) ?? 0;
    score += NEWS_BONUS * Math.min(news24h, NEWS_CAP);
    // Mixed unless one side clearly carries the session.
    const dir = Math.abs(lean) > 0.15 * score ? Math.sign(lean) : 0;
    rows.push({
      symbol,
      score: Math.round(score * 10) / 10,
      dir,
      held: opts.held.has(symbol),
      news24h,
      items: items.map((it) => ({ ...it, weight: Math.round(it.weight * 100) / 100 })),
    });
  }
  return rows.sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
}

// ── DB-backed digest ─────────────────────────────────────────────────────────

/** Distinct event dates up to and including `date`, newest first. */
function sessionsUpTo(date: string, n: number): string[] {
  return (getDb().prepare('SELECT DISTINCT date FROM jack_events WHERE date <= ? ORDER BY date DESC LIMIT ?')
    .all(date, n) as { date: string }[]).map((r) => r.date);
}

export async function eventDigest(opts: { date?: string | null; limit?: number } = {}): Promise<Digest> {
  const db = getDb();
  const date = opts.date
    ?? (db.prepare('SELECT MAX(date) AS d FROM jack_events').get() as { d: string | null }).d;
  const held = new Set(await positionSymbols());
  const tracked = new Set(trackedSymbols());
  const paused = new Set((db.prepare('SELECT ticker FROM idea_universe WHERE active = 0').all() as { ticker: string }[]).map((r) => r.ticker));
  const notTracked = [...held].filter((s) => !tracked.has(s)).sort();
  const untrackedHeld = notTracked.filter((s) => !paused.has(s));
  const pausedHeld = notTracked.filter((s) => paused.has(s));
  if (!date) return { date: null, positions: [], top: [], untrackedHeld, pausedHeld, totalEvents: 0, totalSymbols: 0 };

  const rawToday = db.prepare(`
    SELECT id, symbol, type, key, severity, title, data_json FROM jack_events WHERE date = ?
  `).all(date) as { id: number; symbol: string; type: string; key: string; severity: number; title: string; data_json: string | null }[];
  const today: DigestEvent[] = rawToday.map((r) => {
    let dir = 0;
    try { dir = Number((r.data_json ? JSON.parse(r.data_json) : {}).dir) || 0; } catch { /* malformed payload */ }
    return { id: r.id, symbol: r.symbol, type: r.type, key: r.key, severity: r.severity, title: r.title, dir };
  });

  // Rarity: per-type frequency over the base window ending at `date`.
  const window = sessionsUpTo(date, BASE_WINDOW_SESSIONS);
  const from = window[window.length - 1];
  const counts = db.prepare(`
    SELECT type, key, COUNT(*) AS n FROM jack_events WHERE date >= ? AND date <= ? GROUP BY type, key
  `).all(from, date) as { type: string; key: string; n: number }[];
  const fam = db.prepare(`
    SELECT COUNT(DISTINCT CASE WHEN type IN ('screen_enter','screen_exit') THEN NULL ELSE date END) AS bar,
           COUNT(DISTINCT CASE WHEN type IN ('screen_enter','screen_exit') THEN date END) AS screen
    FROM jack_events WHERE date >= ? AND date <= ?
  `).get(from, date) as { bar: number; screen: number };
  const rarity = rarityWeights(counts, fam);

  // Chop: same-line crosses in the look-back before `date`.
  const lookback = sessionsUpTo(date, CHOP_LOOKBACK_SESSIONS + 1).slice(1);
  const prior = lookback.length
    ? db.prepare(`
        SELECT symbol, type FROM jack_events
        WHERE date >= ? AND date < ? AND type IN (${Object.keys(CROSS_FAMILY).map(() => '?').join(',')})
      `).all(lookback[lookback.length - 1], date, ...Object.keys(CROSS_FAMILY)) as { symbol: string; type: string }[]
    : [];
  const chop = chopIds(today, prior);

  // Headlines in the last 24h per symbol (the news prefetcher keeps these warm).
  const since = new Date(Date.now() - 86_400_000).toISOString();
  const news = new Map((db.prepare(`
    SELECT t.symbol, COUNT(*) AS n FROM jack_news n JOIN jack_news_tickers t ON t.news_id = n.id
    WHERE n.published_at >= ? GROUP BY t.symbol
  `).all(since) as { symbol: string; n: number }[]).map((r) => [r.symbol, r.n]));

  const rows = scoreSymbols(today, { rarity, chop, news, held });
  const limit = Math.min(Math.max(opts.limit ?? 15, 1), 100);
  return {
    date,
    positions: rows.filter((r) => r.held),
    top: rows.filter((r) => !r.held).slice(0, limit),
    untrackedHeld,
    pausedHeld,
    totalEvents: today.length,
    totalSymbols: rows.length,
  };
}
