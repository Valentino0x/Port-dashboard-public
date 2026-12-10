/**
 * Bottom Watch (Macro tab → Crash Risk, under the index): the capitulation /
 * bottoming checklist. Detectors, statuses and records in math.ts; thresholds
 * in config/bottom-watch.json (config.ts), re-read on every snapshot.
 *
 * Bars live in stretch_bars beside the stretch strip's and the crash index's.
 * SPY, QQQ, $VIX.X and the nine sector SPDRs belong to the stretch monitor,
 * $VVIX.X and $COR1M.X to the crash-risk monitor: read here, never fetched.
 * Everything else the checklist reads (NYSE $ADV/$DECL/$UVOL/$DVOL, VIX3M,
 * COR3M, the other ETFs, AUDJPY/USDMXN/USDJPY) is downloaded whole under the
 * same rules (refreshStretchBars): when the settled session (4:30 PM ET)
 * moves on and once after each start. While any is behind or failed, those
 * alone are fetched again every RETRY_MS, every SLOW_RETRY_MS after
 * FAST_TRIES tries, until the next session. Forex daily bars end at 5 PM ET,
 * so the FX symbols settle at config.fxSettle (5:15 PM) instead.
 *
 * Other inputs: AAII weeks scraped and logged (aaii.ts), HY OAS from FRED
 * (refreshed every SIDE_REFRESH_MS), and tracked-universe breadth from
 * idea_bars (breadth.ts, rebuilt when the idea scan lands).
 *
 * From 9:30 AM until the FX settle on a trading day, rows whose inputs have a
 * quote for a session not yet settled get a provisional live status from
 * today's quotes appended as a bar (the official Close from 4:00 PM, 5 PM for
 * FX; cached QUOTE_TTL_MS). Records count settled sessions only. No alerts.
 * Context, never orders.
 */
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotesDetailed, TSQuote } from '../brokers/tradestation/quotes';
import { OWN_SYMBOLS as CRASH_SYMBOLS } from '../crash-risk/monitor';
import { getDb } from '../db/schema';
import type { DailyBar } from '../ideas/types';
import { fetchFredSeries } from '../macro/fred-client';
import { lastStretchBar, refreshStretchBars, stretchBars } from '../stretch/bars';
import { settledSession } from '../stretch/math';
import { STRETCH_SYMBOLS } from '../stretch/monitor';
import { etClock, etDateOf, etToday, isTradingDay, prevTradingDay } from '../util/market-hours';
import { fetchAndLogAaii, loggedAaii } from './aaii';
import { universeBreadth } from './breadth';
import { BottomWatchConfig, CONFIG_FILE, loadConfig, parseClock } from './config';
import {
  allSymbols, computeSignals, DatedNum, Forward, forwardOf, FX_SYMBOLS, Inputs, SignalOut, SignalRecord, signalRecord, SIGNALS, Status, statusOf, SYM,
} from './math';

const OPEN_MIN = 9 * 60 + 30;
const CLOSE_MIN = 16 * 60;
const FX_CLOSE_MIN = 17 * 60;
const POLL_MS = 5 * 60_000;
const RETRY_MS = 10 * 60_000;
const FAST_TRIES = 4;
const SLOW_RETRY_MS = 30 * 60_000;
const QUOTE_TTL_MS = 30_000;
const SIDE_REFRESH_MS = 6 * 60 * 60_000;
const AAII_STALE_DAYS = 9;
const OAS_SERIES = 'BAMLH0A0HYM2';

// ── Snapshot types ──

export interface BwRow {
  id: string;
  num: string;
  horizon: 'short' | 'long';
  signal: string;
  source: string;
  /** Settled status and its line. */
  status: Status;
  line: string;
  /** The session the line describes, when an input lags the last settled session. */
  asOf: string | null;
  /** Provisional, from today's quotes, when any of the row's inputs has one. */
  live: { status: Status; line: string } | null;
  record: SignalRecord | null;
  note: string | null;
}

