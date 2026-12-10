/**
 * Stretch strip math (pure). Definitions match the 2026-11-19 stretch study
 * and its critic pass (reports\stretch-study, critic\synthesis):
 *
 *  - Stretch = (close − EMA10) / ATR14 on daily bars. EMA10 is seeded with the
 *    SMA of its first 10 closes; ATR14 is Wilder's, seeded with the SMA of the
 *    first 14 true ranges (the first true range is that bar's high − low).
 *  - An episode is the first flagged close after more than EPISODE_GAP
 *    sessions without one. Its outcome is the close 20 sessions later vs its
 *    close, and its worst point is the lowest low in those 20 sessions.
 *  - The baseline is every session in the same window (from bar 250 on, as in
 *    the study), so "any day" and the episodes are measured alike.
 *
 * The critic pass found the QQQ washout (≤ −2 ATR) is the only reading with a
 * directional record, and a weak one (one of 16 readings tried, adjusted
 * p ≈ 0.08; ~+0.5 pt on other equity ETFs). Stretched up has no edge either way.
 * Sector correlation forecasts nothing VIX and trailing vol don't already
 * carry. Those verdicts are why the strip shows what it shows.
 */
import { DailyBar } from '../ideas/types';
import { etClock, isTradingDay, prevTradingDay } from '../util/market-hours';

export const EMA_PERIOD = 10;
export const ATR_PERIOD = 14;
export const WASHOUT = -2;
export const STRETCHED = 2;
/** A new episode needs more than this many sessions since the last flagged close. */
export const EPISODE_GAP = 10;
export const HORIZON = 20;
/** The study's first measured bar (QQQ 1999-03 + 250 sessions = 2000-03). */
export const FIRST_INDEX = 250;
/** Round-trip cost the 11-12 survey charged the SPY RSI2 rule (ES/MES-equivalent). */
export const RSI2_COST = 0.0002;
export const RSI2_SINCE = '2009-01-01';

/** A session's daily bar counts as settled from 4:30 PM ET (TradeStation drops its partial bar until 4:10). */
export const SETTLE_MIN = 16 * 60 + 30;

/** The latest session whose daily bar is settled. */
export function settledSession(now = new Date()): string {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= SETTLE_MIN ? ymd : prevTradingDay(ymd);
}

// ── Indicators ──

export function emaSeeded(values: number[], period = EMA_PERIOD): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  if (values.length < period) return out;
  const a = 2 / (period + 1);
  let e = 0;
  for (let i = 0; i < period; i++) e += values[i];
  e /= period;
  out[period - 1] = e;
  for (let i = period; i < values.length; i++) {
    e = a * values[i] + (1 - a) * e;
    out[i] = e;
  }
  return out;
}

export function trueRanges(bars: DailyBar[]): number[] {
  return bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)));
}

export function wilderAtr(bars: DailyBar[], period = ATR_PERIOD): number[] {
  const tr = trueRanges(bars);
  const out = new Array<number>(bars.length).fill(NaN);
  if (bars.length < period) return out;
  let a = 0;
  for (let i = 0; i < period; i++) a += tr[i];
  a /= period;
  out[period - 1] = a;
  for (let i = period; i < tr.length; i++) {
    a = (a * (period - 1) + tr[i]) / period;
    out[i] = a;
  }
  return out;
}

export function smaSeries(values: number[], period: number): number[] {
  const out = new Array<number>(values.length).fill(NaN);
  let s = 0;
  for (let i = 0; i < values.length; i++) {
    s += values[i];
    if (i >= period) s -= values[i - period];
    if (i >= period - 1) out[i] = s / period;
  }
  return out;
}

/**
 * RSI as the 11-12 survey computed it (pandas ewm, alpha = 1/n, adjust=False):
 * the averages start at the first change rather than an SMA seed.
 */
export function rsiEwm(closes: number[], n = 2): number[] {
  const out = new Array<number>(closes.length).fill(NaN);
  const a = 1 / n;
  let au = NaN;
  let ad = NaN;
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const up = d > 0 ? d : 0;
    const dn = d < 0 ? -d : 0;
    au = Number.isNaN(au) ? up : (1 - a) * au + a * up;
    ad = Number.isNaN(ad) ? dn : (1 - a) * ad + a * dn;
    out[i] = ad === 0 ? (au === 0 ? NaN : 100) : 100 - 100 / (1 + au / ad);
  }
  return out;
}

