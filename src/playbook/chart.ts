/**
 * Playbook Phase 2: a trade's chart (TradeChartPayload, src/playbook/chart-types.ts),
 * recomputed on every request from the bar cache (bars.ts) and idea_bars,
 * never stored. Intraday trades get 1-minute, 5-minute and daily panels;
 * swing trades daily and weekly. The trade's fills are markers on every
 * panel, at their price when the chart is of the instrument traded, above or
 * below the bar otherwise (an option on its underlying, the other month of a
 * merged roll). Prices are in CME quoting, as the fills are. The JACK chart's
 * helpers (placeFills, sessionVwap, intradayLevels) are reused, not copied.
 * Research only: nothing here touches orders.
 */
import { canonicalFuturesRoot, getFuturesRootSymbol } from '../config/constants';
import { snapSplit, SPLIT_TOLERANCE } from '../db/exit-review';
import { sma, toWeeklyBars } from '../ideas/indicators';
import type { DailyBar } from '../ideas/types';
import { intradayLevels, placeFills, sessionVwap } from '../jack/chart';
import { barsSymbolFor, futuresOptionParts, optionTerms } from '../tax/instruments';
import { etToday, futuresSessionOf, isTradingDay, nextTradingDay, prevTradingDay } from '../util/market-hours';
import {
  barKindOf, dailyRange, etWallFast, foldBars, sessionMinutes, toDailyBars, wireScale,
  type Bar, type BarKind, type FetchOpts, type MinuteResult,
} from './bars';
import type { ChartLine, ChartMarker, ChartPanel, ChartPanelId, ChartSeries, TradeChartPayload } from './chart-types';
import { fmtPrice, type FillAction, type Trade, type TradeFill, type TradeLeg } from './trade-types';

export const C19_NOTE = 'TradeStation fills are one marker per order, at the time the order finished filling.';
export const UNDERLYING_NOTE = 'Option fills are drawn on the underlying; the premium stop and target are not drawn.';
const NYMEX_NOTE = "NYMEX futures aren't charted: TradeStation isn't entitled to NYMEX data here.";
const FOP_NOTE = "Futures options aren't charted.";

/** NYMEX roots: not entitled on this TradeStation account (src/jack/futures.ts), so never requested. */
const NYMEX_ROOTS = new Set(['/CL', '/MCL', '/QM', '/NG', '/QG', '/HO', '/RB', '/PL', '/PA']);

/** TradeStation option roots that drop the share-class dot the stock keeps (idea_bars holds BRK.B, not BRKB). */
const SHARE_CLASS: Record<string, string> = { BRKB: 'BRK.B', BRKA: 'BRK.A', BFB: 'BF.B', BFA: 'BF.A' };

/** What a traded instrument is charted on: a stock or future as itself, an option on its underlying. */
export function chartSymbolFor(symbol: string, assetType: string): { symbol: string | null; basis: 'same' | 'underlying'; kind: BarKind | null; note: string | null } {
  const s = symbol.trim();
  if (assetType === 'future') {
    if (NYMEX_ROOTS.has(getFuturesRootSymbol(s))) return { symbol: null, basis: 'same', kind: null, note: NYMEX_NOTE };
    return { symbol: s, basis: 'same', kind: 'future', note: null };
  }
  if (assetType === 'option') {
    if (futuresOptionParts(s)) return { symbol: null, basis: 'underlying', kind: null, note: FOP_NOTE };
    const terms = optionTerms(s);
    if (!terms) return { symbol: null, basis: 'underlying', kind: null, note: `${s} isn't charted: its option symbol couldn't be read.` };
    const bars = barsSymbolFor(terms.underlying).symbol;
    const sym = SHARE_CLASS[bars] ?? bars;
    return { symbol: sym, basis: 'underlying', kind: barKindOf(sym), note: null };
  }
  return { symbol: s, basis: 'same', kind: barKindOf(s), note: null };
}

const MONTH_CODES = 'FGHJKMNQUVXZ';

/** A futures contract's expiry as a sortable number (year × 12 + month); null without a month. */
function expiryRank(symbol: string): number | null {
  const up = symbol.trim().toUpperCase();
  const m = /^([FGHJKMNQUVXZ])(\d{1,2})$/.exec(up.slice(getFuturesRootSymbol(up).length));
  if (!m) return null;
  const year = m[2].length === 1 ? 2020 + Number(m[2]) : 2000 + Number(m[2]);
  return year * 12 + MONTH_CODES.indexOf(m[1]);
}

const byKey = (a: TradeLeg, b: TradeLeg) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * The leg a trade is charted on: the anchor leg, except that a hand-merged
 * roll (every leg a future of one root, different months) charts its latest
 * month, whose bars cover the whole span. A leg with nothing to chart gives
 * way to the other legs in key order.
 */
