/**
 * Live inputs for the what-if graph (whatif.ts): underlying prices, betas vs
 * QQQ and vs /GC from idea_bars (120 sessions, the discipline monitor's
 * window), the latest jack_iv_daily 30-day IV per underlying, VIX forwards
 * (only when a VIX option is held), r from the stored FOMC decision
 * (target-range midpoint, else 4%), and the horizon instants (the 4 PM ET
 * close of sessions +1/+5/+20).
 *
 * Underlying price, first that works, each recorded with its source:
 *   quote   TradeStation through services/quotes, else Schwab's quotes for the
 *           symbols TradeStation didn't return (TS returns nothing at all
 *           while it isn't logged in);
 *   held    a held stock's or future's live price from the snapshot;
 *   close   the last idea_bars close — flagged as stale when it's older than
 *           the session that should be priced (today once the bell has rung).
 * The hedge prices follow the same order (held contract, @MNQ / @MGC quote,
 * last close). All broker calls go through the backend's own clients.
 */
import type { DashboardSnapshot, UnifiedPosition } from '../brokers/types';
import { getBars } from '../db/ideas';
import { getDb } from '../db/schema';
import { getQuotes } from '../services/quotes';
import { fetchQuotes as schwabFetchQuotes } from '../brokers/schwab/quotes';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { betaOf, FUTURES_PROXY } from '../discipline/rules';
import { etClock, isTradingDay, nextTradingDay, prevTradingDay } from '../util/market-hours';
import { etInstant } from '../calendar/et-time';
import { latestFedRate } from '../calendar/econ';
import { isVixOption } from './option-model';
import { EQUITY_INDEX_ROOTS, futuresRootOf, positionKey } from './var-math';
import { HORIZONS, computeWhatIf, isGoldLinked, type HedgePrice, type PriceInfo, type WhatIfResult } from './whatif';

const BETA_BARS = 121;
const DEFAULT_R = 0.04;

/** Bars that stand in for a cash index when measuring its beta. */
const INDEX_PROXY: Record<string, string> = {
  '$SPX.X': 'SPY', '$XSP.X': 'SPY', '$OEX.X': 'SPY', '$NDX.X': 'QQQ', '$RUT.X': 'IWM', '$DJX.X': 'DIA',
};

type Bar = { date: string; close: number };

function barsFor(symbol: string, cache: Map<string, Bar[]>): Bar[] {
  const hit = cache.get(symbol);
  if (hit) return hit;
  let bars: Bar[] = [];
  try { bars = getBars(symbol, BETA_BARS).map((b) => ({ date: b.date, close: b.close })); } catch { bars = []; }
  cache.set(symbol, bars);
  return bars;
}

/** Bars to measure a key's beta on: its own, else an index / futures proxy. */
function betaSeries(key: string, cache: Map<string, Bar[]>): Bar[] {
  const own = barsFor(key, cache);
  if (own.length > 40) return own;
  const proxy = INDEX_PROXY[key] ?? (key.startsWith('/') ? FUTURES_PROXY[key.slice(1)] : undefined);
  return proxy ? barsFor(proxy, cache) : own;
}

function lastBar(symbol: string, cache: Map<string, Bar[]>): Bar | null {
  const b = barsFor(symbol, cache);
  const last = b.length ? b[b.length - 1] : null;
  return last && last.close > 0 ? last : null;
}

/** Latest jack_iv_daily 30-day ATM IV per symbol (the IV chain's third source). */
export function latestIv30(symbols: string[]): Map<string, number> {
  const out = new Map<string, number>();
  if (symbols.length === 0) return out;
  try {
    const stmt = getDb().prepare('SELECT atm_iv_30d AS iv FROM jack_iv_daily WHERE symbol = ? AND atm_iv_30d IS NOT NULL ORDER BY date DESC LIMIT 1');
    for (const s of symbols) {
      const row = stmt.get(s) as { iv: number } | undefined;
      if (row && Number.isFinite(row.iv)) out.set(s, row.iv);
    }
  } catch { /* table missing on a fresh DB */ }
  return out;
}