export interface BottomWatchSnapshot {
  /** Last settled session (SPY). */
  asOf: string | null;
  /** Last settled FX session (5 PM ET close). */
  fxAsOf: string | null;
  live: { at: string; closed: boolean; provisional: string[]; note: string } | null;
  /** long.armed counts armed and near rows. */
  header: { short: { fired: number; near: number }; long: { fired: number; armed: number } };
  rows: BwRow[];
  sources: {
    aaii: { weeks: number; from: string | null; latest: string | null; lastFetch: string | null; error: string | null };
    oas: { from: string | null; latest: string | null; error: string | null };
    breadth: { from: string | null; latest: string | null; building: boolean };
  };
  config: { file: string; problems: string[] };
  problems: string[];
  loading: { done: number; total: number } | null;
  computedAt: string;
}

// ── Symbols ──

function ownSymbols(cfg: BottomWatchConfig): { equity: string[]; fx: string[] } {
  const others = new Set<string>([...STRETCH_SYMBOLS, ...CRASH_SYMBOLS]);
  const own = allSymbols(cfg).filter((s) => !others.has(s));
  return { equity: own.filter((s) => !FX_SYMBOLS.includes(s)), fx: own.filter((s) => FX_SYMBOLS.includes(s)) };
}

const ownerOf = (s: string) => (STRETCH_SYMBOLS.includes(s) ? 'stretch strip' : CRASH_SYMBOLS.includes(s) ? 'crash index' : null);

/** The latest FX session whose 5 PM bar is final. */
export function fxSettledSession(now: Date, settleMin: number): string {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= settleMin ? ymd : prevTradingDay(ymd);
}

// ── Bars (background) ──

interface Group {
  attemptedFor: string | null;
  lastAttempt: number;
  tries: number;
  verifiedFor: string | null;
  error: string | null;
  /** Symbols the last try failed on. */
  failed: string[];
}
const newGroup = (): Group => ({ attemptedFor: null, lastAttempt: 0, tries: 0, verifiedFor: null, error: null, failed: [] });
const groups: Record<'equity' | 'fx', Group> = { equity: newGroup(), fx: newGroup() };
let loading: { done: number; total: number } | null = null;

const behind = (symbols: string[], session: string) => symbols.filter((s) => (lastStretchBar(s) ?? '') < session);

/**
 * What a group fetches now, or null when nothing is due (verified, or waiting
 * out the retry interval). The first try of a session re-downloads every
 * symbol whole, which also heals a later split adjustment; later tries fetch
 * only the symbols still behind or that failed.
 */
function planGroup(g: Group, symbols: string[], session: string, now: number): string[] | null {
  if (!symbols.length) return null;
  if (g.verifiedFor === session && behind(symbols, session).length === 0) { g.error = null; return null; }
  if (g.attemptedFor !== session) { g.attemptedFor = session; g.tries = 0; g.lastAttempt = 0; g.failed = []; }
  if (now - g.lastAttempt < (g.tries < FAST_TRIES ? RETRY_MS : SLOW_RETRY_MS)) return null;
  if (g.tries === 0) return symbols;
  const again = new Set([...behind(symbols, session), ...g.failed]);
  const list = symbols.filter((s) => again.has(s));
  if (!list.length) { g.verifiedFor = session; g.error = null; return null; }
  return list;
}

async function refreshGroup(g: Group, all: string[], list: string[], session: string, offset: number, total: number): Promise<void> {
  g.tries++;
  g.lastAttempt = Date.now();
  try {
    const r = await refreshStretchBars(list, session, (done) => { loading = { done: offset + done, total }; });
    g.failed = r.failed.map((f) => f.symbol);
    g.error = r.failed.length ? `Bar fetch failed for ${r.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}` : null;
    if (r.failed.length === 0 && behind(all, session).length === 0) g.verifiedFor = session;
  } catch (err) {
    g.failed = list;
    g.error = `Bar fetch failed: ${String(err)}`;
  }
}

