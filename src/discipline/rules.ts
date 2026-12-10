/**
 * Discipline rules — the 2026-11-05 strategy review turned into numbers the
 * dashboard watches. Pure functions over lots, fills and positions; the
 * monitor (monitor.ts) feeds them from the database and raises the alerts.
 *
 * Core trading discipline rules:
 *   - monthly turnover cap & same-day share tracking;
 *   - same-day round-trip guard outside configured allowlist;
 *   - starter first-fill size cap;
 *   - mixed 50/200 daily trend informational flag;
 *   - book QQQ-beta cap and commodity futures notional cap.
 *
 * Turnover is measured exactly as the review measured it, so the cap means
 * the same thing: Σ |cost basis| of stock + option lots, by ET close month.
 * Same-day share = the part of that whose lot opened the same ET day.
 */
import { etDateOf, futuresSessionOf, isTradingDay } from '../util/market-hours';
import type { GivebackState, TradeOpened } from './day-types';

// ── Shapes ──

export interface DLot {
  account_id: string;
  account_tag: string;
  symbol: string;
  asset_type: string;
  open_date: string | null;
  close_date: string;
  open_time: string | null;
  close_time: string | null;
  cost_basis: number;
  realized_pnl: number;
}

export interface DFill {
  fill_id: string;
  account_id: string;
  account_tag: string;
  symbol: string;
  asset_type: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  multiplier: number;
  time: string | null;
  et_date: string | null;
}

// ── Helpers ──