/** r for F = S·e^{rT}: the stored FOMC decision less 12.5 bp (the target range's midpoint), else 4%. */
export function riskFreeRate(today: string): { r: number; source: string } {
  const fed = latestFedRate(today);
  return fed
    ? { r: Math.max(0, fed.rate - 0.00125), source: `FOMC target midpoint (decision ${fed.date})` }
    : { r: DEFAULT_R, source: 'default 4%' };
}

/** The session a last close should come from to count as current: today once 9:30 ET has passed, else the one before. */
export function currentSession(now: Date): string {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= 9 * 60 + 30 ? ymd : prevTradingDay(ymd);
}

/** TradeStation's index symbol → Schwab's ($SPX.X → $SPX). */
const toSchwab = (s: string) => (s.startsWith('$') ? s.replace(/\.X$/i, '') : s);

/** Live quotes: TradeStation, then Schwab for whatever TradeStation didn't return. */
export async function liveQuotes(symbols: string[]): Promise<{ symbol: string; price: number }[]> {
  const out = new Map<string, number>();
  try {
    for (const q of await getQuotes(symbols, [])) {
      if (Number.isFinite(q.price) && q.price > 0) out.set(q.symbol.toUpperCase(), q.price);
    }
  } catch { /* best-effort */ }
  const missing = symbols.filter((s) => !out.has(s.toUpperCase()) && !s.startsWith('@') && !s.startsWith('/'));
  if (missing.length && schwabAuthed()) {
    try {
      const back = new Map(missing.map((s) => [toSchwab(s).toUpperCase(), s.toUpperCase()]));
      for (const q of await schwabFetchQuotes(missing.map(toSchwab))) {
        const px = Number(q.lastPrice) > 0 ? Number(q.lastPrice) : Number(q.mark);
        const sym = back.get(String(q.symbol).toUpperCase());
        if (sym && Number.isFinite(px) && px > 0) out.set(sym, px);
      }
    } catch { /* best-effort */ }
  }
  return [...out].map(([symbol, price]) => ({ symbol, price }));
}

/** VIX forwards by expiry from the vol monitor's last chain read (cached there). */
export async function vixForwards(): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const { getVolSnapshot } = await import('../vol/monitor');
    const snap = await getVolSnapshot();
    for (const e of snap.skew?.expiries ?? []) {
      if (Number.isFinite(e.forward) && e.forward > 0) out.set(String(e.expiry).slice(0, 10), e.forward);
    }
  } catch { /* no forwards: VIX options are left out and flagged */ }
  return out;
}

