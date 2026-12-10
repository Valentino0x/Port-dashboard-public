/**
 * Exit review: for every carried round trip, how far it went your way while
 * you held it (MFE), how far against you (MAE), how much of the best you gave
 * back, and what the name did after you sold, against stocks of the same
 * volatility. The right-tail study (2026-11-12) found big winners weren't
 * recognisable at entry; this asks the exit side of the same question.
 * Outcomes, never rules: nothing here was tested as an exit rule.
 *
 * Trips are the journal's round trips (round-trips.ts groupLots, key
 * account|symbol|openDate); carried = first entry and last exit in different
 * sessions and on different ET dates (stocks: the ET date; futures: a Globex
 * session, 6 PM → 5 PM ET, and the calendar day, as the discipline rules'
 * oneDay: an evening entry closed the next morning and a hold over only the
 * 5–6 PM break are both day trades).
 *
 * Prices come from idea_bars: the stock itself, an option's underlying, a
 * future's continuous root (/MGCG27 → /MGC). Daily bars can't say what
 * happened inside the entry or exit session after or before the fill, so the
 * path is the sessions strictly between entry and exit plus the fills
 * themselves (options: the entry and exit sessions' closes, since an option
 * fill isn't an underlying price).
 *
 * Split guard: k = entry-session close ÷ the average entry fill. Beyond ±15%
 * it is snapped to the nearest split ratio (2:1, 3:2, 1:10 …), checked
 * against the exit side, and the trip is flagged; no ratio fits → left out.
 * Continuous futures are back-adjusted additively at rolls, so a futures
 * path is shifted, when needed, until the entry fill sits inside the entry
 * session's range.
 *
 * Dollars: % × notional, lot by lot over each lot's own holding window (the
 * sessions strictly between its entry and exit, and every fill of the trip
 * while it was held), summed: a lot bought after the run, or sold before it,
 * never held the trip's best move, and a chain of in-and-outs is never one
 * big position. The trip's MFE/MAE % is the same lot-by-lot reading over the
 * trip's entered notional (stocks, futures), so it is a move some lot held,
 * never the trip's extremes against an average no lot was bought at.
 * Options: the underlying's %, lot by lot from each lot's entry-session close,
 * weighted by premium; dollars ("≈") use the option's own fills and, between
 * sessions, a Black-76 repricing at the IV inverted from the lot's entry fill
 * (more than 7 days to expiry), else none.
 *
 * Giveback = the open profit surrendered: MFE $ − max(realized, 0) on trips
 * that were up (0 for a trip never up). A trip that went red after being up
 * gave back its whole MFE and then lost more; that loss, and the losses of
 * trips never up, are counted apart (summary), never as "given back". The
 * plain MFE $ − realized is kept as `mfeLessRealized`. Exact dollars (fills,
 * bars) and ≈ option dollars are summed apart.
 *
 * After exit: the underlying's move 5 and 20 sessions after the exit
 * session's close, direction-adjusted (a rise after you sold a long is
 * positive), against tracked names in the same ATR14% decile over the same
 * sessions (jack/winners.ts peerPoints / rankAmongPeers). "Sold, then ran" =
 * the 20-session move up and in the peers' top decile.
 */
import { getDb } from './schema';
import { groupLots, tripKeyOf, type LotRow } from './round-trips';
import { biasOf } from './trip-context';
import { getFuturesMultiplier, getFuturesRootSymbol, tsFuturesPriceToCme } from '../config/constants';
import { etDay, futuresFamily, optionParts, sessionDay } from '../discipline/rules';
import { atrPctAt, indexOfDate, lastBefore, peerPoints, rankAmongPeers, type PeerPoint, type WinnerRow } from '../jack/winners';
import { trackedSymbols } from '../jack/universe';
import { black76, impliedVol } from '../vol/black76';
import type { DailyBar } from '../ideas/types';

// ── Shapes ──

export interface ExitLot {
  qty: number;
  mult: number;
  openPx: number;
  closePx: number;
  /** |cost basis|: entered notional (futures), premium (options), dollars (stocks). */
  cost: number;
  pnl: number;
  openTime: string | null;
  closeTime: string | null;
  /** Sessions (ET dates; futures by Globex session). */
  openSession: string;
  closeSession: string;
}

