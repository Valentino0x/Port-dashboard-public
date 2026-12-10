/**
 * Discipline monitor: the review's rules (rules.ts) against the live book,
 * once a minute, whether or not a dashboard window is open. The WS push loop
 * only evaluates alerts while a client is connected, so with the dashboard
 * closed the daily stop used to be silent; this loop runs on its own clock.
 *
 * Alerts (kind 'discipline' unless noted; each once per subject per ET day,
 * or once per entry: opening fills chained minutes apart are one entry,
 * rules.ts BURST_MS):
 *   daily-loss-warn / daily-loss-cap  REALIZED P&L today at 75% / 100% of
 *                                     dailyLossCap: trades closed in today's
 *                                     session (futures by Globex session),
 *                                     every account; open positions' marks
 *                                     never count (owner, 2026-12-04)
 *   discipline   entry after the daily stop (every entry, critical)
 *                a same-day round trip outside sameDayAllowed
 *                an entry in a name after a losing close in it the same day
 *                (the 11-19 money map's rule 1; MU included), once per name a day
 *                the week's scoreboard after the close on its last session
 *                (info): carried vs same-day P&L, trips, adds above/below entry
 *                rule 2: an add against the average entry (averaging down),
 *                once per name a day; futures by account + instrument +
 *                contract month (micros with their root), once per
 *                instrument a session
 *                rule 3: a call bought with 60+ days to expiry struck within
 *                10% of the prior close, once per contract a day
 *                rule 4: a futures entry after a losing week in the
 *                instrument; notional per instrument over maxFuturesNotionalNw
 *                × NAV (micros count with their full-size root)
 *                a first fill over maxFirstFill
 *                a trip started on a mixed-trend daily chart
 *                turnover at 75% / 100% of monthlyTurnoverCap
 *                book beta over maxBookBeta, commodity futures over their limit
 *                accounts not reporting during the session
 *                the giveback rule (Playbook Phase 3, A5): givebackPct of the
 *                day's peak REALIZED P&L (closed trades, never open marks)
 *                given back once the peak reached givebackMinPeak (critical,
 *                once a day), then every entry after it
 *                more trades opened today than maxTradesPerDay (A7), once a day
 *
 * The stop, its 75% warning and "not reporting" each need the condition on
 * two readings at least CONFIRM_MS apart (the loop runs once a minute): the
 * stop latches for the day and every later entry then alerts as critical, so
 * one odd reading must not fire it. (Until 2026-12-04 the stop read NAV day
 * P&L, where on 2026-11-17 two TradeStation balance timeouts read as a
 * large false drawdown day; realized P&L comes from closed_trades, which a balance
 * glitch can't move.)
 *
 * Entry alerts (after the stop, re-entry, rules 2–4 at entry, first fill /
 * chart) read only fills, lots and the alerts table, so outside the
 * 9 AM–8 PM window they run on their own
 * whenever new fills arrive (evaluateEntryAlerts): futures trade in the
 * evening and from Sunday 6 PM. Futures entries are dated by Globex session.
 *
 * Nothing here can stop an order. TradeStation and Schwab offer no API for a
 * daily loss limit; the alert is the guardrail.
 */
import { getDb } from '../db/schema';
import { getAllSettings, type Settings } from '../db/settings';
import { getAccountNAVsForDate, getStartOfDay } from '../db/queries';
import { emitAlert } from '../alerts/engine';
import { biasOf } from '../db/trip-context';
import { canonicalFuturesRoot } from '../config/constants';
import { etClock, etToday, futuresSessionOf, isTradingDay, nextTradingDay } from '../util/market-hours';
import type { DashboardSnapshot } from '../brokers/types';
import {
  averagingDown, bookBeta, carryTrips, COMMODITY_ROOTS, dayGiveback, Entry, ExposureLeg, fillOrderId, FUTURES_PROXY,
  FuturesAfterLoss, futuresAdds, futuresAfterLosingWeek, FuturesSize, futuresSizes, median, MonthTurnover, NearMoneyCall,
  nearMoneyLongCalls, nextPeak, projectMonth, realizedOnSession, Reentry, reentriesAfterLoss, SAME_DAY_TARGET, sameDayTrips, SameDayTrip, Score,
  scoreOf, sessionsInMonth, tradesOpened, turnoverByMonth, underlyingOf, weekOf,
} from './rules';
import { betaVsQqq, entriesSince, fillsFingerprint, lastClose, lotsSince, priorClose, trendAt } from './data';
import type { GivebackState, TradesToday } from './day-types';
import { readPeak, writePeak } from './peak';

/** Weeks of history on the scoreboard, the current one included. */
export const SCORE_WEEKS = 12;

export interface FirstFillView extends Entry {
  over: boolean;
  trend: 'up' | 'down' | 'mixed' | null;
  trendSession: string | null;
}

