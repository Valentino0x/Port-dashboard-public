/**
 * Screener rows for a symbol list: metrics over live bars, plus heat (decayed
 * recent event severity), screen and list memberships, and cross-sectional
 * RS ranks. Cached briefly — rows only change when quotes poll or the
 * pipeline runs.
 */
import { allSymbolMeta, currentScreenMemberships, eventsSince, latestBriefScores, listMemberships } from './db';
import { BenchmarkCloses, computeRow, rankRows } from './metrics';
import { etClock, quoteVersion, sessionPhase } from './quotes';
import { liveBars } from './series';
import { RS_BENCHMARK } from './universe';
import { ScreenerRow, SymbolMeta } from './types';
import { setupTagsOf } from './setups';
import { nextEarnings } from './earnings';
import { flowAggregates } from './flow';
import { DailyBar } from '../ideas/types';

/** Heat: Σ severity × HEAT_DECAY^(sessions ago) over the last HEAT_SESSIONS. */
const HEAT_SESSIONS = 15;
const HEAT_DECAY = 0.85;

let heat = new Map<string, number>();
let meta: Map<string, SymbolMeta> | null = null;
let screensBySymbol = new Map<string, string[]>();
let listsBySymbol = new Map<string, string[]>();
let aiScores = new Map<string, number>();
let dataVersion = 0;

/** Re-read everything the rows depend on besides bars/quotes (after a pipeline run). */
export function refreshRowContext(calendar: string[]): void {
  meta = allSymbolMeta();
  screensBySymbol = currentScreenMemberships();
  listsBySymbol = listMemberships();
  aiScores = latestBriefScores();
  const recent = calendar.slice(-HEAT_SESSIONS);
  const ago = new Map(recent.map((d, i) => [d, recent.length - 1 - i]));
  const next = new Map<string, number>();
  if (recent.length) {
    for (const e of eventsSince(recent[0])) {
      const k = ago.get(e.date);
      if (k === undefined) continue;
      next.set(e.symbol, (next.get(e.symbol) ?? 0) + e.severity * HEAT_DECAY ** k);
    }
  }
  heat = new Map([...next].map(([s, v]) => [s, Math.round(v * 10) / 10]));
  dataVersion++;
  rowCache.clear();
}

/** After a new AI brief: pick up its score without a full context refresh. */
export function refreshAiScores(): void {
  aiScores = latestBriefScores();
  dataVersion++;
  rowCache.clear();
}

export function symbolMeta(symbol: string): SymbolMeta | null {
  if (!meta) meta = allSymbolMeta();
  return meta.get(symbol) ?? null;
}

export function screensOf(symbol: string): string[] {
  return screensBySymbol.get(symbol) ?? [];
}

export function listsOf(symbol: string): string[] {
  return listsBySymbol.get(symbol) ?? [];
}

export function heatOf(symbol: string): number {
  return heat.get(symbol) ?? 0;
}

function sessionFraction(): number | null {
  if (sessionPhase() !== 'rth') return null;
  const { minutes } = etClock();
  return (minutes - (9 * 60 + 30)) / 390;
}

export interface BuiltRows {
  rows: ScreenerRow[];
  bars: Map<string, DailyBar[]>;
}

const rowCache = new Map<string, { at: number; version: string; built: BuiltRows }>();
const ROW_TTL_MS = 5_000;

/**
 * Rows for `symbols` with RS ranks computed across exactly this set — pass
 * the full tracked universe so a rank means "vs everything JACK watches".
 */
export function buildRows(symbols: string[]): BuiltRows {
  const key = symbols.join(',');
  const version = `${dataVersion}:${quoteVersion()}`;
  const hit = rowCache.get(key);
  if (hit && hit.version === version && Date.now() - hit.at < ROW_TTL_MS) return hit.built;

  const benchLive = liveBars(RS_BENCHMARK);
  const bench = benchLive.bars.length ? new BenchmarkCloses(benchLive.bars) : null;
  const frac = sessionFraction();
  const flows = flowAggregates();
  const today = etClock().ymd;
  const bars = new Map<string, DailyBar[]>();
  const rows = symbols.map((symbol) => {
    const lb = liveBars(symbol);
    bars.set(symbol, lb.bars);
    return computeRow({
      symbol,
      bars: lb.bars,
      live: lb.live,
      meta: symbolMeta(symbol),
      bench,
      heat: heatOf(symbol),
      ai: aiScores.get(symbol) ?? null,
      screens: screensOf(symbol),
      lists: listsOf(symbol),
      setups: setupTagsOf(symbol),
      sessionFraction: frac,
      earnings: nextEarnings(symbol, today),
      flow: flows.get(symbol) ?? null,
    });
  });
  rankRows(rows);
  const built = { rows, bars };
  rowCache.set(key, { at: Date.now(), version, built });
  if (rowCache.size > 8) rowCache.delete(rowCache.keys().next().value as string);
  return built;
}