export function chartLegOf(trade: Trade): TradeLeg | null {
  const legs = [...trade.legs].sort(byKey);
  if (!legs.length) return null;
  let first = trade.legs.find((l) => l.key === trade.key) ?? legs[0];
  if (legs.length > 1 && legs.every((l) => l.asset_type === 'future')) {
    const ranks = legs.map((l) => expiryRank(l.symbol));
    const oneRoot = new Set(legs.map((l) => canonicalFuturesRoot(l.symbol))).size === 1;
    if (oneRoot && ranks.every((r) => r !== null) && new Set(ranks).size > 1) {
      let best = 0;
      ranks.forEach((r, i) => { if (r! > ranks[best]!) best = i; });
      first = legs[best];
    }
  }
  if (chartSymbolFor(first.symbol, first.asset_type).symbol) return first;
  return legs.find((l) => l !== first && chartSymbolFor(l.symbol, l.asset_type).symbol) ?? null;
}

const addDays = (ymd: string, n: number) => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const maxDay = (a: string, b: string) => (a > b ? a : b);

/** What a trade's chart needs: its chart symbol, the 1-minute sessions and the daily window. Shared with the capture. */
export interface ChartPlan {
  leg: TradeLeg | null;
  chartSymbol: string | null;
  kind: BarKind | null;
  basis: 'same' | 'underlying';
  /** Why nothing is charted (chart symbol null). */
  note: string | null;
  timeframe: 'intraday' | 'swing';
  /** Intraday only: trade.session → close_session, at most 2 (a futures hold across the 5–6 PM break). */
  sessions: string[];
  /** close_session, or for an open trade the later of its session and today's. */
  exitSession: string;
  /** The daily bars to load, SMA lookback included. */
  daily: { from: string; to: string };
}

/** About 120 sessions shown on an intraday trade's daily panel; 60 before / 20 after on a swing trade's. */
const INTRADAY_DAILY_SHOWN = 120;
const SWING_BEFORE = 60;
const SWING_AFTER = 20;
/** Calendar days before the first shown bar, so SMA 200 has 200 earlier sessions. */
const SMA_LOOKBACK_DAYS = 420;
/** The weekly panel starts about 2 years before entry. */
const WEEKLY_DAYS = 730;

export function chartPlan(trade: Trade, now = new Date()): ChartPlan {
  const leg = chartLegOf(trade);
  const anchor = trade.legs.find((l) => l.key === trade.key) ?? [...trade.legs].sort(byKey)[0];
  const cs = leg ? chartSymbolFor(leg.symbol, leg.asset_type) : chartSymbolFor(anchor?.symbol ?? trade.symbol, anchor?.asset_type ?? trade.asset_type);
  const future = (cs.kind ?? (trade.asset_type === 'future' ? 'future' : 'equity')) === 'future';
  const current = future ? futuresSessionOf(now.toISOString()) ?? etToday(now) : etToday(now);
  const exitSession = trade.close_session ?? maxDay(trade.session, current);
  const sessions: string[] = [];
  if (trade.timeframe === 'intraday') {
    sessions.push(trade.session);
    let s = trade.session;
    while (sessions.length < 2) {
      s = nextTradingDay(s);
      if (s > exitSession) break;
      sessions.push(s);
    }
  }
  const daily = trade.timeframe === 'intraday'
    ? { from: addDays(exitSession, -(Math.ceil(INTRADAY_DAILY_SHOWN * 1.5) + SMA_LOOKBACK_DAYS)), to: exitSession }
    : { from: addDays(trade.session, -WEEKLY_DAYS), to: addDays(exitSession, Math.ceil(SWING_AFTER * 1.6)) };
  return { leg, chartSymbol: cs.symbol, kind: cs.kind, basis: cs.basis, note: cs.note, timeframe: trade.timeframe, sessions, exitSession, daily };
}

// ── Markers ──

const ABBR: Record<FillAction, string> = {
  buy: 'B', sell: 'S', short: 'SS', cover: 'BC',
  buy_to_open: 'BTO', sell_to_close: 'STC', sell_to_open: 'STO', buy_to_close: 'BTC',
  expired: 'EXP', exercised: 'EX',
};

const fmtQty = (q: number) => String(Math.round(q * 1e6) / 1e6);

/** An option's right and strike for a label ('C180'); '' for anything else. */
function optionLabel(symbol: string, assetType: string): string {
  if (assetType !== 'option') return '';
  const t = optionTerms(symbol);
  if (t) return `${t.type === 'call' ? 'C' : 'P'}${t.strike}`;
  const f = futuresOptionParts(symbol);
  return f ? `${f.type === 'call' ? 'C' : 'P'}${f.strike}` : '';
}

