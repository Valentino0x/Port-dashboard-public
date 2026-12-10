/**
 * Bad prices, by window (spec v4, SPEC.universe.exclude.badPrices): a symbol
 * whose own TradeStation history holds a bar isBadBar flags (an open, high,
 * low or close that is not a finite number above 0: src/research/store/pack.ts)
 * is used only AFTER its last such bar, daily or 15-minute (the later of the
 * two, by session date), on every timeframe. Every series is built from the
 * bars after that cut, so no EMA or ATR is ever computed across a bad bar and
 * the warm-up (SPEC.warmup) restarts at the cut. A symbol with too few daily
 * bars left to arm anything (warm-up + streak + 1) is out entirely.
 *
 * Until 2026-11-25 such symbols were out whole (117 stocks, ASML, AIG and BBY
 * among them, over a few bad bars decades ago), which threw away good history
 * and biased the universe toward names TradeStation's data never fumbled.
 *
 * cleanSource wraps a raw source (calibrate.ts) so the calibration, the
 * context, the study's trades and its controls all read the same cut bars,
 * and reports each symbol's cut (badBars).
 */
import { SPEC } from '../../strategies/ten-ema/spec';
import { isBadBar, type DailyLike, type RBar } from '../store/pack';
import { etParts, sessionKindOf, sessionOfBar } from '../store/resample';
import type { CalibrationSource, SymbolKind } from './calibrate';

export const isBadDaily = (b: DailyLike): boolean => isBadBar({ o: b.open, h: b.high, l: b.low, c: b.close });

/** The daily bars a timeframe needs to arm anything: the detector's warm-up, a streak and the touch bar. */
export const MIN_USABLE_DAILY = SPEC.warmup + SPEC.minStreak + 2;

/** The last bad daily bar's date and the count of bad daily bars. */
export function lastBadDaily(daily: DailyLike[]): { date: string | null; count: number } {
  let date: string | null = null;
  let count = 0;
  for (const b of daily) if (isBadDaily(b)) { count++; date = b.date; }
  return { date, count };
}

/** The session date a 15-minute bar belongs to (its ET date outside the session). */
export const m15Session = (t: number, kind: string): string => sessionOfBar(t, sessionKindOf(kind)) ?? etParts(t).date;

/** The last bad 15-minute bar's session date and the count. */
export function lastBadM15(m15: RBar[], kind: string): { session: string | null; count: number } {
  let t: number | null = null;
  let count = 0;
  for (const b of m15) if (isBadBar(b)) { count++; t = b.t; }
  return { session: t === null ? null : m15Session(t, kind), count };
}

export interface BadCut {
  symbol: string;
  kind: SymbolKind;
  /** Bars on or before this session date are not used (null: no bad bar). */
  cut: string | null;
  lastBadDaily: string | null;
  lastBadM15: string | null;
  dailyBad: number;
  m15Bad: number;
  /** Daily bars dropped by the cut, and the history they spanned. */
  dailyDropped: number;
  firstDate: string | null;
  usableFrom: string | null;
  yearsDropped: number;
  /** Daily bars left after the cut. */
  usableBars: number;
  /** Nothing usable remains (fewer than MIN_USABLE_DAILY daily bars). */
  excluded: boolean;
}