export interface DisciplineReport {
  asOf: string;
  today: string;
  tradingDay: boolean;
  limits: Pick<Settings, 'dailyLossCap' | 'daytradeLossCap' | 'monthlyTurnoverCap' | 'maxFirstFill' | 'sameDayAllowed' | 'flagMixedTrend'
    | 'maxBookBeta' | 'maxCommodityFuturesPct' | 'flagAveragingDown' | 'flagNearMoneyCalls' | 'maxFuturesNotionalNw' | 'flagFuturesAfterLoss'
    | 'givebackPct' | 'givebackMinPeak' | 'maxTradesPerDay'>;
  day: {
    /** The daily stop's reading: realized P&L today (= realized). Open positions' marks never move it (owner, 2026-12-04). */
    pnl: number;
    /** Day P&L by NAV over the reporting accounts (open marks included): context only, never the stop. */
    navPnl: number;
    /** The snapshot's whole-book figure, which counts a missing account as a loss. */
    bookPnl: number;
    /** Realized P&L today: lots closed in today's session (futures by Globex session), every account. The daily stop's and the giveback rule's reading. */
    realized: number;
    stop: number | null;
    /** pnl / −stop, 0..; 1 = at the stop. */
    used: number | null;
    stopHitAt: string | null;
    missingAccounts: string[];
    daytradePnl: number;
    daytradeCount: number;
    daytradeCap: number | null;
    entriesAfterStop: Entry[];
    /** The giveback rule (A5): the day's peak, what's been given back, whether it fired. */
    giveback: GivebackState;
    /** Trades opened today (A7): first entries dated today, one per broker order. */
    trades: TradesToday;
    /** Entries after the giveback alert fired, less those already after the daily stop. */
    entriesAfterGiveback: Entry[];
  };
  turnover: {
    month: string;
    dollars: number;
    cap: number | null;
    projected: number | null;
    sessions: { total: number; elapsed: number };
    sameDayShare: number | null;
    sameDayDollars: number;
    futuresNotional: number;
    pnl: number;
    sameDayPnl: number;
    history: MonthTurnover[];
  };
  sameDay: {
    today: SameDayTrip[];
    month: { trips: number; pnl: number; outsideTrips: number; outsidePnl: number; outsideDollars: number };
  };
  /**
   * The 11-19 money map's weekly scoreboard: carried vs same-day P&L by the
   * week of each trip's last exit (all instruments but crypto, live accounts),
   * same-day re-entries after a loss, and dollars added above vs below entry.
   */
  scoreboard: {
    target: typeof SAME_DAY_TARGET;
    week: string;
    /** Oldest first; the last is the current week. */
    weeks: (Score & { week: string })[];
    ytd: Score & { from: string; months: number };
  };
  /** Today's entries in a name that had a losing close earlier today. */
  reentries: { today: Reentry[] };
  /** The money map's rules 2–4 at entry: today's breaches, and the year's count for scale. */
  playbook: {
    /**
     * Rule 2. `today` holds stock and option adds against the contract's
     * average and futures adds against the account + instrument + month
     * average (those carry `family`); `ytd` counts stocks and options only,
     * `futuresYtd` the futures.
     */
    averagingDown: { today: Entry[]; ytd: number; ytdDollars: number; futuresYtd: number };
    nearMoneyCalls: { today: NearMoneyCall[]; ytd: number; ytdDollars: number };
    futuresAfterLoss: { today: FuturesAfterLoss[]; ytd: number };
    futuresSize: { limit: number | null; nav: number; instruments: FuturesSize[] };
  };
  firstFills: {
    today: FirstFillView[];
    month: { count: number; median: number | null; over: number; mixedTrend: number };
  };
  beta: {
    value: number | null;
    limit: number | null;
    qqqDollars: number;
    uncoveredDollars: number;
    top: { symbol: string; underlying: string; deltaDollars: number; beta: number | null; qqqDollars: number | null; approx: boolean }[];
  };
  commodities: { notional: number; pct: number; limit: number | null; positions: { symbol: string; notional: number }[] };
}

const money = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US');
const signed = (n: number) => (n > 0 ? '+' : '') + money(n);
const mm = (n: number) => `$${(n / 1e6).toFixed(1)}M`;
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York' });
const addDays = (ymd: string, n: number) => {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mdy = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const px = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// ── Report ──

/** Accounts whose broker isn't reporting: flagged stale, or $0 now against a real start-of-day value. */
export function missingAccounts(snapshot: DashboardSnapshot): string[] {
  const sod = getStartOfDay();
  const prior = sod ? getAccountNAVsForDate(sod.date) : new Map<string, number>();
  return snapshot.accounts
    .filter((a) => a.stale || (Math.abs(a.totalValue) < 1 && (prior.get(a.config.id) ?? 0) > 1_000))
    .map((a) => a.config.tag);
}

/** When an alert with this dedupe key fired (alerts.created_at is SQLite UTC text), UTC ISO; else null. */
export function alertFiredAt(dedupeKey: string): string | null {
  const r = getDb().prepare(`SELECT created_at FROM alerts WHERE dedupe_key = ?`).get(dedupeKey) as { created_at: string } | undefined;
  return r ? new Date(r.created_at.replace(' ', 'T') + 'Z').toISOString() : null;
}

function stopHitAt(today: string): string | null {
  return alertFiredAt(`daily-loss-cap:${today}`);
}

/** The giveback rule's readings run 9:30 AM–8 PM ET, as the daily stop's do. */
export const inGivebackWindow = (minutes: number): boolean => minutes >= 9 * 60 + 30 && minutes < 20 * 60;

/** The paused text while an account is missing in the window (A5: those readings aren't recorded). */
export function givebackPaused(missing: string[], tradingDay: boolean, now: Date): string | null {
  return missing.length && tradingDay && inGivebackWindow(etClock(now).minutes)
    ? `${missing.join(', ')} not reporting: giveback readings paused` : null;
}

/** Trades opened today (A7): first entries dated `today` (futures by Globex session, so an evening entry is the next session's), one per broker order. */
export function tradesToday(entries: Entry[], fills: { fill_id: string; order_id?: string | null }[], today: string, max: number | null): TradesToday {
  const orders = new Map(fills.map((f) => [f.fill_id, fillOrderId(f)]));
  const trades = tradesOpened(entries.filter((e) => e.first && e.date === today), (id) => orders.get(id) ?? null);
  return { count: trades.length, max, over: max != null && trades.length > max, trades };
}

/**
 * The report's windows: the turnover table's 6 months, the year, the
 * scoreboard's weeks. Shared with the checklist's day state (day-state.ts),
 * which counts today's trades from the same fills.
 */
export function reportWindow(today: string): { yearStart: string; thisWeek: string; weeks: string[]; historyFrom: string; fillsFrom: string; lotsFrom: string } {
  const month = today.slice(0, 7);
  const yearStart = `${today.slice(0, 4)}-01-01`;
  const thisWeek = weekOf(today);
  const weeks = Array.from({ length: SCORE_WEEKS }, (_, i) => addDays(thisWeek, -7 * (SCORE_WEEKS - 1 - i)));
  const historyFrom = (() => { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(y, m - 6, 1)); return d.toISOString().slice(0, 10); })();
  const fillsFrom = weeks[0] < yearStart ? weeks[0] : yearStart;
  const lotsFrom = [historyFrom, fillsFrom].sort()[0];
  return { yearStart, thisWeek, weeks, historyFrom, fillsFrom, lotsFrom };
}