let refreshing = false;
function refreshHistory(now = new Date()): void {
  if (refreshing || !tsAuthed()) return;
  const { config } = loadConfig();
  const own = ownSymbols(config);
  const eq = settledSession(now);
  const fx = fxSettledSession(now, parseClock(config.fxSettle) ?? 17 * 60 + 15);
  // Decide first, so `loading` only ever reports a download that is actually running.
  const t = Date.now();
  const eqList = planGroup(groups.equity, own.equity, eq, t);
  const fxList = planGroup(groups.fx, own.fx, fx, t);
  if (!eqList && !fxList) return;
  refreshing = true;
  const total = (eqList?.length ?? 0) + (fxList?.length ?? 0);
  loading = { done: 0, total };
  (async () => {
    if (eqList) await refreshGroup(groups.equity, own.equity, eqList, eq, 0, total);
    if (fxList) await refreshGroup(groups.fx, own.fx, fxList, fx, eqList?.length ?? 0, total);
  })()
    .catch((err) => { groups.equity.error = `Bar refresh failed: ${String(err)}`; })
    .finally(() => { refreshing = false; loading = null; });
}

// ── Side inputs: AAII, FRED ──

const aaiiState: { lastFetch: string | null; lastTry: number; error: string | null } = { lastFetch: null, lastTry: 0, error: null };
const oasState: { data: DatedNum[]; lastTry: number; error: string | null } = { data: [], lastTry: 0, error: null };

/** After a failed or empty fetch, try again in RETRY_MS rather than SIDE_REFRESH_MS. */
const retrySoon = () => Date.now() - SIDE_REFRESH_MS + RETRY_MS;

function refreshSide(now = new Date()): void {
  if (Date.now() - aaiiState.lastTry >= SIDE_REFRESH_MS) {
    aaiiState.lastTry = Date.now();
    fetchAndLogAaii(etToday(now))
      .then((r) => {
        aaiiState.lastFetch = new Date().toISOString();
        aaiiState.error = null;
        if (r.added || r.changed) console.log(`[bottom-watch] AAII: ${r.weeks} weeks on the page, ${r.added} new, ${r.changed} revised (latest ${r.latest})`);
      })
      .catch((err) => { aaiiState.error = String((err as Error).message ?? err); aaiiState.lastTry = retrySoon(); });
  }
  if (Date.now() - oasState.lastTry >= SIDE_REFRESH_MS) {
    oasState.lastTry = Date.now();
    fetchFredSeries(OAS_SERIES, 2000, 'asc')
      .then((obs) => {
        if (obs.length) { oasState.data = obs.map((o) => ({ date: o.date, value: o.value })); oasState.error = null; }
        else { oasState.error = 'FRED returned no HY OAS (FRED_API_KEY set?)'; oasState.lastTry = retrySoon(); }
      })
      .catch((err) => { oasState.error = `FRED HY OAS failed: ${String(err)}`; oasState.lastTry = retrySoon(); });
  }
}

// ── Settled computation (recomputed when any input changes) ──

interface Computed {
  key: string;
  inputs: Inputs;
  dates: string[];
  out: Record<string, SignalOut>;
  fwd: Forward[];
  records: Record<string, SignalRecord | null>;
}
let computed: Computed | null = null;

/** A fingerprint of every input (aggregates only, no bar reads), so a snapshot with nothing new reuses the last computation. */
function inputsKey(cfg: BottomWatchConfig, breadth: Inputs['breadth'], aaii: Inputs['aaii'], oas: Inputs['oas']): string {
  const symbols = allSymbols(cfg).filter((s) => s !== SYM.SPY);
  const q = getDb().prepare('SELECT COUNT(*) AS n, MAX(date) AS d, TOTAL(close) AS s FROM stretch_bars WHERE symbol = ?');
  const sig = [SYM.SPY, ...symbols].map((s) => { const r = q.get(s) as { n: number; d: string | null; s: number }; return `${r.n}:${r.d ?? '-'}:${r.s}`; });
  return [
    sig.join('|'),
    `aaii:${aaii.length}:${aaii.at(-1)?.date ?? '-'}:${aaii.reduce((t, w) => t + w.bearish, 0)}`,
    `oas:${oas.length}:${oas.at(-1)?.date ?? '-'}`,
    `breadth:${breadth.length}:${breadth.at(-1)?.date ?? '-'}`,
    JSON.stringify(cfg),
  ].join('#');
}

