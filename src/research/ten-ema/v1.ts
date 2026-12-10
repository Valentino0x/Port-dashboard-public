/**
 * The old (v1) rules through the harness, for the parity check against
 * scripts/shadow-backtest.ts (tests/research-harness.test.ts).
 *
 * The v1 rules are the Idea Engine's ten-ema-tag scanners and the Shadow
 * Book's bracket simulator (stop or band-edge limit entries, fixed stop and
 * target), not the strategy of src/strategies/ten-ema: so this replays
 * them with the same functions shadow-backtest.ts calls (tenEmaTag /
 * tenEmaTagWeekly / tenEmaTagMonthly scan, applyBarToArmed / applyBarToOpen),
 * the same warm-up, history window, one bracket per (setup, period) and
 * 60-bar mark, but fed the way the harness feeds everything: symbol by
 * symbol from a CalibrationSource, rows written to study.db's rt_lite
 * (set 'v1', variant = the setup) with a checkpoint per symbol. What the
 * check proves is therefore the harness's plumbing — the bar source, the
 * symbol streaming, the storage and read-back — on a known answer, not the
 * v1 logic itself (which is the same code on both sides).
 */
import type Database from 'better-sqlite3';
import { tenEmaTag, tenEmaTagMonthly, tenEmaTagWeekly } from '../../ideas/setups/ten-ema';
import type { DailyBar } from '../../ideas/types';
import { applyBarToArmed, applyBarToOpen, type BracketPlan } from '../../shadow/simulator';
import { isoWeekFriday, isoWeekId, monthEnd, monthId } from '../../util/market-hours';
import type { CalibrationSource } from './calibrate';
import { doneSymbols, insertTrades, markSymbolDone } from './results-db';

export interface V1Trade {
  ticker: string;
  setup: string;
  side: 'long' | 'short';
  scanDate: string;
  fillDate: string;
  exitDate: string | null;
  r: number;
  reason: string;
  entryKind: 'stop' | 'limit';
  /** The scanner's score (replayV1 only; not stored). */
  score?: number;
}

const MAX_HOLD = 60;
const WARMUP_BARS = 260;

function sideOf(stats: Record<string, unknown>): 'long' | 'short' {
  const d = stats['direction'];
  return d === 'long' || d === 'short' ? d : stats['side'] === 'above' ? 'long' : 'short';
}

