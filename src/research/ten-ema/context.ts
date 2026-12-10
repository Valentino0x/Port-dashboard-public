/**
 * Point-in-time cross-sectional context for the 10 EMA study, per daily
 * session (the StudyBuilder style of src/jack/event-study.ts: one symbol at a
 * time into per-session arrays, no bars kept):
 *  - the 63-session return of every stock eligible at the session (the D gate,
 *    $20M a day and the quantization guard, an adjusted close of at least
 *    $5): a setup's RS percentile vs SPY is its rank
 *    there (SPY's return is the same for every name that session, so ranking
 *    the returns ranks the RS), as calibrate.ts measured it for the owner;
 *  - daily ATR14 / close of every eligible stock, and apart of every eligible
 *    ETF: the decile a setup's (and a C2 candidate's) volatility falls in;
 *  - SPY over / under its 200-day average;
 *  - the theme baskets (config/factors.json + jack_themes): equal-weight
 *    63-session return vs SPY's and the basket index vs its 50-day average,
 *    exactly as calibrate.ts's basketAt (src/factors/math.ts basketReturns'
 *    session rule), precomputed per basket date.
 * Every reading at session d uses bars through d only. Callers read it at the
 * setup's decision session (the last daily session complete before the touch
 * bar starts); intraday setups therefore use the prior completed session's
 * context. Memory: one Float32 per eligible stock-session per measure (a few
 * tens of MB over the whole store), plus the basket members' closes.
 */
import { wilderAtr } from '../../strategies/ten-ema/ema';
import { SPEC } from '../../strategies/ten-ema/spec';
import type { BasketReading } from '../../strategies/ten-ema/filters';
import type { DailyLike } from '../store/pack';
import { quantizationOk, type SymbolKind } from './universe';

export interface Basket { name: string; tickers: string[]; source: string }

/** The cross-section's raw readings of one symbol on its daily bar i. */
export interface SessionReading {
  /** Eligible for the cross-section: the D gate ($20M a day, the $5 quantization guard). */
  eligible: boolean;
  /** 63-session compounded return to i; null when short. */
  ret: number | null;
  /** ATR14 / close at i; null when unknown. */
  atrPct: number | null;
}

/**
 * The readings of daily bar i: eligibility by the D gate (inlined from
 * universe.ts eligibilityAt for speed; the tests pin the two together), the
 * 63-session return and ATR14%.
 */
export function readingAt(daily: DailyLike[], dvPrefix: Float64Array, atr: number[], i: number): SessionReading {
  const u = SPEC.universe;
  const L = SPEC.filters.leader.rsSessions;
  const n = u.dollarVolumeSessions;
  const c = daily[i].close;
  let eligible = false;
  if (i + 1 >= n && quantizationOk(c)) {
    const dv = (dvPrefix[i + 1] - dvPrefix[i + 1 - n]) / n;
    eligible = dv >= u.minDollarVolumeUsd.D;
  }
  const ret = i >= L && daily[i - L].close > 0 ? c / daily[i - L].close - 1 : null;
  const a = atr[i];
  const atrPct = Number.isFinite(a) && a > 0 && c > 0 ? a / c : null;
  return { eligible, ret, atrPct };
}

const lowerBound = (a: Float32Array, x: number): number => {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; }
  return lo;
};
const upperBound = (a: Float32Array, x: number): number => {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] <= x) lo = m + 1; else hi = m; }
  return lo;
};

const dateNum = (d: string): number => Number(d.slice(0, 4)) * 10_000 + Number(d.slice(5, 7)) * 100 + Number(d.slice(8, 10));

interface BasketSeries {
  name: string;
  members: Set<string>;
  dates: Int32Array;
  ret: Float64Array;
  level: Float64Array;
  sma: Float64Array;
}

export interface ContextStats {
  symbols: number;
  sessions: number;
  rsObservations: number;
  baskets: number;
  basketMembersFound: number;
  spyBars: number;
}

export class StudyContext {
  private rs = new Map<string, Float32Array>();
  private atr = new Map<string, Map<string, Float32Array>>();
  private spyIdx = new Map<string, number>();
  private spyCloses: number[] = [];
  private spySma: Float64Array = new Float64Array(0);
  private baskets: BasketSeries[] = [];
  private byMember = new Map<string, BasketSeries[]>();
  stats: ContextStats = { symbols: 0, sessions: 0, rsObservations: 0, baskets: 0, basketMembersFound: 0, spyBars: 0 };