function compute(cfg: BottomWatchConfig, breadth: Inputs['breadth']): Computed {
  const aaii = loggedAaii();
  const oas = oasState.data;
  const key = inputsKey(cfg, breadth, aaii, oas);
  if (computed && computed.key === key) return computed;
  const bars: Record<string, DailyBar[]> = {};
  for (const s of allSymbols(cfg)) if (s !== SYM.SPY) bars[s] = stretchBars(s);
  const inputs: Inputs = { spy: stretchBars(SYM.SPY), bars, aaii, oas, breadth };
  const { dates, out } = computeSignals(inputs, cfg);
  const fwd = cfg.horizons.map((h) => forwardOf(inputs.spy, h));
  const records: Record<string, SignalRecord | null> = {};
  for (const m of SIGNALS) records[m.id] = signalRecord(out[m.id], dates, fwd, cfg);
  computed = { key, inputs, dates, out, fwd, records };
  return computed;
}

// ── Live (provisional) ──

interface LiveCalc {
  at: string;
  closed: boolean;
  provisional: string[];
  /** How the provisional prices stand and when they settle, per set (equity, FX). */
  note: string;
  /** Series with a quote but bars that stop before the session before today: a live bar would skip a session. */
  skipped: { symbol: string; last: string | null }[];
  rows: Record<string, { status: Status; line: string }>;
}
let liveCache: { at: number; key: string; value: LiveCalc | null } | null = null;

function liveWindow(now: Date, fxSettleMin: number): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= OPEN_MIN && minutes < fxSettleMin;
}

/** Today's quote as a provisional daily bar; null when the quote isn't from today. */
export function quoteBar(q: TSQuote, today: string, closed: boolean): DailyBar | null {
  if (!q.TradeTime || etDateOf(q.TradeTime) !== today) return null;
  const px = closed && Number(q.Close) > 0 ? Number(q.Close) : Number(q.Last);
  if (!(px > 0)) return null;
  const o = Number(q.Open) > 0 ? Number(q.Open) : px;
  const h = Number(q.High) > 0 ? Math.max(Number(q.High), px) : px;
  const l = Number(q.Low) > 0 ? Math.min(Number(q.Low), px) : px;
  return { date: today, open: o, high: h, low: l, close: px, volume: Number(q.Volume) || 0 };
}

/** "17:15" → "5:15" (ET, afternoon). */
const clockText = (min: number) => `${Math.floor(min / 60) % 12 || 12}:${String(min % 60).padStart(2, '0')}`;

/** The header's wording for the provisional prices: official close or not yet, and when each set settles. */
export function liveNote(provisional: string[], minutes: number, fxSettleMin: number): string {
  const parts: string[] = [];
  if (provisional.some((s) => !FX_SYMBOLS.includes(s))) parts.push(`${minutes >= CLOSE_MIN ? 'official close, ' : ''}settles ${clockText(16 * 60 + 30)}`);
  if (provisional.some((s) => FX_SYMBOLS.includes(s))) parts.push(`FX ${minutes >= FX_CLOSE_MIN ? 'official close, ' : ''}settles ${clockText(fxSettleMin)}`);
  return parts.join('; ');
}

