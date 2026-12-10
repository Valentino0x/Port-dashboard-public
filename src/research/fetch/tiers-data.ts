/**
 * The tier planner's inputs, read from the MAIN database (read-only queries
 * only: this module never writes there) and config/factors.json. Pass a
 * handle (`db`) to size the tiers from another copy of the database, e.g. one
 * opened read-only.
 */
import fs from 'fs';
import type Database from 'better-sqlite3';
import { getDb } from '../../db/schema';
import { underlyingOf } from '../../discipline/rules';
import { FACTORS_JSON, parseFactors } from '../../factors/config';
import { FUTURES, futuresWireSymbol } from '../../jack/futures';
import {
  BENCHMARKS, FuturesRoot, INDEXES, SECTOR_ETFS, SymbolInfo, T2_MIN_DOLLAR_VOLUME, TierConfig, TierInputs, TierPlan, planTiers,
} from './tiers';

/** Names traded from this date count for T1 (the fills store begins 2026-01-01, so earlier years come only from older tables). */
export const TRADED_FROM = '2025-01-01';
/** Micro contracts and /SIL read their full-size sibling's prices: the research store keeps only the full-size root. */
export const MICRO_ROOTS = new Set(['/MES', '/MNQ', '/MGC', '/SIL']);
/** Sessions in the dollar-volume mean. */
export const DOLLAR_VOLUME_SESSIONS = 20;

/** The 13 full-size futures roots of src/jack/futures.ts with their TradeStation continuous series (/ZW -> @W, /6J -> @JY). */
export function futuresRoots(): FuturesRoot[] {
  return FUTURES.filter((f) => !f.series && !MICRO_ROOTS.has(f.symbol)).map((f) => ({ symbol: f.symbol, wire: futuresWireSymbol(f.symbol) }));
}

export function defaultTierConfig(over: Partial<TierConfig> = {}): TierConfig {
  return {
    benchmarks: BENCHMARKS,
    sectorEtfs: SECTOR_ETFS,
    futures: futuresRoots(),
    indexes: INDEXES,
    t2MinDollarVolume: T2_MIN_DOLLAR_VOLUME,
    ...over,
  };
}

const tableExists = (db: Database.Database, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

export interface TierDataOptions {
  db?: Database.Database;
  factorsPath?: string;
  tradedFrom?: string;
}

export function loadTierInputs(opts: TierDataOptions = {}): TierInputs {
  const db = opts.db ?? getDb();
  const from = opts.tradedFrom ?? TRADED_FROM;
  const universe = (db.prepare('SELECT ticker FROM idea_universe WHERE active = 1 ORDER BY ticker').all() as { ticker: string }[]).map((r) => r.ticker);
  const info = new Map<string, SymbolInfo>();
  for (const r of db.prepare('SELECT symbol, kind, name FROM jack_symbols').all() as { symbol: string; kind: string; name: string | null }[]) {
    info.set(r.symbol, { kind: r.kind === 'etf' ? 'etf' : 'stock', name: r.name });
  }
  const themeMembers = (db.prepare('SELECT symbols FROM jack_themes').all() as { symbols: string }[])
    .flatMap((r) => r.symbols.split(/[\s,]+/).filter(Boolean));
  let factorMembers: string[] = [];
  const factorsPath = opts.factorsPath ?? FACTORS_JSON;
  if (fs.existsSync(factorsPath)) {
    factorMembers = parseFactors(JSON.parse(fs.readFileSync(factorsPath, 'utf8')) as unknown[]).flatMap((f) => f.tickers);
  }
  const traded = new Set<string>();
  const addRows = (rows: { symbol: string; asset_type: string }[]) => {
    for (const r of rows) if (r.asset_type !== 'future') traded.add(underlyingOf(r.symbol, r.asset_type));
  };
  addRows(db.prepare('SELECT DISTINCT symbol, asset_type FROM fills WHERE et_date >= ?').all(from) as { symbol: string; asset_type: string }[]);
  addRows(db.prepare('SELECT DISTINCT symbol, asset_type FROM closed_trades WHERE close_date >= ?').all(from) as { symbol: string; asset_type: string }[]);
  if (tableExists(db, 'closed_account_trades')) {
    addRows(db.prepare('SELECT DISTINCT symbol, asset_type FROM closed_account_trades WHERE close_date >= ?').all(from) as { symbol: string; asset_type: string }[]);
  }
  // The last DOLLAR_VOLUME_SESSIONS of SPY's sessions (the idea_bars calendar), else the last 30 days.
  const spy = db.prepare('SELECT date FROM idea_bars WHERE symbol = ? ORDER BY date DESC LIMIT ?').all('SPY', DOLLAR_VOLUME_SESSIONS) as { date: string }[];
  let cutoff = spy.length === DOLLAR_VOLUME_SESSIONS ? spy[spy.length - 1].date : null;
  if (!cutoff) {
    const max = (db.prepare('SELECT MAX(date) AS d FROM idea_bars').get() as { d: string | null }).d;
    cutoff = max ? new Date(Date.parse(`${max}T12:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10) : '9999-12-31';
  }
  const dollarVolume = new Map<string, number>();
  for (const r of db.prepare('SELECT symbol, AVG(close * volume) AS dv, COUNT(*) AS n FROM idea_bars WHERE date >= ? GROUP BY symbol').all(cutoff) as { symbol: string; dv: number; n: number }[]) {
    if (r.n >= Math.ceil(DOLLAR_VOLUME_SESSIONS / 2)) dollarVolume.set(r.symbol, r.dv);
  }
  return { universe, info, factorMembers, themeMembers, traded: [...traded], dollarVolume };
}

/** The plan from the main database and the default config. */
export function currentTierPlan(opts: TierDataOptions & { config?: Partial<TierConfig> } = {}): TierPlan {
  return planTiers(loadTierInputs(opts), defaultTierConfig(opts.config));
}