const years = (a: string, b: string) => (Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / (365.25 * 86_400_000);

/** A symbol's cut from its raw daily bars and its last bad 15-minute bar. */
export function badCutOf(symbol: string, kind: SymbolKind, daily: DailyLike[], m15: { session: string | null; count: number }): BadCut {
  const d = lastBadDaily(daily);
  const cut = [d.date, m15.session].filter((x): x is string => !!x).sort().pop() ?? null;
  const kept = cut ? daily.filter((b) => b.date > cut) : daily;
  const firstDate = daily[0]?.date ?? null;
  const usableFrom = kept[0]?.date ?? null;
  const lastDate = daily[daily.length - 1]?.date ?? null;
  return {
    symbol, kind, cut, lastBadDaily: d.date, lastBadM15: m15.session, dailyBad: d.count, m15Bad: m15.count,
    dailyDropped: daily.length - kept.length, firstDate, usableFrom,
    yearsDropped: cut && firstDate ? years(firstDate, usableFrom ?? lastDate ?? firstDate) : 0,
    usableBars: kept.length,
    excluded: !!cut && kept.length < MIN_USABLE_DAILY,
  };
}

export const cutDaily = (daily: DailyLike[], cut: string | null): DailyLike[] => (cut ? daily.filter((b) => b.date > cut) : daily);
export const cutM15 = (m15: RBar[], kind: string, cut: string | null): RBar[] => (cut ? m15.filter((b) => m15Session(b.t, kind) > cut) : m15);

export interface BadBarSummary {
  /** Symbols with any bad bar. */
  affected: number;
  /** Of those, kept from their last bad bar on. */
  windowed: number;
  medianYearsDropped: number | null;
  /** Out entirely: nothing usable after the last bad bar. */
  excluded: string[];
  perSymbol: { symbol: string; cut: string; yearsDropped: number; dailyDropped: number; usableFrom: string | null; excluded: boolean }[];
}

export function summarizeCuts(cuts: BadCut[]): BadBarSummary {
  const hit = cuts.filter((c) => c.cut);
  const ys = hit.map((c) => c.yearsDropped).sort((a, b) => a - b);
  const med = ys.length ? (ys.length % 2 ? ys[(ys.length - 1) / 2] : (ys[ys.length / 2 - 1] + ys[ys.length / 2]) / 2) : null;
  return {
    affected: hit.length,
    windowed: hit.filter((c) => !c.excluded).length,
    medianYearsDropped: med,
    excluded: hit.filter((c) => c.excluded).map((c) => c.symbol).sort(),
    perSymbol: hit.map((c) => ({ symbol: c.symbol, cut: c.cut as string, yearsDropped: c.yearsDropped, dailyDropped: c.dailyDropped, usableFrom: c.usableFrom, excluded: c.excluded }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol)),
  };
}

export interface RawAccess {
  /** Raw daily bars, as stored. */
  daily(symbol: string): DailyLike[];
  /** Raw 15-minute bars, as stored. */
  m15(symbol: string): RBar[];
  /**
   * The last bad 15-minute bar's session and the count, among the bars of
   * sessions on or before the horizon `last` when given (cheap where the store can say).
   */
  lastBadM15(symbol: string, kind: string, last?: string): { session: string | null; count: number };
  /** Symbols that may hold a bad bar (all symbols when unknown). */
  flagged(): string[];
}

export type CleanSource = CalibrationSource & {
  badBars(): BadCut[];
  /** The same source seen through a horizon date (confirm mode): cuts from the bars on or before it only, so a bad bar after it changes nothing. */
  horizon(last: string): CleanSource;
};

/**
 * The source the study reads: every symbol's daily and 15-minute bars after
 * its cut; symbols left with nothing usable dropped from symbols(); the cuts
 * reported by badBars(). With a horizon `last`, the raw bars stop there before the
 * cuts are taken (no information from after the horizon).
 */
export function cleanSource(src: CalibrationSource, raw: RawAccess, last: string | null = null): CleanSource {
  const kinds = new Map<string, SymbolKind>();
  const memo = new Map<string, BadCut>();
  const kindOf = (s: string): SymbolKind => {
    if (!kinds.size) for (const x of src.symbols()) kinds.set(x.symbol, x.kind);
    return kinds.get(s) ?? 'stock';
  };
  const rawDaily = (s: string) => (last ? raw.daily(s).filter((b) => b.date <= last) : raw.daily(s));
  const rawM15 = (s: string) => (last ? raw.m15(s).filter((b) => m15Session(b.t, kindOf(s)) <= last) : raw.m15(s));
  const cutFor = (s: string): BadCut => {
    let c = memo.get(s);
    if (!c) {
      const k = kindOf(s);
      c = badCutOf(s, k, rawDaily(s), raw.lastBadM15(s, k, last ?? undefined));
      memo.set(s, c);
    }
    return c;
  };
  let flaggedSet: Set<string> | null = null;
  const flagged = () => (flaggedSet ??= new Set(raw.flagged()));
  const cutOf = (s: string): string | null => (flagged().has(s) ? cutFor(s).cut : null);
  const out: CleanSource = {
    ...src,
    symbols: () => src.symbols().filter((x) => !(flagged().has(x.symbol) && cutFor(x.symbol).excluded)),
    daily: (s) => cutDaily(rawDaily(s), cutOf(s)),
    m15: (s) => cutM15(rawM15(s), kindOf(s), cutOf(s)),
    spy: () => {
      const r = src.spy();
      const bars = last ? r.bars.filter((b) => b.date <= last) : r.bars;
      return { ...r, bars: flagged().has('SPY') ? cutDaily(bars, cutFor('SPY').cut) : bars };
    },
    badBars: () => [...flagged()].filter((s) => { kindOf(s); return kinds.has(s); }).map(cutFor).filter((c) => c.cut),
    horizon: (h: string) => cleanSource(src, raw, h),
    describe: () => ({ ...src.describe(), badPrices: 'used after the last bad bar (bad-bars.ts)', ...(last ? { horizon: last } : {}) }),
  };
  return out;
}