async function liveCalc(c: Computed, cfg: BottomWatchConfig, now: Date): Promise<LiveCalc | null> {
  const fxSettleMin = parseClock(cfg.fxSettle) ?? 17 * 60 + 15;
  if (!liveWindow(now, fxSettleMin) || !tsAuthed()) return null;
  const today = etToday(now);
  const prev = prevTradingDay(today);
  const lastOf = (s: string) => (s === SYM.SPY ? c.inputs.spy : c.inputs.bars[s] ?? []).at(-1)?.date ?? null;
  const symbols = [SYM.SPY, ...allSymbols(cfg).filter((s) => s !== SYM.SPY)];
  const stale = symbols.filter((s) => (lastOf(s) ?? '') < today);
  if (!stale.length) return null;
  // Today's quote follows the stored bars only when they reach the session before; a series further behind would
  // lose a session from its calendar (the crash index's lateSeries rule), so it gets no live bar.
  const skipped = stale.filter((s) => (lastOf(s) ?? '') < prev).map((s) => ({ symbol: s, last: lastOf(s) }));
  const fetchable = skipped.some((x) => x.symbol === SYM.SPY) ? [] : stale.filter((s) => !skipped.some((x) => x.symbol === s));
  const key = `${c.key}|${today}`;
  if (liveCache && liveCache.key === key && Date.now() - liveCache.at < QUOTE_TTL_MS) return liveCache.value;

  const quotes: TSQuote[] = [];
  for (let i = 0; i < fetchable.length; i += 50) quotes.push(...(await fetchQuotesDetailed(fetchable.slice(i, i + 50))).quotes);
  const { minutes } = etClock(now);
  const provisional: string[] = [];
  const bars: Record<string, DailyBar[]> = { ...c.inputs.bars };
  let spy = c.inputs.spy;
  for (const q of quotes) {
    const fx = FX_SYMBOLS.includes(q.Symbol);
    const b = quoteBar(q, today, minutes >= (fx ? FX_CLOSE_MIN : CLOSE_MIN));
    if (!b) continue;
    provisional.push(q.Symbol);
    if (q.Symbol === SYM.SPY) spy = [...spy, b];
    else bars[q.Symbol] = [...(bars[q.Symbol] ?? []), b];
  }
  const rows: LiveCalc['rows'] = {};
  if (provisional.length) {
    const ext = computeSignals({ ...c.inputs, spy, bars }, cfg);
    for (const m of SIGNALS) {
      if (!m.inputs(cfg).some((s) => provisional.includes(s))) continue;
      const o = ext.out[m.id];
      const { status, index } = statusOf(o.states, ext.dates, cfg.firedWindow);
      if (index < 0 || ext.dates[index] !== today) continue;
      rows[m.id] = { status, line: o.describe(index) };
    }
  }
  const value: LiveCalc | null = provisional.length || skipped.length
    ? {
      at: quotes.find((q) => q.Symbol === SYM.SPY)?.TradeTime ?? now.toISOString(),
      closed: minutes >= CLOSE_MIN,
      provisional,
      note: liveNote(provisional.filter((s) => SIGNALS.some((m) => rows[m.id] && m.inputs(cfg).includes(s))), minutes, fxSettleMin),
      skipped,
      rows,
    }
    : null;
  liveCache = { at: Date.now(), key, value };
  return value;
}

// ── Snapshot ──