function onScale(f: TradeFill, chartSymbol: string): boolean {
  const c = chartSymbolFor(f.symbol, f.asset_type);
  return c.symbol === chartSymbol && c.basis === 'same' && f.action !== 'exercised';
}

/** Monday of the week (UTC date math), for the weekly panel's same-week check. */
function weekMonday(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

/** First index whose time is ≥ key, else -1. */
function firstAtOrAfter(times: string[], key: string): number {
  let lo = 0, hi = times.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] >= key) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

/**
 * Each fill's bar on one panel. m1 / m5 place the fill's UTC time on its
 * ET-wall bar (placeFills; a fill without a time, or outside the bars, is
 * unplaced). Daily and weekly place by the fill's session, so an evening
 * futures fill sits on the next session's bar. `placed` holds the fills
 * themselves (the same objects), with their bar times.
 */
function placeOn(panel: ChartPanelId, times: string[], fills: TradeFill[]): { placed: { f: TradeFill; time: string }[]; unplaced: number } {
  const placed: { f: TradeFill; time: string }[] = [];
  let unplaced = 0;
  if (panel === 'm1' || panel === 'm5') {
    const timed = fills.filter((f) => f.time !== null);
    unplaced += fills.length - timed.length;
    const hits = placeFills(times, timed.map((f, i) => ({ time: f.time as string, i })), panel === 'm1' ? 1 : 5);
    unplaced += timed.length - hits.length;
    for (const h of hits) placed.push({ f: timed[h.i], time: h.barTime });
  } else if (panel === 'daily') {
    const have = new Set(times);
    for (const f of fills) {
      if (have.has(f.session)) placed.push({ f, time: f.session });
      else unplaced++;
    }
  } else {
    for (const f of fills) {
      const i = firstAtOrAfter(times, f.session);
      if (i >= 0 && weekMonday(times[i]) === weekMonday(f.session)) placed.push({ f, time: times[i] });
      else unplaced++;
    }
  }
  return { placed, unplaced };
}

/**
 * The fills as markers on one panel (placed as placeOn says). m1 keeps one
 * marker per fill; the others merge fills per bar + leg + action (+ price
 * scale). `scaleOf` is the split guard's reading for a fill (fillScales):
 * 1 = drawn at its price, k = drawn at price × k (bars adjusted for a later
 * split; the label keeps the traded price), null = drawn above/below the bar.
 */
export function markersFor(
  panel: ChartPanelId, times: string[], fills: TradeFill[], chartSymbol: string,
  scaleOf: (f: TradeFill) => number | null = () => 1,
): { markers: ChartMarker[]; unplaced: number } {
  const { placed, unplaced } = placeOn(panel, times, fills);

  const groups: { time: string; fills: TradeFill[]; scale: number | null }[] = [];
  if (panel === 'm1') {
    for (const p of placed) groups.push({ time: p.time, fills: [p.f], scale: scaleOf(p.f) });
  } else {
    const merged = new Map<string, { time: string; fills: TradeFill[]; scale: number | null }>();
    for (const p of placed) {
      const scale = scaleOf(p.f);
      const k = `${p.time}|${p.f.leg_key}|${p.f.action}|${scale}`;
      const g = merged.get(k);
      if (g) g.fills.push(p.f);
      else { const n = { time: p.time, fills: [p.f], scale }; merged.set(k, n); groups.push(n); }
    }
  }

  const markers = groups.map(({ time, fills: fs, scale }): ChartMarker => {
    const f0 = fs[0];
    const quantity = fs.reduce((s, f) => s + f.quantity, 0);
    let price: number | null = null;
    if (f0.action !== 'exercised') {
      price = quantity > 0 ? fs.reduce((s, f) => s + f.price * f.quantity, 0) / quantity : f0.price;
      price = Math.round(price * 1e8) / 1e8;
    }
    const opt = optionLabel(f0.symbol, f0.asset_type);
    const text = fs.length > 1
      ? `${ABBR[f0.action]} ×${fs.length}`
      : `${ABBR[f0.action]} ${fmtQty(quantity)}${opt ? ` ${opt}` : ''}${price !== null ? ` @${fmtPrice(price)}` : ''}`;
    const on = onScale(f0, chartSymbol) && scale !== null;
    if (on && price !== null && scale !== 1) price = Math.round(price * scale! * 1e8) / 1e8;
    return {
      time, leg_key: f0.leg_key, side: f0.side, effect: f0.effect, action: f0.action,
      quantity: Math.round(quantity * 1e6) / 1e6, price, on_scale: on, count: fs.length, text,
    };
  });
  markers.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return { markers, unplaced };
}

// ── Split guard (stock charts) ──