/**
 * The report the panel shows and the alerts read. Without a snapshot (the
 * off-hours entry pass, evaluateEntryAlerts) the book's side is empty: no day
 * P&L, positions, beta or futures sizes; the fills and lots are all there.
 */
export function buildDisciplineReport(snapshot: DashboardSnapshot | null, now = new Date()): DisciplineReport {
  const s = getAllSettings();
  const today = etToday(now);
  const month = today.slice(0, 7);
  const nav = snapshot?.allocation.total.value || 0;
  const positions = snapshot?.positions ?? [];

  // Day: the stop reads realized P&L (below). NAV day P&L is context, over the reporting accounts only
  // (a logged-out broker reads $0 and would otherwise look like a crash).
  const missing = snapshot ? missingAccounts(snapshot) : [];
  const bookPnl = snapshot?.allocation.total.dayPnL ?? 0;
  const navPnl = snapshot && missing.length
    ? snapshot.accounts.filter((a) => !missing.includes(a.config.tag)).reduce((sum, a) => sum + a.dayPnL, 0)
    : bookPnl;
  const stop = s.dailyLossCap;
  const hitAt = stopHitAt(today);

  // Windows: the turnover table's 6 months, the year, the scoreboard's weeks.
  const { yearStart, thisWeek, weeks, historyFrom, fillsFrom, lotsFrom } = reportWindow(today);

  // Fills and entries (the year, so the replay knows what's already open).
  const { fills, entries, heldBefore } = entriesSince(fillsFrom);
  // A futures entry is dated by its Globex session (6 PM → 5 PM ET), so from
  // 6 PM tonight's entries belong to tomorrow's session: "today" for futures
  // is the session trading now.
  const futSession = futuresSessionOf(now.toISOString()) ?? today;
  const isToday = (e: Entry) => e.date === today || (e.assetType === 'future' && e.date === futSession);
  const todays = entries.filter(isToday);
  const afterStop = hitAt ? todays.filter((e) => e.time != null && e.time > hitAt) : [];

  // The giveback rule (A5). Read only: the once-a-minute pass records the readings (evaluateDisciplineAlerts).
  const givebackHitAt = alertFiredAt(`giveback:${today}`);
  const { hit: _hit, ...gb } = dayGiveback(readPeak(today), s.givebackPct, s.givebackMinPeak);
  const giveback: GivebackState = { ...gb, hitAt: givebackHitAt, paused: snapshot ? givebackPaused(missing, isTradingDay(today), now) : null };
  // Every entry after it, as after the stop; one after both pushes as after the stop only.
  const stopIds = new Set(afterStop.map((e) => e.fillId));
  const afterGiveback = givebackHitAt
    ? todays.filter((e) => e.time != null && Date.parse(e.time) > Date.parse(givebackHitAt) && !stopIds.has(e.fillId))
    : [];
  // Trades opened today (A7): not `todays`, which after 6 PM also holds futures dated tomorrow's session.
  const trades = tradesToday(entries, fills, today, s.maxTradesPerDay);

  const view = (e: Entry): FirstFillView => {
    const minutes = e.time ? etClock(new Date(e.time)).minutes : null;
    const bias = biasOf(e.symbol, e.assetType, e.side === 'buy' ? 'long' : 'short');
    const t = e.assetType === 'future' ? null : trendAt(e.underlying, e.date, minutes, bias);
    return { ...e, over: s.maxFirstFill != null && e.dollars > s.maxFirstFill, trend: t?.trend ?? null, trendSession: t?.session ?? null };
  };
  const monthFirsts = entries.filter((e) => e.first && e.date.startsWith(month) && e.assetType !== 'future').map(view);

  // Turnover and same-day trips.
  const allLots = lotsSince(lotsFrom);
  const lots = allLots.filter((l) => l.close_date >= historyFrom);
  const realized = realizedOnSession(allLots, today);
  const history = turnoverByMonth(lots);
  const cur = history.find((h) => h.month === month) ?? { month, dollars: 0, sameDayDollars: 0, sameDayShare: null, pnl: 0, sameDayPnl: 0, lots: 0, futuresNotional: 0 };
  const allowed = new Set((s.sameDayAllowed ?? []).map((x) => x.toUpperCase()));
  const monthTrips = sameDayTrips(lots, allowed, `${month}-01`, `${month}-31`);
  const outside = monthTrips.filter((t) => !t.allowed);

  // The money map's scoreboard and same-day re-entries.
  const trips = carryTrips(allLots);
  const reentries = reentriesAfterLoss(entries, allLots);
  const futAdds = futuresAdds(fills, entries, heldBefore);
  const ytdMonths = Math.max(1, (Date.parse(`${today}T12:00:00Z`) - Date.parse(`${yearStart}T12:00:00Z`)) / 86_400_000 / 30.44);

  // Rules 2–4 at entry.
  const inYear = (e: Entry) => e.date >= yearStart && e.date <= futSession;
  const avgDown = averagingDown(entries).filter(inYear);
  const futAvgDown = futAdds.filter((a) => a.against && inYear(a.entry))
    .map((a): Entry => ({ ...a.entry, avgBefore: a.avgBefore, family: a.family }));
  const nearCalls = nearMoneyLongCalls(entries.filter(inYear), priorClose);
  const futLoss = futuresAfterLosingWeek(entries.filter(inYear), allLots);
  const futPositions = positions.filter((p) => p.assetType === 'future').map((p) => ({
    symbol: p.symbol, accountTag: p.accountTag, quantity: p.quantity, notional: Math.abs(p.notionalValue ?? p.marketValue),
  }));

  // Book beta vs QQQ and commodity futures.
  const legs: ExposureLeg[] = [];
  let commodityNotional = 0;
  const commodityPositions: { symbol: string; notional: number }[] = [];
  for (const p of positions) {
    if (p.assetType === 'crypto') continue;
    let deltaDollars = 0, approx = false, underlying = p.underlyingSymbol ?? p.symbol, betaSym = underlying;
    if (p.assetType === 'equity') {
      deltaDollars = p.marketValue;
    } else if (p.assetType === 'option') {
      underlying = underlyingOf(p.symbol, 'option');
      betaSym = underlying.replace(/^\$/, '');
      const px = lastClose(betaSym, today);
      let d = p.greeks?.delta;
      if (d == null || !Number.isFinite(d)) { d = p.optionType === 'put' ? -0.5 : 0.5; approx = true; }
      deltaDollars = px != null ? d * p.quantity * 100 * px : 0;
      if (px == null) approx = true;
    } else if (p.assetType === 'future') {
      let root = '';
      try { root = canonicalFuturesRoot(p.symbol).replace(/^\//, ''); } catch { root = underlyingOf(p.symbol, 'future'); }
      underlying = root;
      betaSym = FUTURES_PROXY[root] ?? '';
      const notional = Math.abs(p.notionalValue ?? p.marketValue);
      deltaDollars = Math.sign(p.quantity) * notional;
      if (COMMODITY_ROOTS.has(root)) { commodityNotional += notional; commodityPositions.push({ symbol: p.symbol, notional }); }
    }
    if (!deltaDollars) continue;
    const beta = betaSym ? betaVsQqq(betaSym, today) : null;
    legs.push({ key: p.id, symbol: p.symbol, underlying, assetType: p.assetType, deltaDollars, beta, qqqDollars: beta != null ? beta * deltaDollars : null, approx });
  }
  const bb = bookBeta(legs, nav);

  return {
    asOf: now.toISOString(),
    today,
    tradingDay: isTradingDay(today),
    limits: {
      dailyLossCap: s.dailyLossCap, daytradeLossCap: s.daytradeLossCap, monthlyTurnoverCap: s.monthlyTurnoverCap,
      maxFirstFill: s.maxFirstFill, sameDayAllowed: s.sameDayAllowed, flagMixedTrend: s.flagMixedTrend,
      maxBookBeta: s.maxBookBeta, maxCommodityFuturesPct: s.maxCommodityFuturesPct,
      flagAveragingDown: s.flagAveragingDown, flagNearMoneyCalls: s.flagNearMoneyCalls,
      maxFuturesNotionalNw: s.maxFuturesNotionalNw, flagFuturesAfterLoss: s.flagFuturesAfterLoss,
      givebackPct: s.givebackPct, givebackMinPeak: s.givebackMinPeak, maxTradesPerDay: s.maxTradesPerDay,
    },
    day: {
      pnl: realized, navPnl, bookPnl, realized, stop, used: stop ? Math.max(0, -realized) / stop : null, stopHitAt: hitAt, missingAccounts: missing,
      daytradePnl: snapshot?.daytrade?.pnl ?? 0, daytradeCount: snapshot?.daytrade?.tradeCount ?? 0, daytradeCap: s.daytradeLossCap,
      entriesAfterStop: afterStop,
      giveback, trades, entriesAfterGiveback: afterGiveback,
    },
    turnover: {
      month, dollars: cur.dollars, cap: s.monthlyTurnoverCap, projected: projectMonth(cur.dollars, month, today),
      sessions: sessionsInMonth(month, today), sameDayShare: cur.sameDayShare, sameDayDollars: cur.sameDayDollars,
      futuresNotional: cur.futuresNotional, pnl: cur.pnl, sameDayPnl: cur.sameDayPnl, history,
    },
    sameDay: {
      today: monthTrips.filter((t) => t.date === today),
      month: {
        trips: monthTrips.length, pnl: monthTrips.reduce((x, t) => x + t.pnl, 0),
        outsideTrips: outside.length, outsidePnl: outside.reduce((x, t) => x + t.pnl, 0), outsideDollars: outside.reduce((x, t) => x + t.dollars, 0),
      },
    },
    scoreboard: {
      target: SAME_DAY_TARGET,
      week: thisWeek,
      weeks: weeks.map((w) => ({ week: w, ...scoreOf(trips, entries, reentries, (d) => d <= futSession && weekOf(d) === w, futAdds) })),
      ytd: { from: yearStart, months: ytdMonths, ...scoreOf(trips, entries, reentries, (d) => d >= yearStart && d <= futSession, futAdds) },
    },
    reentries: { today: reentries.filter((x) => isToday(x.entry)) },
    playbook: {
      averagingDown: {
        today: [...avgDown, ...futAvgDown].filter(isToday), ytd: avgDown.length, ytdDollars: avgDown.reduce((x, e) => x + e.dollars, 0),
        futuresYtd: futAvgDown.length,
      },
      nearMoneyCalls: { today: nearCalls.filter((c) => c.entry.date === today), ytd: nearCalls.length, ytdDollars: nearCalls.reduce((x, c) => x + c.entry.dollars, 0) },
      futuresAfterLoss: { today: futLoss.filter((f) => isToday(f.entry)), ytd: futLoss.length },
      futuresSize: { limit: s.maxFuturesNotionalNw, nav, instruments: futuresSizes(futPositions, nav) },
    },
    firstFills: {
      today: monthFirsts.filter((e) => e.date === today),
      month: {
        count: monthFirsts.length, median: median(monthFirsts.map((e) => e.dollars)),
        over: monthFirsts.filter((e) => e.over).length, mixedTrend: monthFirsts.filter((e) => e.trend === 'mixed').length,
      },
    },
    beta: {
      value: bb.value, limit: s.maxBookBeta, qqqDollars: bb.qqqDollars, uncoveredDollars: bb.uncoveredDollars,
      top: bb.legs.slice(0, 12).map((l) => ({ symbol: l.symbol, underlying: l.underlying, deltaDollars: l.deltaDollars, beta: l.beta, qqqDollars: l.qqqDollars, approx: l.approx })),
    },
    commodities: {
      notional: commodityNotional, pct: nav > 0 ? (commodityNotional / nav) * 100 : 0, limit: s.maxCommodityFuturesPct,
      positions: commodityPositions.sort((a, b) => b.notional - a.notional),
    },
  };
}

// ── Alerts ──

/** How long a breach must hold (two once-a-minute readings) before it alerts. */
export const CONFIRM_MS = 45_000;
const firstSeenAt = new Map<string, number>();

/**
 * True once `hit` has held from a first reading at least CONFIRM_MS ago;
 * a reading without it starts over. Keys carry the ET date.
 */
export function confirmed(key: string, hit: boolean, nowMs: number): boolean {
  if (!hit) { firstSeenAt.delete(key); return false; }
  const first = firstSeenAt.get(key);
  if (first === undefined) { firstSeenAt.set(key, nowMs); return false; }
  return nowMs - first >= CONFIRM_MS;
}

/** Tests: forget pending breaches. */
export function resetConfirmations(): void {
  firstSeenAt.clear();
}

/**
 * Alerts on entries: after the day's stop, a re-entry after a loss, rules
 * 2–4 at entry, the first fill and the chart. They read fills, lots and the
 * alerts table only, so they also run off
 * hours (evaluateEntryAlerts), when futures trade. Every key carries the
 * entry's date (futures: its session) or its fill id, so the day pass and the
 * off-hours pass never push the same entry twice.
 */
function emitEntryAlerts(r: DisciplineReport): void {
  const today = r.today;
  const L = r.limits;
  // Every entry after the day's stop fired, critical. Here rather than with the stop itself so an
  // evening futures entry after a stop day (11-19 /MGCG27 at 8:43 PM) pushes off hours too.
  for (const e of r.day.entriesAfterStop) {
    emitAlert({
      kind: 'discipline', severity: 'critical', dedupeKey: `after-stop:${e.fillId}`, tags: 'no_entry',
      title: `Opened ${e.symbol} after the daily stop`,
      body: `${e.side === 'buy' ? 'Bought' : 'Sold short'} ${e.quantity} ${e.symbol} (${money(e.dollars)}) in ${e.accountTag} after the stop hit. The stop means flat, not smaller.`,
    });
  }
  // Every entry after the giveback alert, as after the stop (an entry after both is the stop's).
  for (const e of r.day.entriesAfterGiveback) {
    emitAlert({
      kind: 'discipline', severity: 'critical', dedupeKey: `after-giveback:${e.fillId}`, tags: 'no_entry',
      title: `Opened ${e.symbol} after the giveback stop`,
      body: `${e.side === 'buy' ? 'Bought' : 'Sold short'} ${e.quantity} ${e.symbol} (${money(e.dollars)}) in ${e.accountTag} after giving back ${r.limits.givebackPct}% of today's realized peak. The giveback rule means done for the day.`,
    });
  }
  // Max trades per day (A7), once a day: every flat-to-open entry counts, a spread's legs once.
  const T = r.day.trades;
  if (T.over && T.max != null) {
    const list = T.trades.map((x) => `${x.symbol}${x.time ? ` ${hm(x.time)}` : ''}`).join(', ');
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `max-trades:${today}`, tags: 'repeat',
      title: `Trade ${T.count} today: past your limit of ${T.max}`,
      body: `${list}. Max trades per day is ${T.max} (Checklist → Risk). Every flat-and-re-enter counts as a new trade.`,
    });
  }
  // Once per name per day (the first re-entry): per entry it was up to 16 pushes a day in 2026,
  // per name 2 a day typically, 6 at most. The panel counts every one. Keyed by the entry's
  // date (futures: its Globex session), so an evening futures re-entry pushes once, not again
  // the next morning.
  for (const x of r.reentries.today) {
    const e = x.entry;
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `reentry:${e.date}:${e.underlying}`, tags: 'leftwards_arrow_with_hook',
      title: `Back into ${e.underlying} after a ${money(x.loss)} loss today`,
      body: `${e.side === 'buy' ? 'Bought' : 'Sold short'} ${e.quantity} ${e.symbol} (${money(e.dollars)}) in ${e.accountTag}${e.time ? ` at ${hm(e.time)}` : ''}, `
        + `after closing ${x.lossSymbol} in ${x.lossAccountTag} at ${hm(x.lossAt)} for ${money(x.loss)}. `
        + `Rule 1: no same-day re-entry after a stop. Re-entries lost 5.8% of net worth over 2024–26, mostly in TS-M.`,
    });
  }
  // Rule 2: averaging down, once per name a day.
  if (L.flagAveragingDown) {
    for (const e of r.playbook.averagingDown.today) {
      const avg = e.avgBefore!;
      const off = Math.abs(e.price / avg - 1) * 100;
      if (e.family) {
        // Futures: one push per instrument a session (micros pooled with their root, by contract month).
        emitAlert({
          kind: 'discipline', severity: 'warn', dedupeKey: `avg-down:${e.date}:/${e.family}`, tags: 'chart_with_downwards_trend',
          title: `Averaging down /${e.family}: ${px(e.price)} vs your ${px(avg)} average`,
          body: `${e.side === 'buy' ? 'Bought' : 'Sold'} ${e.quantity} ${e.symbol} in ${e.accountTag}${e.time ? ` at ${hm(e.time)}` : ''}, `
            + `${off.toFixed(1)}% ${e.side === 'buy' ? 'below' : 'above'} the average entry of your /${e.family} position in that contract month. `
            + `Rule 2: add only when it's working. Rule 4: never sized up into a loss.`,
        });
        continue;
      }
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `avg-down:${today}:${e.underlying}`, tags: 'chart_with_downwards_trend',
        title: `Averaging down ${e.symbol}: ${px(e.price)} vs your ${px(avg)} average`,
        body: `${e.side === 'buy' ? 'Bought' : 'Sold short'} ${e.quantity} ${e.symbol} (${money(e.dollars)}) in ${e.accountTag}${e.time ? ` at ${hm(e.time)}` : ''}, `
          + `${off.toFixed(1)}% ${e.side === 'buy' ? 'below' : 'above'} your average entry. `
          + `Rule 2: start, then build; add only when it's working. Half of your 50 worst stock trades were averaged down.`,
      });
    }
  }
  // Rule 3: a long-dated call struck near the price, once per contract a day.
  if (L.flagNearMoneyCalls) {
    for (const c of r.playbook.nearMoneyCalls.today) {
      const e = c.entry;
      const where = c.otm < 0 ? `${(-c.otm * 100).toFixed(1)}% in the money` : `${(c.otm * 100).toFixed(1)}% out of the money`;
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `near-call:${today}:${e.symbol}`, tags: 'dart',
        title: `${e.symbol}: long-dated call ${where}`,
        body: `Bought ${e.quantity} ${e.symbol} (${money(e.dollars)}) in ${e.accountTag}${e.time ? ` at ${hm(e.time)}` : ''}: ${c.dte} days to expiry, `
          + `strike ${px(c.strike)} against ${e.underlying}'s ${px(c.close)} close on ${mdy(c.closeDate)}. `
          + `Rule 3: long-dated calls struck within 10% of spot carry elevated premium risk; prefer wider OTM strikes or defined spreads.`,
      });
    }
  }
  // Rule 4: a futures entry after a losing week in the instrument, once per instrument a day.
  if (L.flagFuturesAfterLoss) {
    for (const f of r.playbook.futuresAfterLoss.today) {
      const e = f.entry;
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `fut-week:${e.date}:${f.family}`, tags: 'chart_with_downwards_trend',
        title: `/${f.family} entry after a ${money(f.weekPnl)} week`,
        body: `${e.side === 'buy' ? 'Bought' : 'Sold'} ${e.quantity} ${e.symbol} in ${e.accountTag}${e.time ? ` at ${hm(e.time)}` : ''}; `
          + `/${f.family} has lost ${money(f.weekPnl)} since Monday. Rule 4: don't add after a loss that week. `
          + `Rule 4: cap per-instrument futures notional as a multiple of NAV to prevent post-win oversizing.`,
      });
    }
  }
  // One push per new trip, naming every rule it broke (size, chart).
  for (const e of r.firstFills.today) {
    const mixed = L.flagMixedTrend && e.trend === 'mixed';
    if (!e.over && !mixed) continue;
    const what = [e.over ? `first fill ${money(e.dollars)}` : null, mixed ? 'mixed-trend chart' : null].filter(Boolean).join(' · ');
    const why = [
      e.over ? `Over the ${money(L.maxFirstFill ?? 0)} first-fill limit. Start smaller, add when it works.` : null,
      mixed ? `${e.underlying}'s daily 50/200 trend was mixed at the ${e.trendSession} close (informational flag).` : null,
    ].filter(Boolean).join(' ');
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `entry:${e.fillId}`, tags: e.over ? 'scales' : 'twisted_rightwards_arrows',
      title: `New ${e.symbol}: ${what}`,
      body: why,
    });
  }
}

