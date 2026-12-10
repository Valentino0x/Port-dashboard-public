/**
 * Automatic journal context for round trips: what was true when each trade
 * was opened, computed from data the dashboard already holds, so nothing has
 * to be typed for the Edge view to slice real-money results by it.
 *
 *   behavior — from the trader's own fills, across every account: ET time of
 *              the first entry, whether it came within 30 min of a losing
 *              close, whether the name was re-entered after the trip's own
 *              losing close that day, entry # of the day, realized day P&L
 *              at entry, first-fill size vs the usual for the asset type.
 *   chart    — the underlying's daily bars (idea_bars) at the last session
 *              BEFORE the entry date: trend (SMA 50/200), distance from the
 *              10 EMA in ATRs, 20-session RS vs SPY, the entry day's gap,
 *              and a pattern label. Direction-aware: for a bearish trade
 *              "extended" and "leading" mean extended/leading downward.
 *   market   — SPY vs its 50-day and the VIX close, same session.
 *   signals  — an Idea Engine hit in the 7 days before entry, the JACK
 *              screens the name was in, a tweet-feed flow line on it in the
 *              48 hours before the first entry.
 *
 * No look-ahead: chart and market use the prior completed session; the gap
 * uses the entry day's open only when the entry came after 9:30 ET; an idea
 * scanned on the entry date (8 PM ET) is not counted. Signals recorded only
 * from some date (ideas, screens, flow) report "not covered" before it, so a
 * trade from before the feed existed never reads as "no flow".
 */
import { getDb } from './schema';
import { DailyBar } from '../ideas/types';
import { atr, ema, highest, lowest, sma } from '../jack/indicators';
import { etClock } from '../util/market-hours';
import { buildRoundTrips, groupLots, tripKeyOf, tripSetupOf, LotRow, RoundTrip } from './round-trips';
import { etYear, yearBounds } from './queries';

export type Session = 'pre' | 'open' | 'morning' | 'midday' | 'afternoon' | 'close' | 'after';
export type Pattern = 'breakout' | 'pullback' | 'extended' | 'counter-trend' | 'trend' | 'choppy';
export type Bias = 'bullish' | 'bearish';

export interface TripBehavior {
  /** ET date + minutes after midnight of the first opening fill; null without fill times. */
  entryEt: { date: string; minutes: number } | null;
  /** The first entry came within 30 min after a losing close (any account, any name). */
  afterLoss: boolean | null;
  /** Added to the name again after one of this trip's own losing closes that same ET day (re-entry after a stop-out). */
  reentryAfterLoss: boolean | null;
  /** Realized P&L of those re-entry lots alone — the trip's P&L also holds the stop-out that came before them. */
  reentryPnl: number | null;
  /** Opening fills that ET day across all accounts, up to and including this trip's first. */
  entryOfDay: number | null;
  /** Realized P&L of closes earlier that ET day, before the first entry, all accounts. */
  dayPnlAtEntry: number | null;
  /** How many closes that sum covers; 0 = nothing closed yet that day. */
  closesBefore: number | null;
  /** First fill's cost basis, for the size comparison. */
  initialCost: number | null;
  /** Side of the first opening fill — the trade's direction when the trip later flipped. */
  firstSide: 'long' | 'short' | null;
}

export interface TripChart {
  /** The bar the context was read from (last session before the entry date). */
  session: string;
  trend: 'up' | 'down' | 'mixed';
  withTrend: 'with' | 'against' | 'mixed' | null;
  /** (close − EMA10) / ATR14, signed in the trade's direction. */
  extensionAtr: number | null;
  /** Entry day's open vs the prior close (%), signed in the trade's direction; null before 9:30 or without the bar. */
  gapPct: number | null;
  /** 20-session return minus SPY's (percentage points), signed in the trade's direction. */
  rsVsSpy: number | null;
  /** The prior close sat within 2% of the 20-session extreme in the trade's direction. */
  nearExtreme: boolean | null;
  pattern: Pattern | null;
}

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
  entryEt: TripBehavior['entryEt'];
  session: Session | null;
  weekday: string;
  afterLoss: boolean | null;
  reentryAfterLoss: boolean | null;
  reentryPnl: number | null;
  entryOfDay: number | null;
  dayPnlAtEntry: number | null;
  closesBefore: number | null;
  /** First fill's cost / the median first fill for the asset type this year. */
  sizeVsUsual: number | null;
  bias: Bias | null;
  chart: TripChart | null;
  market: { spyAbove50: boolean | null; vix: number | null } | null;
  idea: { id: number; setupName: string; scanDate: string } | null;
  ideaCovered: boolean;
  /** JACK screens the name was in at the prior session; null when no membership was recorded that session. */
  screens: string[] | null;
  flow: NearbyFlow | null;
  flowCovered: boolean;
}