export interface ExitTrip {
  key: string;
  symbol: string;
  assetType: string;
  accountTag: string;
  side: 'long' | 'short';
  bias: 'bullish' | 'bearish';
  /** The idea_bars series the trip is measured on; null when there is none. */
  barSymbol: string | null;
  entrySession: string;
  exitSession: string;
  /** ET dates of the first entry and last exit (default: the sessions). */
  entryDay?: string;
  exitDay?: string;
  lots: ExitLot[];
  realized: number;
}

export type PeerRank = WinnerRow['peers'];
export type AfterStatus = 'ran' | 'above' | 'below' | 'fell' | 'unranked' | 'pending' | 'no-bars';

export interface AfterExit {
  sessions: number;
  /** The session the move is measured to. */
  date: string | null;
  /** Direction-adjusted % move from the exit session's close: positive = it kept going your way after you left. */
  move: number | null;
  peers: PeerRank | null;
  status: AfterStatus;
}

export type ExitStatus = 'ok' | 'same-session' | 'no-bars' | 'price-mismatch';

export interface ExitReading {
  key: string;
  symbol: string;
  barSymbol: string | null;
  assetType: string;
  accountTag: string;
  side: 'long' | 'short';
  bias: 'bullish' | 'bearish';
  entrySession: string;
  exitSession: string;
  carried: boolean;
  status: ExitStatus;
  /** Bars from the entry session through the exit session. */
  sessionsHeld: number | null;
  avgEntry: number;
  notional: number;
  realized: number;
  /** A split between the trip and the bars: k measured, ratio snapped to. */
  split: { k: number; ratio: number } | null;
  /** Futures: additive shift applied to the continuous series (back-adjustment), in price units. */
  shift: number | null;
  /** Best excursion your way while held, % (≥ 0); options: the underlying's. */
  mfePct: number | null;
  /** Worst excursion against you, % (≤ 0). */
  maePct: number | null;
  mfeDollars: number | null;
  maeDollars: number | null;
  /** Options: dollars are a Black-76 estimate from the entry fill's IV. */
  dollarsApprox: boolean;
  iv: number | null;
  /** Open profit surrendered: MFE $ − max(realized, 0) when the trip was up, else 0. */
  giveback: number | null;
  /** MFE $ − realized: the giveback plus any loss taken after (or without) being up. */
  mfeLessRealized: number | null;
  after5: AfterExit;
  after20: AfterExit;
}

// ── Pure pieces ──

/** Split (and reverse-split) ratios a price series can be off by: bars ÷ fills. */
export const SPLIT_RATIOS = [1 / 50, 1 / 40, 1 / 30, 1 / 25, 1 / 20, 1 / 15, 1 / 10, 1 / 8, 1 / 5, 1 / 4, 1 / 3, 1 / 2, 2 / 3, 3 / 2, 2, 3, 4, 5, 8, 10, 15, 20, 25, 30, 40, 50];
export const SPLIT_TOLERANCE = 0.15;

/** The split ratio nearest k (in log terms), when k is within SPLIT_TOLERANCE of it; else null. */
export function snapSplit(k: number): number | null {
  if (!(k > 0)) return null;
  let best = SPLIT_RATIOS[0];
  for (const r of SPLIT_RATIOS) if (Math.abs(Math.log(k / r)) < Math.abs(Math.log(k / best))) best = r;
  return Math.abs(k / best - 1) <= SPLIT_TOLERANCE ? best : null;
}