export function evaluateDisciplineAlerts(snapshot: DashboardSnapshot, now = new Date()): DisciplineReport {
  const r = buildDisciplineReport(snapshot, now);
  const today = r.today;
  const L = r.limits;
  const { minutes } = etClock(now);
  const inSession = r.tradingDay && minutes >= 9 * 60 + 30 && minutes < 16 * 60;

  if (r.tradingDay) {
    // Daily stop on realized P&L, 9:30 AM–8 PM ET. Every account's stored closes count; an account
    // not reporting has stopped syncing, so its closes since then are missing (the alert says so).
    const t = now.getTime();
    const window = minutes >= 9 * 60 + 30 && minutes < 20 * 60;
    const stopHit = confirmed(`stop:${today}`, !!L.dailyLossCap && window && r.day.pnl <= -L.dailyLossCap, t);
    const warnHit = confirmed(`warn:${today}`, !!L.dailyLossCap && window && r.day.pnl <= -0.75 * L.dailyLossCap, t);
    if (L.dailyLossCap && window) {
      const scope = r.day.missingAccounts.length ? ` (${r.day.missingAccounts.join(', ')} not reporting: closes there since it dropped aren't in)` : '';
      if (stopHit) {
        emitAlert({
          kind: 'daily-loss-cap', severity: 'critical', dedupeKey: `daily-loss-cap:${today}`, tags: 'rotating_light',
          title: `DAILY STOP HIT: realized ${money(r.day.pnl)}`,
          body: `Realized P&L today is through the ${money(L.dailyLossCap)} stop${scope}. Done for the day: no new positions. Every entry from here alerts.`,
        });
      } else if (warnHit && r.day.pnl > -L.dailyLossCap) {
        emitAlert({
          kind: 'daily-loss-warn', severity: 'warn', dedupeKey: `daily-loss-warn:${today}`, tags: 'warning',
          title: `Realized ${money(r.day.pnl)}: 75% of the ${money(L.dailyLossCap)} daily stop`,
          body: `${money(L.dailyLossCap + r.day.pnl)} left before the stop${scope}. Cut size or stop opening new trades.`,
        });
      }
    }
    // The giveback rule (A5) reads realized P&L. A reading counts only in the stop's window with
    // every account reporting (a logged-out broker's fills stop syncing); a skipped one also
    // restarts the confirmation. A day recorded on the old NAV basis starts its realized peak
    // fresh (readPeak leaves that row out). The stop's reading (the same realized figure) rides along for the review.
    const gKey = `giveback:${today}`;
    if (window && r.day.missingAccounts.length === 0) {
      const at = now.toISOString();
      const row = nextPeak(readPeak(today), r.day.realized, at);
      writePeak(today, row, { pnl: r.day.pnl, at });
      const g = dayGiveback(row, L.givebackPct, L.givebackMinPeak);
      if (confirmed(gKey, g.hit, t)) {
        emitAlert({
          kind: 'discipline', severity: 'critical', dedupeKey: gKey, tags: 'chart_with_downwards_trend',
          title: `Gave back ${Math.round(g.givenBackPct!)}% of today's realized peak: stop trading`,
          body: `Realized today ${signed(g.last!)} against a realized peak of ${signed(g.peak!)} at ${hm(g.peakAt!)}: ${money(g.givenBack!)} of banked profit given back, past your ${L.givebackPct}% limit. The giveback rule: done for the day, no new positions.`,
        });
      }
      const { hit: _hit, ...state } = g;
      r.day.giveback = { ...state, hitAt: alertFiredAt(gKey), paused: r.day.giveback.paused };
    } else {
      confirmed(gKey, false, t);
    }
    if (confirmed(`missing:${today}`, inSession && r.day.missingAccounts.length > 0, t)) {
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `not-reporting:${today}`, tags: 'electric_plug',
        title: `${r.day.missingAccounts.join(', ')} not reporting`,
        body: `Their trades stop syncing, so the daily stop and the giveback can't see closes there. Schwab: re-log in at https://127.0.0.1:3000/auth/schwab`,
      });
    }
  }

  for (const t of r.sameDay.today.filter((t) => !t.allowed)) {
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `same-day:${t.key}`, tags: 'repeat',
      title: `Same-day ${t.underlying} round trip: ${money(t.pnl)}`,
      body: `${money(t.dollars)} in and out today in ${t.accountTag}. Rule 1: carry, or don't trade — avoid intraday churn outside your allowed list.`,
    });
  }
  // The week's scoreboard, once, after the close on its last session.
  if (r.tradingDay && minutes >= 16 * 60 + 30 && weekOf(nextTradingDay(today)) !== r.scoreboard.week) {
    const w = r.scoreboard.weeks[r.scoreboard.weeks.length - 1];
    const T = r.scoreboard.target;
    const per = w.sameDayTrips ? `, ${money(w.sameDayPnl / w.sameDayTrips)} a trip` : '';
    emitAlert({
      kind: 'discipline', severity: 'info', dedupeKey: `scoreboard:${w.week}`, tags: 'clipboard',
      title: `Week of ${mdy(w.week)}: carried ${signed(w.carriedPnl)}, same-day ${signed(w.sameDayPnl)}`,
      body: `${w.sameDayTrips} same-day trip${w.sameDayTrips === 1 ? '' : 's'}${per} (target ≤ ${T.perWeek} a week at about ${money(T.perTrip)}); `
        + `${w.reentries} re-entr${w.reentries === 1 ? 'y' : 'ies'} after a loss. `
        + `Added ${money(w.addsAboveDollars)} above entry, ${money(w.addsBelowDollars)} below. Rule 1: carry, or don't trade.`,
    });
  }
  // Rule 4: notional per instrument over its multiple of NAV. NAV is wrong while an account is missing, so wait for all.
  const futLimit = L.maxFuturesNotionalNw;
  if (r.tradingDay && futLimit != null && r.playbook.futuresSize.nav > 0) {
    for (const f of r.playbook.futuresSize.instruments) {
      const over = !r.day.missingAccounts.length && f.multiple > futLimit;
      if (!confirmed(`fut-size:${today}:${f.family}`, over, now.getTime())) continue;
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `fut-size:${today}:${f.family}`, tags: 'scales',
        title: `/${f.family} at ${f.multiple.toFixed(1)}x net worth`,
        body: `${f.positions.map((p) => `${p.quantity} ${p.symbol} (${p.accountTag})`).join(', ')} = ${money(f.notional)} notional against ${money(r.playbook.futuresSize.nav)}. `
          + `Rule 4: futures at a fixed size, at most ${futLimit}x net worth per instrument, never sized up after a run.`,
      });
    }
  }
  const month = r.turnover.month;
  if (L.monthlyTurnoverCap) {
    const pct = r.turnover.dollars / L.monthlyTurnoverCap;
    const share = r.turnover.sameDayShare != null ? `, ${(r.turnover.sameDayShare * 100).toFixed(0)}% same-day` : '';
    if (pct >= 1) {
      emitAlert({
        kind: 'discipline', severity: 'critical', dedupeKey: `turnover-100:${month}`, tags: 'chart_with_downwards_trend',
        title: `Turnover cap hit: ${mm(r.turnover.dollars)} this month`,
        body: `Cap is ${mm(L.monthlyTurnoverCap)}${share}. Multi-day holds only for the rest of the month.`,
      });
    } else if (pct >= 0.75) {
      emitAlert({
        kind: 'discipline', severity: 'warn', dedupeKey: `turnover-75:${month}`, tags: 'chart_with_downwards_trend',
        title: `Turnover at 75% of cap: ${mm(r.turnover.dollars)}`,
        body: `Cap is ${mm(L.monthlyTurnoverCap)}${share}; month-end pace ${r.turnover.projected != null ? mm(r.turnover.projected) : '—'}.`,
      });
    }
  }
  if (inSession && L.maxBookBeta != null && r.beta.value != null && r.beta.value > L.maxBookBeta) {
    const top = r.beta.top.slice(0, 3).map((l) => `${l.underlying} ${money(l.qqqDollars ?? 0)}`).join(', ');
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `beta:${today}`, tags: 'balance_scale',
      title: `Book is ${r.beta.value.toFixed(2)}x QQQ`,
      body: `Limit ${L.maxBookBeta}x. Largest QQQ-equivalent legs: ${top}.`,
    });
  }
  if (inSession && L.maxCommodityFuturesPct != null && r.commodities.pct > L.maxCommodityFuturesPct) {
    emitAlert({
      kind: 'discipline', severity: 'warn', dedupeKey: `commodities:${today}`, tags: 'rock',
      title: `Commodity futures ${r.commodities.pct.toFixed(0)}% of NAV`,
      body: `Limit ${L.maxCommodityFuturesPct}%. ${r.commodities.positions.map((p) => `${p.symbol} ${money(p.notional)}`).join(', ')}.`,
    });
  }
  emitEntryAlerts(r);
  lastReport = { at: now.getTime(), report: r };
  return r;
}