export interface ContextCoverage {
  ideasFrom: string | null;
  screensFrom: string | null;
  flowFrom: string | null;
}

const LOSS_WINDOW_MS = 30 * 60_000;
const FLOW_WINDOW_MS = 48 * 3_600_000;
const IDEA_WINDOW_DAYS = 7;
const OPEN_MIN = 9 * 60 + 30;

/** Session bucket of an ET clock time (minutes after midnight). */
export function sessionOf(minutes: number): Session {
  if (minutes < OPEN_MIN) return 'pre';
  if (minutes < 10 * 60) return 'open';
  if (minutes < 11 * 60 + 30) return 'morning';
  if (minutes < 14 * 60) return 'midday';
  if (minutes < 15 * 60 + 30) return 'afternoon';
  if (minutes < 16 * 60) return 'close';
  return 'after';
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const weekdayOf = (ymd: string) => WEEKDAYS[new Date(`${ymd}T12:00:00Z`).getUTCDay()];

/** Which way the trade makes money: equities/futures by side; options by right × side. */
export function biasOf(symbol: string, assetType: string, side: RoundTrip['side']): Bias | null {
  if (side !== 'long' && side !== 'short') return null;
  if (assetType === 'option') {
    const m = /^\S+\s+\d{6}([CP])/.exec(symbol);
    if (!m) return null;
    const bullish = (m[1] === 'C') === (side === 'long');
    return bullish ? 'bullish' : 'bearish';
  }
  return side === 'long' ? 'bullish' : 'bearish';
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Greatest index i with sorted[i] < x, or −1. */
function lastBelow(sorted: number[], x: number): number {
  let lo = 0, hi = sorted.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < x) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Index of the last date strictly before `date` (dates ascending), or −1. */
function lastDateBefore(dates: string[], date: string): number {
  let lo = 0, hi = dates.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] < date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * Behavior per lot group, from the whole set of lots (every account): the
 * timeline of opening fills and closes. A "close" is one closing fill —
 * the lots it closed share a close time and their P&L is summed.
 *
 * `timeline` is the lots the day's opens and closes are read from; by default
 * the groups' own. A year's trips pass a wider set: a trip opened December 30
 * and closed in January must still count that day's other opens and closes,
 * whose lots closed in the year before (and a December trip, opens on its day
 * whose lots closed in January).
 */
export function behaviorFor(groups: LotRow[][], timeline: LotRow[] = groups.flat()): Map<string, TripBehavior> {
  const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
  const closes = new Map<string, { t: number; pnl: number }>();
  const opens = new Map<string, number>();
  for (const l of timeline) {
    const ct = ms(l.close_time);
    if (Number.isFinite(ct)) {
      const k = `${l.account_id}|${l.symbol}|${l.close_time}`;
      const c = closes.get(k) ?? closes.set(k, { t: ct, pnl: 0 }).get(k)!;
      c.pnl += l.realized_pnl;
    }
    const ot = ms(l.open_time);
    if (Number.isFinite(ot)) opens.set(`${l.account_id}|${l.symbol}|${l.open_time}`, ot);
  }
  const dateOf = new Map<number, string>();
  const etDate = (t: number) => dateOf.get(t) ?? dateOf.set(t, etClock(new Date(t)).ymd).get(t)!;

  const closeEvents = [...closes.values()].sort((a, b) => a.t - b.t);
  const lossTimes = closeEvents.filter((c) => c.pnl < 0).map((c) => c.t);
  const closesByDay = new Map<string, { t: number[]; cum: number[] }>();
  for (const c of closeEvents) {
    const d = closesByDay.get(etDate(c.t)) ?? closesByDay.set(etDate(c.t), { t: [], cum: [] }).get(etDate(c.t))!;
    d.cum.push((d.cum[d.cum.length - 1] ?? 0) + c.pnl);
    d.t.push(c.t);
  }
  const opensByDay = new Map<string, number[]>();
  for (const t of opens.values()) (opensByDay.get(etDate(t)) ?? opensByDay.set(etDate(t), []).get(etDate(t))!).push(t);
  for (const ts of opensByDay.values()) ts.sort((a, b) => a - b);

  const out = new Map<string, TripBehavior>();
  for (const g of groups) {
    const times = [...new Set(g.map((l) => ms(l.open_time)).filter(Number.isFinite))].sort((a, b) => a - b);
    if (!times.length) {
      out.set(tripKeyOf(g), { entryEt: null, afterLoss: null, reentryAfterLoss: null, reentryPnl: null, entryOfDay: null, dayPnlAtEntry: null, closesBefore: null, initialCost: null, firstSide: null });
      continue;
    }
    const first = times[0];
    const clock = etClock(new Date(first));
    const li = lastBelow(lossTimes, first);
    const afterLoss = li >= 0 && first - lossTimes[li] <= LOSS_WINDOW_MS;
    // This trip's own losing closes (one per closing fill), then any later opening fill the same ET day.
    const own = new Map<string, number>();
    for (const l of g) if (l.close_time) own.set(l.close_time, (own.get(l.close_time) ?? 0) + l.realized_pnl);
    const ownLosses = [...own.entries()].filter(([, p]) => p < 0).map(([iso]) => Date.parse(iso)).filter(Number.isFinite);
    const isReentry = (t: number) => ownLosses.some((c) => c < t && etDate(c) === etDate(t));
    const reentryLots = g.filter((l) => { const t = ms(l.open_time); return Number.isFinite(t) && t > first && isReentry(t); });
    const reentryAfterLoss = reentryLots.length > 0;
    const dayOpens = opensByDay.get(clock.ymd) ?? [];
    const entryOfDay = lastBelow(dayOpens, first) + 2; // fills strictly before + this one
    const day = closesByDay.get(clock.ymd);
    const j = day ? lastBelow(day.t, first) : -1;
    const firstLots = g.filter((l) => ms(l.open_time) === first);
    const initialCost = firstLots.reduce((s, l) => s + Math.abs(l.cost_basis), 0);
    const fs = firstLots.find((l) => l.side === 'long' || l.side === 'short')?.side;
    out.set(tripKeyOf(g), {
      entryEt: { date: clock.ymd, minutes: clock.minutes },
      afterLoss,
      reentryAfterLoss,
      reentryPnl: reentryAfterLoss ? reentryLots.reduce((s, l) => s + l.realized_pnl, 0) : 0,
      entryOfDay,
      dayPnlAtEntry: j >= 0 ? day!.cum[j] : 0,
      closesBefore: j + 1,
      initialCost: initialCost > 0 ? initialCost : null,
      firstSide: fs === 'long' || fs === 'short' ? fs : null,
    });
  }
  return out;
}

// ── Daily chart at entry ──

export interface Series {
  dates: string[];
  open: number[];
  close: number[];
  ema10: number[];
  sma50: number[];
  sma200: number[];
  atr14: number[];
  hi20: number[];
  lo20: number[];
}

export function prepSeries(bars: DailyBar[]): Series {
  const close = bars.map((b) => b.close);
  return {
    dates: bars.map((b) => b.date),
    open: bars.map((b) => b.open),
    close,
    ema10: ema(close, 10),
    sma50: sma(close, 50),
    sma200: sma(close, 200),
    atr14: atr(bars, 14),
    hi20: highest(bars.map((b) => b.high), 20),
    lo20: lowest(bars.map((b) => b.low), 20),
  };
}

const fin = (x: number) => Number.isFinite(x);

/** Pattern label from the direction-aware chart readings. First match wins. */
export function classifyPattern(c: { withTrend: TripChart['withTrend']; extensionAtr: number | null; nearExtreme: boolean | null }): Pattern | null {
  if (c.withTrend === null) return null;
  if (c.withTrend === 'against') return 'counter-trend';
  if (c.nearExtreme) return 'breakout';
  if (c.extensionAtr != null && c.extensionAtr > 2) return 'extended';
  if (c.withTrend === 'with' && c.extensionAtr != null && c.extensionAtr >= -1 && c.extensionAtr <= 0.75) return 'pullback';
  return c.withTrend === 'with' ? 'trend' : 'choppy';
}

/**
 * The chart at the last session before `openDate`. `entryMinutes` is the ET
 * clock of the first entry (null when unknown) and only gates the gap.
 */
export function chartAt(s: Series, spy: Series | null, openDate: string, entryMinutes: number | null, bias: Bias | null): TripChart | null {
  const i = lastDateBefore(s.dates, openDate);
  if (i < 0 || !fin(s.sma50[i])) return null;
  const c = s.close[i];
  const s50 = s.sma50[i];
  const s200 = s.sma200[i];
  const trend: TripChart['trend'] = fin(s200)
    ? (c > s50 && s50 > s200 ? 'up' : c < s50 && s50 < s200 ? 'down' : 'mixed')
    : (c > s50 ? 'up' : 'down');
  const sign = bias === 'bullish' ? 1 : bias === 'bearish' ? -1 : 0;
  const withTrend: TripChart['withTrend'] = !sign ? null
    : trend === 'mixed' ? 'mixed'
      : (trend === 'up') === (sign > 0) ? 'with' : 'against';
  const extensionAtr = sign && fin(s.ema10[i]) && fin(s.atr14[i]) && s.atr14[i] > 0 ? (sign * (c - s.ema10[i])) / s.atr14[i] : null;
  let gapPct: number | null = null;
  if (sign && entryMinutes != null && entryMinutes >= OPEN_MIN && s.dates[i + 1] === openDate && c > 0) {
    gapPct = sign * (s.open[i + 1] / c - 1) * 100;
  }
  let rsVsSpy: number | null = null;
  if (sign && spy && i >= 20) {
    const j = lastDateBefore(spy.dates, openDate);
    if (j >= 20 && s.close[i - 20] > 0 && spy.close[j - 20] > 0) {
      rsVsSpy = sign * ((c / s.close[i - 20] - 1) - (spy.close[j] / spy.close[j - 20] - 1)) * 100;
    }
  }
  const nearExtreme = !sign ? null
    : sign > 0 ? (fin(s.hi20[i]) ? c >= 0.98 * s.hi20[i] : null)
      : (fin(s.lo20[i]) ? c <= 1.02 * s.lo20[i] : null);
  return {
    session: s.dates[i], trend, withTrend, extensionAtr, gapPct, rsVsSpy, nearExtreme,
    pattern: classifyPattern({ withTrend, extensionAtr, nearExtreme }),
  };
}

// ── Assembly from the database (memoized per year) ──

interface Cached { fp: string; contexts: Map<string, TripContext>; coverage: ContextCoverage }
const cache = new Map<number, Cached>();

function fingerprint(): string {
  const db = getDb();
  const one = (sql: string) => {
    try { return String(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0] ?? ''); } catch { return ''; }
  };
  return [
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) || ':' || COALESCE(MAX(created_at), '') FROM closed_trades`),
    one(`SELECT MAX(date) FROM idea_bars WHERE symbol = 'SPY'`),
    // A split heal rewrites old bars (src/ideas/bars.ts); the persisted log sees one from any process.
    one(`SELECT COALESCE(MAX(id), 0) FROM idea_bar_heals`),
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM idea_hits`),
    one(`SELECT COUNT(*) || ':' || COALESCE(MAX(date), '') FROM jack_screen_members`),
    one(`SELECT COUNT(*) FROM flow_alerts`),
  ].join('|');
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