/** Stock for an option ("NVDA 261120C200" or OCC "NVDA  261120C00200000"); futures root without month. */
export function underlyingOf(symbol: string, assetType: string): string {
  if (assetType === 'option') return symbol.trim().split(/\s+/)[0];
  if (assetType === 'future') return symbol.replace(/^\//, '').replace(/[FGHJKMNQUVXZ]\d{1,2}$/, '');
  return symbol;
}

/** ET date of a lot side: the fill time when there is one (the stored date is the UTC date), else the stored date. */
export function etDay(date: string | null, time: string | null): string | null {
  if (time) return etDateOf(time) ?? date;
  return date ? date.slice(0, 10) : null;
}

/**
 * The session a fill or lot side belongs to: the ET date for stocks and
 * options; for futures the Globex session (6 PM → 5 PM ET, dated by the day it
 * ends), so an evening entry closed the next morning is one session and a
 * Sunday-evening entry is Monday's.
 */
export function sessionDay(assetType: string, date: string | null, time: string | null): string | null {
  if (assetType === 'future' && time) return futuresSessionOf(time) ?? etDay(date, time);
  return etDay(date, time);
}

/**
 * Two moments are one "day" for the money map's rule 1 ("carry, or don't
 * trade": willing to hold it overnight) when they share a session or an ET
 * date. Stocks and options: the ET date. Futures: either one, so an evening
 * entry closed the next morning (one Globex session) is a day trade, and so
 * is a hold that only crosses the 5–6 PM break (one ET date): crossing the
 * settle is not holding overnight.
 */
export function oneDay(a: { session: string; et: string }, b: { session: string; et: string }): boolean {
  return a.session === b.session || a.et === b.et;
}

const isSecurity = (assetType: string) => assetType === 'equity' || assetType === 'option';

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Trading sessions in a month: total, and those on or before `asOf`. */
export function sessionsInMonth(month: string, asOf: string): { total: number; elapsed: number } {
  const [y, m] = month.split('-').map(Number);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  let total = 0, elapsed = 0;
  for (let d = 1; d <= days; d++) {
    const ymd = `${month}-${String(d).padStart(2, '0')}`;
    if (!isTradingDay(ymd)) continue;
    total++;
    if (ymd <= asOf) elapsed++;
  }
  return { total, elapsed };
}

// ── Turnover ──

export interface MonthTurnover {
  month: string;
  /** Σ |cost basis|, stock + option lots closed this month. */
  dollars: number;
  /** The part of `dollars` whose lot opened the same ET day it closed. */
  sameDayDollars: number;
  sameDayShare: number | null;
  pnl: number;
  sameDayPnl: number;
  lots: number;
  /** Futures lots' cost basis is notional; reported apart, never in the cap. */
  futuresNotional: number;
}

export function turnoverByMonth(lots: DLot[]): MonthTurnover[] {
  const by = new Map<string, MonthTurnover>();
  for (const l of lots) {
    const close = etDay(l.close_date, l.close_time);
    if (!close) continue;
    const month = close.slice(0, 7);
    const t = by.get(month) ?? { month, dollars: 0, sameDayDollars: 0, sameDayShare: null, pnl: 0, sameDayPnl: 0, lots: 0, futuresNotional: 0 };
    const cost = Math.abs(l.cost_basis ?? 0);
    if (l.asset_type === 'future') {
      t.futuresNotional += cost;
    } else if (isSecurity(l.asset_type)) {
      t.dollars += cost;
      t.pnl += l.realized_pnl ?? 0;
      t.lots++;
      if (etDay(l.open_date, l.open_time) === close) {
        t.sameDayDollars += cost;
        t.sameDayPnl += l.realized_pnl ?? 0;
      }
    }
    by.set(month, t);
  }
  for (const t of by.values()) t.sameDayShare = t.dollars > 0 ? t.sameDayDollars / t.dollars : null;
  return [...by.values()].sort((a, b) => a.month.localeCompare(b.month));
}

/** Month-end projection at the month-to-date pace; null before the first session. */
export function projectMonth(dollars: number, month: string, asOf: string): number | null {
  const { total, elapsed } = sessionsInMonth(month, asOf);
  return elapsed > 0 ? (dollars / elapsed) * total : null;
}

// ── Same-day trips ──

export interface SameDayTrip {
  key: string;
  date: string;
  accountId: string;
  accountTag: string;
  underlying: string;
  symbols: string[];
  lots: number;
  dollars: number;
  pnl: number;
  /** The underlying is on the allowed list (MU). */
  allowed: boolean;
}

/** Stock + option lots opened and closed the same ET day, by (date, account, underlying). */
export function sameDayTrips(lots: DLot[], allowed: Set<string>, from?: string, to?: string): SameDayTrip[] {
  const by = new Map<string, SameDayTrip>();
  for (const l of lots) {
    if (!isSecurity(l.asset_type)) continue;
    const close = etDay(l.close_date, l.close_time);
    const open = etDay(l.open_date, l.open_time);
    if (!close || open !== close) continue;
    if ((from && close < from) || (to && close > to)) continue;
    const u = underlyingOf(l.symbol, l.asset_type).toUpperCase();
    const key = `${close}|${l.account_id}|${u}`;
    const t = by.get(key) ?? {
      key, date: close, accountId: l.account_id, accountTag: l.account_tag, underlying: u,
      symbols: [], lots: 0, dollars: 0, pnl: 0, allowed: allowed.has(u),
    };
    if (!t.symbols.includes(l.symbol)) t.symbols.push(l.symbol);
    t.lots++;
    t.dollars += Math.abs(l.cost_basis ?? 0);
    t.pnl += l.realized_pnl ?? 0;
    by.set(key, t);
  }
  return [...by.values()].sort((a, b) => a.date.localeCompare(b.date) || b.dollars - a.dollars);
}

// ── Entries ──

export interface Entry {
  fillId: string;
  /** Every opening fill in the burst, first included (lots join on these: closed_trades.trade_id starts with the opening fill's id). */
  fillIds: string[];
  /** ET date; for futures the Globex session (sessionDay). */
  date: string;
  time: string | null;
  accountId: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  /** quantity × price × multiplier (the whole burst). */
  dollars: number;
  /** The position was flat before this entry: the trip's first. */
  first: boolean;
  /** Opening fills merged into this entry (a burst; see entriesFrom). */
  fills: number;
  /**
   * An add's yardstick: the position's average entry price just before it
   * (average cost, so partial sales don't move it). Null for a first entry, and
   * for an add to a position opened before the window (its cost isn't known).
   */
  avgBefore: number | null;
  /** Futures: the instrument family (futuresFamily), set where a futures add is measured against its family-month average. */
  family?: string;
}

/**
 * Opening fills chained within this long of each other, same account, symbol
 * and side, nothing closed in between, are one entry: an order clicked twice
 * or split into pieces (AMD 250 + 250 a second apart on 11/10) is one decision,
 * one alert, and its size is the sum.
 */
export const BURST_MS = 2 * 60_000;

/**
 * Every entry (a burst of opening fills; BURST_MS), marked first when the
 * (account, symbol) position was flat before it. The replay starts flat at the
 * window's first fill, so a closing fill against a position from before the
 * window is ignored, and an opening fill on a key with no earlier fills in the
 * window counts as an add when the position ledger says it was already open
 * the day before (`heldBefore`, asked with the fill's ET calendar date: the
 * ledger's dates are calendar days, and an evening futures fill's session is
 * tomorrow). An entry keeps its first fill's id and time; a futures entry is
 * dated by its Globex session.
 */
export function entriesFrom(fills: DFill[], heldBefore: (accountId: string, symbol: string, date: string) => boolean): Entry[] {
  const pos = new Map<string, number>();
  const seen = new Set<string>();
  /** The entry a next opening fill on this key may join, and its last fill's time. */
  const open = new Map<string, { entry: Entry; lastMs: number; multiplier: number }>();
  /** Average cost of the open position (quantity unsigned); `known` false when it predates the window. */
  const cost = new Map<string, { qty: number; avg: number; known: boolean }>();
  const out: Entry[] = [];
  const sorted = [...fills].sort((a, b) =>
    (a.time ?? a.et_date ?? '').localeCompare(b.time ?? b.et_date ?? '') || a.fill_id.localeCompare(b.fill_id));
  for (const f of sorted) {
    const key = `${f.account_id}|${f.symbol}`;
    const q = Math.abs(f.quantity);
    const before = pos.get(key) ?? 0;
    // The position ledger (heldBefore) is by ET calendar date; a futures entry is dated by its session.
    const etDate = f.et_date ?? (f.time ? etDateOf(f.time) : null) ?? '';
    const date = (f.asset_type === 'future' && f.time ? futuresSessionOf(f.time) : null) ?? etDate;
    if (f.effect === 'open') {
      const signed = f.side === 'buy' ? q : -q;
      const ms = f.time ? Date.parse(f.time) : NaN;
      const mult = f.multiplier || 1;
      const prev = open.get(key);
      if (prev && prev.entry.side === f.side && Number.isFinite(ms) && ms - prev.lastMs <= BURST_MS) {
        const e = prev.entry;
        e.quantity += q;
        e.dollars += q * f.price * mult;
        e.price = e.dollars / (e.quantity * prev.multiplier);
        e.fills += 1;
        e.fillIds.push(f.fill_id);
        prev.lastMs = ms;
      } else {
        const first = before === 0 && !(!seen.has(key) && heldBefore(f.account_id, f.symbol, etDate));
        const c = before !== 0 ? cost.get(key) : undefined;
        const entry: Entry = {
          fillId: f.fill_id, fillIds: [f.fill_id], date, time: f.time, accountId: f.account_id, accountTag: f.account_tag,
          symbol: f.symbol, underlying: underlyingOf(f.symbol, f.asset_type).toUpperCase(), assetType: f.asset_type,
          side: f.side, quantity: q, price: f.price, dollars: q * f.price * mult, first, fills: 1,
          avgBefore: c?.known ? c.avg : null,
        };
        out.push(entry);
        if (Number.isFinite(ms)) open.set(key, { entry, lastMs: ms, multiplier: mult });
        else open.delete(key);
      }
      // Average cost: a flat position starts over (unknown if it was really held from before the window).
      const c = before !== 0 ? cost.get(key) : undefined;
      if (!c) {
        const fromBefore = before === 0 && !seen.has(key) && heldBefore(f.account_id, f.symbol, etDate);
        cost.set(key, { qty: q, avg: f.price, known: !fromBefore && before === 0 });
      } else {
        c.avg = (c.avg * c.qty + f.price * q) / (c.qty + q);
        c.qty += q;
      }
      pos.set(key, before + signed);
    } else {
      open.delete(key);
      if (before > 0 && f.side === 'sell') pos.set(key, Math.max(0, before - q));
      else if (before < 0 && f.side === 'buy') pos.set(key, Math.min(0, before + q));
      const left = Math.abs(pos.get(key) ?? 0);
      const c = cost.get(key);
      if (c) { if (left === 0) cost.delete(key); else c.qty = left; }
    }
    seen.add(key);
  }
  return out;
}

// ── Carried vs same-day: the 2026-11-19 money map ──
//
// Scoreboard compares carried vs same-day realized P&L and same-day trip
// frequency against your configured baseline targets. Rule 1: carry, or don't trade; no same-day re-entry after a stop.
// Rule 2: add only above entry. The weekly scoreboard is these numbers.

export interface CarryTrip {
  accountId: string;
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  /** ET dates (futures: Globex sessions): first open, last close. */
  open: string;
  close: string;
  /** First open and last close on one day (oneDay: futures, the same session or ET date). */
  sameDay: boolean;
  pnl: number;
  lots: number;
  /** The lots behind the trip (the rule ledger joins them to round trips by trade_id). */
  members: DLot[];
}

/**
 * Round trips as the money map counted them: the dashboard's groupLots rule
 * (one account and contract; lots chain while the next opens on or before the
 * running last close), on ET dates. Same-day = first open and last close on
 * the same ET date, so same-day re-entries in one contract are one trip
 * (MU 7/15/26: one trip, 8 re-entries). Crypto is out; futures are in, and
 * chain on Globex sessions (sessionDay). A futures trip is same-day when its
 * first open and last close share a session or an ET date (oneDay): an
 * evening entry closed the next morning is one session, and a hold that only
 * crosses the 5–6 PM break (3:48 PM → 7:58 PM) is one ET date; carried means
 * across a settle and overnight.
 */
export function carryTrips(lots: DLot[]): CarryTrip[] {
  const by = new Map<string, { l: DLot; o: string; c: string; eo: string; ec: string }[]>();
  for (const l of lots) {
    if (l.asset_type === 'crypto') continue;
    const c = sessionDay(l.asset_type, l.close_date, l.close_time)?.slice(0, 10);
    const o = sessionDay(l.asset_type, l.open_date, l.open_time)?.slice(0, 10) ?? c;
    if (!c || !o) continue;
    const ec = etDay(l.close_date, l.close_time)?.slice(0, 10) ?? c;
    const eo = etDay(l.open_date, l.open_time)?.slice(0, 10) ?? ec;
    const k = `${l.account_id}|${l.symbol}`;
    (by.get(k) ?? by.set(k, []).get(k)!).push({ l, o, c, eo, ec });
  }
  const out: CarryTrip[] = [];
  for (const rows of by.values()) {
    rows.sort((a, b) => a.o.localeCompare(b.o) || a.c.localeCompare(b.c));
    let cur: typeof rows = [];
    let maxC = '';
    const flush = () => {
      if (!cur.length) return;
      const f = cur[0].l;
      const eo = cur.reduce((m, r) => (r.eo < m ? r.eo : m), cur[0].eo);
      const ec = cur.reduce((m, r) => (r.ec > m ? r.ec : m), cur[0].ec);
      out.push({
        accountId: f.account_id, accountTag: f.account_tag, symbol: f.symbol,
        underlying: underlyingOf(f.symbol, f.asset_type).toUpperCase(), assetType: f.asset_type,
        open: cur[0].o, close: maxC, sameDay: oneDay({ session: cur[0].o, et: eo }, { session: maxC, et: ec }),
        pnl: cur.reduce((s, r) => s + (r.l.realized_pnl ?? 0), 0), lots: cur.length,
        members: cur.map((r) => r.l),
      });
    };
    for (const r of rows) {
      if (cur.length && r.o <= maxC) {
        cur.push(r);
        if (r.c > maxC) maxC = r.c;
      } else {
        flush();
        cur = [r];
        maxC = r.c;
      }
    }
    flush();
  }
  return out.sort((a, b) => a.close.localeCompare(b.close) || a.open.localeCompare(b.open));
}

export interface Reentry {
  entry: Entry;
  /** The latest losing close in the name earlier that day (futures: that session or ET date). */
  lossSymbol: string;
  lossAccountTag: string;
  lossAt: string;
  loss: number;
  /** Σ of that day's losing closes in the name before the entry. */
  lossesBefore: number;
}

/**
 * Entries (first or add, any account) in a name that already had a losing
 * close earlier the same day: "no same-day re-entry into a name you were
 * just stopped out of". A losing close is one closing fill (account, contract,
 * time) whose lots net below zero, as trip-context counts them. The name is
 * the underlying, so stopping out of MU stock and buying MU calls counts.
 * The day is the ET date; for futures also the Globex session (oneDay), so a
 * loss at 8 PM and a re-entry at 9 AM (one session) counts, and so does a
 * 6:30 PM re-entry after a 1:31 PM loss (one ET date, two sessions).
 */
export function reentriesAfterLoss(entries: Entry[], lots: DLot[]): Reentry[] {
  type Close = { name: string; session: string; et: string; ms: number; at: string; pnl: number; symbol: string; tag: string };
  const closes = new Map<string, Close>();
  for (const l of lots) {
    if (!l.close_time || l.asset_type === 'crypto') continue;
    const ms = Date.parse(l.close_time);
    const session = sessionDay(l.asset_type, l.close_date, l.close_time)?.slice(0, 10);
    const et = etDay(l.close_date, l.close_time)?.slice(0, 10) ?? session;
    if (!Number.isFinite(ms) || !session || !et) continue;
    const k = `${l.account_id}|${l.symbol}|${l.close_time}`;
    const c = closes.get(k) ?? closes.set(k, {
      name: underlyingOf(l.symbol, l.asset_type).toUpperCase(), session, et, ms, at: l.close_time, pnl: 0, symbol: l.symbol, tag: l.account_tag,
    }).get(k)!;
    c.pnl += l.realized_pnl ?? 0;
  }
  // Each losing close under its session and its ET date (the same key for stocks).
  const losses = new Map<string, Close[]>();
  for (const c of closes.values()) {
    if (c.pnl >= 0) continue;
    for (const d of new Set([c.session, c.et])) {
      const k = `${d}|${c.name}`;
      (losses.get(k) ?? losses.set(k, []).get(k)!).push(c);
    }
  }

  const out: Reentry[] = [];
  for (const e of entries) {
    if (!e.time || e.assetType === 'crypto') continue;
    const t = Date.parse(e.time);
    const et = etDateOf(e.time) ?? e.date;
    const at = { session: e.date, et };
    const prior = [...new Set([...(losses.get(`${e.date}|${e.underlying}`) ?? []), ...(losses.get(`${et}|${e.underlying}`) ?? [])])]
      .filter((c) => c.ms < t && oneDay(at, c))
      .sort((a, b) => a.ms - b.ms);
    if (!prior.length) continue;
    const last = prior[prior.length - 1];
    out.push({
      entry: e, lossSymbol: last.symbol, lossAccountTag: last.tag, lossAt: last.at, loss: last.pnl,
      lossesBefore: prior.reduce((s, c) => s + c.pnl, 0),
    });
  }
  return out;
}

/** Monday of the calendar week holding `ymd`. */
export function weekOf(ymd: string): string {
  const d = new Date(`${ymd.slice(0, 10)}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** Default baseline targets for same-day trip frequency and average loss per trip. */
export const SAME_DAY_TARGET = { perMonth: 25, perWeek: 6, perTrip: -300 } as const;

export interface Score {
  carriedPnl: number;
  carriedTrips: number;
  sameDayPnl: number;
  sameDayTrips: number;
  /** Entries in a name after a losing close in it the same day. */
  reentries: number;
  /** Stock and option adds priced in the position's favour vs its average entry (above for a long, below for a short). */
  addsAbove: number;
  addsAboveDollars: number;
  /** Adds at or against the average entry: averaging down. */
  addsBelow: number;
  addsBelowDollars: number;
  /** Adds to positions opened before the fills begin: average entry unknown. */
  addsUnknownDollars: number;
  /** Futures adds (futuresAdds, by account + instrument + contract month) priced in the position's favour vs its average entry. */
  futuresAddsAbove: number;
  /** Futures adds priced against it: averaging down. */
  futuresAddsBelow: number;
}

/** Trips by ET last-exit date, entries by ET entry date (futures by session), both inside `inRange`. */
export function scoreOf(trips: CarryTrip[], entries: Entry[], reentries: Reentry[], inRange: (ymd: string) => boolean, futAdds: FuturesAdd[] = []): Score {
  const s: Score = {
    carriedPnl: 0, carriedTrips: 0, sameDayPnl: 0, sameDayTrips: 0, reentries: 0,
    addsAbove: 0, addsAboveDollars: 0, addsBelow: 0, addsBelowDollars: 0, addsUnknownDollars: 0,
    futuresAddsAbove: 0, futuresAddsBelow: 0,
  };
  for (const a of futAdds) {
    if (!inRange(a.entry.date)) continue;
    if (a.against) s.futuresAddsBelow++; else s.futuresAddsAbove++;
  }
  for (const t of trips) {
    if (!inRange(t.close)) continue;
    if (t.sameDay) { s.sameDayTrips++; s.sameDayPnl += t.pnl; } else { s.carriedTrips++; s.carriedPnl += t.pnl; }
  }
  // Adds are rule 2's (stocks and options); a futures add is notional, and futures have rule 4.
  for (const e of entries) {
    if (e.first || !isSecurity(e.assetType) || !inRange(e.date)) continue;
    if (e.avgBefore == null) { s.addsUnknownDollars += e.dollars; continue; }
    const above = e.side === 'buy' ? e.price > e.avgBefore : e.price < e.avgBefore;
    if (above) { s.addsAbove++; s.addsAboveDollars += e.dollars; } else { s.addsBelow++; s.addsBelowDollars += e.dollars; }
  }
  for (const r of reentries) if (inRange(r.entry.date)) s.reentries++;
  return s;
}

// ── Rules 2–4 at entry (the money map's playbook) ──
//
// Each is an alert on the entry that breaks it, never a block, and each is
// about behaviour, not which names: the report warns that the fitted entry
// overly narrow entry filters can screen out valid setups.

/**
 * Rule 2, "start, then build": an add (stock or option) priced against the
 * position: below the average entry for a long, above it for a short. Half of
 * the 50 worst stock trades in 2024–26 were averaged down. Adds to positions
 * opened before the fills begin have no known average and are left out.
 */
export function averagingDown(entries: Entry[]): Entry[] {
  return entries.filter((e) => !e.first && isSecurity(e.assetType) && e.avgBefore != null && e.avgBefore > 0
    && (e.side === 'buy' ? e.price < e.avgBefore : e.price > e.avgBefore));
}

export interface OptionParts { underlying: string; expiry: string; type: 'call' | 'put'; strike: number }

/** TradeStation "NVDA 261120C200" or OCC "MSFT  261218P00490000" (strike × 1000 in 8 digits). */
export function optionParts(symbol: string): OptionParts | null {
  const m = /^(\S+)\s+(\d{2})(\d{2})(\d{2})([CP])(\d+(?:\.\d+)?)$/.exec(symbol.trim());
  if (!m) return null;
  const strike = /^\d{8}$/.test(m[6]) ? Number(m[6]) / 1000 : Number(m[6]);
  if (!(strike > 0)) return null;
  return { underlying: m[1].toUpperCase(), expiry: `20${m[2]}-${m[3]}-${m[4]}`, type: m[5] === 'C' ? 'call' : 'put', strike };
}

/** Rule 3: flag long-dated calls (60+ DTE) struck within 10% of spot (or ITM). */
export const LONG_CALL = { minDte: 60, minOtm: 0.10 } as const;

export interface NearMoneyCall {
  entry: Entry;
  strike: number;
  expiry: string;
  dte: number;
  /** The underlying's close on the session before the entry, as the money map measured it. */
  close: number;
  closeDate: string;
  /** strike / close − 1; under 0 = in the money. */
  otm: number;
}

/**
 * Rule 3, "calls with time and distance": a call bought to open with 60+ days
 * to expiry and a strike less than 10% above the underlying's prior close.
 * Every buy counts, adds included: adding to a call the stock has run up to
 * is buying a near-the-money call too.
 */
export function nearMoneyLongCalls(
  entries: Entry[],
  priorClose: (underlying: string, date: string) => { date: string; close: number } | null,
): NearMoneyCall[] {
  const out: NearMoneyCall[] = [];
  for (const e of entries) {
    if (e.assetType !== 'option' || e.side !== 'buy') continue;
    const o = optionParts(e.symbol);
    if (!o || o.type !== 'call') continue;
    const dte = Math.round((Date.parse(`${o.expiry}T12:00:00Z`) - Date.parse(`${e.date}T12:00:00Z`)) / 86_400_000);
    if (!(dte >= LONG_CALL.minDte)) continue;
    const c = priorClose(o.underlying.replace(/^\$/, ''), e.date);
    if (!c || !(c.close > 0)) continue;
    const otm = o.strike / c.close - 1;
    if (otm >= LONG_CALL.minOtm) continue;
    out.push({ entry: e, strike: o.strike, expiry: o.expiry, dte, close: c.close, closeDate: c.date, otm });
  }
  return out;
}

/** Micro contracts and floor-code aliases → one instrument, so /MNQ adds to /NQ and /JY is /6J. */
const FUTURES_FAMILY: Record<string, string> = {
  MNQ: 'NQ', MES: 'ES', M2K: 'RTY', MYM: 'YM', MGC: 'GC', SIL: 'SI', MHG: 'HG', MCL: 'CL', QM: 'CL', QG: 'NG', QO: 'GC', QI: 'SI',
  M6E: '6E', M6A: '6A', M6B: '6B', JY: '6J', EC: '6E', BP: '6B', AD: '6A', CD: '6C', SF: '6S',
};

/** A futures contract's instrument for rule 4: "/MNQZ26" → "NQ", "/SILZ26" → "SI". */
export function futuresFamily(symbol: string): string {
  const root = underlyingOf(symbol.toUpperCase(), 'future');
  return FUTURES_FAMILY[root] ?? root;
}

export interface FuturesAfterLoss {
  entry: Entry;
  family: string;
  /** Realized P&L in the instrument from Monday up to the entry (all accounts). */
  weekPnl: number;
}

/**
 * Rule 4, "never sized up after a run": a futures entry (first or add) in an
 * instrument that has already lost money that week. Silver in January: sized
 * to cap single-instrument futures notional relative to NAV.
 * Weeks run on Globex sessions: a Sunday-evening entry (or close) is Monday's,
 * so it starts the new week rather than ending the old one.
 */
export function futuresAfterLosingWeek(entries: Entry[], lots: DLot[]): FuturesAfterLoss[] {
  const closes = new Map<string, { week: string; ms: number; pnl: number }[]>();
  for (const l of lots) {
    if (l.asset_type !== 'future') continue;
    const date = sessionDay(l.asset_type, l.close_date, l.close_time)?.slice(0, 10);
    const ms = l.close_time ? Date.parse(l.close_time) : NaN;
    if (!date) continue;
    const fam = futuresFamily(l.symbol);
    // A close with no time counts from the end of its day: it can't be shown to precede an entry that day.
    (closes.get(fam) ?? closes.set(fam, []).get(fam)!).push({
      week: weekOf(date), ms: Number.isFinite(ms) ? ms : Date.parse(`${date}T23:59:59Z`) + 5 * 3_600_000, pnl: l.realized_pnl ?? 0,
    });
  }
  const out: FuturesAfterLoss[] = [];
  for (const e of entries) {
    if (e.assetType !== 'future' || !e.time) continue;
    const fam = futuresFamily(e.symbol);
    const t = Date.parse(e.time);
    const wk = weekOf(e.date);
    const weekPnl = (closes.get(fam) ?? []).filter((c) => c.week === wk && c.ms < t).reduce((s, c) => s + c.pnl, 0);
    if (weekPnl < 0) out.push({ entry: e, family: fam, weekPnl });
  }
  return out;
}

/** A contract's month code: "/MGCG27" → "G27"; '' when the symbol has none. */
export function futuresMonth(symbol: string): string {
  return /([FGHJKMNQUVXZ]\d{1,2})$/.exec(symbol.toUpperCase().trim())?.[1] ?? '';
}

export interface FuturesAdd {
  entry: Entry;
  family: string;
  /** Contract month code, e.g. "G27". */
  month: string;
  /** The family-month position's average entry just before the add, weighted by quantity × multiplier. */
  avgBefore: number;
  /** Units held before the add (quantity × multiplier, unsigned). */
  unitsBefore: number;
  /** Priced against the position: below the average for a long, above it for a short (averaging down). */
  against: boolean;
}

/**
 * Futures adds, measured the way rule 2 measures stock adds but per account,
 * instrument family (futuresFamily: /MGC adds to /GC) and contract month, the
 * average entry weighted by quantity × multiplier (a micro gold counts a
 * tenth of a /GC). An entry on the side of an open position in the same
 * family-month is an add; `against` when priced worse than the running
 * average. Positions from before the fills begin have no known average and
 * are left out. 11-19: /MGCG27 bought 3,625.3 and 3,629.7 at 6:39–6:40 PM,
 * then 3,595.4 at 8:43 PM against a 3,627.5 average.
 */
export function futuresAdds(fills: DFill[], entries: Entry[], heldBefore: (accountId: string, symbol: string, date: string) => boolean): FuturesAdd[] {
  const byFirst = new Map(entries.filter((e) => e.assetType === 'future').map((e) => [e.fillId, e]));
  const state = new Map<string, { units: number; avg: number; known: boolean }>();
  const seen = new Set<string>();
  const out: FuturesAdd[] = [];
  const sorted = fills.filter((f) => f.asset_type === 'future').sort((a, b) =>
    (a.time ?? a.et_date ?? '').localeCompare(b.time ?? b.et_date ?? '') || a.fill_id.localeCompare(b.fill_id));
  for (const f of sorted) {
    const family = futuresFamily(f.symbol);
    const month = futuresMonth(f.symbol);
    const key = `${f.account_id}|${family}|${month}`;
    const symKey = `${f.account_id}|${f.symbol}`;
    const etDate = f.et_date ?? (f.time ? etDateOf(f.time) : null) ?? '';
    const u = Math.abs(f.quantity) * (f.multiplier || 1);
    const dir = f.side === 'buy' ? 1 : -1;
    const st = state.get(key);
    const e = byFirst.get(f.fill_id);
    if (e && st && st.units !== 0 && Math.sign(st.units) === dir && st.known && st.avg > 0) {
      out.push({
        entry: e, family, month, avgBefore: st.avg, unitsBefore: Math.abs(st.units),
        against: dir > 0 ? e.price < st.avg : e.price > st.avg,
      });
    }
    if (f.effect === 'open') {
      if (!st || st.units === 0) {
        const fromBefore = !seen.has(symKey) && heldBefore(f.account_id, f.symbol, etDate);
        state.set(key, { units: dir * u, avg: f.price, known: !fromBefore });
      } else if (Math.sign(st.units) === dir) {
        const held = Math.abs(st.units);
        st.avg = (st.avg * held + f.price * u) / (held + u);
        st.units += dir * u;
      } else {
        // An opposite opening fill in the same family-month (a micro against a full size) nets it down.
        const left = st.units + dir * u;
        if (Math.sign(left) !== Math.sign(st.units) && left !== 0) { st.units = left; st.avg = f.price; } else st.units = left;
        if (st.units === 0) state.delete(key);
      }
    } else if (st) {
      if (Math.sign(st.units) === -dir) {
        const left = Math.abs(st.units) - u;
        if (left <= 1e-9) state.delete(key); else st.units = Math.sign(st.units) * left;
      }
    }
    seen.add(symKey);
  }
  return out;
}

export interface FuturesSize {
  family: string;
  /** |Σ signed notional| across accounts and contract months. */
  notional: number;
  /** notional / NAV. */
  multiple: number;
  positions: { symbol: string; accountTag: string; quantity: number; notional: number }[];
}

/** Rule 4's other half: notional per instrument as a multiple of net worth (the 11-11 deep dive's ≤ 1×). */
export function futuresSizes(
  positions: { symbol: string; accountTag: string; quantity: number; notional: number }[],
  nav: number,
): FuturesSize[] {
  const by = new Map<string, FuturesSize & { signed: number }>();
  for (const p of positions) {
    const fam = futuresFamily(p.symbol);
    const f = by.get(fam) ?? by.set(fam, { family: fam, notional: 0, multiple: 0, positions: [], signed: 0 }).get(fam)!;
    f.signed += Math.sign(p.quantity) * Math.abs(p.notional);
    f.positions.push(p);
  }
  return [...by.values()].map(({ signed, ...f }) => {
    const notional = Math.abs(signed);
    return { ...f, notional, multiple: nav > 0 ? notional / nav : 0 };
  }).sort((a, b) => b.notional - a.notional);
}

// ── Book beta vs QQQ ──

/** Ordinary least-squares beta of daily returns on matching dates; null under `minObs` overlaps. */
export function betaOf(asset: { date: string; close: number }[], bench: { date: string; close: number }[], minObs = 40): number | null {
  const b = new Map(bench.map((x) => [x.date, x.close]));
  const ra: number[] = [], rb: number[] = [];
  for (let i = 1; i < asset.length; i++) {
    const b0 = b.get(asset[i - 1].date), b1 = b.get(asset[i].date);
    if (b0 == null || b1 == null || !(asset[i - 1].close > 0) || !(b0 > 0)) continue;
    ra.push(asset[i].close / asset[i - 1].close - 1);
    rb.push(b1 / b0 - 1);
  }
  if (ra.length < minObs) return null;
  const ma = ra.reduce((s, x) => s + x, 0) / ra.length;
  const mb = rb.reduce((s, x) => s + x, 0) / rb.length;
  let cov = 0, varb = 0;
  for (let i = 0; i < ra.length; i++) { cov += (ra[i] - ma) * (rb[i] - mb); varb += (rb[i] - mb) ** 2; }
  return varb > 0 ? cov / varb : null;
}

/** ETF whose bars stand in for a futures root when measuring its beta. */
export const FUTURES_PROXY: Record<string, string> = {
  NQ: 'QQQ', MNQ: 'QQQ', ES: 'SPY', MES: 'SPY', RTY: 'IWM', M2K: 'IWM', YM: 'DIA', MYM: 'DIA',
  GC: 'GLD', MGC: 'GLD', SI: 'SLV', SIL: 'SLV', HG: 'CPER', PL: 'PPLT', PA: 'PALL',
  CL: 'USO', MCL: 'USO', QM: 'USO', NG: 'UNG', ZN: 'IEF', ZB: 'TLT', ZT: 'SHY', ZF: 'IEI',
};

/** Metals, energy, grains, softs, livestock: the roots the commodity limit counts. */
export const COMMODITY_ROOTS = new Set([
  'GC', 'MGC', 'SI', 'SIL', 'HG', 'MHG', 'PL', 'PA',
  'CL', 'MCL', 'QM', 'NG', 'QG', 'RB', 'HO', 'BZ',
  'ZC', 'ZS', 'ZW', 'ZL', 'ZM', 'KE', 'KC', 'CT', 'SB', 'CC', 'OJ', 'LE', 'HE', 'GF',
]);

export interface ExposureLeg {
  key: string;
  symbol: string;
  underlying: string;
  assetType: string;
  /** Signed dollars that move 1:1 with the underlying (stock value, option delta × 100 × qty × price, futures notional). */
  deltaDollars: number;
  beta: number | null;
  /** deltaDollars × beta. */
  qqqDollars: number | null;
  /** Option delta was missing; ±0.5 was used. */
  approx: boolean;
}

export interface BookBeta {
  /** Σ qqqDollars / NAV — the book's QQQ-equivalent leverage. */
  value: number | null;
  qqqDollars: number;
  nav: number;
  /** Delta dollars with no beta (no bars): left out of `value`. */
  uncoveredDollars: number;
  legs: ExposureLeg[];
}

export function bookBeta(legs: ExposureLeg[], nav: number): BookBeta {
  let qqq = 0, uncovered = 0;
  for (const l of legs) {
    if (l.qqqDollars == null) uncovered += Math.abs(l.deltaDollars);
    else qqq += l.qqqDollars;
  }
  return {
    value: nav > 0 && legs.some((l) => l.qqqDollars != null) ? qqq / nav : null,
    qqqDollars: qqq, nav, uncoveredDollars: uncovered,
    legs: [...legs].sort((a, b) => Math.abs(b.qqqDollars ?? b.deltaDollars) - Math.abs(a.qqqDollars ?? a.deltaDollars)),
  };
}

// ── The giveback rule and trades opened (Playbook Phase 3, amendments A5 / A7) ──
//
// Giveback: once the day's peak REALIZED P&L reaches givebackMinPeak, giving
// back givebackPct of it means done for the day. It reads closed trades only
// (realizedOnSession, owner 2026-11-27: the rule protects profit already
// banked, so an open position's marks never move it); until then it read the
// NAV-delta day P&L, open marks included. The peak is the lower of two
// consecutive readings, so one bad reading can't set it; the alert needs the
// breach on two readings CONFIRM_MS apart besides (monitor.ts). Nothing here
// can stop an order: these are alerts.

export interface PeakRow { peak: number | null; peakAt: string | null; prev: number | null; prevAt: string | null; last: number | null; lastAt: string | null }

/**
 * Realized P&L of the lots closed in `session` (closed_trades, the sync's
 * LIFO lots, fees in): stocks and options by the ET date of the close,
 * futures by Globex session (sessionDay), so from 6 PM a futures close
 * counts toward the next session.
 */
export function realizedOnSession(lots: DLot[], session: string): number {
  let sum = 0;
  for (const l of lots) {
    if (sessionDay(l.asset_type, l.close_date, l.close_time)?.slice(0, 10) === session) sum += l.realized_pnl;
  }
  return sum;
}

/** A previous reading older than this doesn't pair with a new one (a restart, a gap). */
export const PAIR_MAX_MS = 10 * 60_000;

/** After a confirmed reading: prev ← last (when within PAIR_MAX_MS), last ← pnl; peak = max(peak, min(prev, pnl)). A one-reading spike never sets it. */
export function nextPeak(row: PeakRow | null, pnl: number, at: string): PeakRow {
  const t = Date.parse(at);
  const lastMs = row?.lastAt ? Date.parse(row.lastAt) : NaN;
  const pairs = row?.last != null && Number.isFinite(lastMs) && Number.isFinite(t) && t >= lastMs && t - lastMs <= PAIR_MAX_MS;
  const prev = pairs ? row!.last : null;
  const prevAt = pairs ? row!.lastAt : null;
  let peak = row?.peak ?? null;
  let peakAt = row?.peakAt ?? null;
  if (prev != null) {
    const floor = Math.min(prev, pnl);
    if (peak == null || floor > peak) { peak = floor; peakAt = at; }
  }
  return { peak, peakAt, prev, prevAt, last: pnl, lastAt: at };
}

/** The giveback state of a day's row (hitAt and paused left to the caller). hit = armed and givenBackPct ≥ pct. */
export function dayGiveback(row: PeakRow | null, pct: number | null, minPeak: number): Omit<GivebackState, 'hitAt' | 'paused'> & { hit: boolean } {
  const peak = row?.peak ?? null;
  const last = row?.last ?? null;
  const givenBack = peak != null && peak > 0 && last != null ? Math.max(0, peak - last) : null;
  const givenBackPct = givenBack != null ? (givenBack / peak!) * 100 : null;
  const armed = pct != null && peak != null && peak >= minPeak;
  return {
    pct, minPeak, peak, peakAt: row?.peakAt ?? null, last, lastAt: row?.lastAt ?? null,
    givenBack, givenBackPct, armed, hit: armed && givenBackPct != null && givenBackPct >= pct!,
  };
}

/**
 * The broker order a fill belongs to: fills.order_id, else the OrderID inside
 * a TradeStation fill id 'tradestation-<OrderID>-<leg>' (the Playbook's rule,
 * src/playbook/trades.ts orderIdOf; repeated here because that module imports this one).
 */
export function fillOrderId(f: { fill_id: string; order_id?: string | null }): string | null {
  if (f.order_id != null && f.order_id !== '') return f.order_id;
  const m = /^tradestation-(\d+)-\d+$/.exec(f.fill_id);
  return m ? m[1] : null;
}

/** One per trade opened: the first entries given, the legs of one broker order (same account) counted once; time order. */
export function tradesOpened(firstEntries: Entry[], orderOf: (fillId: string) => string | null): TradeOpened[] {
  const sorted = [...firstEntries].sort((a, b) => (a.time ?? a.date).localeCompare(b.time ?? b.date) || a.fillId.localeCompare(b.fillId));
  const seen = new Set<string>();
  const out: TradeOpened[] = [];
  for (const e of sorted) {
    // A spread's legs are separate entries (one per contract) under one order id.
    const order = orderOf(e.fillId);
    if (order != null) {
      const k = `${e.accountId}|${order}`;
      if (seen.has(k)) continue;
      seen.add(k);
    }
    out.push({ accountTag: e.accountTag, symbol: e.symbol, side: e.side, time: e.time });
  }
  return out;
}
