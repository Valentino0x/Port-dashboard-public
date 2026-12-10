/**
 * Chart payload for the JACK chart panel: bars (1m / 5m with pre- and
 * post-market, 15m / 1H / 4H regular session — all intraday from
 * TradeStation; daily / weekly / monthly from the bar cache), studies
 * computed server-side so they match the screener's math exactly, the RS
 * line vs SPY, the symbol's events as markers, and on intraday charts the
 * day-trading reference levels: session VWAP, prior-day high / low / close,
 * premarket high / low and the opening range.
 */
import { AxiosError } from 'axios';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { tsGet } from '../brokers/tradestation/client';
import { getBars } from '../db/ideas';
import { futuresBars, futuresMarketOpen, futuresWireSymbol, isFuturesSymbol } from './futures';
import { refreshBars } from '../ideas/bars';
import { toMonthlyBars, toWeeklyBars, xAverage } from '../ideas/indicators';
import { DailyBar } from '../ideas/types';
import { queryEvents } from './db';
import { alphaTrend, atr, ema, rsi, sma, stdev } from './indicators';
import { quoteNow, sessionPhase } from './quotes';
import { developingBar, dropSeries } from './series';
import { RS_BENCHMARK } from './universe';
import { etDateOf, prevTradingDay } from '../util/market-hours';
import { fillsFor } from './review';
import { addDays, chartEarnings, nextEarnings, reportLabel, ReportTime } from './earnings';
import { contractText, flowLinesFor } from './flow';

export type Timeframe = '1' | '5' | '15' | '60' | '240' | 'D' | 'W' | 'M';

export const TIMEFRAMES: Timeframe[] = ['1', '5', '15', '60', '240', 'D', 'W', 'M'];

const ALL_BARS = 1400;

const round = (v: number): number | null => {
  if (!Number.isFinite(v)) return null;
  const a = Math.abs(v);
  const f = a >= 1000 ? 100 : a >= 1 ? 10000 : 1e6;
  return Math.round(v * f) / f;
};
const pack = (arr: number[]) => arr.map(round);

function aggregate(bars: DailyBar[], tf: Timeframe): DailyBar[] {
  return tf === 'W' ? toWeeklyBars(bars) : tf === 'M' ? toMonthlyBars(bars) : bars;
}

// ── Intraday ─────────────────────────────────────────────────────────────────

/**
 * Minutes per bar and how many to load. 1m / 5m include pre- and post-market
 * (`ext`): premarket high / low is a level day traders key off, and a gap
 * shows up as the overnight move it is. ≈2 extended sessions of 1m, ≈6 of
 * 5m, ≈6 weeks of 15m, ≈7 months of 1H, ≈1.5 years of 4H.
 */
const INTRADAY: Partial<Record<Timeframe, { interval: number; barsback: number; ttlMs: number; ext?: boolean }>> = {
  '1': { interval: 1, barsback: 2000, ttlMs: 10_000, ext: true },
  '5': { interval: 5, barsback: 1200, ttlMs: 15_000, ext: true },
  '15': { interval: 15, barsback: 1200, ttlMs: 15_000 },
  '60': { interval: 60, barsback: 1200, ttlMs: 30_000 },
  '240': { interval: 240, barsback: 800, ttlMs: 60_000 },
};

export const isIntraday = (tf: Timeframe) => INTRADAY[tf] !== undefined;

interface TSBarRaw { TimeStamp: string; Open: string | number; High: string | number; Low: string | number; Close: string | number; TotalVolume: string | number }

const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** UTC instant → ET wall clock 'YYYY-MM-DDTHH:MM' (the chart shows ET, not UTC). */
function etWall(ms: number): string {
  const p = ET_PARTS.formatToParts(new Date(ms));
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00';
  const hh = g('hour') === '24' ? '00' : g('hour');
  return `${g('year')}-${g('month')}-${g('day')}T${hh}:${g('minute')}`;
}

const intradayCache = new Map<string, { at: number; bars: DailyBar[] }>();

/**
 * Regular-session intraday bars, dated by their ET START time. TradeStation
 * stamps a bar with its end, and the last bar of a session can be short (4H:
 * 9:30–13:30, 13:30–16:00), so a bar starts where the previous one in the
 * same session ended, and the first bar of a session at end − interval but
 * never before the 9:30 open.
 */