/** A price inside a bar's low–high, or within `slack` (a fraction) beyond it. */
const nearBar = (p: number, low: number, high: number, slack: number) => p >= low / (1 + slack) && p <= high * (1 + slack);
/** Drawn at its own price while within this much of its bar (a C19 order average, a fast bar): as before the guard. */
const AS_IS_SLACK = SPLIT_TOLERANCE;
/** A scaled price must sit this close to its bar (exit-review's split check): a fill 25–35% off isn't taken for a 3-for-2 split. */
const SCALED_SLACK = 0.02;
/**
 * No split fits and bars ÷ price is within this factor either way: drawn as
 * traded. A stock can get that far from its regular-hours bar in one session's
 * extended hours (SNOW, shorted at 238 after the 2026-05-27 close on earnings,
 * against a 173–179 bar; the next bar opened at 237). Further off, the price
 * has no place on these bars.
 */
const MAX_AS_TRADED = 2;

/** No time to tell, or an ET wall time outside the regular session (before 9:30, from 16:00), which a daily bar doesn't cover. */
function outsideRegularHours(f: TradeFill): boolean {
  const ms = f.time ? Date.parse(f.time) : NaN;
  if (!Number.isFinite(ms)) return true;
  const hm = etWallFast(ms).slice(11, 16);
  return hm < '09:30' || hm >= '16:00';
}

/** What a daily or weekly panel's split guard can check a fill against besides its own bar (fillScales). */
export interface ScaleEvidence {
  /** The bars to find a fill's neighbouring bars in (default: the panel's own); the whole daily series loaded, so a fill on the panel's first or last bar still has them. */
  around?: Pick<ChartSeries, 'time' | 'high' | 'low'>;
  /** Fills that sat on their own 1-minute bar as traded (an intraday trade's m1 panel). */
  asTraded?: ReadonlySet<TradeFill>;
}

/**
 * bars ÷ fill price for each on-scale fill placed on one stock panel.
 * TradeStation's stock history, daily and intraday alike, is split-adjusted,
 * so a fill from before a later split sits off its bar by the split ratio
 * (SOXS's 2026 1-for-10: April fills near 15 under bars near 150). Per fill:
 * - 1 while the price is within 15% of its bar;
 * - 1 on a daily or weekly panel for a fill outside regular hours (or with no
 *   time) whose price is shown to be on these bars' scale: it sits within 15%
 *   of the bar before or after its own (a report after the close, bought at
 *   66 against a 96–100 bar, the next bar 64–68), or it sat on its own
 *   1-minute bar as traded (`evidence.asTraded`). A later split adjusts every
 *   bar before it alike, neighbours and minute bars too (SOXS also traded
 *   near 150 the next day), so this is a real move, not a split; snapping it
 *   to a ratio once drew a 66 buy at 99 under a "2-for-3 reverse split" note;
 * - else k = the bar's close ÷ the price, snapped to a split ratio
 *   (exit-review's snapSplit), when the scaled price then sits on its bar
 *   (2% slack). But a ratio the panel's own bars jump by from one bar to the
 *   next is null: a split adjusts the whole history, so a jump is bad bars,
 *   not a split (SNDK's idea_bars fell from 937 to 110 on 2026-11-13 while
 *   its fills stayed near 760);
 * - else 1 while k is within MAX_AS_TRADED (an extended-hours price), null
 *   beyond it (drawn above/below the bar).
 * Fills not on this chart's scale (options, another contract) are left out.
 */
export function fillScales(
  panel: ChartPanelId, series: Pick<ChartSeries, 'time' | 'high' | 'low' | 'close'>, fills: TradeFill[], chartSymbol: string,
  evidence: ScaleEvidence = {},
): Map<TradeFill, number | null> {
  const out = new Map<TradeFill, number | null>();
  const idx = new Map(series.time.map((t, i) => [t, i]));
  const tol = Math.log(1 + SPLIT_TOLERANCE);
  // Daily and weekly bars place a fill by its session; a minute bar holds the fill's own minute.
  const bySession = panel === 'daily' || panel === 'weekly';
  const around = evidence.around ?? series;
  const aroundIdx = evidence.around ? new Map(around.time.map((t, i) => [t, i])) : idx;
  const onNeighbour = (p: number, time: string): boolean => {
    const j = aroundIdx.get(time);
    if (j === undefined) return false;
    return [j - 1, j + 1].some((n) => n >= 0 && n < around.time.length && around.low[n] > 0 && around.high[n] > 0
      && nearBar(p, around.low[n], around.high[n], AS_IS_SLACK));
  };
  const jumpMemo = new Map<number, boolean>();
  const barsJumpBy = (r: number): boolean => {
    let hit = jumpMemo.get(r);
    if (hit === undefined) {
      hit = false;
      for (let i = 1; i < series.close.length && !hit; i++) {
        const a = series.close[i - 1], b = series.close[i];
        if (a > 0 && b > 0 && Math.abs(Math.log(b / a / r)) <= tol) hit = true;
      }
      jumpMemo.set(r, hit);
    }
    return hit;
  };
  for (const { f, time } of placeOn(panel, series.time, fills).placed) {
    if (!onScale(f, chartSymbol) || !(f.price > 0)) continue;
    const i = idx.get(time);
    if (i === undefined) continue;
    const lo = series.low[i], hi = series.high[i], c = series.close[i];
    if (!(lo > 0 && hi > 0 && c > 0)) continue;
    if (nearBar(f.price, lo, hi, AS_IS_SLACK)) { out.set(f, 1); continue; }
    if (bySession && outsideRegularHours(f) && (evidence.asTraded?.has(f) || onNeighbour(f.price, time))) { out.set(f, 1); continue; }
    const k = c / f.price;
    const r = snapSplit(k);
    if (r !== null && nearBar(f.price * r, lo, hi, SCALED_SLACK)) out.set(f, barsJumpBy(r) ? null : r);
    else out.set(f, k >= 1 / MAX_AS_TRADED && k <= MAX_AS_TRADED ? 1 : null);
  }
  return out;
}