/** The last snapshot-based report (evaluateDisciplineAlerts) and the time it was for; the checklist's day state reads it. */
let lastReport: { at: number; report: DisciplineReport } | null = null;

export function lastDisciplineReport(): { at: number; report: DisciplineReport } | null {
  return lastReport;
}

/**
 * The entry alerts alone, without a snapshot (no broker call): the monitor
 * runs this outside 9 AM–8 PM on trading days whenever new fills arrive, so
 * an evening or Sunday-night futures entry pushes within one trade sync
 * (every 30 min off hours) instead of the next morning.
 */
export function evaluateEntryAlerts(now = new Date()): DisciplineReport {
  const r = buildDisciplineReport(null, now);
  emitEntryAlerts(r);
  return r;
}

// ── Loop ──

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let offHoursFills = '';

/**
 * Once a minute on trading days, 9:00 AM–8:00 PM ET: snapshot → discipline
 * rules, plus the snapshot and heat rules the WS loop runs only while a
 * window is open. Dedupe keys make the overlap harmless. Outside that window
 * (evenings, Sunday night, holidays: futures trade Sunday 6 PM → Friday 5 PM)
 * the entry alerts alone run, without a snapshot, whenever the fills change.
 */
export function startDisciplineMonitor(deps: {
  snapshot: () => Promise<DashboardSnapshot>;
  snapshotRules: (s: DashboardSnapshot) => void;
  heatRules: (s: DashboardSnapshot) => Promise<void>;
}): void {
  if (timer) return;
  timer = setInterval(async () => {
    if (running) return;
    const now = new Date();
    const { ymd, minutes } = etClock(now);
    if (!isTradingDay(ymd) || minutes < 9 * 60 || minutes >= 20 * 60) {
      // Off hours the trade sync runs every 30 min; only new fills can raise an entry alert.
      try {
        const fp = fillsFingerprint();
        if (fp && fp !== offHoursFills) {
          offHoursFills = fp;
          evaluateEntryAlerts(now);
        }
      } catch (err) {
        console.warn('[discipline] off-hours entry alerts failed:', String(err));
      }
      return;
    }
    running = true;
    try {
      const snap = await deps.snapshot();
      try { deps.snapshotRules(snap); } catch (err) { console.warn('[discipline] snapshot rules failed:', String(err)); }
      await deps.heatRules(snap).catch((err) => console.warn('[discipline] heat rules failed:', String(err)));
      evaluateDisciplineAlerts(snap, now);
    } catch (err) {
      console.warn('[discipline] evaluation failed:', String(err));
    } finally {
      running = false;
    }
  }, 60_000);
  console.log('[discipline] Monitor every 60s on trading days, 9 AM–8 PM ET; entry alerts off hours on new fills.');
}

export function stopDisciplineMonitor(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