async function intradayBars(symbol: string, tf: Timeframe): Promise<DailyBar[]> {
  const spec = INTRADAY[tf]!;
  const key = `${symbol}:${tf}`;
  const hit = intradayCache.get(key);
  if (hit && Date.now() - hit.at < spec.ttlMs) return hit.bars;
  // Futures trade nearly around the clock: no equity session template, and bars are uniform.
  const future = isFuturesSymbol(symbol);
  const uniform = spec.ext || future;
  const get = () => tsGet<{ Bars?: TSBarRaw[] }>(`/marketdata/barcharts/${encodeURIComponent(future ? futuresWireSymbol(symbol) : symbol)}`, {
    params: { interval: spec.interval, unit: 'Minute', barsback: spec.barsback, ...(spec.ext && !future ? { sessiontemplate: 'USEQPreAndPost' } : {}) },
  });
  let data: { Bars?: TSBarRaw[] };
  try {
    data = await get();
  } catch (e) {
    if ((e as AxiosError).response?.status !== 429) throw e;
    await new Promise((r) => setTimeout(r, 2_000));
    data = await get();
  }
  const out: DailyBar[] = [];
  let prevEnd: string | null = null;
  for (const raw of data.Bars ?? []) {
    const endMs = Date.parse(raw.TimeStamp);
    const close = Number(raw.Close);
    if (!Number.isFinite(endMs) || !Number.isFinite(close)) continue;
    const end = etWall(endMs);
    let start: string;
    if (uniform) {
      // 1m / 5m bars are uniform across the extended session, and futures bars always are.
      start = etWall(endMs - spec.interval * 60_000);
    } else if (prevEnd && prevEnd.slice(0, 10) === end.slice(0, 10)) {
      start = prevEnd;
    } else {
      start = etWall(endMs - spec.interval * 60_000);
      const open = `${end.slice(0, 10)}T09:30`;
      if (start < open && end > open) start = open;
    }
    prevEnd = end;
    out.push({ date: start, open: Number(raw.Open), high: Number(raw.High), low: Number(raw.Low), close, volume: Number(raw.TotalVolume ?? 0) });
  }
  intradayCache.set(key, { at: Date.now(), bars: out });
  if (intradayCache.size > 60) intradayCache.delete(intradayCache.keys().next().value as string);
  return out;
}

// ── Day-trading levels (pure) ────────────────────────────────────────────────

const RTH_OPEN = '09:30';
const RTH_CLOSE = '16:00';
const PREMARKET_OPEN = '04:00';
const OPENING_RANGE_MIN = 15;

const timeOf = (d: string) => d.slice(11, 16);
const dayOf = (d: string) => d.slice(0, 10);
const inRth = (d: string) => { const t = timeOf(d); return t >= RTH_OPEN && t < RTH_CLOSE; };
const plusMinutes = (hhmm: string, m: number) => {
  const total = Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)) + m;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
};

/**
 * VWAP anchored at each session's 09:30 open and reset daily. Pre- and
 * post-market bars carry no value: the regular-session VWAP is the one the
 * tape trades against. Bars are dated by their ET start ('YYYY-MM-DDTHH:MM').
 */
export function sessionVwap(bars: DailyBar[]): number[] {
  const out = new Array<number>(bars.length).fill(NaN);
  let day = '';
  let pv = 0;
  let vol = 0;
  bars.forEach((b, i) => {
    if (!inRth(b.date)) return;
    const d = dayOf(b.date);
    if (d !== day) { day = d; pv = 0; vol = 0; }
    const tp = (b.high + b.low + b.close) / 3;
    pv += tp * b.volume;
    vol += b.volume;
    out[i] = vol > 0 ? pv / vol : tp;
  });
  return out;
}

export interface IntradayLevels {
  /** ET date the levels belong to (the newest bar's session). */
  session: string;
  prevHigh: number | null;
  prevLow: number | null;
  prevClose: number | null;
  /** Only on extended-hours charts (1m / 5m). */
  pmHigh: number | null;
  pmLow: number | null;
  /** First OPENING_RANGE_MIN minutes after 09:30 — only when bars are that fine. */
  orHigh: number | null;
  orLow: number | null;
  orMinutes: number;
}

/**
 * Reference levels for the newest session in `bars`. `daily` supplies the
 * prior day, which must be the trading day right before the session — a stale
 * daily cache yields nulls rather than a wrong level.
 */