/** Annual rate for F = S·e^{rT} in the option estimate. */
export const RATE = 0.04;
const DAY_MS = 86_400_000;
const yearsBetween = (from: string, to: string) => Math.max(1, Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY_MS)) / 365;
const dayAfter = (ymd: string) => new Date(Date.parse(`${ymd}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10);

/** Index of the bar on `date`, else the last before it; −1 when none. */
function atOrBefore(bars: DailyBar[], date: string): number {
  const i = indexOfDate(bars, date);
  return i >= 0 ? i : lastBefore(bars, date);
}

function afterExit(trip: ExitTrip, bars: DailyBar[], base: number, n: number, peersFor: ((before: string, end: string) => PeerPoint[]) | null): AfterExit {
  const sign = trip.bias === 'bullish' ? 1 : -1;
  const j = base + n;
  if (j >= bars.length) return { sessions: n, date: null, move: null, peers: null, status: 'pending' };
  const move = sign * (bars[j].close / bars[base].close - 1) * 100;
  const selfAtr = atrPctAt(bars, base);
  if (!peersFor || selfAtr === null) return { sessions: n, date: bars[j].date, move, peers: null, status: 'unranked' };
  const uni = peersFor(dayAfter(bars[base].date), bars[j].date).map((p) => ({ atrPct: p.atrPct, ret: sign * p.ret }));
  const peers = rankAmongPeers({ atrPct: selfAtr, ret: move }, uni);
  if (peers.pctile === null) return { sessions: n, date: bars[j].date, move, peers, status: 'unranked' };
  const status: AfterStatus = peers.pctile >= 90 && move > 0 ? 'ran'
    : peers.pctile <= 10 && move < 0 ? 'fell'
      : peers.pctile >= 50 ? 'above' : 'below';
  return { sessions: n, date: bars[j].date, move, peers, status };
}

/**
 * One trip against its bars (oldest first). `peersFor(before, end)` gives the
 * tracked names' ATR% and raw moves over the same sessions (null: unranked,
 * as for futures). `after`, when given, is the after-exit reading already
 * worked out for this series, exit session and direction (it depends on
 * nothing else), so peers aren't fetched again.
 */
export function reviewTrip(
  trip: ExitTrip, bars: DailyBar[] | null, peersFor: ((before: string, end: string) => PeerPoint[]) | null = null,
  after?: { after5?: AfterExit; after20?: AfterExit },
): ExitReading {
  const units = trip.lots.reduce((s, l) => s + l.qty * l.mult, 0);
  const notional = trip.lots.reduce((s, l) => s + Math.abs(l.cost), 0);
  const avgEntry = units > 0 ? trip.lots.reduce((s, l) => s + l.openPx * l.qty * l.mult, 0) / units : 0;
  const avgExit = units > 0 ? trip.lots.reduce((s, l) => s + l.closePx * l.qty * l.mult, 0) / units : 0;
  const carried = trip.entrySession < trip.exitSession && (trip.entryDay ?? trip.entrySession) < (trip.exitDay ?? trip.exitSession);
  const unmeasured = (n: number): AfterExit => ({ sessions: n, date: null, move: null, peers: null, status: 'no-bars' });
  const out: ExitReading = {
    key: trip.key, symbol: trip.symbol, barSymbol: trip.barSymbol, assetType: trip.assetType, accountTag: trip.accountTag,
    side: trip.side, bias: trip.bias, entrySession: trip.entrySession, exitSession: trip.exitSession, carried,
    status: 'ok', sessionsHeld: null, avgEntry, notional, realized: trip.realized, split: null, shift: null,
    mfePct: null, maePct: null, mfeDollars: null, maeDollars: null, dollarsApprox: false, iv: null, giveback: null, mfeLessRealized: null,
    after5: unmeasured(5), after20: unmeasured(20),
  };
  if (!carried) { out.status = 'same-session'; return out; }
  if (!bars || bars.length < 2 || !(avgEntry > 0)) { out.status = 'no-bars'; return out; }
  const ie = atOrBefore(bars, trip.entrySession);
  const ix = atOrBefore(bars, trip.exitSession);
  if (ie < 0 || ix < 0) { out.status = 'no-bars'; return out; }
  out.sessionsHeld = bars.filter((b) => b.date >= trip.entrySession && b.date <= trip.exitSession).length;
  const between = (from: string, to: string) => bars.filter((b) => b.date > from && b.date < to);
  const bull = trip.bias === 'bullish';
  // Fill prices with their times: any fill in the trip is a price seen while a lot that spans it was held.
  const marks = trip.lots.flatMap((l) => [{ t: l.openTime, p: l.openPx }, { t: l.closeTime, p: l.closePx }]).filter((m) => m.p > 0);
  const marksWhile = (l: ExitLot) => [l.openPx, l.closePx, ...(l.openTime && l.closeTime
    ? marks.filter((m) => m.t != null && m.t >= l.openTime! && m.t <= l.closeTime!).map((m) => m.p) : [])].filter((p) => p > 0);

  if (trip.assetType === 'option') {
    // The trip's MFE/MAE % is the underlying's own path, lot by lot from each lot's entry-session
    // close to its exit-session close, weighted by premium (an option fill isn't an underlying price).
    let w = 0, fav = 0, adv = 0;
    for (const l of trip.lots) {
      const i0 = atOrBefore(bars, l.openSession), i1 = atOrBefore(bars, l.closeSession);
      const ref = i0 >= 0 ? bars[i0].close : NaN;
      if (i1 < 0 || !(ref > 0)) continue;
      const path = between(l.openSession, l.closeSession);
      const highs = [...path.map((b) => b.high), bars[i1].close];
      const lows = [...path.map((b) => b.low), bars[i1].close];
      const wt = Math.abs(l.cost) || l.openPx * l.qty * l.mult;
      w += wt;
      fav += wt * Math.max(0, bull ? Math.max(...highs) / ref - 1 : 1 - Math.min(...lows) / ref);
      adv += wt * Math.min(0, bull ? Math.min(...lows) / ref - 1 : 1 - Math.max(...highs) / ref);
    }
    if (!(w > 0)) { out.status = 'no-bars'; return out; }
    out.mfePct = (fav / w) * 100;
    out.maePct = (adv / w) * 100;
    // ≈$, lot by lot: the option's own fills while the lot was held, and between sessions a
    // Black-76 repricing at the lot's entry IV (inverted from its fill; > 7 days to expiry).
    const o = optionParts(trip.symbol);
    const sgn = trip.side === 'long' ? 1 : -1;
    let mfe = 0, mae = 0, estimated = false, ok = !!o;
    for (const l of trip.lots) {
      if (!o) break;
      const per = (p: number) => sgn * (p - l.openPx) * l.qty * l.mult;
      const seen = marksWhile(l).map(per);
      let fav = Math.max(0, ...seen), adv = Math.min(0, ...seen);
      const win = between(l.openSession, l.closeSession);
      if (win.length) {
        const i0 = atOrBefore(bars, l.openSession);
        const s0 = i0 >= 0 ? bars[i0].close : NaN;
        const T0 = yearsBetween(l.openSession, o.expiry);
        const m = s0 / o.strike;
        const isCall = o.type === 'call';
        const iv = s0 > 0 && T0 * 365 > 7 && m > 0.5 && m < 2 ? impliedVol(l.openPx, s0 * Math.exp(RATE * T0), o.strike, T0, RATE, isCall) : null;
        if (iv == null) { ok = false; break; }
        out.iv ??= iv;
        estimated = true;
        const value = (s: number, date: string) => {
          const T = date >= o.expiry ? 1 / 3650 : yearsBetween(date, o.expiry);
          return black76(s * Math.exp(RATE * T), o.strike, T, iv, RATE, isCall);
        };
        for (const b of win) {
          const up = per(value(b.high, b.date)), down = per(value(b.low, b.date));
          fav = Math.max(fav, up, down);
          adv = Math.min(adv, up, down);
        }
      }
      mfe += fav;
      mae += adv;
    }
    if (ok) {
      out.mfeDollars = mfe;
      out.maeDollars = mae;
      out.dollarsApprox = estimated;
    }
  } else {
    // Stocks and futures: bars in fill units (split ratio, futures shift), plus the fills.
    let ratio = 1;
    const eb = bars[ie];
    const firstOpen = trip.lots[0]?.openPx ?? avgEntry;
    const within = (p: number, r: number) => p >= (eb.low / r) * 0.98 && p <= (eb.high / r) * 1.02;
    const k = eb.close / avgEntry;
    if (!(Math.abs(k - 1) <= SPLIT_TOLERANCE || within(firstOpen, 1))) {
      // Off by more than a big day: a split between the trip and the (adjusted) bars, or bad bars.
      const r = snapSplit(k);
      const k2 = avgExit > 0 ? bars[ix].close / avgExit : NaN;
      if (r == null || !(within(firstOpen, r) || Math.abs(k2 / r - 1) <= SPLIT_TOLERANCE)) {
        out.status = 'price-mismatch';
        out.split = { k, ratio: r ?? NaN };
        return out;
      }
      ratio = r;
      out.split = { k, ratio };
    }
    let shift = 0;
    if (trip.assetType === 'future') {
      const lo = eb.low / ratio, hi = eb.high / ratio;
      if (firstOpen > hi) shift = firstOpen - hi; else if (firstOpen < lo) shift = firstOpen - lo;
      out.shift = shift;
    }
    const px = (p: number) => p / ratio + shift;
    const extremes = (win: DailyBar[], seen: number[]) => ({
      hi: Math.max(...win.map((b) => px(b.high)), ...seen),
      lo: Math.min(...win.map((b) => px(b.low)), ...seen),
    });
    // Dollars lot by lot, over each lot's own holding window: a lot bought after the
    // run, or sold before it, didn't hold the trip's best move. The trip's % is the
    // same reading over the entered notional, so it is a move a held lot saw.
    let mfe = 0, mae = 0, entered = 0;
    for (const l of trip.lots) {
      const x = extremes(between(l.openSession, l.closeSession), marksWhile(l));
      const gain = bull ? x.hi - l.openPx : l.openPx - x.lo;
      const loss = bull ? x.lo - l.openPx : l.openPx - x.hi;
      mfe += Math.max(0, gain) * l.qty * l.mult;
      mae += Math.min(0, loss) * l.qty * l.mult;
      entered += l.openPx * l.qty * l.mult;
    }
    out.mfeDollars = mfe;
    out.maeDollars = mae;
    out.mfePct = entered > 0 ? (mfe / entered) * 100 : null;
    out.maePct = entered > 0 ? (mae / entered) * 100 : null;
  }
  if (out.mfeDollars != null) {
    out.giveback = out.mfeDollars > 0 ? Math.max(0, out.mfeDollars - Math.max(trip.realized, 0)) : 0;
    out.mfeLessRealized = out.mfeDollars - trip.realized;
  }
  out.after5 = after?.after5 ?? afterExit(trip, bars, ix, 5, trip.assetType === 'future' ? null : peersFor);
  out.after20 = after?.after20 ?? afterExit(trip, bars, ix, 20, trip.assetType === 'future' ? null : peersFor);
  return out;
}

// ── Summary ──

/** Dollar readings of a set of trips. */
export interface ExitDollars {
  trips: number;
  mfeDollars: number;
  realized: number;
  /** Open profit surrendered on trips that were up (ExitReading.giveback). */
  giveback: number;
  /** Σ MFE $ − realized: the giveback plus the losses below. */
  mfeLessRealized: number;
  /** Up at some point, closed red: how many, and what they lost. */
  upThenRed: number;
  upThenRedPnl: number;
  /** Never up while held: how many, and what they lost. */
  neverUp: number;
  neverUpPnl: number;
}

export interface ExitSummary extends ExitDollars {
  trips: number;
  carried: number;
  reviewed: number;
  noBars: number;
  mismatch: number;
  splitFlagged: number;
  /** Reviewed trips with a dollar figure (options need an invertible IV); the ExitDollars fields total them. */
  withDollars: number;
  /** From fills and bars: stocks, futures, and options with no session between their fills. */
  exact: ExitDollars;
  /** Options repriced with Black-76 between sessions ("≈"): kept apart from the exact dollars. */
  approx: ExitDollars;
  after20: { measured: number; ranked: number; ran: number; ranShare: number | null; fell: number; pending: number };
  after5: { measured: number; ranked: number; ran: number; ranShare: number | null; pending: number };
}

function dollarsOf(xs: ExitReading[]): ExitDollars {
  const up = xs.filter((r) => (r.mfeDollars ?? 0) > 0);
  const upRed = up.filter((r) => r.realized < 0);
  const never = xs.filter((r) => !((r.mfeDollars ?? 0) > 0));
  const sum = (ys: ExitReading[], f: (r: ExitReading) => number) => ys.reduce((s, r) => s + f(r), 0);
  return {
    trips: xs.length,
    mfeDollars: sum(xs, (r) => r.mfeDollars ?? 0),
    realized: sum(xs, (r) => r.realized),
    giveback: sum(xs, (r) => r.giveback ?? 0),
    mfeLessRealized: sum(xs, (r) => r.mfeLessRealized ?? 0),
    upThenRed: upRed.length,
    upThenRedPnl: sum(upRed, (r) => r.realized),
    neverUp: never.length,
    neverUpPnl: sum(never, (r) => r.realized),
  };
}

export function summarize(readings: ExitReading[], tripCount = readings.length): ExitSummary {
  const carried = readings.filter((r) => r.carried);
  const ok = carried.filter((r) => r.status === 'ok');
  const dollars = ok.filter((r) => r.mfeDollars != null);
  const h = (key: 'after5' | 'after20') => {
    const measured = ok.filter((r) => r[key].move != null);
    const ranked = measured.filter((r) => r[key].peers?.pctile != null);
    const ran = ranked.filter((r) => r[key].status === 'ran').length;
    return {
      measured: measured.length, ranked: ranked.length, ran, ranShare: ranked.length ? ran / ranked.length : null,
      fell: ranked.filter((r) => r[key].status === 'fell').length,
      pending: ok.filter((r) => r[key].status === 'pending').length,
    };
  };
  return {
    ...dollarsOf(dollars),
    trips: tripCount,
    carried: carried.length,
    reviewed: ok.length,
    noBars: carried.filter((r) => r.status === 'no-bars').length,
    mismatch: carried.filter((r) => r.status === 'price-mismatch').length,
    splitFlagged: ok.filter((r) => r.split != null).length,
    withDollars: dollars.length,
    exact: dollarsOf(dollars.filter((r) => !r.dollarsApprox)),
    approx: dollarsOf(dollars.filter((r) => r.dollarsApprox)),
    after20: h('after20'),
    after5: h('after5'),
  };
}

// ── Assembly from the database (memoized) ──

const multOf = (symbol: string, assetType: string) => (assetType === 'future' ? getFuturesMultiplier(symbol) : assetType === 'option' ? 100 : 1);

/** The idea_bars series a trip is measured on: candidates in order. */
export function barCandidates(symbol: string, assetType: string): string[] {
  if (assetType === 'option') {
    const u = optionParts(symbol)?.underlying ?? symbol.trim().split(/\s+/)[0];
    return [u.replace(/^\$/, '').toUpperCase()];
  }
  if (assetType === 'future') return [...new Set([getFuturesRootSymbol(symbol), `/${futuresFamily(symbol)}`])];
  return [symbol.toUpperCase()];
}

/** Lot groups → the trip shape reviewTrip reads. */
export function exitTripOf(group: LotRow[], barSymbol: string | null): ExitTrip | null {
  const first = group[0];
  const opens = group.map((l) => l.open_time).filter((t): t is string => !!t).sort();
  const closes = group.map((l) => l.close_time).filter((t): t is string => !!t).sort();
  const firstLot = [...group].sort((a, b) => String(a.open_time ?? a.open_date).localeCompare(String(b.open_time ?? b.open_date)))[0];
  const side = (firstLot.side === 'short' ? 'short' : firstLot.side === 'long' ? 'long' : null);
  if (!side) return null;
  const bias = biasOf(first.symbol, first.asset_type, side);
  if (!bias) return null;
  const entrySession = sessionDay(first.asset_type, first.open_date ?? first.close_date, opens[0] ?? null);
  const lastClose = group.reduce((m, l) => (l.close_date > m ? l.close_date : m), first.close_date);
  const exitSession = sessionDay(first.asset_type, lastClose, closes[closes.length - 1] ?? null);
  if (!entrySession || !exitSession) return null;
  const entryDay = etDay(first.open_date ?? first.close_date, opens[0] ?? null) ?? entrySession;
  const exitDay = etDay(lastClose, closes[closes.length - 1] ?? null) ?? exitSession;
  const mult = multOf(first.symbol, first.asset_type);
  const sorted = [...group].sort((a, b) => String(a.open_time ?? a.open_date).localeCompare(String(b.open_time ?? b.open_date)));
  return {
    key: tripKeyOf(group), symbol: first.symbol, assetType: first.asset_type, accountTag: first.account_tag,
    side, bias, barSymbol, entrySession, exitSession, entryDay, exitDay,
    lots: sorted.map((l) => {
      const q = Math.abs(l.quantity) || 1;
      return {
        qty: q, mult, openPx: Math.abs(l.cost_basis) / (q * mult), closePx: Math.abs(l.proceeds) / (q * mult),
        cost: Math.abs(l.cost_basis), pnl: l.realized_pnl,
        openTime: l.open_time ?? null, closeTime: l.close_time ?? null,
        openSession: sessionDay(l.asset_type, l.open_date ?? l.close_date, l.open_time ?? null) ?? entrySession,
        closeSession: sessionDay(l.asset_type, l.close_date, l.close_time ?? null) ?? exitSession,
      };
    }),
    realized: group.reduce((s, l) => s + (l.realized_pnl ?? 0), 0),
  };
}

const cache = new Map<number, { fp: string; readings: Map<string, ExitReading>; trips: number }>();
/**
 * After-exit readings by series, exit session and direction. They depend only
 * on the bars, so they outlive a trade sync (which rebuilds closed_trades and
 * would otherwise reload every tracked name's bars to rank a handful of new
 * exits, most of them too recent to rank anyway).
 */
let afterCache: { fp: string; map: Map<string, { after5?: AfterExit; after20?: AfterExit }> } = { fp: '', map: new Map() };

const one = (sql: string) => {
  try { return String(Object.values(getDb().prepare(sql).get() as Record<string, unknown>)[0] ?? ''); } catch { return ''; }
};
const barsFingerprint = () => [
  one(`SELECT MAX(date) FROM idea_bars WHERE symbol = 'SPY'`),
  one(`SELECT COUNT(*) FROM idea_universe`),
  // A split heal rewrites old bars (src/ideas/bars.ts); the persisted log sees one from any process.
  one(`SELECT COALESCE(MAX(id), 0) FROM idea_bar_heals`),
].join('|');
const fingerprint = (year: number, barsFp: string) => [year, one(`SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM closed_trades`), barsFp].join('|');

/** Every round trip closed in `year`, reviewed (same-session trips carry status 'same-session'). Keyed by trip key. */
export function exitReadings(year = new Date().getFullYear()): { readings: Map<string, ExitReading>; trips: number } {
  const barsFp = barsFingerprint();
  const fp = fingerprint(year, barsFp);
  const hit = cache.get(year);
  if (hit && hit.fp === fp) return hit;
  if (afterCache.fp !== barsFp) afterCache = { fp: barsFp, map: new Map() };
  const db = getDb();
  const lots = db.prepare('SELECT * FROM closed_trades WHERE close_date >= ? AND close_date <= ?').all(`${year}-01-01`, `${year}-12-31`) as LotRow[];
  const groups = groupLots(lots);
  // Peers rank exits, all in `year`: their bars from the November before (ATR needs 15 sessions).
  const barsFrom = `${year - 1}-11-01`;
  // A trip's own series reaches back to its oldest entry (a 2026 position sold in 2027), 60 days early for the ATR.
  const oldestOpen = lots.reduce((m, l) => { const d = String(l.open_date ?? l.close_date).slice(0, 10); return d < m ? d : m; }, barsFrom);
  const seriesFrom = oldestOpen < barsFrom ? new Date(Date.parse(`${oldestOpen}T12:00:00Z`) - 60 * DAY_MS).toISOString().slice(0, 10) : barsFrom;
  const barStmt = db.prepare('SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date >= ? ORDER BY date');
  const seriesCache = new Map<string, DailyBar[]>();
  const series = (sym: string) => {
    if (!seriesCache.has(sym)) seriesCache.set(sym, barStmt.all(sym, seriesFrom) as DailyBar[]);
    return seriesCache.get(sym)!;
  };

  // Peers: every tracked name's bars, loaded once, only if a trip needs ranking; not kept after.
  let universe: DailyBar[][] | null = null;
  const loadUniverse = (): DailyBar[][] => {
    const wanted = new Set(trackedSymbols());
    const by = new Map<string, DailyBar[]>();
    const rows = db.prepare('SELECT symbol, date, open, high, low, close, volume FROM idea_bars WHERE date >= ? ORDER BY symbol, date').all(barsFrom) as (DailyBar & { symbol: string })[];
    for (const r of rows) {
      if (!wanted.has(r.symbol)) continue;
      (by.get(r.symbol) ?? by.set(r.symbol, []).get(r.symbol)!).push({ date: r.date, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume });
    }
    return [...by.values()];
  };
  const peerCache = new Map<string, PeerPoint[]>();
  const peersFor = (before: string, end: string): PeerPoint[] => {
    const k = `${before}|${end}`;
    let p = peerCache.get(k);
    if (!p) {
      universe ??= loadUniverse();
      p = peerPoints(universe, before, end);
      peerCache.set(k, p);
    }
    return p;
  };

  const readings = new Map<string, ExitReading>();
  for (const g of groups) {
    const first = g[0];
    let barSymbol: string | null = null;
    let bars: DailyBar[] | null = null;
    for (const c of barCandidates(first.symbol, first.asset_type)) {
      const b = series(c);
      if (b.length) { barSymbol = c; bars = b; break; }
    }
    // TradeStation quotes some futures on another scale than the fills (yen ×100).
    if (bars && first.asset_type === 'future' && barSymbol) {
      const f = tsFuturesPriceToCme(barSymbol, 1);
      if (f !== 1) bars = bars.map((b) => ({ ...b, open: b.open * f, high: b.high * f, low: b.low * f, close: b.close * f }));
    }
    const trip = exitTripOf(g, barSymbol);
    if (!trip) continue;
    const ak = `${barSymbol}|${trip.exitSession}|${trip.bias}|${trip.assetType === 'future'}`;
    const reading = reviewTrip(trip, bars, peersFor, afterCache.map.get(ak));
    if (reading.status === 'ok') {
      // A horizon still in the future is worked out again next time; a measured one never changes.
      afterCache.map.set(ak, {
        ...(reading.after5.status !== 'pending' ? { after5: reading.after5 } : {}),
        ...(reading.after20.status !== 'pending' ? { after20: reading.after20 } : {}),
      });
    }
    readings.set(trip.key, reading);
  }
  const fresh = { fp, readings, trips: groups.length };
  cache.set(year, fresh);
  return fresh;
}

export interface ExitReview {
  year: number;
  summary: ExitSummary;
  worstGivebacks: ExitReading[];
  soldThenRan: ExitReading[];
  /** Underlyings with carried trips but no daily bars. */
  noBars: string[];
  /** Trips where a split was snapped or no ratio fit (left out). */
  splits: ExitReading[];
  rows?: ExitReading[];
}

export function getExitReview(opts: { year?: number; rows?: boolean } = {}): ExitReview {
  const year = opts.year ?? new Date().getFullYear();
  const { readings, trips } = exitReadings(year);
  const all = [...readings.values()];
  const ok = all.filter((r) => r.carried && r.status === 'ok');
  return {
    year,
    summary: summarize(all, trips),
    worstGivebacks: ok.filter((r) => r.giveback != null).sort((a, b) => (b.giveback ?? 0) - (a.giveback ?? 0)).slice(0, 10),
    soldThenRan: ok.filter((r) => r.after20.status === 'ran').sort((a, b) => (b.after20.move ?? 0) - (a.after20.move ?? 0)).slice(0, 10),
    noBars: [...new Set(all.filter((r) => r.carried && r.status === 'no-bars').map((r) => r.barSymbol ?? barCandidates(r.symbol, r.assetType)[0]))].sort(),
    splits: all.filter((r) => r.carried && (r.split != null || r.status === 'price-mismatch')),
    ...(opts.rows ? { rows: all.filter((r) => r.carried) } : {}),
  };
}
