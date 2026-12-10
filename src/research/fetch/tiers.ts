/**
 * Which symbols the research store holds, and at which 15-minute depth (pure;
 * tiers-data.ts reads the inputs from the main database).
 *
 *  - Daily, full history, for every symbol here: the Idea Engine universe's
 *    stocks and plain ETFs, the benchmark ETFs, the theme baskets' and traded
 *    names, the 13 full-size futures roots of src/jack/futures.ts (the micros
 *    and /SIL read their big sibling's prices), and a few indexes.
 *  - T1, 15-minute bars at TradeStation's full depth: members of the theme
 *    baskets (config/factors.json and jack_themes), names the owner traded
 *    since 2025, SPY / QQQ / IWM and the sector SPDRs, and the futures roots
 *    whose day is the 18:00-17:00 ET Globex session the resampler anchors on.
 *    CBOT grains (/ZC /ZW /ZS) trade 20:00-08:45 and 09:30-14:20 ET, so they
 *    stay daily only (DAILY_ONLY_FUTURES, the reason in rb_symbols.note).
 *  - T2, 15-minute bars for the last few years: every other stock or plain
 *    ETF with a 20-session mean dollar volume >= $20M (idea_bars).
 *
 * Leveraged and inverse ETFs are left out everywhere (the study's universe):
 * by a list of symbols and by the fund name (Ultra / UltraPro / UltraShort,
 * 2X-5X, Bull / Bear NX, Inverse, Leveraged, ProShares Short, Daily … Bear /
 * Short).
 */
import { getFuturesRootSymbol } from '../../config/constants';
import type { SymbolKind, Tier } from '../store/store';

export interface SymbolInfo { kind: 'stock' | 'etf'; name: string | null }

export interface TierInputs {
  /** Active idea_universe tickers. */
  universe: string[];
  /** jack_symbols: kind and name per symbol. */
  info: Map<string, SymbolInfo>;
  /** config/factors.json basket members. */
  factorMembers: string[];
  /** jack_themes members. */
  themeMembers: string[];
  /** Stocks / ETFs traded (option underlyings included), from the fills and trade tables. */
  traded: string[];
  /** Mean close × volume over each symbol's last 20 sessions in idea_bars. */
  dollarVolume: Map<string, number>;
}

export interface FuturesRoot { symbol: string; wire: string }

/**
 * Futures roots kept daily only: their session isn't the 18:00-17:00 ET
 * Globex day of the CME equity, COMEX metals, CBOT rates and CME FX roots, so
 * 15-minute bars resampled from an 18:00 anchor would be wrong.
 */
export const DAILY_ONLY_FUTURES: Record<string, string> = {
  '/ZC': 'daily only: CBOT grains trade 20:00-08:45 and 09:30-14:20 ET, not the 18:00-17:00 Globex day the 60m/240m resampler anchors on',
  '/ZW': 'daily only: CBOT grains trade 20:00-08:45 and 09:30-14:20 ET, not the 18:00-17:00 Globex day the 60m/240m resampler anchors on',
  '/ZS': 'daily only: CBOT grains trade 20:00-08:45 and 09:30-14:20 ET, not the 18:00-17:00 Globex day the 60m/240m resampler anchors on',
};

/** Why a symbol gets no 15-minute bars (a daily-only futures root), else null. */
export function m15Excluded(symbol: string, kind: string): string | null {
  if (kind !== 'future') return null;
  const s = symbol.trim().toUpperCase();
  return DAILY_ONLY_FUTURES[getFuturesRootSymbol(s)] ?? DAILY_ONLY_FUTURES[s] ?? null;
}

export interface TierConfig {
  benchmarks: string[];
  sectorEtfs: string[];
  futures: FuturesRoot[];
  indexes: string[];
  /** T2's liquidity floor, mean dollar volume over 20 sessions. */
  t2MinDollarVolume: number;
}

export const BENCHMARKS = ['SPY', 'QQQ', 'IWM', 'DIA'];
/** The T1 benchmarks (DIA is daily only). */
export const T1_BENCHMARKS = ['SPY', 'QQQ', 'IWM'];
export const SECTOR_ETFS = ['XLK', 'XLF', 'XLE', 'XLI', 'XLV', 'XLY', 'XLP', 'XLU', 'XLB', 'XLRE', 'XLC'];
export const INDEXES = ['$SPX.X', '$NDX.X', '$RUT.X', '$DJX.X', '$VIX.X', '$VIX3M.X', '$VVIX.X', '$TNX.X'];
export const T2_MIN_DOLLAR_VOLUME = 20_000_000;

/** Leveraged / inverse ETFs and ETNs by symbol (names missing from jack_symbols, or worded so the regex can't tell). */
export const LEVERAGED_SYMBOLS = new Set([
  'TQQQ', 'SQQQ', 'QLD', 'QID', 'PSQ', 'UPRO', 'SPXU', 'SPXL', 'SPXS', 'SSO', 'SDS', 'SH', 'TNA', 'TZA', 'UWM', 'TWM', 'RWM',
  'UDOW', 'SDOW', 'DDM', 'DXD', 'DOG', 'URTY', 'SRTY', 'SOXL', 'SOXS', 'USD', 'SSG', 'TECL', 'TECS', 'ROM', 'REW', 'FAS', 'FAZ',
  'UYG', 'SKF', 'LABU', 'LABD', 'CURE', 'TMF', 'TMV', 'TBT', 'UBT', 'NUGT', 'DUST', 'JNUG', 'JDST', 'GUSH', 'DRIP', 'ERX', 'ERY',
  'UCO', 'SCO', 'BOIL', 'KOLD', 'AGQ', 'ZSL', 'UGL', 'GLL', 'DGZ', 'DZZ', 'YINN', 'YANG', 'FNGU', 'FNGD', 'BULZ', 'BERZ', 'WEBL',
  'WEBS', 'HIBL', 'HIBS', 'DPST', 'RETL', 'NAIL', 'DFEN', 'UVXY', 'SVXY', 'UVIX', 'SVIX', 'TSLL', 'TSLQ', 'TSLS', 'TSLZ', 'NVDL',
  'NVDS', 'NVDU', 'NVDD', 'NVDX', 'NVDQ', 'CONL', 'MSTU', 'MSTZ', 'MSTX', 'AMDL', 'PLTU', 'ETHU', 'BITX', 'BITU', 'SBIT', 'SETH',
  'ETHD', 'METU', 'AAPU', 'AMZU', 'GGLL', 'MSFU',
]);