/** (close − EMA10) / ATR14 per bar; NaN until both exist. */
export function stretchSeries(bars: DailyBar[]): number[] {
  const e = emaSeeded(bars.map((b) => b.close));
  const a = wilderAtr(bars);
  return bars.map((b, i) => (Number.isFinite(e[i]) && a[i] > 0 ? (b.close - e[i]) / a[i] : NaN));
}

/**
 * The close at which tomorrow's stretch reads exactly `level`, if tomorrow is
 * a plain down day (its high at or under today's close, its low at its close),
 * so its true range is today's close − tomorrow's close. A wider range lifts
 * ATR and puts the real level a little lower.
 */
export function triggerClose(ema: number, atr: number, prevClose: number, level = WASHOUT): number {
  const k = 1 - 2 / (EMA_PERIOD + 1);
  const p = ATR_PERIOD;
  // k(C − E) = level · ((p − 1)·A + (Cprev − C)) / p, solved for C.
  return (k * ema + (level * ((p - 1) * atr + prevClose)) / p) / (k + level / p);
}

// ── Episodes and records ──

/** Indices of flagged bars that start an episode (more than `gap` sessions after the last flagged one). */
export function episodeStarts(flags: boolean[], gap = EPISODE_GAP, from = 0): number[] {
  const out: number[] = [];
  let last = -Infinity;
  for (let i = from; i < flags.length; i++) {
    if (!flags[i]) continue;
    if (i - last > gap) out.push(i);
    last = i;
  }
  return out;
}

export interface Outcome {
  date: string;
  close: number;
  stretch: number;
  /** Close `HORIZON` sessions later vs this close; with fewer sessions so far, the latest close (pending). */
  ret: number | null;
  /** Lowest low over the sessions after, vs this close. */
  worst: number | null;
  sessions: number;
  pending: boolean;
}

export function outcomeAt(bars: DailyBar[], stretch: number[], i: number, horizon = HORIZON): Outcome {
  const last = Math.min(bars.length - 1, i + horizon);
  const sessions = last - i;
  let lo = Infinity;
  for (let j = i + 1; j <= last; j++) lo = Math.min(lo, bars[j].low);
  const c = bars[i].close;
  return {
    date: bars[i].date, close: c, stretch: stretch[i],
    ret: sessions > 0 ? bars[last].close / c - 1 : null,
    worst: sessions > 0 ? lo / c - 1 : null,
    sessions, pending: sessions < horizon,
  };
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((s, v) => s + v, 0) / xs.length : NaN);
export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = s.length >> 1;
  // pandas .median(), as the critic pass summarized: the two middles averaged for an even count.
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
}
function quantile(xs: number[], q: number): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(q * (s.length - 1))];
}

export interface Distribution {
  n: number;
  mean: number;
  median: number;
  up: number;
  /** Median of the worst point within the horizon. */
  medianWorst: number;
  /** Share whose worst point was more than 10% down. */
  worse10: number;
}

function distribution(rows: Outcome[]): Distribution {
  const r = rows.map((o) => o.ret as number);
  const w = rows.map((o) => o.worst as number);
  return {
    n: rows.length, mean: mean(r), median: median(r),
    up: r.filter((x) => x > 0).length / (r.length || 1),
    medianWorst: median(w),
    worse10: w.filter((x) => x < -0.1).length / (w.length || 1),
  };
}

export interface FlagRecord {
  /** First and last session measured (complete outcomes only). */
  from: string | null;
  to: string | null;
  episodes: Distribution;
  baseline: Distribution;
  /** Mean of the episodes without their best three. */
  meanWithoutBest3: number;
  /** The two worst episode outcomes. */
  worst: Outcome[];
  /** The latest episodes, newest last; pending ones included. */
  recent: Outcome[];
}