  /** @internal builder hooks */
  static fromParts(p: {
    rs: Map<string, number[]>;
    atr: Map<string, Map<string, number[]>>;
    spy: DailyLike[];
    baskets: BasketSeries[];
    symbols: number;
  }): StudyContext {
    const c = new StudyContext();
    let obs = 0;
    const sessions = new Set<string>();
    for (const [d, xs] of p.rs) { c.rs.set(d, Float32Array.from(xs).sort()); obs += xs.length; sessions.add(d); }
    for (const [pool, m] of p.atr) {
      const out = new Map<string, Float32Array>();
      for (const [d, xs] of m) { out.set(d, Float32Array.from(xs).sort()); sessions.add(d); }
      c.atr.set(pool, out);
    }
    c.spyCloses = p.spy.map((b) => b.close);
    p.spy.forEach((b, i) => c.spyIdx.set(b.date, i));
    const S = 200;
    c.spySma = new Float64Array(p.spy.length).fill(NaN);
    let run = 0;
    for (let i = 0; i < p.spy.length; i++) {
      run += c.spyCloses[i];
      if (i >= S) run -= c.spyCloses[i - S];
      if (i >= S - 1) c.spySma[i] = run / S;
    }
    c.baskets = p.baskets;
    for (const b of p.baskets) for (const m of b.members) (c.byMember.get(m) ?? c.byMember.set(m, []).get(m)!).push(b);
    c.stats = {
      symbols: p.symbols, sessions: sessions.size, rsObservations: obs, baskets: p.baskets.length,
      basketMembersFound: c.byMember.size, spyBars: p.spy.length,
    };
    return c;
  }

  /**
   * Percentile (0–100) of `ret` among the session's eligible stocks, the
   * symbol itself left out when it is one of them: (below + ½ ties) / others,
   * calibrate.ts's percentileOf.
   */
  rsPercentile(d: string, ret: number | null, selfIn: boolean): number | null {
    if (ret === null || !Number.isFinite(ret)) return null;
    const a = this.rs.get(d);
    if (!a) return null;
    const x = Math.fround(ret);
    const lo = lowerBound(a, x);
    const hi = upperBound(a, x);
    const self = selfIn && hi > lo ? 1 : 0;
    const others = a.length - self;
    if (others <= 0) return null;
    return (100 * (lo + 0.5 * (hi - lo - self))) / others;
  }

  /** The decile (0..9) of `atrPct` in the pool's eligible cross-section at d; 0 for futures, and for a cross-section under 2 × the deciles. */
  atrDecile(pool: string, d: string, atrPct: number | null): number | null {
    const D = SPEC.study.controls.atrDeciles;
    if (pool === 'future') return 0;
    if (atrPct === null || !Number.isFinite(atrPct)) return null;
    const a = this.atr.get(pool)?.get(d);
    if (!a || !a.length) return null;
    if (a.length < 2 * D) return 0;
    const rank = lowerBound(a, Math.fround(atrPct));
    return Math.min(D - 1, Math.floor((D * rank) / a.length));
  }

  /** SPY's close over its 200-day average at d (its own bar that day); null without one. */
  spyAbove200(d: string): boolean | null {
    const i = this.spyIdx.get(d);
    if (i === undefined || !Number.isFinite(this.spySma[i])) return null;
    return this.spyCloses[i] > this.spySma[i];
  }

  /** SPY's 63-session return to d (calibrate.ts retOver); null when short or SPY has no bar that day. */
  spyRet(d: string): number | null {
    const L = SPEC.filters.leader.basketSessions;
    const i = this.spyIdx.get(d);
    if (i === undefined || i < L || !(this.spyCloses[i - L] > 0)) return null;
    return this.spyCloses[i] / this.spyCloses[i - L] - 1;
  }

  /** The baskets a symbol is in, each read at d (calibrate.ts basketAt). */
  basketReadings(symbol: string, d: string): BasketReading[] {
    const mine = this.byMember.get(symbol.toUpperCase()) ?? [];
    const dn = dateNum(d);
    const spyRet = this.spyRet(d);
    return mine.map((b) => {
      const none: BasketReading = { name: b.name, member: true, ret: null, spyRet: null, close: null, sma: null };
      let lo = 0;
      let hi = b.dates.length - 1;
      let k = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (b.dates[m] <= dn) { k = m; lo = m + 1; } else hi = m - 1; }
      if (k < 0 || b.dates[k] !== dn) return none;
      return {
        name: b.name, member: true,
        ret: Number.isFinite(b.ret[k]) ? b.ret[k] : null,
        spyRet,
        close: b.level[k],
        sma: Number.isFinite(b.sma[k]) ? b.sma[k] : null,
      };
    });
  }
}