/**
 * The trade lines on a split-guarded panel: avg in, stop and target take the
 * entry fills' scale (the stop was planned at entry, in its prices), avg out
 * the exit fills'. A side with no fill placed here takes the panel's one
 * scale, else 1; a side whose fills disagree or don't match the bars has no
 * one right price here, so its lines are left off.
 */
function scaleTradeLines(lines: ChartLine[], fills: TradeFill[], scales: Map<TradeFill, number | null>): ChartLine[] {
  if (!scales.size) return lines;
  const oneScale = (fs: TradeFill[]): number | null | undefined => {
    const ks = new Set(fs.filter((f) => scales.has(f)).map((f) => scales.get(f)!));
    if (ks.size === 0) return undefined;
    return ks.size === 1 ? [...ks][0] : null;
  };
  const all = oneScale(fills);
  const side = (effect: 'open' | 'close') => {
    const k = oneScale(fills.filter((f) => f.effect === effect));
    return k !== undefined ? k : all !== undefined ? all : 1;
  };
  const entry = side('open');
  const exit = side('close');
  const out: ChartLine[] = [];
  for (const l of lines) {
    const k = l.kind === 'exit' ? exit : entry;
    if (k === null) continue;
    out.push(k === 1 ? l : { ...l, price: Math.round(l.price * k * 1e8) / 1e8 });
  }
  return out;
}

/** A split ratio (bars ÷ fills = b / a) as "a-for-b": 10 → 1-for-10 (reverse), 1/2 → 2-for-1, 2/3 → 3-for-2. */
function splitWords(r: number): string {
  for (let a = 1; a <= 60; a++) {
    const b = r * a;
    if (Math.abs(b - Math.round(b)) < 1e-6 && Math.round(b) > 0) return `${a}-for-${Math.round(b)}${r > 1 ? ' reverse' : ''} split`;
  }
  return `split (${r})`;
}

const PANEL_WORDS: Record<ChartPanelId, string> = { m1: '1-minute', m5: '5-minute', daily: 'daily', weekly: 'weekly' };

const listWords = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** What the split guard did on each panel, for the payload's notes. */
interface GuardReport { panel: ChartPanelId; scaled: Set<number>; unmatched: { f: TradeFill; low: number; high: number; time: string }[] }

function guardNotes(reports: GuardReport[]): string[] {
  const notes: string[] = [];
  const ratios = [...new Set(reports.flatMap((r) => [...r.scaled]))].sort((a, b) => b - a);
  for (const r of ratios) {
    const panels = reports.filter((p) => p.scaled.has(r)).map((p) => PANEL_WORDS[p.panel]);
    const by = r >= 1 ? `×${Number(r.toPrecision(4))}` : `÷${Number((1 / r).toPrecision(4))}`;
    notes.push(`On the ${listWords(panels)} chart${panels.length > 1 ? 's' : ''}, fills from before a later ${splitWords(r)} are drawn ${by} to sit on the split-adjusted bars; the hover legend and the fills table keep the traded prices.`);
  }
  const off = reports.filter((p) => p.unmatched.length);
  if (off.length) {
    // One note for every panel; the example from the daily chart when it has one (a session's whole range).
    const ex = (off.find((p) => p.panel === 'daily') ?? off[0]).unmatched[0];
    const counts = new Set(off.map((p) => p.unmatched.length));
    const n = counts.size === 1 ? off[0].unmatched.length : null;
    const what = n === null ? 'some fills don\'t' : `${n} fill${n === 1 ? " doesn't" : "s don't"}`;
    notes.push(`On the ${listWords(off.map((p) => PANEL_WORDS[p.panel]))} chart${off.length > 1 ? 's' : ''}, ${what} match the bars (${fmtPrice(ex.f.price)} against ${fmtPrice(ex.low)}–${fmtPrice(ex.high)} on the ${ex.time.replace('T', ' ')} bar) and ${n === 1 ? 'is' : 'are'} drawn above/below them.`);
  }
  return notes;
}