/** shadow-backtest.ts's replay of one ticker over [from, to]. */
export function replayV1(ticker: string, all: DailyBar[], from: string, to: string): V1Trade[] {
  const historyFrom = new Date(Date.parse(from) - 600 * 86_400_000).toISOString().slice(0, 10);
  const bars = all.filter((b) => b.date >= historyFrom);
  const trades: V1Trade[] = [];
  if (bars.length < WARMUP_BARS + 40) return trades;
  const simulate = (setup: string, plan: BracketPlan, i: number, expiresOn: string, scanDate: string, score: number) => {
    const risk = Math.abs(plan.entry - plan.stop);
    const push = (fillDate: string, fill: number, exit: number, exitDate: string | null, reason: string) => {
      const pnl = plan.side === 'long' ? exit - fill : fill - exit;
      trades.push({ ticker, setup, side: plan.side, scanDate, fillDate, exitDate, r: pnl / risk, reason, entryKind: plan.entryKind, score });
    };
    let fill: number | null = null;
    let fillDate = '';
    for (let j = i + 1; j < bars.length; j++) {
      const bar = bars[j];
      if (fill === null) {
        const eligible = setup === 'ten-ema-tag' ? j === i + 1 : bar.date <= expiresOn;
        if (!eligible) return;
        const t = applyBarToArmed(plan, bar);
        if (t.kind === 'none') continue;
        fill = t.fillPrice;
        fillDate = bar.date;
        if (t.kind === 'fill-exit') { push(fillDate, fill, t.exitPrice, bar.date, t.reason); return; }
        continue;
      }
      const t = applyBarToOpen(plan, bar, true);
      if (t.kind === 'exit') { push(fillDate, fill, t.exitPrice, bar.date, t.reason); return; }
      if (j - i > MAX_HOLD) { push(fillDate, fill, bar.close, null, 'mark'); return; }
    }
    if (fill !== null) push(fillDate, fill, bars[bars.length - 1].close, null, 'open');
  };
  const seen = new Set<string>();
  for (let i = WARMUP_BARS; i < bars.length; i++) {
    const d = bars[i].date;
    if (d < from || d > to) continue;
    const slice = bars.slice(0, i + 1);
    const daily = tenEmaTag.scan(ticker, slice);
    if (daily && daily.levels.entry !== null && daily.levels.stop !== null && daily.levels.target !== null) {
      simulate('ten-ema-tag', { side: sideOf(daily.stats), entryKind: 'stop', entry: daily.levels.entry, stop: daily.levels.stop, target: daily.levels.target }, i, d, d, daily.score);
    }
    for (const [scanner, tf] of [[tenEmaTagWeekly, 'weekly'], [tenEmaTagMonthly, 'monthly']] as const) {
      const hit = scanner.scan(ticker, slice);
      if (!hit) continue;
      const periodId = tf === 'weekly' ? isoWeekId(d) : monthId(d);
      const expiresOn = tf === 'weekly' ? isoWeekFriday(d) : monthEnd(d);
      const side = sideOf(hit.stats);
      const l = hit.levels;
      const baseKey = `${tf}|${periodId}`;
      if (!seen.has(baseKey) && l.entry !== null && l.stop !== null && l.target !== null) {
        seen.add(baseKey);
        simulate(`ten-ema-tag-${tf}`, { side, entryKind: 'limit', entry: l.entry, stop: l.stop, target: l.target }, i, expiresOn, d, hit.score);
      }
      const cl = hit.levelsConfirm;
      const cKey = `${tf}-confirm|${periodId}`;
      if (cl && !seen.has(cKey) && cl.entry !== null && cl.stop !== null && cl.target !== null) {
        seen.add(cKey);
        simulate(`ten-ema-tag-${tf}-confirm`, { side, entryKind: 'stop', entry: cl.entry, stop: cl.stop, target: cl.target }, i, expiresOn, d, hit.score);
      }
    }
  }
  return trades;
}

/**
 * The v1 replay through the harness: every stock / ETF of the source, one at
 * a time, written to rt_lite under `runId` with a checkpoint per symbol;
 * returns the trades read back from study.db.
 */
export function runV1(db: Database.Database, runId: number, source: CalibrationSource, from: string, to: string): V1Trade[] {
  const done = doneSymbols(db, runId, 'v1');
  for (const s of source.symbols().filter((x) => x.kind === 'stock' || x.kind === 'etf')) {
    if (done.has(s.symbol)) continue;
    const t0 = Date.now();
    const trades = replayV1(s.symbol, source.daily(s.symbol), from, to);
    db.transaction(() => {
      insertTrades(db, 'rt_lite', trades.map((t) => ({
        run_id: runId, set_name: 'v1', variant: t.setup, pool: s.kind, symbol: t.ticker, tf: 'D', side: t.side, sample: 'v1',
        // month holds the scan date here (a full date: the v1 rows are only ever read back by runV1).
        year: Number(t.scanDate.slice(0, 4)), month: t.scanDate, entry_date: t.fillDate, exit_date: t.exitDate,
        r_net: t.r, mfe_r: null, mae_r: null, bars: null, ordinal: null, tsf: null, htf3: null, elig: null, exit_reason: t.reason,
      })));
      markSymbolDone(db, runId, 'v1', s.symbol, s.kind, Date.now() - t0, { trades: trades.length });
    })();
  }
  return (db.prepare("SELECT * FROM rt_lite WHERE run_id = ? AND set_name = 'v1' ORDER BY id").all(runId) as Record<string, unknown>[]).map((r) => {
    const setup = String(r.variant);
    return {
      ticker: String(r.symbol), setup, side: r.side as 'long' | 'short', scanDate: String(r.month), fillDate: String(r.entry_date),
      exitDate: (r.exit_date as string | null) ?? null, r: r.r_net as number, reason: String(r.exit_reason),
      entryKind: setup === 'ten-ema-tag' || setup.endsWith('-confirm') ? 'stop' : 'limit',
    };
  });
}
