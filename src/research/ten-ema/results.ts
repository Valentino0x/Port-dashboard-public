/**
 * Everything the report prints, from study.db (and, for the owner's trades,
 * the read-only sources): the run's record, every cell's statistics with the
 * verdicts (stats.ts), the walk-forward (walkforward.ts), coverage and the
 * owner's trades through the rules (owner-trades.ts). Groups are loaded one at
 * a time and dropped after their numbers are taken, so a full run's millions
 * of trades never sit in memory together.
 */
import type Database from 'better-sqlite3';
import { codeHash, SPEC, specHash, SPEC_VERSION, TIMEFRAMES } from '../../strategies/ten-ema';
import type { BadBarSummary } from './bad-bars';
import type { VerdictsRecord } from './prereg';
import type { CalibrationSource } from './calibrate';
import { throughRules, type LoadedOwnerTrades, type OwnerTradeResult } from './owner-trades';
import { getRun, type RunRow } from './results-db';
import { gitCommit, harnessHash } from './run';
import { applyRecorded, explainCell, finalizeStats, groupKeys, groupResult, loadGroup, pooledRows, SET_FILTERS, type RunStats } from './stats';
import { thin } from './report/charts';
import { walkForward, type WalkForward } from './walkforward';

export interface StudyResults {
  title: string;
  generatedAt: string;
  /** False for dev and synthetic runs: never evidence. */
  evidence: boolean;
  run: {
    id: number; mode: string; status: string; pass: string; startedAt: string; finishedAt: string | null; gitCommit: string | null;
    specVersion: number; specHash: string; codeHash: string; harnessHash: string | null;
    params: Record<string, unknown>; store: Record<string, unknown> | null; counts: Record<string, unknown> | null;
    /** No bar after this session was read (the run's pinned as-of date). */
    asOf: string | null;
  };
  /** The code as the report is rendered (a mismatch with the run's is printed). */
  now: { specVersion: number; specHash: string; codeHash: string; harnessHash: string; gitCommit: string | null };
  samples: typeof SPEC.study.samples;
  stats: RunStats;
  walkforward: WalkForward[];
  /** Cumulative R of each group's primary trades in exit order (thinned to 400 points). */
  curves: { pool: string; tf: string; side: string; values: number[] }[];
  coverage: {
    symbols: number;
    byTf: { tf: string; symbols: number; primaryTrades: number }[];
    m15Symbols: number;
    m15Earliest: string | null;
    m15MedianFirst: string | null;
    c2MatchedPct: number | null;
    /** Bad prices (bad-bars.ts): symbols used only after their last bad bar, and those left with nothing. */
    badBars: BadBarSummary | null;
  };
  owner: { trades: OwnerTradeResult[]; notes: string[] } | null;
  /**
   * The confirm run's recorded verdicts (VERDICTS.md). A holdout run's
   * discovery, confirm and combined verdicts and its summary come from it
   * (stats.ts applyRecorded), and only its hold-ups are judged on the holdout.
   */
  recorded: VerdictsRecord | null;
  /** Counts the text quotes (so the number check finds them in the results). */
  facts: Record<string, number>;
}

const parse = <T>(s: string | null): T | null => { try { return s ? (JSON.parse(s) as T) : null; } catch { return null; } };