/** Record of a flag over the bar history: every complete episode vs every complete session. */
export function flagRecord(bars: DailyBar[], stretch: number[], flag: (x: number) => boolean, recentCount = 6): FlagRecord {
  const flags = stretch.map((x) => Number.isFinite(x) && flag(x));
  const starts = episodeStarts(flags, EPISODE_GAP, FIRST_INDEX);
  const outcomes = starts.map((i) => outcomeAt(bars, stretch, i));
  const done = outcomes.filter((o) => !o.pending);
  const base: Outcome[] = [];
  for (let i = FIRST_INDEX; i + HORIZON < bars.length; i++) if (Number.isFinite(stretch[i])) base.push(outcomeAt(bars, stretch, i));
  const sorted = [...done].sort((a, b) => (b.ret as number) - (a.ret as number));
  return {
    from: base[0]?.date ?? null,
    to: base.at(-1)?.date ?? null,
    episodes: distribution(done),
    baseline: distribution(base),
    meanWithoutBest3: mean(sorted.slice(3).map((o) => o.ret as number)),
    worst: [...done].sort((a, b) => (a.ret as number) - (b.ret as number)).slice(0, 2),
    recent: outcomes.slice(-recentCount),
  };
}

// ── Washout alert decision ──

export interface WashoutState {
  /** The latest bar is a washout close. */
  flagged: boolean;
  /** It starts a new episode (no flagged close in the previous EPISODE_GAP sessions). */
  fresh: boolean;
  /** Date of the episode's first flagged close. */
  start: string | null;
  /** This close's number within the episode (1 = the first). */
  closeNo: number;
}

export function washoutState(bars: DailyBar[], stretch: number[]): WashoutState {
  const n = bars.length - 1;
  const isFlag = (i: number) => Number.isFinite(stretch[i]) && stretch[i] < WASHOUT;
  if (n < 0 || !isFlag(n)) return { flagged: false, fresh: false, start: null, closeNo: 0 };
  // Walk back through flagged closes no more than EPISODE_GAP sessions apart.
  let start = n;
  let count = 1;
  for (let i = n - 1, lastFlag = n; i >= 0 && lastFlag - i <= EPISODE_GAP; i--) {
    if (isFlag(i)) { start = i; lastFlag = i; count++; }
  }
  return { flagged: true, fresh: start === n, start: bars[start].date, closeNo: count };
}

// ── SPY RSI2 dip rule (the 11-12 survey's sleeve 2) ──

export interface Rsi2Trade {
  entryDate: string;
  entry: number;
  /** Next session's open, for the "at the next open" figure. */
  nextOpen: number | null;
  exitDate: string | null;
  exit: number | null;
  /** Net of RSI2_COST; null while open. */
  ret: number | null;
  retNextOpen: number | null;
  sessions: number;
}

export interface Rsi2Replay {
  trades: Rsi2Trade[];
  /** The trade still running at the last bar (exit pending), if any. */
  open: Rsi2Trade | null;
  rsi2: number[];
  sma200: number[];
  sma5: number[];
}

/**
 * Buy the close when RSI(2) < 10 and the close is above the 200-day SMA; sell
 * at the first close above the 5-day SMA; one trade at a time, no re-entry on
 * the exit bar. Same loop as strategy-survey/scripts/rsi2_index.py, except a
 * signal on the last bar opens a trade (the survey's loop stopped one bar early).
 */
export function rsi2Replay(bars: DailyBar[]): Rsi2Replay {
  const c = bars.map((b) => b.close);
  const rsi2 = rsiEwm(c, 2);
  const s200 = smaSeries(c, 200);
  const s5 = smaSeries(c, 5);
  const trades: Rsi2Trade[] = [];
  let open: Rsi2Trade | null = null;
  let i = 0;
  while (i < c.length) {
    if (!(rsi2[i] < 10 && c[i] > s200[i])) { i++; continue; }
    let j = i + 1;
    while (j < c.length && !(c[j] > s5[j])) j++;
    const t: Rsi2Trade = {
      entryDate: bars[i].date, entry: c[i], nextOpen: bars[i + 1]?.open ?? null,
      exitDate: null, exit: null, ret: null, retNextOpen: null, sessions: Math.min(j, c.length - 1) - i,
    };
    if (j < c.length) {
      t.exitDate = bars[j].date;
      t.exit = c[j];
      t.ret = c[j] / c[i] - 1 - RSI2_COST;
      t.retNextOpen = t.nextOpen ? c[j] / t.nextOpen - 1 - RSI2_COST : null;
      trades.push(t);
      i = j + 1;
    } else {
      open = t;
      break;
    }
  }
  return { trades, open, rsi2, sma200: s200, sma5: s5 };
}

