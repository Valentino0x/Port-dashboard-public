/**
 * What an instrument is, for tax purposes: Section 1256 or not, its contract
 * multiplier, the underlying it belongs to, and a key that is the same for one
 * contract whichever broker spelled it. Pure.
 *
 * Symbols as the brokers send them (checked in the fills table 2026-11-20):
 *   stock                 "NVDA" (TS and Schwab alike; "BRK.B" vs TS options' "BRKB")
 *   TS option             "NVDA 261120C200", "SPXW 260616C7535", "VIX 260819C18"
 *   Schwab option (OCC)   "MSFT  261218P00490000", "SPXW  261218C07800000", "VIX   260916C00016000"
 *   Schwab future         "/NQZ26", "/MNQZ26", "/6JU26"
 *   Schwab futures option "/LOX26_P95" (NYMEX WTI crude, option code LO on /CL)
 * TradeStation's two live accounts are securities-only, so no TS futures or
 * futures options reach the fills.
 */
import { FUTURES_MULTIPLIERS, getFuturesMultiplier } from '../config/constants';
import { optionParts, underlyingOf } from '../discipline/rules';

/**
 * Broad-based index options that are Section 1256 contracts (60/40, marked to
 * market at year end). Narrow-based index and ETF options (SPY, QQQ, IWM) are not.
 */
export const INDEX_1256 = new Set(['SPX', 'SPXW', 'XSP', 'NDX', 'NDXP', 'RUT', 'RUTW', 'VIX', 'VIXW', 'DJX', 'OEX']);

/** One spelling per name: "$SPX.X" → "SPX", "BRK.B" → "BRKB". */
export function normName(s: string): string {
  return s.trim().toUpperCase().replace(/^\$/, '').replace(/\.X$/, '').replace(/[^A-Z0-9]/g, '');
}

/**
 * CME/NYMEX/COMEX/CBOT option codes → the future they exercise into. The
 * option code is often not the future's own root (crude options trade as LO,
 * gold as OG), and its multiplier is the future's.
 */
const FOP_ROOTS: [RegExp, string][] = [
  [/^(LO|LO\d|ML\d?)$/, '/CL'],
  [/^(OG|OG\d|G\d[A-Z])$/, '/GC'],
  [/^(SO|SO\d)$/, '/SI'],
  [/^(HXE|HX\d?|H\dE)$/, '/HG'],
  [/^(ON|ON\d|LNE)$/, '/NG'],
  [/^(EW|EW\d|E\d[A-E])$/, '/ES'],
  [/^(QN|QN\d|Q\d[A-E])$/, '/NQ'],
  [/^(EX|EX\d|X\d[A-E])$/, '/MES'],
  [/^(MQ|MQ\d|D\d[A-E])$/, '/MNQ'],
  [/^(RTO|R\d[A-E])$/, '/RTY'],
  [/^OZN$|^ZN\d$/, '/ZN'],
  [/^OZB$/, '/ZB'],
  [/^OZT$/, '/ZT'],
  [/^OZC$/, '/ZC'],
  [/^OZS$/, '/ZS'],
  [/^OZW$/, '/ZW'],
  [/^OZL$/, '/ZL'],
  [/^(JPU|6J)$/, '/JY'],
  [/^(EUU|6E)$/, '/EC'],
  [/^(GBU|6B)$/, '/BP'],
  [/^(ADU|6A)$/, '/AD'],
  [/^(CAU|6C)$/, '/CD'],
];

export interface FuturesOptionParts {
  /** The option code as written ("LO"). */
  code: string;
  month: string;
  year: string;
  type: 'call' | 'put';
  strike: number;
  /** The future it exercises into ("/CL"), null when the code is unknown. */
  futuresRoot: string | null;
}

/** "/LOX26_P95", "./OZCZ26C500", "/OGZ26 C2000" → parts; null for anything else. */
export function futuresOptionParts(symbol: string): FuturesOptionParts | null {
  const m = /^\.?\/([A-Z0-9]+?)([FGHJKMNQUVXZ])(\d{1,2})[_ ]?([CP])(\d+(?:\.\d+)?)$/.exec(symbol.trim().toUpperCase());
  if (!m) return null;
  const code = m[1];
  let futuresRoot: string | null = null;
  for (const [re, root] of FOP_ROOTS) if (re.test(code)) { futuresRoot = root; break; }
  if (!futuresRoot && FUTURES_MULTIPLIERS[`/${code}`]) futuresRoot = `/${code}`;
  return { code, month: m[2], year: m[3], type: m[4] === 'C' ? 'call' : 'put', strike: Number(m[5]), futuresRoot };
}

export function isFuturesOption(symbol: string, assetType: string): boolean {
  return assetType === 'option' && futuresOptionParts(symbol) != null;
}