export function intradayLevels(
  bars: DailyBar[],
  daily: DailyBar[],
  opts: { intervalMin: number; extended: boolean; prevSession: (ymd: string) => string },
): IntradayLevels | null {
  if (!bars.length) return null;
  const session = dayOf(bars[bars.length - 1].date);
  const today = bars.filter((b) => dayOf(b.date) === session);
  const hi = (xs: DailyBar[]) => (xs.length ? Math.max(...xs.map((b) => b.high)) : null);
  const lo = (xs: DailyBar[]) => (xs.length ? Math.min(...xs.map((b) => b.low)) : null);

  const pm = opts.extended ? today.filter((b) => timeOf(b.date) >= PREMARKET_OPEN && timeOf(b.date) < RTH_OPEN) : [];
  const orEnd = plusMinutes(RTH_OPEN, OPENING_RANGE_MIN);
  const or = opts.intervalMin <= OPENING_RANGE_MIN
    ? today.filter((b) => timeOf(b.date) >= RTH_OPEN && timeOf(b.date) < orEnd)
    : [];

  const want = opts.prevSession(session);
  const prev = daily.find((b) => b.date === want) ?? null;

  return {
    session,
    prevHigh: prev?.high ?? null,
    prevLow: prev?.low ?? null,
    prevClose: prev?.close ?? null,
    pmHigh: hi(pm),
    pmLow: lo(pm),
    orHigh: hi(or),
    orLow: lo(or),
    orMinutes: OPENING_RANGE_MIN,
  };
}

async function dailyWithLive(symbol: string): Promise<{ bars: DailyBar[]; live: boolean }> {
  if (isFuturesSymbol(symbol)) {
    const f = await futuresBars(symbol, new Date(), ALL_BARS);
    return { bars: f.bars, live: f.live };
  }
  let bars = getBars(symbol, ALL_BARS);
  if (bars.length === 0 && tsAuthed()) {
    // Not in the cache yet (a symbol typed into the chart): fetch and keep it.
    await refreshBars([symbol]);
    dropSeries(symbol);
    bars = getBars(symbol, ALL_BARS);
  }
  const q = await quoteNow(symbol, 15_000).catch(() => null);
  const dev = developingBar(bars[bars.length - 1], q);
  return dev ? { bars: [...bars, dev], live: true } : { bars, live: false };
}

export interface ChartPayload {
  symbol: string;
  tf: Timeframe;
  live: boolean;
  time: string[];
  open: (number | null)[];
  high: (number | null)[];
  low: (number | null)[];
  close: (number | null)[];
  volume: number[];
  studies: Record<string, (number | null)[]>;
  /** AlphaTrend regime per bar (1 / −1 / 0) — colors the line. */
  atRegime: number[];
  events: { time: string; date: string; type: string; severity: number; title: string; dir: number }[];
  /** Intraday charts only. */
  levels: IntradayLevels | null;
  /** Your own equity fills in the symbol, placed on the bar they happened in (intraday + daily). */
  fills: { time: string; price: number; action: 'buy' | 'sell'; quantity: number; kind: 'open' | 'close' }[];
  /** Earnings reports in range, on the bar the market reacted in (the gap). */
  earnings: { time: string; date: string; label: string; gapPct: number; movePct: number; surprisePct: number | null; inferred: boolean }[];
  /** The next report, for the legend (no bar exists for it yet). */
  nextEarnings: { date: string; time: ReportTime; days: number; label: string } | null;
  /** Options flow lines from the Tweet feed, on the bar they were posted in. */
  flows: { time: string; postedAt: string; direction: 'bullish' | 'bearish'; side: 'buyer' | 'seller'; premium: number | null; text: string; hedge: boolean; handle: string }[];
}

/** First bar dated on/after `ymd` (intraday bars carry a time, so a session's first bar); null past the end. */
function barOnOrAfter(times: string[], ymd: string): string | null {
  let lo = 0, hi = times.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] >= ymd) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans >= 0 ? times[ans] : null;
}

/**
 * Map ISO fill times onto bars. Intraday bars are 'YYYY-MM-DDTHH:MM' ET
 * starts and a fill must fall inside its bar's span (an after-hours fill on
 * a regular-session chart has no bar, rather than landing on 15:45); daily
 * bars match by ET date.
 */