// ── Panels ──

const outNum = (v: number): number | null => (Number.isFinite(v) ? Number(v.toPrecision(10)) : null);

function seriesOf(bars: DailyBar[]): ChartSeries {
  return {
    time: bars.map((b) => b.date),
    open: bars.map((b) => b.open),
    high: bars.map((b) => b.high),
    low: bars.map((b) => b.low),
    close: bars.map((b) => b.close),
    volume: bars.map((b) => b.volume),
  };
}

const sessionOfWall = new Map<string, string>();

/** The Globex session an ET wall time belongs to (futuresSessionOf's rule: from 6 PM, the next trading day). */
function globexSession(wall: string): string {
  const ymd = wall.slice(0, 10);
  const evening = Number(wall.slice(11, 13)) >= 18;
  const key = `${ymd}|${evening}`;
  let s = sessionOfWall.get(key);
  if (s === undefined) {
    s = !evening && isTradingDay(ymd) ? ymd : nextTradingDay(ymd);
    sessionOfWall.set(key, s);
  }
  return s;
}

/** Futures VWAP anchored at each Globex session's first bar (an equity's RTH VWAP would miss the night). */
function globexVwap(bars: DailyBar[]): number[] {
  let session = '';
  let pv = 0;
  let vol = 0;
  return bars.map((b) => {
    const s = globexSession(b.date);
    if (s !== session) { session = s; pv = 0; vol = 0; }
    const tp = (b.high + b.low + b.close) / 3;
    pv += tp * b.volume;
    vol += b.volume;
    return vol > 0 ? pv / vol : tp;
  });
}

function smaStudies(closes: number[], from: number, to: number): ChartPanel['studies'] {
  const pick = (p: number) => sma(closes, p).slice(from, to + 1).map(outNum);
  return { sma20: pick(20), sma50: pick(50), sma200: pick(200) };
}

/**
 * Stop / target / avg lines: a single-leg trade drawn on its own instrument
 * only (a multi-leg stop has no one price). The stop is the planned one
 * (Phase 3: the morning's Stocks in Play stop, else the review's), the target
 * the review's, else the row's first. An option's chart is its underlying's:
 * the row's stop and target are drawn there as underlying levels, never as
 * the trade's own (C4).
 */
function tradeLines(trade: Trade, basis: 'same' | 'underlying'): ChartLine[] {
  const out: ChartLine[] = [];
  const line = (price: number | null | undefined, kind: ChartLine['kind'], label: string, underlying = false) => {
    if (price != null && Number.isFinite(price)) out.push({ price, kind, label, underlying_level: underlying });
  };
  const sip = trade.sip;
  if (basis === 'underlying') {
    if (sip) {
      line(sip.stop, 'stop', 'plan stop (underlying)', true);
      line(sip.targets[0], 'target', 'plan target (underlying)', true);
    }
    return out;
  }
  if (trade.leg_count !== 1) return out;
  // The row's target only for a trade its direction allows (a long plan's target means nothing on a short).
  const rowTarget = sip && (sip.direction == null || sip.direction === 'either' || sip.direction === trade.direction) ? sip.targets[0] : null;
  line(trade.planned_stop, 'stop', trade.stop_source === 'sip' ? 'stop (plan)' : trade.stop_source === 'observed' ? 'stop (observed)' : 'stop');
  line(trade.review?.planned_target ?? rowTarget, 'target', 'target');
  line(trade.avg_entry, 'entry', 'avg in');
  line(trade.avg_exit, 'exit', 'avg out');
  return out;
}

/** PDH / PDL / PDC (and PMH / PML on stocks) for the trade's first session. */
function levelLines(firstSession: DailyBar[], daily: DailyBar[], kind: BarKind): ChartLine[] {
  const lv = intradayLevels(firstSession, daily, { intervalMin: 1, extended: kind === 'equity', prevSession: prevTradingDay });
  if (!lv) return [];
  const out: ChartLine[] = [];
  const line = (price: number | null, k: ChartLine['kind'], label: string) => {
    if (price != null && Number.isFinite(price)) out.push({ price, kind: k, label, underlying_level: false });
  };
  line(lv.prevHigh, 'pdh', 'PDH');
  line(lv.prevLow, 'pdl', 'PDL');
  line(lv.prevClose, 'pdc', 'PDC');
  if (kind === 'equity') {
    line(lv.pmHigh, 'pmh', 'PMH');
    line(lv.pmLow, 'pml', 'PML');
  }
  return out;
}