export async function buildResults(db: Database.Database, runId: number, opts: { owner?: LoadedOwnerTrades | null; source?: CalibrationSource | null; now?: Date; recorded?: VerdictsRecord | null } = {}): Promise<StudyResults> {
  const run = getRun(db, runId);
  if (!run) throw new Error(`no run ${runId} in study.db`);
  const results = [];
  const wf: WalkForward[] = [];
  const curves: StudyResults['curves'] = [];
  for (const k of groupKeys(db, runId)) {
    const g = loadGroup(db, runId, k, run.mode);
    results.push(groupResult(g, run.mode));
    wf.push(walkForward(g, run.mode));
    const prim = pooledRows(g.rows, run.mode).filter(SET_FILTERS.primary).sort((a, b) => (a.exitDate < b.exitDate ? -1 : a.exitDate > b.exitDate ? 1 : a.id - b.id));
    let cum = 0;
    curves.push({ pool: k.pool, tf: k.tf, side: k.side, values: thin(prim.map((x) => (cum += x.rNet))) });
  }
  const stats = finalizeStats(results, run);
  const runParams = parse<Record<string, unknown>>(run.params) ?? {};
  if (run.mode === 'holdout') {
    // The verdicts are VERDICTS.md's, never this run's recomputation over the same dates.
    const rec = opts.recorded ?? null;
    if (!rec) throw new Error(`holdout run ${runId} is read only against the VERDICTS.md record it judged`);
    if (Number(runParams.verdictsRunId) !== rec.runId) throw new Error(`holdout run ${runId} judged confirm run ${String(runParams.verdictsRunId)}, not the recorded run ${rec.runId}`);
    applyRecorded(stats, rec);
  }
  // Coverage from the per-symbol checkpoints.
  const infos = db.prepare("SELECT symbol, info FROM rt_run_symbols WHERE run_id = ? AND pass = 'trades'").all(runId) as { symbol: string; info: string }[];
  const byTf = TIMEFRAMES.map((tf) => {
    let symbols = 0;
    for (const r of infos) { const i = parse<Record<string, unknown>>(r.info); if (i && typeof i[`bars ${tf}`] === 'number') symbols++; }
    const primaryTrades = stats.groups.filter((g) => g.pool === 'stock' && g.tf === tf).reduce((a, g) => a + g.coverage.primary, 0);
    return { tf, symbols, primaryTrades };
  });
  const store = parse<Record<string, unknown>>(run.store);
  const m15 = (store?.m15 ?? {}) as { symbols?: number; earliest?: string | null; medianFirst?: string | null };
  const counts = parse<Record<string, unknown>>(run.counts);
  const c2 = (counts?.c2 ?? null) as { needs?: number; matched?: number } | null;
  let owner: StudyResults['owner'] = null;
  if (opts.owner && opts.source) {
    const kinds = new Map(opts.source.symbols().map((s) => [s.symbol, s]));
    const out: OwnerTradeResult[] = [];
    for (const t of opts.owner.trades) {
      const s = kinds.get(t.symbol);
      if (!s) { out.push({ trade: t, ownerMovePct: null, byTf: [] }); continue; }
      out.push(throughRules(t, s.kind, opts.source.daily(t.symbol), s.hasM15 ? opts.source.m15(t.symbol) : []));
    }
    owner = { trades: out, notes: opts.owner.notes };
  }
  const evidence = run.mode === 'confirm' || run.mode === 'holdout';
  const facts: Record<string, number> = {
    timeframes: TIMEFRAMES.length,
    sides: 2,
    familySets: SPEC.study.family.sets.length,
    familyCells: stats.summary.familyCells,
    holdsUp: stats.summary.holdsUp.length,
    oneSampleOnly: stats.summary.oneSampleOnly.length,
    worse: stats.summary.worse.length,
    tooFew: stats.summary.tooFew,
    noEdge: stats.summary.noEdge,
    cellsWithTrades: stats.summary.cells,
    cellsWithoutTrades: stats.summary.familyCells - stats.summary.cells,
    ...readingFacts(stats),
    ownerTrades: owner?.trades.length ?? 0,
    carriedWinners: owner?.trades.filter((t) => t.trade.source === 'carried').length ?? 0,
    playbookTrades: owner?.trades.filter((t) => t.trade.source === 'playbook').length ?? 0,
  };
  return {
    title: 'Ten EMA Strat Study',
    generatedAt: (opts.now ?? new Date()).toISOString(),
    evidence,
    run: {
      id: run.id, mode: run.mode, status: run.status, pass: run.pass, startedAt: run.started_at, finishedAt: run.finished_at, gitCommit: run.git_commit,
      specVersion: run.spec_version, specHash: run.spec_hash, codeHash: run.code_hash, harnessHash: run.harness_hash,
      params: runParams, store, counts, asOf: run.as_of,
    },
    now: { specVersion: SPEC_VERSION, specHash: specHash(), codeHash: codeHash(), harnessHash: harnessHash(), gitCommit: gitCommit() },
    samples: SPEC.study.samples,
    stats,
    walkforward: wf,
    curves,
    coverage: {
      symbols: infos.length,
      byTf,
      m15Symbols: m15.symbols ?? 0,
      m15Earliest: m15.earliest ?? null,
      m15MedianFirst: m15.medianFirst ?? null,
      c2MatchedPct: c2?.needs ? (100 * (c2.matched ?? 0)) / c2.needs : null,
      badBars: (store?.badBars as BadBarSummary | undefined) ?? null,
    },
    owner,
    recorded: opts.recorded ?? null,
    facts,
  };
}

export type { RunRow };

/** How many of the 70 family cells each plain reading covers, per sample (pooled for dev runs): the report's summary quotes them. */
export function readingFacts(stats: RunStats): Record<string, number> {
  const out: Record<string, number> = {};
  const readings = ['holds up', 'beats random but net loss', 'net profit but no better than random', 'beats random and profits, but fails a check', 'no edge', 'worse than random', 'too few to judge'];
  for (const key of ['pooled', 'discovery', 'confirm', 'holdout'] as const) {
    for (const r of readings) out[`${key}:${r}`] = 0;
    let seen = 0;
    for (const g of stats.groups.filter((x) => x.pool === SPEC.study.familyPool)) {
      for (const set of SPEC.study.family.sets) {
        const e = explainCell(g.family[set][key], g.tf);
        out[`${key}:${e.reading}`]++;
        seen++;
      }
    }
    // Cells with no trades at all are too few to judge.
    out[`${key}:too few to judge`] += stats.summary.familyCells - seen;
  }
  return out;
}