export function placeFills<T extends { time: string }>(times: string[], fills: T[], intervalMin: number | null): (T & { barTime: string })[] {
  const out: (T & { barTime: string })[] = [];
  for (const f of fills) {
    const ms = Date.parse(f.time);
    if (!Number.isFinite(ms)) continue;
    const wall = etWall(ms);
    const key = intervalMin === null ? wall.slice(0, 10) : wall;
    let lo = 0, hi = times.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] <= key) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (ans < 0) continue;
    const bar = times[ans];
    if (intervalMin === null) {
      if (bar !== key) continue;
    } else {
      if (bar.slice(0, 10) !== key.slice(0, 10)) continue;
      if (timeOf(key) >= plusMinutes(timeOf(bar), intervalMin)) continue;
    }
    out.push({ ...f, barTime: bar });
  }
  return out;
}

export async function chartPayload(symbol: string, tf: Timeframe): Promise<ChartPayload | null> {
  const sym = symbol.toUpperCase();
  const intraday = isIntraday(tf);
  const future = isFuturesSymbol(sym);
  let bars: DailyBar[];
  let live: boolean;
  /** Daily bars behind the earnings reactions (the gap is a daily-bar fact on every timeframe). */
  let dailyBars: DailyBar[];
  if (intraday) {
    if (!tsAuthed()) throw new Error('intraday bars need TradeStation authorized');
    bars = await intradayBars(sym, tf);
    // Extended-hours charts keep printing before and after the bell; futures nearly all week.
    live = future ? futuresMarketOpen() : INTRADAY[tf]!.ext ? sessionPhase() !== 'closed' : sessionPhase() === 'rth';
    dailyBars = getBars(sym, 420);
  } else {
    const daily = await dailyWithLive(sym);
    bars = aggregate(daily.bars, tf);
    live = daily.live;
    dailyBars = daily.bars;
  }
  if (bars.length === 0) return null;
  const closes = bars.map((b) => b.close);
  const vols = bars.map((b) => b.volume);

  const ema21 = ema(closes, 21);
  const atr14 = atr(bars, 14);
  const sma20 = sma(closes, 20);
  const sd20 = stdev(closes, 20);
  const at = alphaTrend(bars);

  const studies: Record<string, (number | null)[]> = {
    // TradeStation-style XAverage, the same 10 EMA the Idea Engine's tag setups measure.
    ema10: pack(xAverage(closes, 10)),
    sma21: pack(sma(closes, 21)),
    sma50: pack(sma(closes, 50)),
    sma200: pack(sma(closes, 200)),
    alphaTrend: pack(at.line),
    rsi14: pack(rsi(closes, 14)),
    volMa20: pack(sma(vols, 20)),
  };
  // Keltner-style ATR bands around the 21 EMA (±1/2/3 ATR) and Bollinger(20, 2).
  for (const k of [1, 2, 3]) {
    studies[`atrUp${k}`] = pack(ema21.map((m, i) => m + k * atr14[i]));
    studies[`atrDn${k}`] = pack(ema21.map((m, i) => m - k * atr14[i]));
  }
  studies.bbUp = pack(sma20.map((m, i) => m + 2 * sd20[i]));
  studies.bbDn = pack(sma20.map((m, i) => m - 2 * sd20[i]));
  if (intraday) studies.vwap = pack(sessionVwap(bars));

  // RS line: close ÷ benchmark close on the same bar date (stocks only: futures bars run around the clock).
  if (sym !== RS_BENCHMARK && !future) {
    const bBars = intraday
      ? await intradayBars(RS_BENCHMARK, tf).catch(() => [] as DailyBar[])
      : aggregate((await dailyWithLive(RS_BENCHMARK)).bars, tf);
    const byDate = new Map(bBars.map((b) => [b.date, b.close]));
    let lastB: number | null = null;
    const rsLine = bars.map((b) => {
      const v = byDate.get(b.date);
      if (v !== undefined) lastB = v;
      return lastB ? b.close / lastB : NaN;
    });
    studies.rs = pack(rsLine);
    studies.rsMa = pack(sma(rsLine.map((v) => (Number.isFinite(v) ? v : 0)), 21).map((v, i) => (Number.isFinite(rsLine[i]) ? v : NaN)));
  }

  // Events → the bar that contains them (weekly/monthly bars are dated by
  // their last session, so it's the first bar dated on/after the event).
  // Intraday bar dates carry a time; events are per session, so compare by day.
  const evs = queryEvents({ symbol: sym, since: bars[0].date.slice(0, 10), limit: 2000 });
  const times = bars.map((b) => b.date);
  const events = evs.map((e) => {
    let lo = 0, hi = times.length - 1, ans = times.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] >= e.date) { ans = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return {
      time: times[ans],
      date: e.date,
      type: e.type,
      severity: e.severity,
      title: e.title,
      dir: typeof e.data?.dir === 'number' ? e.data.dir : 0,
    };
  });

  return {
    symbol: sym,
    tf,
    live,
    time: times,
    open: pack(bars.map((b) => b.open)),
    high: pack(bars.map((b) => b.high)),
    low: pack(bars.map((b) => b.low)),
    close: pack(closes),
    volume: vols,
    studies,
    atRegime: at.regime,
    events,
    // Session VWAP, premarket and opening-range levels are stock-session ideas.
    levels: intraday && !future
      ? intradayLevels(bars, getBars(sym, 10), { intervalMin: INTRADAY[tf]!.interval, extended: !!INTRADAY[tf]!.ext, prevSession: prevTradingDay })
      : null,
    fills: tf === 'W' || tf === 'M' ? [] : chartFills(sym, times, intraday ? INTRADAY[tf]!.interval : null),
    ...chartEarningsPart(sym, times, dailyBars),
    flows: chartFlows(sym, times, intraday ? INTRADAY[tf]!.interval : null),
  };
}