export interface Rsi2Stats { n: number; mean: number; meanNextOpen: number; win: number; worst: number; t: number; perYear: number }

/**
 * Closed trades entered from `since` through `until` (dates). The yearly rate
 * is over that window, so pass real dates (the last bar's for `until`).
 */
export function rsi2Stats(trades: Rsi2Trade[], since = RSI2_SINCE, until: string | null = null): Rsi2Stats {
  const ts = trades.filter((t) => t.ret !== null && t.entryDate >= since && (!until || t.entryDate <= until));
  const r = ts.map((t) => t.ret as number);
  const m = mean(r);
  const sd = r.length > 1 ? Math.sqrt(r.reduce((s, v) => s + (v - m) ** 2, 0) / (r.length - 1)) : NaN;
  const start = Number.isFinite(Date.parse(since)) ? since : ts[0]?.entryDate;
  const end = until ?? ts.at(-1)?.entryDate;
  const years = start && end ? Math.max(1, (Date.parse(end) - Date.parse(start)) / (365.25 * 86_400_000)) : 1;
  return {
    n: r.length, mean: m,
    meanNextOpen: mean(ts.map((t) => t.retNextOpen).filter((x): x is number => x !== null)),
    win: r.filter((x) => x > 0).length / (r.length || 1),
    worst: r.length ? Math.min(...r) : NaN,
    t: sd > 0 ? (m / sd) * Math.sqrt(r.length) : NaN,
    perYear: r.length / years,
  };
}

// ── Next-month QQQ vol estimate ──

export interface VolRow { date: string; vix: number; rv20: number; rv60: number; next: number | null }

/** Annualized sample sd of daily log returns over bars from..to. */
function realized(logRet: number[], from: number, to: number): number {
  const xs = logRet.slice(from, to + 1);
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, v) => s + (v - m) ** 2, 0) / (xs.length - 1)) * Math.sqrt(252);
}

/** One row per QQQ session that has a VIX close: trailing 20/60-day vol, VIX, and the next 20 sessions' vol. */
export function volRows(qqq: DailyBar[], vix: DailyBar[]): VolRow[] {
  const vixBy = new Map(vix.map((b) => [b.date, b.close]));
  const lr = qqq.map((b, i) => (i ? Math.log(b.close / qqq[i - 1].close) : NaN));
  const rows: VolRow[] = [];
  for (let i = 60; i < qqq.length; i++) {
    const v = vixBy.get(qqq[i].date);
    if (!v) continue;
    rows.push({
      date: qqq[i].date, vix: v / 100,
      rv20: realized(lr, i - 19, i), rv60: realized(lr, i - 59, i),
      next: i + HORIZON < qqq.length ? realized(lr, i + 1, i + HORIZON) : null,
    });
  }
  return rows.filter((r) => r.rv20 > 0 && r.rv60 > 0);
}

export interface VolOutlook {
  date: string;
  vix: number;
  rv20: number;
  /** Next-20-session QQQ vol on past sessions whose VIX closed within ±2.5 pts of today's. */
  band: { n: number; median: number; p10: number; p90: number } | null;
  /** Median and mean next-20-session QQQ vol over the whole history. */
  typicalMedian: number;
  typicalMean: number;
  /** Mean absolute miss of VIX itself as the next-month QQQ vol forecast, vol points. */
  vixMae: number;
  from: string;
}

/**
 * Next month's QQQ swings, read off VIX. A fitted model (log VIX + trailing
 * 20/60-day vol, refit yearly) missed by 5.9 vol points out of sample 2009–26
 * against 5.5 for VIX alone, so the strip uses VIX and shows what QQQ actually
 * did on past days at the same VIX level instead. History starts in 2004:
 * through the 2000–02 bust QQQ swung about twice what VIX priced (the band
 * at VIX 28 read a 70% 90th percentile with those years in).
 */
