/**
 * Read-only check of idea_bars for steps a split TradeStation adjusted after
 * the bars were stored would leave (src/ideas/bars.ts heals them since
 * 2026-11-25), and for prices that can't be right:
 *
 *  - split: a one-session close-to-close move whose size is a split ratio of
 *    2 or more within 6% (previous close ÷ close = 3 reads as a missed 3:1
 *    split, 0.1 as a missed 1:10 reverse split; splitRatioOf in
 *    src/ideas/series-heal.ts). 6%, not the heal log's 2%, because the step
 *    also carries that session's move (XP's 2:1 on 2026-10-26 reads ×0.517,
 *    ITA's 3:1 on 10-29 ×0.344). Odd small ratios (3:2, 4:3, 5:4 and their
 *    inverses) are left out here: a −33% or +25% day is an ordinary move, and
 *    on the live bars they matched ~3,400 sessions (2026-11-25). The heal's own
 *    compare (stored vs refetched on the same date, no market move in between)
 *    still names them;
 *  - outlier: any other one-session move above 2.2× or below 0.45×. Some are
 *    real (biotech readouts), some splits with a move on top, some bad prints;
 *  - non-positive: a bar with an open, high, low or close ≤ 0.
 *
 * Each step carries the open's gap and the volume either side as context (a
 * missed N:1 split multiplies the share volume by about N). Only the heal's
 * refetch can say which steps were splits: scripts/repair-split-hits.ts acts
 * only on steps a logged heal confirms. Run this BEFORE the heal (the first
 * scan after the heal ships rewrites every series that differs) and keep the
 * JSON: it's the repair's input. After the heal it should come back clean of
 * split steps.
 *
 *   npx tsx scripts/find-split-steps.ts [--db path] [--out steps.json] [--symbol SOXX,MTUM] [--from 2026-01-01] [--futures]
 *
 * Opens the database read-only; never writes to it.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { splitLabel, splitRatioOf } from '../src/ideas/series-heal';
import type { NonPositive, SplitStep, StepsFile } from '../src/ideas/split-repair';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const OUT = arg('--out');
const FROM = arg('--from') ?? '';
const ONLY = arg('--symbol')?.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) ?? null;
const FUTURES = argv.includes('--futures');
const OUTLIER_UP = 2.2;
const OUTLIER_DOWN = 0.45;
const VOLUME_SPAN = 5;
/** Split ratios this small (either way) are ordinary one-day moves; only ×2 / ÷2 and beyond count as split steps. */
const MIN_STEP_SPLIT = 2;
/** How far a step may sit from the split ratio: the split plus that session's own move. */
const STEP_SLACK = 0.06;

interface Bar { date: string; open: number; high: number; low: number; close: number; volume: number }

function median(xs: number[]): number | null {
  const v = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = v.length >> 1;
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

function stepsOf(symbol: string, bars: Bar[]): { steps: SplitStep[]; bad: NonPositive | null } {
  const steps: SplitStep[] = [];
  const badDates: string[] = [];
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (![b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0)) badDates.push(b.date);
    if (i === 0) continue;
    const p = bars[i - 1];
    if (!(p.close > 0) || !(b.close > 0) || b.date < FROM) continue;
    const ratio = b.close / p.close;
    const near = splitRatioOf(p.close, b.close, STEP_SLACK);
    const isSplit = typeof near === 'number' && (near >= MIN_STEP_SPLIT - 1e-9 || near <= 1 / MIN_STEP_SPLIT + 1e-9);
    if (!isSplit && ratio <= OUTLIER_UP && ratio >= OUTLIER_DOWN) continue;
    const before = median(bars.slice(Math.max(0, i - VOLUME_SPAN), i).map((x) => x.volume));
    const after = median(bars.slice(i, i + VOLUME_SPAN).map((x) => x.volume));
    const volumeRatio = before && after ? after / before : null;
    steps.push({
      symbol,
      date: b.date,
      prevDate: p.date,
      prevClose: p.close,
      close: b.close,
      ratio: Number(ratio.toFixed(6)),
      kind: isSplit ? 'split' : 'outlier',
      split: isSplit ? splitLabel(near) : null,
      splitRatio: isSplit ? (near as number) : null,
      gapRatio: b.open > 0 ? Number((p.close / b.open).toFixed(6)) : null,
      volumeRatio: volumeRatio === null ? null : Number(volumeRatio.toFixed(3)),
      volumeAgrees: volumeRatio === null ? null : Math.abs(Math.log(volumeRatio * ratio)) <= Math.log(1.6),
    });
  }
  const bad = badDates.length
    ? { symbol, count: badDates.length, first: badDates[0], last: badDates[badDates.length - 1], dates: badDates.slice(0, 20) }
    : null;
  return { steps, bad };
}