function safeAll<T>(sql: string, ...params: unknown[]): T[] {
  try { return getDb().prepare(sql).all(...params) as T[]; } catch { return []; }
}

function compute(year: number): Cached {
  const db = getDb();
  // The year's trips: lots closed in the year, both ends bounded (closed_trades
  // holds more than one year from 2027 on) — the same lots getRoundTrips
  // reads, so trip keys match.
  const { from: yFrom, to: yTo } = yearBounds(year);
  const lots = db.prepare('SELECT * FROM closed_trades WHERE close_date >= ? AND close_date <= ?').all(yFrom, yTo) as LotRow[];
  const trips = new Map(buildRoundTrips(lots).map((t) => [t.key, t]));
  // The day timeline behind entry #, day P&L at entry and "after a loss":
  // every lot opened or closed on the days the year's trips were entered,
  // including ones closed in the year before or after (stored dates are UTC,
  // hence a day's slack each side).
  const entryDays = lots.map((l) => (l.open_date ?? l.close_date).slice(0, 10)).sort();
  const timeline = entryDays.length
    ? db.prepare('SELECT * FROM closed_trades WHERE close_date >= ? AND COALESCE(open_date, close_date) <= ?')
      .all(addDays(entryDays[0], -1), addDays(entryDays[entryDays.length - 1], 1)) as LotRow[]
    : lots;
  const behavior = behaviorFor(groupLots(lots), timeline);

  // Size vs usual: the median first fill per asset type.
  const usual = new Map<string, number | null>();
  for (const type of new Set([...trips.values()].map((t) => t.assetType))) {
    usual.set(type, median([...trips.values()].filter((t) => t.assetType === type)
      .map((t) => behavior.get(t.key)?.initialCost).filter((x): x is number => x != null)));
  }

  // Bars: every underlying from a year before the first entry to the last.
  const openDates = [...trips.values()].map((t) => t.openDate).sort();
  const from = openDates.length ? addDays(openDates[0], -420) : `${year - 1}-01-01`;
  const to = openDates.length ? openDates[openDates.length - 1] : `${year}-12-31`;
  const barsStmt = db.prepare('SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date >= ? AND date <= ? ORDER BY date');
  const seriesFor = new Map<string, Series | null>();
  const series = (sym: string) => {
    if (!seriesFor.has(sym)) {
      const bars = barsStmt.all(sym, from, to) as DailyBar[];
      seriesFor.set(sym, bars.length >= 50 ? prepSeries(bars) : null);
    }
    return seriesFor.get(sym)!;
  };
  const spy = series('SPY');
  const vix = series('$VIX.X');

  // Signals.
  const ideasFrom = (db.prepare('SELECT MIN(scan_date) AS d FROM idea_scans').get() as { d: string | null }).d;
  const hitsByTicker = new Map<string, { id: number; setup_name: string; scan_date: string }[]>();
  for (const h of safeAll<{ id: number; ticker: string; setup_name: string; scan_date: string }>(
    'SELECT id, ticker, setup_name, scan_date FROM idea_hits WHERE scan_date >= ? ORDER BY scan_date DESC, score DESC', from,
  )) (hitsByTicker.get(h.ticker) ?? hitsByTicker.set(h.ticker, []).get(h.ticker)!).push(h);

  const screenDates = new Set<string>();
  const screensAt = new Map<string, string[]>();
  for (const m of safeAll<{ screen: string; date: string; symbol: string }>('SELECT screen, date, symbol FROM jack_screen_members')) {
    screenDates.add(m.date);
    const k = `${m.date}|${m.symbol}`;
    (screensAt.get(k) ?? screensAt.set(k, []).get(k)!).push(m.screen);
  }
  const screensFrom = screenDates.size ? [...screenDates].sort()[0] : null;

  type FlowRow = { tweet_id: string; line_no: number; ticker: string; strike: number; right: 'C' | 'P'; side: 'buyer' | 'seller'; direction: 'bullish' | 'bearish'; premium_usd: number | null; posted_at: string; handle: string };
  const flowRows = safeAll<FlowRow>(`
    SELECT f.tweet_id, f.line_no, f.ticker, f.strike, f.right, f.side, f.direction, f.premium_usd, f.posted_at, s.handle
    FROM flow_alerts f JOIN feed_sources s ON s.id = f.source_id ORDER BY f.posted_at`);
  const flowByTicker = new Map<string, { t: number; row: FlowRow }[]>();
  for (const r of flowRows) {
    const t = Date.parse(r.posted_at);
    if (Number.isFinite(t)) (flowByTicker.get(r.ticker) ?? flowByTicker.set(r.ticker, []).get(r.ticker)!).push({ t, row: r });
  }
  const flowFromMs = flowRows.length ? Date.parse(flowRows[0].posted_at) : NaN;

  const contexts = new Map<string, TripContext>();
  for (const t of trips.values()) {
    const b = behavior.get(t.key);
    const bias = biasOf(t.symbol, t.assetType, t.side === 'mixed' ? (b?.firstSide ?? null) : t.side);
    const s = t.assetType === 'future' ? null : series(t.underlying);
    const chart = s ? chartAt(s, spy, t.openDate, b?.entryEt?.minutes ?? null, bias) : null;
    let market: TripContext['market'] = null;
    if (spy) {
      const j = lastDateBefore(spy.dates, t.openDate);
      const k = vix ? lastDateBefore(vix.dates, t.openDate) : -1;
      if (j >= 0) market = { spyAbove50: fin(spy.sma50[j]) ? spy.close[j] > spy.sma50[j] : null, vix: k >= 0 ? vix!.close[k] : null };
    }
    const prevSession = chart?.session ?? (spy ? spy.dates[lastDateBefore(spy.dates, t.openDate)] : undefined);
    const ideaFloor = addDays(t.openDate, -IDEA_WINDOW_DAYS);
    const hit = (hitsByTicker.get(t.underlying) ?? []).find((h) => h.scan_date < t.openDate && h.scan_date >= ideaFloor) ?? null;
    const entryMs = t.entryTime ? Date.parse(t.entryTime) : NaN;
    let flow: NearbyFlow | null = null;
    if (Number.isFinite(entryMs)) {
      const list = flowByTicker.get(t.underlying) ?? [];
      for (let i = list.length - 1; i >= 0; i--) {
        const f = list[i];
        if (f.t >= entryMs) continue;
        if (entryMs - f.t > FLOW_WINDOW_MS) break;
        flow = {
          tweetId: f.row.tweet_id, lineNo: f.row.line_no, handle: f.row.handle, strike: f.row.strike, right: f.row.right,
          side: f.row.side, direction: f.row.direction, premiumUsd: f.row.premium_usd, postedAt: f.row.posted_at,
          hoursBefore: (entryMs - f.t) / 3_600_000,
        };
        break;
      }
    }
    const u = usual.get(t.assetType);
    contexts.set(t.key, {
      entryEt: b?.entryEt ?? null,
      session: b?.entryEt ? sessionOf(b.entryEt.minutes) : null,
      weekday: weekdayOf(t.openDate),
      afterLoss: b?.afterLoss ?? null,
      reentryAfterLoss: b?.reentryAfterLoss ?? null,
      reentryPnl: b?.reentryPnl ?? null,
      entryOfDay: b?.entryOfDay ?? null,
      dayPnlAtEntry: b?.dayPnlAtEntry ?? null,
      closesBefore: b?.closesBefore ?? null,
      sizeVsUsual: b?.initialCost != null && u ? b.initialCost / u : null,
      bias,
      chart,
      market,
      idea: hit ? { id: hit.id, setupName: hit.setup_name, scanDate: hit.scan_date } : null,
      ideaCovered: !!ideasFrom && t.openDate > ideasFrom,
      screens: prevSession && screenDates.has(prevSession) ? (screensAt.get(`${prevSession}|${t.underlying}`) ?? []) : null,
      flow,
      flowCovered: Number.isFinite(entryMs) && Number.isFinite(flowFromMs) && entryMs >= flowFromMs,
    });
  }
  return {
    fp: '',
    contexts,
    coverage: { ideasFrom, screensFrom, flowFrom: flowRows.length ? flowRows[0].posted_at : null },
  };
}