function minuteSource(rs: MinuteResult[]): ChartPanel['source'] {
  if (!rs.length || rs.every((r) => r.source === 'missing')) return 'missing';
  if (rs.some((r) => r.source === 'live')) return 'live';
  if (rs.some((r) => r.source === 'fetched')) return 'fetched';
  return 'cache';
}

/** The index range around the placed fills: 30 bars either side. */
function fillFocus(times: string[], markers: ChartMarker[]): ChartPanel['focus'] {
  if (!markers.length || !times.length) return null;
  const idx = new Map(times.map((t, i) => [t, i]));
  const is = markers.map((m) => idx.get(m.time)).filter((i): i is number => i !== undefined);
  if (!is.length) return null;
  return { from: Math.max(0, Math.min(...is) - 30), to: Math.min(times.length - 1, Math.max(...is) + 30) };
}

/**
 * One panel. `tLines` are the trade's own lines (stop, target, avg in / out),
 * in fill prices; `levels` come from the bars. On a stock chart (`guard`) the
 * fills and trade lines go through the split guard (fillScales, with
 * `evidence`); its report becomes the payload's notes.
 */
function panel(
  id: ChartPanelId, bars: DailyBar[], studies: ChartPanel['studies'], trade: Trade, chartSymbol: string,
  tLines: ChartLine[], levels: ChartLine[], focus: 'fills' | 'all' | 'last60', source: ChartPanel['source'],
  guard: boolean, reports: GuardReport[], evidence: ScaleEvidence = {},
): ChartPanel {
  const series = seriesOf(bars);
  const scales = guard ? fillScales(id, series, trade.fills, chartSymbol, evidence) : new Map<TradeFill, number | null>();
  const scaleOf = (f: TradeFill) => (scales.has(f) ? scales.get(f)! : 1);
  const { markers, unplaced } = markersFor(id, series.time, trade.fills, chartSymbol, scaleOf);
  const scaled = new Set([...scales.values()].filter((k): k is number => k !== null && k !== 1));
  if (scaled.size || [...scales.values()].includes(null)) {
    const idx = new Map(series.time.map((t, i) => [t, i]));
    const unmatched = placeOn(id, series.time, trade.fills).placed
      .filter((p) => scales.get(p.f) === null)
      .map((p) => { const i = idx.get(p.time)!; return { f: p.f, low: series.low[i], high: series.high[i], time: p.time }; });
    reports.push({ panel: id, scaled, unmatched });
  }
  const n = series.time.length;
  return {
    id, series, studies, markers, unplaced, lines: [...scaleTradeLines(tLines, trade.fills, scales), ...levels],
    focus: focus === 'fills' ? fillFocus(series.time, markers) : focus === 'last60' && n ? { from: Math.max(0, n - 60), to: n - 1 } : null,
    source,
  };
}

/** ET wall time is in Schwab's overnight session (8 PM – 4 AM), which TradeStation's 1-minute bars don't cover. */
const overnight = (iso: string) => {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  const hm = etWallFast(ms).slice(11, 16);
  return hm >= '20:00' || hm < '04:00';
};

/**
 * The chart for one trade. `cachedOnly` makes no TradeStation request (the
 * inbox's mini charts); otherwise missing bars are fetched by date range and
 * cached once their session settles. Data gaps come back as notes.
 */