function main(): void {
  const dbPath = path.resolve(arg('--db') ?? process.env.DB_PATH ?? './data/portfolio.db');
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const symbols = (db.prepare('SELECT DISTINCT symbol FROM idea_bars ORDER BY symbol').all() as { symbol: string }[])
      .map((r) => r.symbol)
      .filter((s) => (FUTURES || !s.startsWith('/')) && (!ONLY || ONLY.includes(s)));
    const stmt = db.prepare('SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? ORDER BY date');
    const steps: SplitStep[] = [];
    const nonPositive: NonPositive[] = [];
    let barsScanned = 0;
    for (const s of symbols) {
      const bars = stmt.all(s) as Bar[];
      barsScanned += bars.length;
      const r = stepsOf(s, bars);
      steps.push(...r.steps);
      if (r.bad) nonPositive.push(r.bad);
    }

    const bySymbol: StepsFile['bySymbol'] = {};
    for (const st of steps) (bySymbol[st.symbol] ??= { steps: [], nonPositive: 0 }).steps.push(st.date);
    for (const np of nonPositive) (bySymbol[np.symbol] ??= { steps: [], nonPositive: 0 }).nonPositive = np.count;
    const file: StepsFile = {
      generatedAt: new Date().toISOString(),
      db: dbPath,
      from: FROM || null,
      symbolsScanned: symbols.length,
      barsScanned,
      thresholds: { splitSlackPct: STEP_SLACK * 100, minStepSplit: MIN_STEP_SPLIT, outlierUp: OUTLIER_UP, outlierDown: OUTLIER_DOWN },
      summary: {
        symbolsWithSteps: new Set(steps.map((x) => x.symbol)).size,
        split: steps.filter((x) => x.kind === 'split').length,
        outlier: steps.filter((x) => x.kind === 'outlier').length,
        nonPositiveSymbols: nonPositive.length,
      },
      steps,
      nonPositive,
      bySymbol,
    };

    console.log(`${dbPath}: ${symbols.length} symbols, ${barsScanned} bars${FROM ? ` (steps from ${FROM})` : ''}`);
    console.log(`steps: ${file.summary.split} near a split ratio, ${file.summary.outlier} other moves beyond ${OUTLIER_UP}× / ${OUTLIER_DOWN}×, on ${file.summary.symbolsWithSteps} symbols`);
    const row = (x: SplitStep) =>
      `  ${x.symbol.padEnd(9)} ${x.date}  ${String(x.prevClose).padStart(10)} → ${String(x.close).padEnd(10)} ×${x.ratio.toFixed(3).padEnd(8)} ` +
      `${(x.split ?? '').padEnd(6)} gap ${x.gapRatio?.toFixed(2) ?? '—'}  vol ×${x.volumeRatio?.toFixed(2) ?? '—'}${x.volumeAgrees ? ' (agrees)' : ''}`;
    const splits = steps.filter((x) => x.kind === 'split');
    if (splits.length) console.log(`\nnear a split ratio (${splits.length}):\n${splits.map(row).join('\n')}`);
    const outliers = steps.filter((x) => x.kind === 'outlier');
    if (outliers.length) console.log(`\noutliers (${outliers.length}):\n${outliers.map(row).join('\n')}`);
    if (nonPositive.length) {
      console.log(`\nnon-positive prices (${nonPositive.length} symbols):`);
      for (const np of nonPositive) console.log(`  ${np.symbol.padEnd(9)} ${np.count} bar(s), ${np.first} … ${np.last}`);
    }
    if (OUT) {
      fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
      fs.writeFileSync(OUT, JSON.stringify(file, null, 2));
      console.log(`\nwrote ${path.resolve(OUT)}`);
    }
  } finally {
    db.close();
  }
}

main();