/**
 * One basket's equal-weight daily returns (src/factors/math.ts basketReturns'
 * rule: a session's return is the mean over the members with a bar both that
 * session and the basket's previous one), compounded into an index, with its
 * 63-session return (calibrate.ts: level[k] / level[k − 63], or / 1 at
 * k = 62) and its 50-session SMA.
 */
export function basketSeries(name: string, members: { symbol: string; dates: Int32Array; closes: Float64Array }[]): BasketSeries {
  const L = SPEC.filters.leader.basketSessions;
  const S = SPEC.filters.leader.basketSma;
  const all = new Set<number>();
  for (const m of members) for (const d of m.dates) all.add(d);
  const U = [...all].sort((a, b) => a - b);
  const pos = new Map<number, number>(U.map((d, i) => [d, i]));
  const sum = new Float64Array(U.length);
  const cnt = new Uint32Array(U.length);
  for (const m of members) {
    for (let j = 1; j < m.dates.length; j++) {
      const p = pos.get(m.dates[j])!;
      if (p > 0 && U[p - 1] === m.dates[j - 1] && m.closes[j - 1] > 0 && m.closes[j] > 0) {
        sum[p] += m.closes[j] / m.closes[j - 1] - 1;
        cnt[p]++;
      }
    }
  }
  const dates: number[] = [];
  const rets: number[] = [];
  for (let p = 0; p < U.length; p++) if (cnt[p] > 0) { dates.push(U[p]); rets.push(sum[p] / cnt[p]); }
  const level = new Float64Array(rets.length);
  let lv = 1;
  rets.forEach((r, k) => { lv *= 1 + r; level[k] = lv; });
  const ret = new Float64Array(rets.length).fill(NaN);
  const sma = new Float64Array(rets.length).fill(NaN);
  let run = 0;
  for (let k = 0; k < rets.length; k++) {
    if (k + 1 >= L) ret[k] = level[k] / (k - L >= 0 ? level[k - L] : 1) - 1;
    run += level[k];
    if (k >= S) run -= level[k - S];
    if (k + 1 >= S) sma[k] = run / S;
  }
  return { name, members: new Set(members.map((m) => m.symbol)), dates: Int32Array.from(dates), ret, level, sma };
}

export interface BuildContextInput {
  symbols: { symbol: string; kind: SymbolKind }[];
  daily: (symbol: string) => DailyLike[];
  spy: DailyLike[];
  baskets: Basket[];
  onProgress?: (done: number, total: number) => void;
}

/** One pass over every stock's and ETF's daily bars. */
export function buildContext(input: BuildContextInput): StudyContext {
  const rs = new Map<string, number[]>();
  const atr = new Map<string, Map<string, number[]>>([['stock', new Map()], ['etf', new Map()]]);
  const wanted = new Map<string, string[]>();
  for (const b of input.baskets) for (const t of b.tickers) (wanted.get(t.toUpperCase()) ?? wanted.set(t.toUpperCase(), []).get(t.toUpperCase())!).push(b.name);
  const memberSeries = new Map<string, { symbol: string; dates: Int32Array; closes: Float64Array }>();
  const list = input.symbols.filter((s) => s.kind === 'stock' || s.kind === 'etf');
  list.forEach((s, k) => {
    const daily = input.daily(s.symbol);
    if (daily.length) {
      const dv = new Float64Array(daily.length + 1);
      for (let i = 0; i < daily.length; i++) dv[i + 1] = dv[i] + daily[i].close * daily[i].volume;
      const a = wilderAtr(daily);
      const pool = atr.get(s.kind)!;
      for (let i = 0; i < daily.length; i++) {
        const r = readingAt(daily, dv, a, i);
        if (!r.eligible) continue;
        const d = daily[i].date;
        if (s.kind === 'stock' && r.ret !== null) (rs.get(d) ?? rs.set(d, []).get(d)!).push(r.ret);
        if (r.atrPct !== null) (pool.get(d) ?? pool.set(d, []).get(d)!).push(r.atrPct);
      }
      if (wanted.has(s.symbol.toUpperCase())) {
        memberSeries.set(s.symbol.toUpperCase(), {
          symbol: s.symbol.toUpperCase(),
          dates: Int32Array.from(daily.map((b) => dateNum(b.date))),
          closes: Float64Array.from(daily.map((b) => b.close)),
        });
      }
    }
    input.onProgress?.(k + 1, list.length);
  });
  const baskets = input.baskets.map((b) => basketSeries(b.name, b.tickers.map((t) => memberSeries.get(t.toUpperCase())).filter((m): m is NonNullable<typeof m> => !!m)));
  return StudyContext.fromParts({ rs, atr, spy: input.spy, baskets, symbols: list.length });
}
