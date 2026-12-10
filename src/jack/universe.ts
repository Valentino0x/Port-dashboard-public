/**
 * Which symbols JACK tracks. The "Tracked" universe IS the Idea Engine
 * universe (idea_universe) — one list, managed from either tab — plus the
 * benchmarks relative strength is measured against. "Positions" is whatever
 * the brokers report as held right now (equities + option underlyings).
 */
import type { DashboardSnapshot } from '../brokers/types';
import { activeUniverseTickers } from '../db/ideas';
import { getDashboardSnapshot } from '../engine/portfolio';

/** Always tracked: RS is measured vs SPY; QQQ/IWM give the tape context. */
export const BENCHMARKS = ['SPY', 'QQQ', 'IWM'];
export const RS_BENCHMARK = 'SPY';

export function trackedSymbols(): string[] {
  return [...new Set([...activeUniverseTickers(), ...BENCHMARKS])].sort();
}

/**
 * Option roots on cash indexes — not stocks, no daily bars, no SEC filer.
 * Listed explicitly because a TradeStation index-option position can report
 * its underlying as the bare root ("SPXW") rather than "$SPXW.X".
 */
const INDEX_ROOTS = new Set(['SPX', 'SPXW', 'SPXPM', 'XSP', 'NDX', 'NDXP', 'XND', 'RUT', 'RUTW', 'MRUT', 'VIX', 'VIXW', 'DJX', 'OEX', 'XEO']);

/** A cash index or index-option root ($SPX, $SPX.X, ^VIX, SPXW, …). */
export function isIndexSymbol(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  return /^[$^]/.test(s) || s.endsWith('.X') || INDEX_ROOTS.has(s);
}

let positionsCache: { at: number; symbols: string[] } | null = null;
const POSITIONS_TTL_MS = 60_000;

/**
 * A snapshot's held equity symbols and equity-option underlyings, sorted
 * (pure). Futures, crypto and index options are excluded — JACK's detectors,
 * news and filings are about single names. The checklist reads it off the
 * snapshot it already holds, so one read builds one snapshot.
 */
export function heldSymbolsOf(snap: Pick<DashboardSnapshot, 'positions'>): string[] {
  const out = new Set<string>();
  for (const p of snap.positions) {
    const s = p.assetType === 'equity' ? p.symbol : p.assetType === 'option' ? p.underlyingSymbol : null;
    if (s && !isIndexSymbol(s)) out.add(s.toUpperCase());
  }
  return [...out].sort();
}

/** heldSymbolsOf the dashboard snapshot, cached a minute. */
export async function positionSymbols(): Promise<string[]> {
  if (positionsCache && Date.now() - positionsCache.at < POSITIONS_TTL_MS) return positionsCache.symbols;
  try {
    positionsCache = { at: Date.now(), symbols: heldSymbolsOf(await getDashboardSnapshot()) };
  } catch (err) {
    console.warn('[jack] positions lookup failed:', String(err));
    if (!positionsCache) positionsCache = { at: Date.now(), symbols: [] };
  }
  return positionsCache.symbols;
}
