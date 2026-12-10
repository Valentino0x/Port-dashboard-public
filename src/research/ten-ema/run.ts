/**
 * The study's run (Phase 1b): symbol by symbol, streaming, resumable.
 *
 *  1. context  StudyContext from every stock's and ETF's daily bars (the
 *              market cross-section, whatever split the run covers).
 *  2. trades   per symbol and timeframe: the bars (multi-tf.ts timeframeBars,
 *              completed bars only), the detector + simulator (runSeries, the
 *              research price mode for stocks: a 1 bp tick and commission in
 *              bps, SPEC.priceModes) with the finer bars (15m inside D / 60m /
 *              240m, D inside W / M / Q). Every trade carries every flag:
 *              eligibility at the timeframe's v4 gate and its sensitivities,
 *              HTF 3-bar / 1-bar, ordinal, touchesSinceFlip, quiet pullback,
 *              RS percentile, RS and theme leader, SPY's 200-day regime, the
 *              ATR decile, the sample. Family trades (the primary detector's
 *              ordinal-1, eligible fills) are written whole to rt_trades
 *              (futures: rt_futures_trades) with their C2 cell; everything
 *              else (other fills, the 2nd-touch adds, C1, the exploratory
 *              variants) compactly to rt_lite. A trade is stored when it clears
 *              the loosest gate any slice uses ($20M a day, any price; futures
 *              always).
 *  3. c2       per pool × timeframe, every symbol again: each bar in a session
 *              cell some family trade needs is offered to those trades, in
 *              match tiers by ATR decile (controls.ts C2Need).
 * Each symbol's rows and its checkpoint commit in one transaction, so a run
 * stopped anywhere resumes where it was, with the same symbols and the same
 * as-of date (both pinned when the run starts). No broker call, no network:
 * the source is read-only (calibrate.ts openReadonlySource) and the results go
 * to study.db (results-db.ts).
 *
 * Splits and samples: dev mode reads only the development split (never
 * evidence), and only through the confirm sample's last day until VERDICTS.md
 * exists; confirm and holdout read the evaluation split; confirm reads no bar
 * after the confirm sample's last day (truncatedSource), so the holdout stays
 * unseen. dryrun (timing only) reads evaluation symbols through the same day
 * into a throwaway file and computes no statistics.
 */
import { execSync } from 'child_process';
import path from 'path';
import type Database from 'better-sqlite3';
import {
  alignHtf, codeHash, completedCount, contractOf, dailyBars, emaOf, finerOf, finerTimeframeOf, htfAgrees, htfOf, isIntraday, leaderFilters,
  quietPullback, RESEARCH_STOCK_INSTRUMENT, roundToGrid, runSeries, simulate, SPEC, specHash, SPEC_VERSION, tickAt, timeframeBars,
  timeOfDayVolume, TIMEFRAMES, wilderAtr, type Instrument, type SimResult, type TenEmaBar, type TenEmaEvent, type Timeframe, type Variant,
} from '../../strategies/ten-ema';
import { sessionKindOf, sessionOfBar } from '../store/resample';
import type { DailyLike, RBar } from '../store/pack';
import { summarizeCuts } from './bad-bars';
import { isDevSymbol, type CalibrationSource, type SymbolCoverage } from './calibrate';
import { buildContext, readingAt, type StudyContext } from './context';
import {
  barTimeStr, c1Trades, c2CellKey, c2Distance, c2LimitExact, c2Priority, c2TrendOk, candidateHash, C2Need, MATCH_TIERS, outcomeOf, sessionKeyOf, tierOf,
} from './controls';
import { harnessHash } from './harness-hash';
import { inputsDiffer, inputsFingerprint, type InputsFingerprint } from './inputs';
import {
  doneSymbols, getRun, getStudyDb, insertTrades, markSymbolDone, tableOfPool, tblOfPool, type RunRow, type TradeRow, type TradeTable,
} from './results-db';
import { atOrBefore, eligibilityAt, excludedSymbol, indexDaily, type SymbolKind } from './universe';

export { harnessHash } from './harness-hash';

export type RunMode = 'dev' | 'confirm' | 'holdout' | 'synthetic' | 'dryrun';
export type Sample = 'discovery' | 'confirm' | 'holdout';

/** The exploratory variants that change the trades (each its own runSeries pass). */
export const VARIANT_RUNS: { name: string; over: Partial<Variant>; intradayOnly?: boolean }[] = [
  { name: 'band 0.5%', over: { band: 0.005 } },
  { name: 'touch fill', over: { fill: 'touch' } },
  { name: 'exit X2', over: { exit: 'X2' } },
  { name: 'flat 15:55', over: { intraday: 'flat' }, intradayOnly: true },
  { name: 'k 0.5', over: { stopK: 0.5 } },
  { name: 'k 1.5', over: { stopK: 1.5 } },
  { name: 'k 2', over: { stopK: 2 } },
  { name: 'minSlope 1 ATR', over: { minSlope: 'atr' } },
];

/** The sample a date falls in (SPEC.study.samples). */
export function sampleOf(date: string): Sample {
  const s = SPEC.study.samples;
  if (date <= s.discovery.to) return 'discovery';
  if (date <= s.confirm.to) return 'confirm';
  return 'holdout';
}