export async function computeLiveWhatIf(
  snapshot: DashboardSnapshot,
  now = new Date(),
  /** Quote fetcher (symbol → last); defaults to TradeStation, then Schwab, through the backend's clients. */
  fetchQuotes: (symbols: string[]) => Promise<{ symbol: string; price: number }[]> = liveQuotes,
  /** VIX forwards by expiry; defaults to the vol monitor's. */
  fetchVixForwards: () => Promise<Map<string, number>> = vixForwards,
): Promise<WhatIfResult> {
  const positions = snapshot.positions.filter((p) => p.assetType !== 'crypto');
  const cache = new Map<string, Bar[]>();
  const session = currentSession(now);
  const fromClose = (bar: Bar | null): { px: number; info: PriceInfo } | null =>
    bar ? { px: bar.close, info: { source: 'close', asOf: bar.date, stale: bar.date < session } } : null;

  // ── Underlying prices for options ──
  const optionKeys = [...new Set(positions.filter((p) => p.assetType === 'option').map(positionKey))];
  const held = new Map<string, number>();
  for (const p of positions) {
    const px = Math.abs(p.currentPrice);
    if (!(px > 0) || p.assetType === 'option') continue;
    held.set(p.symbol.toUpperCase(), px);
  }
  // Option underlyings plus the hedge contracts' continuous series (@MNQ, @MGC).
  const quoteSyms = [...optionKeys.filter((k) => !k.startsWith('/')), '@MNQ', '@MGC'];
  const quoted = new Map<string, number>();
  try {
    for (const q of await fetchQuotes(quoteSyms)) {
      if (Number.isFinite(q.price) && q.price > 0) quoted.set(q.symbol.toUpperCase(), q.price);
    }
  } catch { /* quotes are best-effort */ }
  const prices = new Map<string, number>();
  const priceInfo = new Map<string, PriceInfo>();
  for (const k of optionKeys) {
    const up = k.toUpperCase();
    let hit: { px: number; info: PriceInfo } | null = null;
    const q = quoted.get(up);
    const h = held.get(up);
    if (q != null) hit = { px: q, info: { source: 'quote', asOf: null, stale: false } };
    else if (h != null) hit = { px: h, info: { source: 'held', asOf: null, stale: false } };
    else if (k.startsWith('/')) {
      // An option on a future without the future held: the root's continuous close.
      const pos = positions.find((p) => p.assetType === 'option' && positionKey(p) === k);
      const root = pos ? futuresRootOf(pos) : null;
      hit = fromClose(root ? lastBar(root, cache) : null);
    }
    if (!hit) hit = fromClose(lastBar(k, cache));
    if (hit) { prices.set(k, hit.px); priceInfo.set(k, hit.info); }
  }

  // ── Betas ──
  const qqq = barsFor('QQQ', cache);
  const gc = barsFor('/GC', cache);
  const betasQqq = new Map<string, number>();
  const betasGold = new Map<string, number>();
  for (const p of positions) {
    const root = futuresRootOf(p);
    const key = root ?? positionKey(p);
    if (root && !EQUITY_INDEX_ROOTS.has(root) && !isGoldLinked(root)) continue;
    if (!betasQqq.has(key) && (!root || EQUITY_INDEX_ROOTS.has(root))) {
      const b = betaOf(betaSeries(key, cache), qqq);
      if (b != null && Number.isFinite(b)) betasQqq.set(key, b);
    }
    if (!betasGold.has(key) && isGoldLinked(key)) {
      const b = betaOf(betaSeries(key, cache), gc);
      if (b != null && Number.isFinite(b)) betasGold.set(key, b);
    }
  }

  // ── IV fallback, VIX forwards, rate, horizons ──
  const iv30 = latestIv30(optionKeys.filter((k) => !k.startsWith('/') && !k.startsWith('$')));
  const forwards = positions.some((p) => p.assetType === 'option' && isVixOption(p)) ? await fetchVixForwards() : new Map<string, number>();
  const today = etClock(now).ymd;
  const { r, source: rSource } = riskFreeRate(today);
  const horizonMs: number[] = [];
  let d = today;
  let step = 0;
  for (const h of HORIZONS) {
    if (h === 0) { horizonMs.push(now.getTime()); continue; }
    while (step < h) { d = nextTradingDay(d); step++; }
    horizonMs.push(etInstant(d, '16:00'));
  }

  // ── Hedge prices: a held contract's price, else the live continuous quote, else the last close ──
  const hedgePrice = (roots: string[], tsSymbol: string): HedgePrice => {
    const p = positions.find((x) => x.assetType === 'future' && roots.includes(futuresRootOf(x) ?? ''));
    if (p && Math.abs(p.currentPrice) > 0) return { price: Math.abs(p.currentPrice), source: 'held', asOf: null, stale: false };
    const q = quoted.get(tsSymbol);
    if (q != null) return { price: q, source: 'quote', asOf: null, stale: false };
    for (const root of roots) {
      const c = fromClose(lastBar(root, cache));
      if (c) return { price: c.px, ...c.info };
    }
    return { price: null, source: 'close', asOf: null, stale: false };
  };

  return computeWhatIf({
    positions,
    now,
    prices,
    priceInfo,
    betasQqq,
    betasGold,
    iv30,
    vixForwards: forwards,
    r,
    rSource,
    horizonMs,
    expiryMs: (ymd) => etInstant(ymd, '16:00'),
    hedgePrices: { MNQ: hedgePrice(['/MNQ', '/NQ'], '@MNQ'), MGC: hedgePrice(['/MGC', '/GC'], '@MGC') },
    snapshotGreeks: snapshot.greeks,
  });
}