/** Context for every round trip closed in `year`, keyed by trip key. Recomputed when the underlying data changes. */
export function tripContexts(year = etYear()): { contexts: Map<string, TripContext>; coverage: ContextCoverage } {
  const fp = fingerprint();
  const hit = cache.get(year);
  if (hit && hit.fp === fp) return hit;
  const fresh = compute(year);
  fresh.fp = fp;
  cache.set(year, fresh);
  return fresh;
}

/** rc_setups names the chart pattern can suggest, when the trader has them. */
const PATTERN_SETUP: Partial<Record<Pattern, string>> = { breakout: 'breakout', pullback: 'pullback', 'counter-trend': 'reversal' };

/**
 * Attach context to trips (in place) and, where nothing else suggests a
 * setup, suggest one from the chart pattern — only a setup name the trader
 * already uses. Never written to the journal from here.
 */
export function attachContexts<T extends RoundTrip>(trips: T[], year = etYear()): (T & { context: TripContext | null })[] {
  const { contexts } = tripContexts(year);
  const setups = new Map(safeAll<{ name: string }>('SELECT name FROM rc_setups WHERE active = 1').map((s) => [s.name.toLowerCase(), s.name]));
  return trips.map((t) => {
    const context = contexts.get(t.key) ?? null;
    const out = Object.assign(t, { context });
    const p = context?.chart?.pattern;
    if (!tripSetupOf(t) && !t.suggestedSetup && p && PATTERN_SETUP[p]) {
      const name = setups.get(PATTERN_SETUP[p]!);
      if (name) { out.suggestedSetup = name; out.suggestedFrom = 'chart'; }
    }
    return out;
  });
}