export async function getBottomWatchSnapshot(now = new Date()): Promise<BottomWatchSnapshot> {
  refreshHistory(now);
  refreshSide(now);
  const { config, problems: configProblems } = loadConfig();
  const fxSettleMin = parseClock(config.fxSettle) ?? 17 * 60 + 15;
  const breadth = universeBreadth();
  const c = compute(config, breadth.points);
  const dates = c.dates;
  const n = dates.length - 1;
  const problems: string[] = [];

  if (!tsAuthed()) problems.push('TradeStation not signed in: no new bars or live quotes');
  for (const g of [groups.equity, groups.fx]) if (g.error) problems.push(g.error);
  const own = ownSymbols(config);
  const eqSession = settledSession(now);
  const fxSession = fxSettledSession(now, fxSettleMin);
  const late = (syms: string[], session: string) => syms
    .map((s) => ({ s, d: lastStretchBar(s) }))
    .filter((x) => x.d === null || x.d < session);
  const lateEq = late([SYM.SPY, ...allSymbols(config).filter((s) => s !== SYM.SPY && !FX_SYMBOLS.includes(s))], eqSession);
  const lateFx = late(own.fx, fxSession);
  if ((lateEq.length || lateFx.length) && !loading) {
    problems.push(`Behind the settled close: ${[...lateEq, ...lateFx].map((x) => `${x.s}${ownerOf(x.s) ? ` (${ownerOf(x.s)})` : ''} ${x.d ?? 'no history yet'}`).join(', ')}`);
  }
  if (aaiiState.error) problems.push(aaiiState.error);
  const aaii = c.inputs.aaii;
  const latestAaii = aaii.at(-1)?.date ?? null;
  if (latestAaii && (Date.parse(`${etToday(now)}T12:00:00Z`) - Date.parse(`${latestAaii}T12:00:00Z`)) / 86_400_000 > AAII_STALE_DAYS) {
    problems.push(`AAII's latest logged week is ${latestAaii}`);
  }
  if (oasState.error) problems.push(oasState.error);
  for (const p of configProblems) problems.push(`config: ${p}`);

  let live: LiveCalc | null = null;
  try {
    live = await liveCalc(c, config, now);
  } catch (err) {
    problems.push(`Live quotes failed: ${String((err as Error).message ?? err)}`);
  }
  if (live?.skipped.length) {
    problems.push(`No provisional reading from ${live.skipped.map((x) => `${x.symbol} (bars end ${x.last ?? 'nowhere yet'})`).join(', ')}: a live bar would skip a session`);
  }

  const rows: BwRow[] = SIGNALS.map((m) => {
    const o = c.out[m.id];
    const { status, index } = statusOf(o.states, dates, config.firedWindow);
    return {
      id: m.id, num: m.num, horizon: m.horizon, signal: m.label, source: m.source,
      status,
      line: index >= 0 ? o.describe(index) : 'no data yet',
      asOf: index >= 0 && index < n ? dates[index] : null,
      live: live?.rows[m.id] ?? null,
      record: c.records[m.id],
      note: o.note ?? null,
    };
  });
  const shown = (r: BwRow) => (r.live ?? r).status.kind;
  const count = (h: 'short' | 'long', ...k: string[]) => rows.filter((r) => r.horizon === h && k.includes(shown(r))).length;
  const oas = c.inputs.oas;
  const bp = breadth.points.filter((p) => p.above20 !== null);

  return {
    asOf: n >= 0 ? dates[n] : null,
    fxAsOf: lastStretchBar(SYM.USDJPY),
    live: live && live.provisional.length ? { at: live.at, closed: live.closed, provisional: live.provisional, note: live.note } : null,
    // Long rows' near is a stronger armed (most of them define it that way), so the long tally counts both.
    header: { short: { fired: count('short', 'fired'), near: count('short', 'near') }, long: { fired: count('long', 'fired'), armed: count('long', 'armed', 'near') } },
    rows,
    sources: {
      aaii: { weeks: aaii.length, from: aaii[0]?.date ?? null, latest: latestAaii, lastFetch: aaiiState.lastFetch, error: aaiiState.error },
      oas: { from: oas[0]?.date ?? null, latest: oas.at(-1)?.date ?? null, error: oasState.error },
      breadth: { from: bp[0]?.date ?? null, latest: bp.at(-1)?.date ?? null, building: breadth.building },
    },
    config: { file: 'config/bottom-watch.json', problems: configProblems },
    problems,
    loading,
    computedAt: now.toISOString(),
  };
}

// ── Poller ──

let timer: NodeJS.Timeout | null = null;
let firstTick: NodeJS.Timeout | null = null;

export function startBottomWatch(): void {
  const tick = () => {
    try { refreshHistory(); refreshSide(); universeBreadth(); } catch (err) { console.warn('[bottom-watch] poll failed:', String(err)); }
  };
  timer = setInterval(tick, POLL_MS);
  // After the stretch strip (45 s) and the crash index (60 s), so the downloads don't start together.
  firstTick = setTimeout(tick, 75_000);
  console.log(`[bottom-watch] bottom watch started (bars after each settled close; thresholds in ${CONFIG_FILE})`);
}

export function stopBottomWatch(): void {
  if (timer) clearInterval(timer);
  if (firstTick) clearTimeout(firstTick);
  timer = null;
  firstTick = null;
}
