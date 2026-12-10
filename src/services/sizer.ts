/**
 * Position-sizer support: symbol lookup (last price + ATR/ADR from TS daily
 * bars) so the calculator can autofill entries and offer ATR-based stops.
 * Pure market data — the sizing math itself lives in the frontend.
 */
import { tsGet } from '../brokers/tradestation/client';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { Cache } from '../engine/cache';
import { resolveSymbol } from '../risk/price-history';
import { tsFuturesPriceToCme } from '../config/constants';

interface TSBar {
  TimeStamp: string;
  Open: number;
  High: number;
  Low: number;
  Close: number;
}

export interface SizerLookup {
  symbol: string;
  resolved: string;
  last: number | null;
  atr14: number | null;
  adrPct: number | null;
  asOf: string;
}

const lookupCache = new Cache<SizerLookup>();
const LOOKUP_TTL = 30_000;

export async function sizerLookup(rawSymbol: string): Promise<SizerLookup> {
  const symbol = rawSymbol.trim().toUpperCase();
  const cached = lookupCache.get(symbol);
  if (cached) return cached;

  const resolved = resolveSymbol(symbol);
  const [quotes, barsResp] = await Promise.all([
    fetchQuotes([resolved]).catch(() => []),
    tsGet<{ Bars: TSBar[] }>(`/marketdata/barcharts/${encodeURIComponent(resolved)}`, {
      params: { interval: '1', unit: 'Daily', barsback: 40 },
    }).catch(() => ({ Bars: [] as TSBar[] })),
  ]);

  let bars = barsResp.Bars ?? [];
  // Drop today's developing bar — a partial range would understate ATR/ADR.
  const today = new Date().toISOString().slice(0, 10);
  if (bars.length > 0 && bars[bars.length - 1].TimeStamp.slice(0, 10) >= today) {
    bars = bars.slice(0, -1);
  }

  const quoteLast = Number(quotes[0]?.Last);
  const rawLast = Number.isFinite(quoteLast) && quoteLast > 0
    ? quoteLast
    : bars.length > 0 ? bars[bars.length - 1].Close : null;
  // Futures multipliers are CME convention, but TradeStation quotes some
  // contracts scaled (JPY 100x). Normalize price and ATR so the sizer's
  // risk-per-contract math lines up with the multiplier it applies. ADR% is
  // a ratio and therefore scale-invariant.
  const last = rawLast != null ? tsFuturesPriceToCme(symbol, rawLast) : null;

  // ATR(14): Wilder's true range averaged over the last 14 completed bars.
  let atr14: number | null = null;
  if (bars.length >= 15) {
    const trs: number[] = [];
    for (let i = bars.length - 14; i < bars.length; i++) {
      const b = bars[i];
      const prevClose = bars[i - 1].Close;
      trs.push(Math.max(b.High - b.Low, Math.abs(b.High - prevClose), Math.abs(b.Low - prevClose)));
    }
    const atrRaw = trs.reduce((s, x) => s + x, 0) / trs.length;
    atr14 = +tsFuturesPriceToCme(symbol, atrRaw).toFixed(6);
  }

  // ADR%: average daily range as a % of close over the last 20 completed bars.
  let adrPct: number | null = null;
  if (bars.length >= 20) {
    const win = bars.slice(-20);
    adrPct = +((win.reduce((s, b) => s + (b.High - b.Low) / b.Close, 0) / win.length) * 100).toFixed(2);
  }

  const result: SizerLookup = { symbol, resolved, last, atr14, adrPct, asOf: new Date().toISOString() };
  lookupCache.set(symbol, result, LOOKUP_TTL);
  return result;
}
