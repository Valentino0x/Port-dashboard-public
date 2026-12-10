/**
 * The JACK pipeline: metadata → bars → screen membership → events → heat.
 * Runs after every Idea Engine scan (which has just refreshed the shared bar
 * cache), on demand from the dashboard / console, and as a startup catch-up.
 *
 * First run backfills: screen membership for the last 20 sessions (so
 * screen_enter events exist from day one) and bar events for the last 60.
 */
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { latestBarDate } from '../db/ideas';
import { refreshBars } from '../ideas/bars';
import { DailyBar } from '../ideas/types';
import { isTradingDay, prevTradingDay } from '../util/market-hours';
import { broadcastMessage } from '../server/ws';
import {
  allSymbolMeta, finishRun, insertEvents, lastRun, listMemberships, listScreens, memberDates, membersOn,
  recordMembers, seedScreens, startRun,
} from './db';
import { detectBarEvents, SCREEN_EXIT_MIN_TENURE, SCREEN_REENTRY_QUIET, screenTransitionEvents } from './events';
import { applyBarHealsToJack } from './heal';
import { refreshSymbolMeta } from './meta';
import { BenchmarkCloses, computeRow, rankRows } from './metrics';
import { etClock } from './quotes';
import { refreshRowContext } from './rows';
import { BUILTIN_SCREENS, compileScreen, CompiledScreen, evaluateScreen, ScreenInput } from './screens';
import { completedBars, loadSeries } from './series';
import { PipelineProgress } from './types';
import { RS_BENCHMARK, trackedSymbols } from './universe';

const SCREEN_BACKFILL_SESSIONS = 20;
const EVENT_BACKFILL_SESSIONS = 60;
/** Always re-detect this many recent sessions — duplicates are ignored, late bars get caught. */
const EVENT_REDETECT_SESSIONS = 5;

let progress: PipelineProgress = { running: false, phase: 'idle', done: 0, total: 0, detail: '', startedAt: null };

export function getPipelineProgress(): PipelineProgress {
  return { ...progress };
}

function phase(name: string, detail = '', total = 0): void {
  progress = { ...progress, phase: name, detail, done: 0, total };
}

/** The newest session whose daily bar should already exist. */
export function completedSessionTarget(now = new Date()): string {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= 16 * 60 + 10 ? ymd : prevTradingDay(ymd);
}

export interface PipelineSummary {
  barDate: string | null;
  barsUpdated: number;
  eventsAdded: number;
  notes: string[];
}

type PipelineHook = (summary: PipelineSummary) => void;
const completeHooks: PipelineHook[] = [];

/** Called after every successful run (the Daily Five builds its draft here). Hook errors are logged, never thrown. */
export function onPipelineComplete(hook: PipelineHook): void {
  completeHooks.push(hook);
}

export async function runJackPipeline(trigger: string): Promise<PipelineSummary> {
  if (progress.running) throw new Error('JACK pipeline is already running');
  progress = { running: true, phase: 'start', done: 0, total: 0, detail: '', startedAt: new Date().toISOString() };
  const runId = startRun(trigger);
  const notes: string[] = [];
  let barsUpdated = 0;
  let eventsAdded = 0;
  let barDate: string | null = null;
  try {
    phase('meta', 'names, sectors, market caps');
    try {
      const m = await refreshSymbolMeta();
      if (m) notes.push(`meta: ${m.stocks} stocks, ${m.etfs} ETFs, ndx ${m.ndx}`);
    } catch (err) {
      notes.push(`meta refresh failed (${String(err)})`);
    }
    seedScreens(BUILTIN_SCREENS);

    const symbols = trackedSymbols();
    if (tsAuthed()) {
      const target = completedSessionTarget();
      const stale = symbols.filter((s) => {
        const d = latestBarDate(s);
        return !d || d < target;
      });
      if (stale.length) {
        phase('bars', `${stale.length} symbols behind ${target}`, stale.length);
        const r = await refreshBars(stale, (done, total, sym) => {
          progress = { ...progress, done, total, detail: sym };
        });
        barsUpdated = r.fetched;
        if (r.failed.length) notes.push(`${r.failed.length} bar fetches failed (${r.failed.slice(0, 5).map((f) => f.symbol).join(', ')})`);
      }
    } else {
      notes.push('TradeStation not authenticated — bars not refreshed');
    }

    // Split heals since the last run (this process's are applied as they happen; a CLI scan's land here).
    const healed = applyBarHealsToJack();
    if (healed.heals) notes.push(`${healed.heals} bar heal(s) applied: ${healed.eventsDeleted} bar events redone, ${healed.membersDeleted} screen rows dropped`);

    phase('load', 'loading bars');
    loadSeries(symbols);
    const spy = completedBars(RS_BENCHMARK);
    if (spy.length === 0) throw new Error(`no ${RS_BENCHMARK} bars — authorize TradeStation so they can be fetched`);
    const calendar = spy.map((b) => b.date);
    barDate = calendar[calendar.length - 1];

    phase('screens', 'recording screen membership');
    eventsAdded += recordScreens(symbols, calendar, spy);

    phase('events', 'detecting events', symbols.length);
    eventsAdded += detectEvents(symbols, calendar);

    refreshRowContext(calendar);
    finishRun(runId, { status: 'done', barDate, barsUpdated, eventsAdded, detail: notes.join('; ') });
    broadcastMessage({ type: 'jack', kind: 'pipeline', barDate, eventsAdded });
    console.log(`[jack] ${trigger} run: bars ${barDate}, ${barsUpdated} symbols refreshed, ${eventsAdded} new events${notes.length ? ` — ${notes.join('; ')}` : ''}`);
    const summary = { barDate, barsUpdated, eventsAdded, notes };
    // After `finally` clears progress, so a hook sees the pipeline idle.
    setImmediate(() => {
      for (const hook of completeHooks) {
        try { hook(summary); } catch (err) { console.warn('[jack] pipeline-complete hook failed:', String(err)); }
      }
    });
    return summary;
  } catch (err) {
    finishRun(runId, { status: 'error', barDate, barsUpdated, eventsAdded, detail: String(err) });
    throw err;
  } finally {
    progress = { running: false, phase: 'idle', done: 0, total: 0, detail: '', startedAt: null };
  }
}