const LEVERAGED_NAME = /\bultra(?:pro|short)?\b|\b[2-5](?:\.\d+)?x\b|\binverse\b|\bleveraged\b|\bproshares\s+short\b|\b(?:bull|bear)\s+[1-5](?:\.\d+)?x\b|\bdaily\b.*\b(?:bear|short|inverse)\b|\bdouble\s+short\b|\bshort\s+etn\b/i;

/**
 * A leveraged or inverse fund: by symbol, or by its name when it is an ETF
 * (a stock's name can say Ultra: Ultra Clean Holdings, UCTT).
 */
export function isLeveragedOrInverse(symbol: string, name: string | null | undefined, kind: 'stock' | 'etf' | null = 'etf'): boolean {
  if (LEVERAGED_SYMBOLS.has(symbol)) return true;
  return kind !== 'stock' && !!name && LEVERAGED_NAME.test(name);
}

/** Index option roots that aren't stocks (their index is in INDEXES or left out). */
export const INDEX_OPTION_ROOTS = new Set(['SPX', 'SPXW', 'NDX', 'NDXP', 'RUT', 'RUTW', 'VIX', 'VIXW', 'XSP', 'DJX', 'OEX', 'XEO']);
/** OCC option roots that name a stock differently. */
export const OPTION_ROOT_STOCK: Record<string, string> = { BRKB: 'BRK.B', BFB: 'BF.B' };

export interface PlannedSymbol {
  symbol: string;
  wire: string;
  kind: SymbolKind;
  tier: Tier | null;
  reasons: string[];
  /** Why a symbol is daily only when its kind would have 15-minute bars. */
  note?: string | null;
}

export interface TierPlan {
  symbols: PlannedSymbol[];
  excluded: { symbol: string; reason: string }[];
  counts: { daily: number; t1: number; t2: number; byKind: Record<string, number> };
}

/** A traded underlying as the stock to fetch (null = not a stock: an index option root, a futures option). */
export function stockOfUnderlying(u: string): string | null {
  const s = u.trim().toUpperCase();
  if (!s || s.startsWith('/') || s.startsWith('$')) return null;
  if (INDEX_OPTION_ROOTS.has(s)) return null;
  return OPTION_ROOT_STOCK[s] ?? s;
}

export function planTiers(inputs: TierInputs, cfg: TierConfig): TierPlan {
  const reasons = new Map<string, Set<string>>();
  const add = (s: string, why: string) => {
    const k = s.trim().toUpperCase();
    if (!k) return;
    let set = reasons.get(k);
    if (!set) reasons.set(k, (set = new Set()));
    set.add(why);
  };
  for (const s of inputs.universe) add(s, 'universe');
  for (const s of cfg.benchmarks) add(s, 'benchmark');
  for (const s of cfg.sectorEtfs) add(s, 'sector');
  for (const s of inputs.factorMembers) add(s, 'factor-basket');
  for (const s of inputs.themeMembers) add(s, 'theme');
  for (const u of inputs.traded) {
    const s = stockOfUnderlying(u);
    if (s) add(s, 'traded');
  }

  const excluded: TierPlan['excluded'] = [];
  const symbols: PlannedSymbol[] = [];
  const t1Benchmarks = new Set([...T1_BENCHMARKS, ...cfg.sectorEtfs]);
  for (const [symbol, why] of [...reasons].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const info = inputs.info.get(symbol);
    if (isLeveragedOrInverse(symbol, info?.name, info?.kind ?? null)) {
      excluded.push({ symbol, reason: 'leveraged or inverse ETF' });
      continue;
    }
    const kind: SymbolKind = info?.kind ?? (cfg.benchmarks.includes(symbol) || cfg.sectorEtfs.includes(symbol) ? 'etf' : 'stock');
    const r = [...why];
    let tier: Tier | null = null;
    if (why.has('factor-basket') || why.has('theme') || why.has('traded') || t1Benchmarks.has(symbol)) tier = 't1';
    else if ((inputs.dollarVolume.get(symbol) ?? 0) >= cfg.t2MinDollarVolume) {
      tier = 't2';
      r.push('dollar-volume');
    }
    symbols.push({ symbol, wire: symbol, kind, tier, reasons: r });
  }
  for (const f of cfg.futures) {
    const note = m15Excluded(f.symbol, 'future');
    symbols.push({ symbol: f.symbol, wire: f.wire, kind: 'future', tier: note ? null : 't1', reasons: note ? ['futures-root', 'daily-only'] : ['futures-root'], note });
  }
  for (const i of cfg.indexes) symbols.push({ symbol: i, wire: i, kind: 'index', tier: null, reasons: ['index'] });

  const byKind: Record<string, number> = {};
  for (const s of symbols) byKind[s.kind] = (byKind[s.kind] ?? 0) + 1;
  return {
    symbols,
    excluded,
    counts: {
      daily: symbols.length,
      t1: symbols.filter((s) => s.tier === 't1').length,
      t2: symbols.filter((s) => s.tier === 't2').length,
      byKind,
    },
  };
}