function chartEarningsPart(sym: string, times: string[], dailyBars: DailyBar[]): Pick<ChartPayload, 'earnings' | 'nextEarnings'> {
  const next = nextEarnings(sym);
  const out: Pick<ChartPayload, 'earnings' | 'nextEarnings'> = {
    earnings: [],
    nextEarnings: next ? { date: next.date, time: next.time, days: next.days, label: reportLabel(next.date, next.time) } : null,
  };
  if (!times.length) return out;
  // A few days of slack: an after-the-close report the day before the first bar reacts on it.
  for (const r of chartEarnings(sym, dailyBars, addDays(times[0].slice(0, 10), -5))) {
    const time = barOnOrAfter(times, r.session);
    if (!time || time.slice(0, 10) > addDays(r.session, 31)) continue;
    out.earnings.push({ time, date: r.date, label: r.label, gapPct: r.gapPct, movePct: r.movePct, surprisePct: r.surprisePct, inferred: r.inferred });
  }
  return out;
}

/**
 * Flow lines → bars. Daily / weekly / monthly by the post's ET date (a post
 * after the close lands on that day's bar, a weekend post on Monday's);
 * intraday by time, inside the bar's span, like fills.
 */
function chartFlows(sym: string, times: string[], intervalMin: number | null): ChartPayload['flows'] {
  if (!times.length) return [];
  let lines;
  try {
    const since = new Date(Date.parse(`${times[0].slice(0, 10)}T00:00:00Z`) - 86_400_000).toISOString();
    lines = flowLinesFor(sym, { since, limit: 2000 });
  } catch {
    return []; // tweet feed tables absent
  }
  const view = (l: (typeof lines)[number], time: string) => ({
    time, postedAt: l.postedAt, direction: l.direction, side: l.side, premium: l.premium, text: contractText(l), hedge: l.hedge, handle: l.handle,
  });
  if (intervalMin !== null) {
    return placeFills(times, lines.map((l) => ({ ...l, time: l.postedAt })), intervalMin).map((l) => view(l, l.barTime));
  }
  const out: ChartPayload['flows'] = [];
  for (const l of lines) {
    const d = etDateOf(l.postedAt);
    const time = d ? barOnOrAfter(times, d) : null;
    if (time) out.push(view(l, time));
  }
  return out;
}

function chartFills(sym: string, times: string[], intervalMin: number | null): ChartPayload['fills'] {
  if (!times.length) return [];
  // A day of slack before the first bar: bar dates are ET, fill times UTC.
  const from = new Date(Date.parse(`${times[0].slice(0, 10)}T00:00:00Z`) - 86_400_000).toISOString();
  return placeFills(times, fillsFor(sym, from, new Date().toISOString()), intervalMin)
    .map((f) => ({ time: f.barTime, price: round(f.price) ?? f.price, action: f.action, quantity: f.quantity, kind: f.kind }));
}