/** The checked-out commit (and '+dirty' when the work tree has changes); null outside git. */
export function gitCommit(cwd: string = path.resolve(__dirname, '../../..')): string | null {
  try {
    const head = execSync('git rev-parse --short=12 HEAD', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const dirty = execSync('git status --porcelain', { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().length > 0;
    return `${head}${dirty ? '+dirty' : ''}`;
  } catch {
    return null;
  }
}

// ── Sources ──

/**
 * A source that never shows a bar after `last` (daily by date, 15-minute by
 * session). A cleaned source (bad-bars.ts) is first seen through its own
 * horizon, so a bad bar after `last` cuts nothing before it.
 */
export function truncatedSource(base: CalibrationSource, last: string): CalibrationSource {
  const src = base.horizon ? base.horizon(last) : base;
  const kinds = new Map(src.symbols().map((s) => [s.symbol, s.kind]));
  return {
    ...src,
    daily: (s) => src.daily(s).filter((b) => b.date <= last),
    m15: (s) => {
      const sk = sessionKindOf(kinds.get(s) ?? 'stock');
      return src.m15(s).filter((b) => (sessionOfBar(b.t, sk) ?? '9999-12-31') <= last);
    },
    spy: () => {
      const r = src.spy();
      return { bars: r.bars.filter((b) => b.date <= last), from: `${r.from}, through ${last}` };
    },
    describe: () => ({ ...src.describe(), truncatedAt: last }),
    // A later horizon never reaches past this one; coverage reads as of it.
    horizon: (h: string) => truncatedSource(base, h < last ? h : last),
    coverage: src.coverage ? () => src.coverage!().map((c) => ({ ...c, dailyLast: c.dailyLast && c.dailyLast > last ? last : c.dailyLast })) : undefined,
  };
}

// ── Per-symbol work ──

export interface RunContext {
  ctx: StudyContext;
  runId: number;
  timeframes: Timeframe[];
  variants: boolean;
}

interface SeriesParts {
  tf: Timeframe;
  bars: TenEmaBar[];
  finer?: (j: number) => TenEmaBar[];
}

/** Stocks and ETFs in the research price mode (1 bp tick, commission in bps); futures with their real tick. */
export const instrumentOf = (symbol: string, kind: SymbolKind): Instrument | null => {
  if (kind !== 'future') return { ...RESEARCH_STOCK_INSTRUMENT };
  const c = contractOf(symbol, kind);
  return c ? { kind: 'future', tick: c.tick, pointValue: c.pointValue } : null;
};

/** The decision session of setup bar t: the last daily session complete before bar t starts. */
export function decisionOf(bars: TenEmaBar[], t: number, dates: string[]): string | null {
  const b = bars[t];
  const first = (b.first ?? b.session ?? (typeof b.time === 'string' ? b.time : undefined)) as string | undefined;
  if (!first) return null;
  const i = atOrBefore(dates, first);
  const j = i >= 0 && dates[i] === first ? i - 1 : i;
  return j >= 0 ? dates[j] : null;
}

const entryDateOf = (b: TenEmaBar): string => (b.first ?? b.session ?? String(b.time)) as string;
const exitDateOf = (b: TenEmaBar): string => (b.last ?? b.session ?? String(b.time)) as string;
const b01 = (x: boolean | null | undefined): number | null => (x === null || x === undefined ? null : x ? 1 : 0);
const v01 = (v: string): number | null => (v === 'pass' ? 1 : v === 'fail' ? 0 : null);

/** Build every timeframe's series for one symbol (bars shared where they can be). */
function seriesFor(daily: DailyLike[], m15: RBar[], kind: SymbolKind, tfs: Timeframe[]): { parts: SeriesParts[]; all: Map<string, TenEmaBar[]>; skipped: string[] } {
  const d = dailyBars(daily);
  const m15Bars = m15.length ? timeframeBars('15m', { m15, kind }) : [];
  const all = new Map<string, TenEmaBar[]>([['D', d], ['15m', m15Bars]]);
  const get = (tf: string): TenEmaBar[] => {
    let b = all.get(tf);
    if (!b) { b = timeframeBars(tf as Timeframe, { daily, m15, kind }); all.set(tf, b); }
    return b;
  };
  const parts: SeriesParts[] = [];
  const skipped: string[] = [];
  for (const tf of tfs) {
    if (isIntraday(tf) && !m15Bars.length) { skipped.push(`${tf}: no 15-minute bars`); continue; }
    const bars = get(tf);
    if (bars.length <= SPEC.warmup + SPEC.minStreak + 1) { skipped.push(`${tf}: ${bars.length} bars`); continue; }
    const ft = finerTimeframeOf(tf);
    const fb = ft === '15m' ? m15Bars : ft === 'D' ? d : null;
    parts.push({ tf, bars, finer: fb && fb.length ? finerOf(bars, fb) : undefined });
  }
  return { parts, all, skipped };
}

export interface SymbolResult {
  rows: TradeRow[];
  info: Record<string, unknown>;
}

/** Is a row a family trade (the primary detector's ordinal-1, eligible fill): the full-row table, the C2 draws. */
export const isFamilyRow = (r: TradeRow): boolean => r.set_name === 'primary' && r.ordinal === 1 && r.elig === 1;

/**
 * One symbol's trades (pass 2 of the module header). Pure apart from the
 * context it reads: the same bars give the same rows.
 */
export function symbolTrades(rc: RunContext, symbol: string, kind: SymbolKind, daily: DailyLike[], m15: RBar[]): SymbolResult {
  const pool = kind === 'future' ? 'future' : kind;
  const instrument = instrumentOf(symbol, kind);
  const info: Record<string, unknown> = { daily: daily.length, m15: m15.length };
  if (!instrument) return { rows: [], info: { ...info, skipped: 'no contract spec' } };
  const idx = indexDaily(daily);
  const dAtr = wilderAtr(daily);
  const { parts, all, skipped } = seriesFor(daily, m15, kind, rc.timeframes);
  if (skipped.length) info.skipped = skipped;
  const rows: TradeRow[] = [];
  const counts: Record<string, number> = {};
  const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };

  const timing: Record<string, number> = {};
  for (const { tf, bars, finer } of parts) {
    const tTf = Date.now();
    const intraday = isIntraday(tf);
    const htf = htfOf(tf);
    const hBars = all.get(htf) ?? timeframeBars(htf, { daily, m15, kind });
    all.set(htf, hBars);
    const hEma = emaOf(hBars.map((b) => b.close));
    const align = alignHtf(bars, hBars);
    const volNorm = intraday ? timeOfDayVolume(bars) : null;

    // Per touch bar: what the bar alone decides (shared by every variant and C1).
    const memo = new Map<number, ReturnType<typeof barFlags> | null>();
    const flagsAt = (t: number) => {
      if (!memo.has(t)) memo.set(t, barFlags(t));
      return memo.get(t)!;
    };
    function barFlags(t: number) {
      const d = decisionOf(bars, t, idx.dates);
      if (!d) return null;
      const di = atOrBefore(idx.dates, d);
      const elig = eligibilityAt(kind, daily, idx, d, tf);
      const reading = di >= 0 ? readingAt(daily, idx.dv, dAtr, di) : null;
      const rsPct = kind === 'future' || !reading ? null : rc.ctx.rsPercentile(d, reading.ret, kind === 'stock' && reading.eligible);
      const lead = leaderFilters({ rsPercentile: rsPct, baskets: kind === 'future' ? [] : rc.ctx.basketReadings(symbol, d) });
      return {
        d, elig, rsPct, lead,
        spy200: rc.ctx.spyAbove200(d),
        decile: rc.ctx.atrDecile(pool, d, reading?.atrPct ?? null),
        entryDate: entryDateOf(bars[t]),
      };
    }
    const htfFlags = (t: number, side: 'long' | 'short') => {
      const h = htfAgrees({ side, htf, bars: hBars, ema: hEma, index: align[t] });
      return { h3: v01(h.verdict), h1: v01(h.byLookback['1']?.verdict ?? 'untestable') };
    };

    const rowOf = (set: string, variant: string, ev: TenEmaEvent, res: SimResult, atr: number[]): TradeRow | null => {
      const f = flagsAt(ev.t);
      if (!f) { bump('no decision session'); return null; }
      const keep = kind === 'future' || f.elig.liquidSensitivity === true;
      if (!keep) { bump('under the loosest gate'); return null; }
      if (kind !== 'future' && !(ev.limit > 0)) { bump('limit <= 0'); return null; }
      const { h3, h1 } = htfFlags(ev.t, ev.side);
      let quiet: number | null = null;
      let pullback: number | null = null;
      try {
        const q = quietPullback({ bars, atr, t: ev.t, side: ev.side, streakStart: ev.streakStart, limit: ev.limit, intraday, volumeNorm: volNorm });
        quiet = b01(q.pass);
        pullback = q.pullbackBars;
      } catch { /* a streak outside the bars: no reading */ }
      const t = ev.t;
      const entryTime = barTimeStr(bars[t]);
      const dir = ev.side === 'long' ? 1 : -1;
      const future = kind === 'future';
      const row: TradeRow = {
        run_id: rc.runId, set_name: set, variant, pool, symbol, tf, side: ev.side,
        sample: sampleOf(f.entryDate), year: Number(f.entryDate.slice(0, 4)), month: f.entryDate.slice(0, 7),
        decision: f.d, entry_date: f.entryDate, entry_time: entryTime,
        exit_date: exitDateOf(bars[res.exitBar]), exit_time: barTimeStr(bars[res.exitBar]),
        t, exit_bar: res.exitBar, limit_px: ev.limit, entry_px: res.entryPx, exit_px: res.exitPx, stop_px: res.stopPx, risk: res.riskPerUnit,
        r_net: res.rNet, r_gross: res.rGross, cost_r: res.costR, mfe_r: res.mfeR, mae_r: res.maeR, bars: res.bars,
        exit_reason: res.exitReason, gap: res.entryGap ? 1 : 0, streak: ev.streak, ordinal: ev.ordinal, tsf: ev.touchesSinceFlip,
        htf3: h3, htf1: h1, quiet, pullback_bars: pullback,
        rs_pct: f.rsPct, rs_leader: b01(f.lead.rsLeader), theme_leader: b01(f.lead.themeLeader), baskets: f.lead.working.join(' · ') || null,
        spy200: b01(f.spy200), atr_decile: f.decile, dv20: f.elig.dollarVolume20, close_px: f.elig.close,
        elig: f.elig.eligible ? 1 : 0,
        elig20: future ? 1 : b01(f.elig.liquidSensitivity && f.elig.quantOk),
        elig_noguard: future ? 1 : b01(f.elig.eligibleNoGuard),
        slope_atr: ev.slopeAtr, finer_used: res.finerUsed ? 1 : 0, shares: res.shares, pnl_usd: res['pnl$'], points: dir * (res.exitPx - res.entryPx),
        c2_cell: null, c2_dist: null, c2_key: null,
      };
      if (isFamilyRow(row) && t >= 1 && ev.atr14 > 0) {
        row.c2_cell = c2CellKey(pool, tf, ev.side, sessionKeyOf(bars[t], intraday));
        row.c2_dist = c2Distance(ev.side, bars[t - 1].close, ev.limitExact, ev.atr14);
        row.c2_key = `${symbol}|${tf}|${ev.side}|${entryTime}`;
        if (f.decile === null && !future) bump('family trade without an ATR decile (C2 tier 3 only)');
      }
      return row;
    };

    // The primary: every kept fill, and the 2nd-touch adds.
    const run = runSeries(bars, { timeframe: tf, instrument, finer });
    for (const tr of run.trades) {
      const r = rowOf('primary', 'primary', tr.event, tr.result, run.atr);
      if (r) { rows.push(r); bump(`${tf} primary`); }
    }
    for (const ev of run.events) {
      if (ev.kind !== 'add-candidate' || !ev.filled) continue;
      const res = simulate({ bars, ema: run.ema, fill: ev, timeframe: tf, instrument, finer, completed: run.ema.length });
      if (!res) continue;
      const r = rowOf('add', 'add', ev, res, run.atr);
      if (r) { rows.push(r); bump(`${tf} add`); }
    }
    counts[`${tf} missed`] = run.events.filter((e) => e.kind === 'missed').length;

    // Exploratory variants: ordinal-1 trades through the primary gate only.
    if (rc.variants) {
      for (const v of VARIANT_RUNS) {
        if (v.intradayOnly && !intraday) continue;
        const vr = runSeries(bars, { timeframe: tf, instrument, finer, variant: v.over });
        for (const tr of vr.trades) {
          if (tr.event.ordinal !== 1) continue;
          const r = rowOf('variant', v.name, tr.event, tr.result, vr.atr);
          if (r && r.elig === 1 && r.htf3 === 1) rows.push(r);
        }
      }
    }

    // C1: tags after a 1–5 bar run.
    const c1 = c1Trades(bars, { timeframe: tf, instrument, finer });
    for (const tr of c1.trades) {
      if (tr.event.ordinal !== 1) continue;
      const r = rowOf('C1', 'C1', tr.event, tr.result, c1.atr);
      if (r && r.elig === 1) { rows.push(r); bump(`${tf} C1`); }
    }
    timing[tf] = Date.now() - tTf;
    info[`bars ${tf}`] = bars.length;
  }
  info.counts = counts;
  info.ms = timing;
  info.dailyFirst = daily[0]?.date ?? null;
  info.dailyLast = daily[daily.length - 1]?.date ?? null;
  info.m15First = m15.length ? m15[0].t : null;
  info.m15Last = m15.length ? m15[m15.length - 1].t : null;
  return { rows, info };
}

// ── C2, per symbol ──

export interface C2Stats { offered: number; simulated: number; filled: number }

/**
 * Offer one symbol's bars to the family trades whose session cells they fall
 * in. `needs` maps a session cell to its family trades; `sessions` holds the
 * session keys any need uses per pool|tf (a fast pre-check). The candidate's
 * tier for each trade comes from the two ATR deciles (controls.ts tierOf).
 */
export function offerSymbol(rc: RunContext, symbol: string, kind: SymbolKind, daily: DailyLike[], m15: RBar[],
  needs: Map<string, C2Need[]>, sessions: Map<string, Set<string>>, stats: C2Stats, touched?: Set<C2Need>): void {
  const pool = kind === 'future' ? 'future' : kind;
  const instrument = instrumentOf(symbol, kind);
  if (!instrument) return;
  const tfs = rc.timeframes.filter((tf) => sessions.has(`${pool}|${tf}`));
  if (!tfs.length) return;
  const idx = indexDaily(daily);
  const dAtr = wilderAtr(daily);
  const { parts } = seriesFor(daily, m15, kind, tfs);
  for (const { tf, bars, finer } of parts) {
    const intraday = isIntraday(tf);
    const want = sessions.get(`${pool}|${tf}`)!;
    const completed = completedCount(bars);
    const ema = emaOf(bars.slice(0, completed).map((b) => b.close));
    const atr = wilderAtr(bars.slice(0, completed));
    for (let t = SPEC.warmup + 1; t < completed; t++) {
      const sk = sessionKeyOf(bars[t], intraday);
      if (!want.has(sk)) continue;
      let d: string | null | undefined;
      let decile: number | null = null;
      let eligible = false;
      for (const side of ['long', 'short'] as const) {
        if (!c2TrendOk(bars, ema, t, side)) continue;
        if (d === undefined) {
          d = decisionOf(bars, t, idx.dates);
          if (d) {
            const di = atOrBefore(idx.dates, d);
            eligible = eligibilityAt(kind, daily, idx, d, tf).eligible;
            decile = di >= 0 ? rc.ctx.atrDecile(pool, d, readingAt(daily, idx.dv, dAtr, di).atrPct) : null;
          }
        }
        if (!d || !eligible) break;
        const list = needs.get(c2CellKey(pool, tf, side, sk));
        if (!list) continue;
        const a = atr[t - 1];
        if (!(a > 0)) continue;
        const time = barTimeStr(bars[t]);
        const ch = candidateHash(symbol, time);
        for (const need of list) {
          if (need.symbol === symbol) continue;
          stats.offered++;
          const tier = tierOf(need.decile, decile, pool);
          const pr = c2Priority(need.hp, ch);
          const o = need.offer(pr, () => {
            const exact = c2LimitExact(side, bars[t - 1].close, need.dist, a);
            if (kind !== 'future' && !(exact > 0)) return null;
            const limit = roundToGrid(exact, tickAt(instrument.tick, instrument.tickBps, exact), instrument.tickBps, side);
            const res = simulate({ bars, ema, fill: { t, side, limit, atr14: a }, timeframe: tf, instrument, finer, completed });
            const emaDist = ((side === 'long' ? 1 : -1) * (limit - ema[t - 1])) / a;
            return res ? outcomeOf(symbol, time, limit, res, emaDist, exitDateOf(bars[res.exitBar])) : null;
          }, tier);
          if (o.simulated) stats.simulated++;
          if (o.filled) { stats.filled++; touched?.add(need); }
        }
      }
    }
  }
}

// ── The run ──

export interface RunOptions {
  mode: RunMode;
  source: CalibrationSource;
  studyDb?: Database.Database;
  timeframes?: Timeframe[];
  /** Only these symbols (debugging; dryrun picks its own); the context still reads every symbol. */
  symbols?: string[];
  /** At most this many symbols (after the split and the symbol filter). */
  limit?: number;
  /** Exploratory variant passes (default on). */
  variants?: boolean;
  /** Resume the latest unfinished run with the same parameters (default true). */
  resume?: boolean;
  /** Tests: stop after this many symbols of the trades pass, leaving the run 'stopped'. */
  stopAfter?: number;
  /** Checked between symbols (Ctrl-C): true stops the run after the current symbol, resumable. */
  shouldStop?: () => boolean;
  /** VERDICTS.md exists: until it does, dev runs read nothing after the confirm sample's last day. */
  verdictsExist?: boolean;
  /** Holdout runs: the confirm run whose VERDICTS.md record they judge (recorded in the run's parameters). */
  verdictsRunId?: number | null;
  /** Called once the run's row exists (new or resumed), before any work: the CLI writes the attempt marker here. */
  onStart?: (run: { runId: number; resumed: boolean; startedAt: string }) => void;
  log?: (line: string) => void;
  /** The fingerprint to record (tests); default the live one. */
  fingerprint?: { specHash: string; codeHash: string; harnessHash: string | null; gitCommit: string | null };
}

export interface RunOutcome {
  runId: number;
  status: 'done' | 'stopped';
  resumed: boolean;
  counts: Record<string, unknown>;
}

/** Which split and which last date a mode reads. Dev is capped at the confirm sample's end until the verdicts exist. */
export function modePlan(mode: RunMode, verdictsExist = false): { split: 'dev' | 'eval' | 'all'; lastDate: string | null } {
  if (mode === 'dev') return { split: 'dev', lastDate: verdictsExist ? null : SPEC.study.samples.confirm.to };
  if (mode === 'confirm' || mode === 'dryrun') return { split: 'eval', lastDate: SPEC.study.samples.confirm.to };
  if (mode === 'holdout') return { split: 'eval', lastDate: null };
  return { split: 'all', lastDate: null };
}

/** A confirm or holdout run covers everything: every timeframe, every eligible evaluation symbol, the variants. */
export function evaluationCompleteness(mode: 'confirm' | 'holdout', opts: Pick<RunOptions, 'timeframes' | 'symbols' | 'limit' | 'variants'>): string | null {
  const bad: string[] = [];
  if (opts.symbols?.length) bad.push('--symbols');
  if (opts.limit) bad.push('--limit');
  if (opts.timeframes?.length && TIMEFRAMES.some((tf) => !opts.timeframes!.includes(tf))) bad.push('--tf');
  if (opts.variants === false) bad.push('--no-variants');
  return bad.length ? `a ${mode} run covers every timeframe, symbol and variant: drop ${bad.join(', ')}` : null;
}

export const confirmCompleteness = (opts: Pick<RunOptions, 'timeframes' | 'symbols' | 'limit' | 'variants'>): string | null => evaluationCompleteness('confirm', opts);

const yieldNow = () => new Promise<void>((r) => setImmediate(r));

export function storeSnapshot(src: CalibrationSource, symbols: string[]): Record<string, unknown> {
  const cov: SymbolCoverage[] = src.coverage?.() ?? [];
  const mine = new Set(symbols);
  const rows = cov.filter((c) => mine.has(c.symbol));
  const withM15 = rows.filter((c) => c.m15Count > 0);
  const kinds: Record<string, number> = {};
  for (const r of rows) kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  const m15ByKind: Record<string, number> = {};
  for (const r of withM15) m15ByKind[r.kind] = (m15ByKind[r.kind] ?? 0) + 1;
  const firsts = withM15.map((c) => c.m15First as number).filter(Number.isFinite).sort((a, b) => a - b);
  const median = firsts.length ? new Date(firsts[Math.floor(firsts.length / 2)]).toISOString().slice(0, 10) : null;
  const statuses: Record<string, number> = {};
  for (const r of rows) statuses[r.m15Status] = (statuses[r.m15Status] ?? 0) + 1;
  return {
    source: src.describe(),
    symbols: rows.length,
    kinds,
    m15: {
      symbols: withM15.length, byKind: m15ByKind, statuses,
      earliest: firsts.length ? new Date(firsts[0]).toISOString().slice(0, 10) : null,
      medianFirst: median,
      bars: withM15.reduce((a, c) => a + c.m15Count, 0),
    },
    dailyBars: rows.reduce((a, c) => a + c.dailyCount, 0),
    dailyLast: rows.reduce<string | null>((m, c) => (c.dailyLast && (!m || c.dailyLast > m) ? c.dailyLast : m), null),
  };
}

export async function runStudy(opts: RunOptions): Promise<RunOutcome> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const db = opts.studyDb ?? getStudyDb();
  if (opts.mode === 'confirm' || opts.mode === 'holdout') {
    const why = evaluationCompleteness(opts.mode, opts);
    if (why) throw new Error(`${opts.mode} refused: ${why}`);
  }
  if (opts.mode === 'holdout' && !(Number(opts.verdictsRunId) > 0)) throw new Error('holdout refused: it needs the confirm run id VERDICTS.md records (verdictsRunId)');
  const plan = modePlan(opts.mode, opts.verdictsExist ?? false);
  const base = opts.source;
  const tfs = opts.timeframes?.length ? opts.timeframes : [...TIMEFRAMES];
  const variants = opts.variants !== false;
  const fp = opts.fingerprint ?? { specHash: specHash(), codeHash: codeHash(), harnessHash: harnessHash(), gitCommit: gitCommit() };
  const params = {
    mode: opts.mode, split: plan.split, lastDate: plan.lastDate, timeframes: tfs, symbols: opts.symbols ?? null, limit: opts.limit ?? null, variants,
    ...(opts.mode === 'holdout' ? { verdictsRunId: Number(opts.verdictsRunId) } : {}),
  };
  const paramsKey = JSON.stringify({ ...params, specHash: fp.specHash, codeHash: fp.codeHash, harnessHash: fp.harnessHash });

  // Resume or start.
  let run: RunRow | null = null;
  let resumed = false;
  if (opts.resume !== false) {
    run = (db.prepare("SELECT * FROM rt_runs WHERE params_key = ? AND status <> 'done' AND status <> 'failed' ORDER BY id DESC LIMIT 1").get(paramsKey) as RunRow | undefined) ?? null;
    resumed = !!run;
  }

  // The as-of date (no bar after it is read) and the symbol list are pinned when the run starts.
  let asOf: string | null;
  let symbolList: string[];
  const excluded: Record<string, number> = {};
  const inSplit = (sym: string) => (plan.split === 'dev' ? isDevSymbol(sym) : plan.split === 'eval' ? !isDevSymbol(sym) : true);
  let badBars: ReturnType<typeof summarizeCuts>;
  const inputs = inputsFingerprint(base);
  if (run) {
    asOf = run.as_of;
    symbolList = JSON.parse(run.symbols ?? '[]') as string[];
    const stored = JSON.parse(run.store ?? '{}') as { badBars?: ReturnType<typeof summarizeCuts>; inputs?: InputsFingerprint };
    badBars = stored.badBars ?? summarizeCuts([]);
    // A resumed run reads the same baskets and name map it started with, or none of it.
    const changed = inputsDiffer(stored.inputs, inputs);
    if (changed) throw new Error(`run ${run.id} can't resume: its theme baskets or name map ${changed}. Start over with --new`);
  } else {
    asOf = plan.lastDate ?? ((storeSnapshot(base, base.symbols().map((s) => s.symbol)).dailyLast as string | null) ?? null);
    symbolList = [];
    badBars = summarizeCuts([]);
  }
  const src = asOf ? truncatedSource(base, asOf) : base;
  const names = src.names?.() ?? new Map<string, string>();
  const all = src.symbols();
  const kindBy = new Map(all.map((s) => [s.symbol, s]));
  // Bad prices (bad-bars.ts): the source already cuts each symbol's bars at its last bad bar and drops
  // the ones left with nothing usable; the run reports both for its split.
  const cuts = (src.badBars?.() ?? []).filter((c) => c.kind !== 'index' && inSplit(c.symbol) && !excludedSymbol(c.symbol, c.kind, names.get(c.symbol)));
  const cutBy = new Map(cuts.map((c) => [c.symbol, c]));
  if (!run) {
    badBars = summarizeCuts(cuts);
    if (badBars.excluded.length) excluded['nothing usable after its last bad bar'] = badBars.excluded.length;
    let list = all.filter((s) => {
      const why = excludedSymbol(s.symbol, s.kind, names.get(s.symbol), cutBy.get(s.symbol));
      if (why) { if (inSplit(s.symbol)) excluded[why] = (excluded[why] ?? 0) + 1; return false; }
      return inSplit(s.symbol);
    });
    if (opts.symbols?.length) {
      const want = new Set(opts.symbols.map((s) => s.toUpperCase()));
      list = list.filter((s) => want.has(s.symbol.toUpperCase()));
    }
    if (opts.limit && opts.limit > 0) list = list.slice(0, opts.limit);
    symbolList = list.map((s) => s.symbol);
    const info = db.prepare(`INSERT INTO rt_runs (mode, status, pass, started_at, git_commit, spec_version, spec_hash, code_hash, harness_hash, params, params_key, store, symbols, as_of)
      VALUES (?, 'running', 'context', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      opts.mode, new Date().toISOString(), fp.gitCommit, SPEC_VERSION, fp.specHash, fp.codeHash, fp.harnessHash,
      JSON.stringify(params), paramsKey, JSON.stringify({ ...storeSnapshot(src, symbolList), excluded, badBars, inputs }), JSON.stringify(symbolList), asOf,
    );
    run = getRun(db, Number(info.lastInsertRowid))!;
  } else {
    db.prepare("UPDATE rt_runs SET status = 'running', error = NULL WHERE id = ?").run(run.id);
  }
  const symbols = symbolList.map((s) => kindBy.get(s)).filter((s): s is NonNullable<typeof s> => !!s);
  const runId = run.id;
  opts.onStart?.({ runId, resumed, startedAt: run.started_at });
  log(`run ${runId} (${opts.mode}${resumed ? ', resumed' : ''}): ${symbols.length} symbols, timeframes ${tfs.join(' ')}${asOf ? `, bars through ${asOf}` : ''}`);
  if (Object.keys(excluded).length) log(`  left out: ${Object.entries(excluded).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (badBars.affected) log(`  bad prices: ${badBars.affected} symbols used only after their last bad bar (median ${(badBars.medianYearsDropped ?? 0).toFixed(1)} years dropped), ${badBars.excluded.length} with nothing usable left`);
  const stopNow = (n: number) => (opts.stopAfter !== undefined && n >= opts.stopAfter) || !!opts.shouldStop?.();
  const stopped = (where: string): RunOutcome => {
    db.prepare("UPDATE rt_runs SET status = 'stopped' WHERE id = ?").run(runId);
    log(`  stopped ${where} (resume to continue)`);
    return { runId, status: 'stopped', resumed, counts: {} };
  };

  try {
    // 1. Context (every stock and ETF, whatever the split).
    const t0 = Date.now();
    const ctxSymbols = all.filter((s) => (s.kind === 'stock' || s.kind === 'etf') && !excludedSymbol(s.symbol, s.kind, names.get(s.symbol)));
    let lastLog = Date.now();
    const ctx = buildContext({
      symbols: ctxSymbols, daily: (s) => src.daily(s), spy: src.spy().bars, baskets: src.baskets(),
      onProgress: (n, total) => { if (Date.now() - lastLog > 15_000) { lastLog = Date.now(); log(`  context ${n}/${total}`); } },
    });
    log(`  context: ${ctx.stats.symbols} symbols, ${ctx.stats.sessions} sessions, ${ctx.stats.rsObservations} RS readings, ${ctx.stats.baskets} baskets, in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const rc: RunContext = { ctx, runId, timeframes: tfs, variants };

    // 2. Trades.
    db.prepare("UPDATE rt_runs SET pass = 'trades' WHERE id = ?").run(runId);
    const done1 = doneSymbols(db, runId, 'trades');
    let n = 0;
    let rowsTotal = 0;
    const tPass = Date.now();
    for (const s of symbols) {
      if (done1.has(s.symbol)) continue;
      if (stopNow(n)) return stopped(`after ${n} symbols`);
      const ts = Date.now();
      const daily = src.daily(s.symbol);
      const m15 = tfs.some(isIntraday) || tfs.includes('D') ? src.m15(s.symbol) : [];
      const res = symbolTrades(rc, s.symbol, s.kind, daily, m15);
      const ms = Date.now() - ts;
      const byTable = new Map<TradeTable, TradeRow[]>();
      for (const r of res.rows) {
        const tb: TradeTable = isFamilyRow(r) ? tableOfPool(String(r.pool)) : 'rt_lite';
        (byTable.get(tb) ?? byTable.set(tb, []).get(tb)!).push(r);
      }
      const cut = cutBy.get(s.symbol);
      db.transaction(() => {
        for (const [tb, rows] of byTable) insertTrades(db, tb, rows);
        markSymbolDone(db, runId, 'trades', s.symbol, s.kind, ms, {
          ...res.info, rows: res.rows.length, total: ms, listedFrom: cut?.firstDate ?? res.info.dailyFirst ?? null,
          ...(cut ? { badCut: { cut: cut.cut, usableFrom: cut.usableFrom, yearsDropped: cut.yearsDropped, dailyDropped: cut.dailyDropped } } : {}),
        });
      })();
      n++;
      rowsTotal += res.rows.length;
      if (n % 25 === 0 || ms > 20_000) log(`  trades ${done1.size + n}/${symbols.length} ${s.symbol}: ${res.rows.length} rows, ${(ms / 1000).toFixed(1)} s (pass ${((Date.now() - tPass) / 1000).toFixed(0)} s)`);
      await yieldNow();
    }
    log(`  trades pass: ${n} symbols this session, ${rowsTotal} rows, ${((Date.now() - tPass) / 1000).toFixed(1)} s`);
    // What each symbol's trades saw: the C2 pass reads the same 15-minute span and daily bars while the download goes on.
    const spans = new Map<string, { m15: [number, number] | null; dailyLast: string | null }>();
    for (const r of db.prepare("SELECT symbol, info FROM rt_run_symbols WHERE run_id = ? AND pass = 'trades'").iterate(runId) as Iterable<{ symbol: string; info: string }>) {
      try {
        const i = JSON.parse(r.info) as { m15First?: number | null; m15Last?: number | null; dailyLast?: string | null };
        spans.set(r.symbol, { m15: i.m15First != null && i.m15Last != null ? [i.m15First, i.m15Last] : null, dailyLast: i.dailyLast ?? null });
      } catch { spans.set(r.symbol, { m15: null, dailyLast: null }); }
    }

    // 3. C2, one pool × timeframe at a time (memory: only that group's family trades are held).
    db.prepare("UPDATE rt_runs SET pass = 'c2' WHERE id = ?").run(runId);
    const stats: C2Stats = { offered: 0, simulated: 0, filled: 0 };
    let needsTotal = 0;
    const matchedByTier: Record<string, number> = { 1: 0, 2: 0, 3: 0 };
    let cellsTotal = 0;
    const del = db.prepare('DELETE FROM rt_c2 WHERE run_id = ? AND tbl = ? AND trade_id = ?');
    const ins = db.prepare(`INSERT INTO rt_c2 (run_id, tbl, trade_id, tier, slot, priority, symbol, entry_time, limit_px, r_net, r_gross, mfe_r, mae_r, bars, exit_reason, ema_dist, exit_date)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const tC2 = Date.now();
    for (const pool of ['stock', 'etf', 'future'] as const) {
      const tbl = tableOfPool(pool);
      for (const tf of tfs) {
        const needs = new Map<string, C2Need[]>();
        const sessions = new Map<string, Set<string>>();
        const byId = new Map<number, C2Need>();
        const pk = `${pool}|${tf}`;
        for (const r of db.prepare(`SELECT id, side, c2_cell, c2_dist, c2_key, symbol, atr_decile FROM ${tbl}
          WHERE run_id = ? AND pool = ? AND tf = ? AND set_name = 'primary' AND c2_cell IS NOT NULL`).iterate(runId, pool, tf) as Iterable<{ id: number; side: 'long' | 'short'; c2_cell: string; c2_dist: number; c2_key: string; symbol: string; atr_decile: number | null }>) {
          const need = new C2Need(r.id, tblOfPool(pool), pool, tf, r.side, r.c2_cell, r.c2_dist, r.c2_key, r.symbol, r.atr_decile);
          (needs.get(r.c2_cell) ?? needs.set(r.c2_cell, []).get(r.c2_cell)!).push(need);
          (sessions.get(pk) ?? sessions.set(pk, new Set()).get(pk)!).add(r.c2_cell.split('|').slice(3).join('|'));
          byId.set(r.id, need);
        }
        if (!byId.size) continue;
        for (const r of db.prepare(`SELECT c.* FROM rt_c2 c JOIN ${tbl} t ON t.id = c.trade_id
          WHERE c.run_id = ? AND c.tbl = ? AND t.pool = ? AND t.tf = ? ORDER BY c.trade_id, c.tier, c.slot`).iterate(runId, tblOfPool(pool), pool, tf) as Iterable<{
          trade_id: number; tier: 1 | 2 | 3; priority: number; symbol: string; entry_time: string; limit_px: number; r_net: number; r_gross: number; mfe_r: number; mae_r: number; bars: number; exit_reason: string; ema_dist: number | null; exit_date: string | null;
        }>) {
          byId.get(r.trade_id)?.insert(r.priority, { symbol: r.symbol, entryTime: r.entry_time, limit: r.limit_px, rNet: r.r_net, rGross: r.r_gross, mfeR: r.mfe_r, maeR: r.mae_r, bars: r.bars, exitReason: r.exit_reason, emaDist: r.ema_dist, exitDate: r.exit_date }, r.tier);
        }
        for (const nd of byId.values()) nd.dirty = false;
        const pass = `c2:${pool}|${tf}`;
        const done2 = doneSymbols(db, runId, pass);
        const members = symbols.filter((s) => (s.kind === 'future' ? 'future' : s.kind) === pool);
        log(`  C2 ${pool} ${tf}: ${byId.size} family trades in ${needs.size} session cells, ${members.length} symbols to offer`);
        const tG = Date.now();
        const rcTf: RunContext = { ...rc, timeframes: [tf] };
        let k = 0;
        for (const s of members) {
          if (done2.has(s.symbol)) continue;
          if (opts.shouldStop?.()) return stopped(`in C2 ${pool} ${tf}`);
          const ts = Date.now();
          const span = spans.get(s.symbol);
          let daily = src.daily(s.symbol);
          if (span?.dailyLast) daily = daily.filter((b) => b.date <= (span.dailyLast as string));
          let m15 = isIntraday(tf) || tf === 'D' ? src.m15(s.symbol) : [];
          m15 = span?.m15 ? m15.filter((b) => b.t >= span.m15![0] && b.t <= span.m15![1]) : span ? [] : m15;
          const before = { ...stats };
          const touched = new Set<C2Need>();
          offerSymbol(rcTf, s.symbol, s.kind, daily, m15, needs, sessions, stats, touched);
          db.transaction(() => {
            for (const nd of touched) {
              del.run(runId, nd.tbl, nd.id);
              for (const tier of MATCH_TIERS) {
                nd.tiers[tier].forEach((sl, i) => ins.run(runId, nd.tbl, nd.id, tier, i, sl.priority, sl.out.symbol, sl.out.entryTime, sl.out.limit, sl.out.rNet, sl.out.rGross, sl.out.mfeR, sl.out.maeR, sl.out.bars, sl.out.exitReason, sl.out.emaDist, sl.out.exitDate));
              }
              nd.dirty = false;
            }
            markSymbolDone(db, runId, pass, s.symbol, s.kind, Date.now() - ts, { offered: stats.offered - before.offered, simulated: stats.simulated - before.simulated, filled: stats.filled - before.filled });
          })();
          k++;
          if (k % 100 === 0 || Date.now() - ts > 20_000) log(`  c2 ${pool} ${tf} ${done2.size + k}/${members.length} ${s.symbol}: ${stats.simulated} simulated, ${stats.filled} filled (${((Date.now() - tG) / 1000).toFixed(0)} s)`);
          await yieldNow();
        }
        let matched = 0;
        for (const nd of byId.values()) { const m = nd.matched(); if (m) { matched++; matchedByTier[m.tier]++; } }
        log(`  C2 ${pool} ${tf}: ${matched} of ${byId.size} matched, ${((Date.now() - tG) / 1000).toFixed(1)} s`);
        needsTotal += byId.size;
        cellsTotal += needs.size;
      }
    }
    const matchedTotal = matchedByTier[1] + matchedByTier[2] + matchedByTier[3];
    const counts = {
      symbols: symbols.length,
      c2: { ...stats, needs: needsTotal, cells: cellsTotal, matched: matchedTotal, matchedByTier },
      seconds: { trades: (tC2 - tPass) / 1000, c2: (Date.now() - tC2) / 1000 },
    };
    db.prepare("UPDATE rt_runs SET status = 'done', pass = 'done', finished_at = ?, counts = ? WHERE id = ?").run(new Date().toISOString(), JSON.stringify(counts), runId);
    log(`  done: C2 ${stats.offered} offers, ${stats.simulated} simulated, ${stats.filled} filled; ${matchedTotal} of ${needsTotal} family trades matched (tiers 1/2/3: ${matchedByTier[1]}/${matchedByTier[2]}/${matchedByTier[3]})`);
    return { runId, status: 'done', resumed, counts };
  } catch (e) {
    db.prepare("UPDATE rt_runs SET status = 'failed', error = ? WHERE id = ?").run(String((e as Error).stack ?? e), runId);
    throw e;
  }
}