/**
 * Dollars per point of one contract: futures by root, an option on a future
 * by the future's root (crude 1,000, gold 100), equity and index options 100,
 * stock 1. A futures option whose code isn't known keeps the old 100.
 */
export function contractMultiplier(symbol: string, assetType: string): number {
  if (assetType === 'future') return getFuturesMultiplier(symbol);
  if (assetType === 'option') {
    const fop = futuresOptionParts(symbol);
    if (fop?.futuresRoot) {
      const m = FUTURES_MULTIPLIERS[fop.futuresRoot]?.multiplier;
      if (m) return m;
    }
    return 100;
  }
  return 1;
}

/** Futures, options on futures, and broad-based index options. */
export function is1256(symbol: string, assetType: string): boolean {
  if (assetType === 'future') return true;
  if (assetType !== 'option') return false;
  if (futuresOptionParts(symbol)) return true;
  const o = optionParts(symbol);
  const u = o ? o.underlying : symbol.trim().split(/\s+/)[0];
  return INDEX_1256.has(normName(u));
}

export type InstrumentKind = 'stock' | 'call' | 'put' | 'future' | 'futures-option' | 'crypto' | 'other';

export function instrumentKind(symbol: string, assetType: string): InstrumentKind {
  if (assetType === 'equity') return 'stock';
  if (assetType === 'future') return 'future';
  if (assetType === 'crypto') return 'crypto';
  if (assetType === 'option') {
    if (futuresOptionParts(symbol)) return 'futures-option';
    const o = optionParts(symbol);
    return o ? o.type : 'other';
  }
  return 'other';
}

/** The name a wash sale is judged on: the stock for an option, the root for a future. */
export function underlyingName(symbol: string, assetType: string): string {
  if (assetType === 'option') {
    const fop = futuresOptionParts(symbol);
    if (fop) return normName(fop.futuresRoot ?? fop.code);
    const o = optionParts(symbol);
    return normName(o ? o.underlying : underlyingOf(symbol, 'option'));
  }
  if (assetType === 'future') return normName(underlyingOf(symbol.toUpperCase(), 'future'));
  return normName(symbol);
}

/**
 * One key per contract whichever broker spelled it: "NVDA 261120C200" and
 * "NVDA  261120C00200000" are both "NVDA 261120C200". Stocks by normalized name.
 */
export function contractKey(symbol: string, assetType: string): string {
  if (assetType === 'option') {
    const o = optionParts(symbol);
    if (o) return `${normName(o.underlying)} ${o.expiry.slice(2).replace(/-/g, '')}${o.type === 'call' ? 'C' : 'P'}${o.strike}`;
    return symbol.trim().toUpperCase().replace(/\s+/g, ' ');
  }
  if (assetType === 'future') return symbol.trim().toUpperCase();
  return normName(symbol);
}

/** Shares a contract stands for in a wash-sale match: an equity option is 100 shares. */
export function sharesPerUnit(assetType: string): number {
  return assetType === 'option' ? 100 : 1;
}

/** An option's expiry (YYYY-MM-DD) when the symbol carries one. */
export function optionExpiry(symbol: string): string | null {
  return optionParts(symbol)?.expiry ?? null;
}

/** An equity or index option's strike and type (TS or OCC symbol); null for futures options and anything else. */
export function optionTerms(symbol: string): { underlying: string; strike: number; type: 'call' | 'put'; expiry: string } | null {
  if (futuresOptionParts(symbol)) return null;
  const o = optionParts(symbol);
  return o ? { underlying: normName(o.underlying), strike: o.strike, type: o.type, expiry: o.expiry } : null;
}

/** Index options settle in cash; equity and ETF options are exercised into shares. */
export function cashSettled(symbol: string, assetType: string): boolean {
  return assetType === 'option' && !futuresOptionParts(symbol) && is1256(symbol, assetType);
}

/**
 * Where an option's underlying close lives in idea_bars, and the factor its
 * strikes are on (XSP is SPX / 10). Index options read the cash index's close,
 * an approximation: SPX/VIX monthlies settle on the next morning's open (SOQ /
 * VRO), PM-settled weeklies on the close.
 */
export function barsSymbolFor(underlying: string): { symbol: string; scale: number } {
  switch (normName(underlying)) {
    case 'SPX': case 'SPXW': return { symbol: '$SPX.X', scale: 1 };
    case 'XSP': return { symbol: '$SPX.X', scale: 0.1 };
    case 'NDX': case 'NDXP': return { symbol: '$NDX.X', scale: 1 };
    case 'RUT': case 'RUTW': return { symbol: '$RUT.X', scale: 1 };
    case 'VIX': case 'VIXW': return { symbol: '$VIX.X', scale: 1 };
    case 'DJX': return { symbol: '$DJI.X', scale: 0.01 };
    case 'OEX': return { symbol: '$OEX.X', scale: 1 };
    default: return { symbol: normName(underlying), scale: 1 };
  }
}