export const VOL_FROM = '2004-01-01';

export function volOutlook(rows: VolRow[], width = 0.025, from = VOL_FROM): VolOutlook | null {
  const last = rows.at(-1);
  const done = rows.filter((r) => r.next !== null && r.date >= from);
  if (!last || done.length < 500) return null;
  const near = done.filter((r) => Math.abs(r.vix - last.vix) <= width).map((r) => r.next as number);
  const nexts = done.map((r) => r.next as number);
  return {
    date: last.date, vix: last.vix, rv20: last.rv20,
    band: near.length >= 30 ? { n: near.length, median: median(near), p10: quantile(near, 0.1), p90: quantile(near, 0.9) } : null,
    typicalMedian: median(nexts), typicalMean: mean(nexts),
    vixMae: mean(done.map((r) => Math.abs(r.vix - (r.next as number)))),
    from: done[0].date,
  };
}

// ── Sector correlation (context only) ──

function pearson(a: number[], b: number[]): number {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : NaN;
}

export interface CorrPoint { date: string; value: number }

/** Average pairwise 20-session correlation of daily returns across the given series, on the dates all share. */
export function sectorCorrelation(series: DailyBar[][], window = 20): CorrPoint[] {
  if (series.length < 2) return [];
  const maps = series.map((s) => new Map(s.map((b) => [b.date, b.close])));
  const dates = series[0].map((b) => b.date).filter((d) => maps.every((m) => m.has(d)));
  const rets = maps.map((m) => dates.map((d, i) => (i ? (m.get(d) as number) / (m.get(dates[i - 1]) as number) - 1 : 0)));
  const out: CorrPoint[] = [];
  for (let i = window; i < dates.length; i++) {
    let s = 0, k = 0;
    for (let a = 0; a < rets.length; a++) {
      for (let b = a + 1; b < rets.length; b++) {
        const c = pearson(rets[a].slice(i - window + 1, i + 1), rets[b].slice(i - window + 1, i + 1));
        if (Number.isFinite(c)) { s += c; k++; }
      }
    }
    if (k) out.push({ date: dates[i], value: s / k });
  }
  return out;
}

export interface CorrReading {
  date: string;
  value: number;
  /** Share of the trailing year's readings below it. */
  pct1y: number;
  /** Share of every reading since the series starts below it. */
  pctAll: number;
  since: string;
  /** QQQ over the next 20 sessions after top-decile (vs the trailing year) episodes — first reading after > 10 sessions without one — vs every session. */
  record: { episodes: number; mean: number; baseline: number; from: string; to: string } | null;
}

export function correlationReading(points: CorrPoint[], qqq: DailyBar[]): CorrReading | null {
  const last = points.at(-1);
  if (!last || points.length < 300) return null;
  const below = (xs: number[], x: number) => xs.filter((v) => v < x).length / xs.length;
  const vals = points.map((p) => p.value);
  const pct = vals.map((v, i) => (i >= 252 ? below(vals.slice(i - 252, i), v) : NaN));
  const qi = new Map(qqq.map((b, i) => [b.date, i]));
  const fwd = (d: string) => { const i = qi.get(d); return i !== undefined && i + HORIZON < qqq.length ? qqq[i + HORIZON].close / qqq[i].close - 1 : null; };
  const flags = pct.map((p) => p >= 0.9);
  const starts = episodeStarts(flags, EPISODE_GAP, 252);
  const ep = starts.map((i) => fwd(points[i].date)).filter((x): x is number => x !== null);
  const base = points.slice(252).map((p) => fwd(p.date)).filter((x): x is number => x !== null);
  return {
    date: last.date, value: last.value,
    pct1y: pct.at(-1) as number,
    pctAll: below(vals.slice(0, -1), last.value),
    since: points[0].date,
    record: ep.length && base.length
      ? { episodes: ep.length, mean: mean(ep), baseline: mean(base), from: points[252].date, to: points.at(-1 - HORIZON)?.date ?? last.date }
      : null,
  };
}