export async function buildTradeChart(trade: Trade, opts: FetchOpts = {}): Promise<TradeChartPayload> {
  const now = opts.now ?? new Date();
  const plan = chartPlan(trade, now);
  const intraday = plan.timeframe === 'intraday';
  const notes: string[] = [];
  const note = (s: string | null | undefined) => { if (s && !notes.includes(s)) notes.push(s); };
  if (trade.legs.some((l) => l.broker === 'tradestation')) note(C19_NOTE);
  if (plan.basis === 'underlying' && (trade.review?.planned_stop != null || trade.review?.planned_target != null)) note(UNDERLYING_NOTE);

  const base = {
    trade_key: trade.key,
    chart_symbol: plan.chartSymbol,
    price_basis: plan.basis,
    timeframe: plan.timeframe,
    default_panel: (intraday ? 'm5' : 'daily') as ChartPanelId,
    cached_only: !!opts.cachedOnly,
  };
  if (!plan.chartSymbol || !plan.kind) {
    note(plan.note);
    return { ...base, panels: {}, notes, complete: false, generated_at: new Date().toISOString() };
  }
  const sym = plan.chartSymbol;
  const kind = plan.kind;
  const others = [...new Set([...trade.legs].sort(byKey).filter((l) => chartSymbolFor(l.symbol, l.asset_type).symbol !== sym).map((l) => l.symbol))];
  if (others.length) note(`Fills in ${others.join(', ')} are drawn above/below the bars: they traded a different contract.`);

  const fetchOpts: FetchOpts = { ...opts, now };
  const [minutes, daily] = await Promise.all([
    Promise.all(plan.sessions.map((s) => sessionMinutes(sym, s, fetchOpts))),
    dailyRange(sym, plan.daily.from, plan.daily.to, fetchOpts),
  ]);
  for (const m of minutes) note(m.note);
  note(daily.note);

  const tLines = tradeLines(trade, plan.basis);
  const panels: Partial<Record<ChartPanelId, ChartPanel>> = {};
  const closesOf = (bars: DailyBar[]) => bars.map((b) => b.close);
  // Stock history is split-adjusted; futures are charted on their contract (or a labelled continuous series).
  const guard = kind === 'equity';
  const reports: GuardReport[] = [];

  if (intraday) {
    if (kind === 'equity') {
      const n = trade.fills.filter((f) => f.time !== null && overnight(f.time)).length;
      if (n === 1) note('1 overnight fill (8 PM – 4 AM ET) has no 1-minute bars; it is on the daily chart.');
      else if (n > 1) note(`${n} overnight fills (8 PM – 4 AM ET) have no 1-minute bars; they are on the daily chart.`);
    }
    const scale = wireScale(sym);
    const byT = new Map<number, Bar>();
    for (const m of minutes) for (const b of m.bars) byT.set(b.t, b);
    const raw = [...byT.values()].sort((a, b) => a.t - b.t);
    const m1 = toDailyBars(raw, { intraday: true, scale });
    const m5 = toDailyBars(foldBars(raw, 5), { intraday: true, scale });
    const vwap = (bars: DailyBar[]) => (kind === 'future' ? globexVwap(bars) : sessionVwap(bars)).map(outNum);
    const levels = levelLines(toDailyBars(minutes[0]?.bars ?? [], { intraday: true, scale }), daily.bars, kind);
    const src = minuteSource(minutes);
    panels.m1 = panel('m1', m1, { vwap: vwap(m1) }, trade, sym, tLines, levels, 'fills', src, guard, reports);
    panels.m5 = panel('m5', m5, { vwap: vwap(m5) }, trade, sym, tLines, levels, 'fills', src, guard, reports);

    const upTo = daily.bars.filter((b) => b.date <= plan.exitSession);
    const from = Math.max(0, upTo.length - INTRADAY_DAILY_SHOWN);
    // The daily bars stop at the exit session, so an after-hours fill has no next bar to sit on here; the
    // 1-minute bars (pre- and post-market) show whether it traded on these bars' scale.
    const evidence: ScaleEvidence = guard ? {
      around: seriesOf(upTo),
      asTraded: new Set([...fillScales('m1', panels.m1.series, trade.fills, sym)].filter(([, k]) => k === 1).map(([f]) => f)),
    } : {};
    panels.daily = panel('daily', upTo.slice(from), smaStudies(closesOf(upTo), from, upTo.length - 1), trade, sym, tLines, [], 'last60', daily.source, guard, reports, evidence);
  } else {
    const all = daily.bars;
    let entry = all.findIndex((b) => b.date >= trade.session);
    if (entry < 0) entry = all.length;
    let exit = -1;
    for (let i = all.length - 1; i >= 0; i--) if (all[i].date <= plan.exitSession) { exit = i; break; }
    const from = Math.max(0, entry - SWING_BEFORE);
    const to = Math.min(all.length - 1, Math.max(exit, entry - 1) + SWING_AFTER);
    const shown = to >= from ? all.slice(from, to + 1) : [];
    panels.daily = panel('daily', shown, shown.length ? smaStudies(closesOf(all), from, to) : {}, trade, sym, tLines, [], 'all', daily.source, guard, reports,
      guard ? { around: seriesOf(all) } : {});

    const lastShown = shown.length ? shown[shown.length - 1].date : plan.exitSession;
    const weekly = toWeeklyBars(all.filter((b) => b.date >= plan.daily.from && b.date <= lastShown));
    panels.weekly = panel('weekly', weekly, smaStudies(closesOf(weekly), 0, weekly.length - 1), trade, sym, tLines, [], 'all', daily.source, guard, reports);
  }
  for (const n of guardNotes(reports)) note(n);

  return {
    ...base,
    panels,
    notes,
    complete: Object.values(panels).every((p) => p.series.time.length > 0),
    generated_at: new Date().toISOString(),
  };
}