/** Index of the last bar dated ≤ `date` (binary search), or −1. */
function indexAtOrBefore(bars: DailyBar[], date: string): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].date <= date) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** Cross-section as of a past session: only symbols that printed a bar that day. */
function inputsAsOf(date: string, symbols: string[], bench: BenchmarkCloses): ScreenInput[] {
  const meta = allSymbolMeta();
  const inputs: ScreenInput[] = [];
  for (const s of symbols) {
    const all = completedBars(s);
    const i = indexAtOrBefore(all, date);
    if (i < 0 || all[i].date !== date) continue;
    const bars = all.slice(0, i + 1);
    inputs.push({ bars, row: computeRow({ symbol: s, bars, live: false, meta: meta.get(s) ?? null, bench }) });
  }
  rankRows(inputs.map((x) => x.row));
  return inputs;
}

function recordScreens(symbols: string[], calendar: string[], spy: DailyBar[]): number {
  const compiled: CompiledScreen[] = [];
  for (const def of listScreens().filter((s) => s.enabled)) {
    const c = compileScreen(def);
    if ('error' in c) console.warn(`[jack] screen ${def.name} skipped: ${c.error}`);
    else compiled.push(c);
  }
  if (compiled.length === 0) return 0;

  const lastRecorded = new Map<string, string | null>();
  // Recent membership per screen, newest first — the hysteresis window for
  // screen_enter / screen_exit (see screenTransitionEvents).
  const history = new Map<string, Set<string>[]>();
  const keep = Math.max(SCREEN_REENTRY_QUIET, SCREEN_EXIT_MIN_TENURE);
  for (const c of compiled) {
    const dates = memberDates(c.def.name);
    lastRecorded.set(c.def.name, dates.length ? dates[dates.length - 1] : null);
    history.set(c.def.name, dates.slice(-keep).reverse().map((d) => membersOn(c.def.name, d)));
  }
  const bench = new BenchmarkCloses(spy);
  const lists = listMemberships();
  const recent = calendar.slice(-SCREEN_BACKFILL_SESSIONS);
  let added = 0;
  for (const date of recent) {
    const due = compiled.filter((c) => {
      const last = lastRecorded.get(c.def.name);
      return !last || date > last;
    });
    if (due.length === 0) continue;
    const inputs = inputsAsOf(date, symbols, bench);
    const prevSession = calendar[calendar.indexOf(date) - 1] ?? null;
    for (const c of due) {
      const members = evaluateScreen(c, inputs, lists);
      const last = lastRecorded.get(c.def.name);
      const hist = history.get(c.def.name) ?? [];
      // Transitions only against the immediately preceding session; after a
      // gap (machine off for weeks) the first catch-up day just re-baselines.
      if (last && last === prevSession) {
        added += insertEvents(screenTransitionEvents(c.def, date, hist, members));
      }
      recordMembers(c.def.name, date, members);
      lastRecorded.set(c.def.name, date);
      history.set(c.def.name, [new Set(members.map((m) => m.symbol)), ...hist].slice(0, keep));
    }
  }
  return added;
}

function detectEvents(symbols: string[], calendar: string[]): number {
  const lastDetect = lastRun('done')?.barDate ?? null;
  const redetectFrom = calendar[Math.max(0, calendar.length - EVENT_REDETECT_SESSIONS)];
  const backfillFrom = calendar[Math.max(0, calendar.length - EVENT_BACKFILL_SESSIONS)];
  const from = lastDetect && lastDetect >= backfillFrom ? (lastDetect < redetectFrom ? lastDetect : redetectFrom) : backfillFrom;
  const wanted = new Set(calendar.filter((d) => d >= from));
  return detectFor(symbols, wanted);
}

/** Run bar detectors for `symbols` on sessions in `dates`; returns inserted count. */
export function detectFor(symbols: string[], dates: Set<string>): number {
  let added = 0;
  symbols.forEach((s, k) => {
    const bars = completedBars(s);
    const idx: number[] = [];
    for (let i = Math.max(1, bars.length - EVENT_BACKFILL_SESSIONS - 5); i < bars.length; i++) {
      if (dates.has(bars[i].date)) idx.push(i);
    }
    if (idx.length) added += insertEvents(detectBarEvents(s, bars, idx));
    progress = { ...progress, done: k + 1 };
  });
  return added;
}

/** Calendar for callers outside a run (row context refresh after adding tickers). */
export function benchmarkCalendar(): string[] {
  return completedBars(RS_BENCHMARK).map((b) => b.date);
}

/** Every session in the newest EVENT_BACKFILL_SESSIONS of the benchmark calendar. */
export function backfillDates(): Set<string> {
  return new Set(benchmarkCalendar().slice(-EVENT_BACKFILL_SESSIONS));
}
