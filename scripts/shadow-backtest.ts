/**
 * Replay the Shadow Trade Engine's bracket rules over the idea_bars cache —
 * the same scanners and the same simulator, resolved at bar level (the
 * engine's reconciliation path). One bracket per (ticker, setup, period)
 * from the first night it fires, so the sample matches what arming would
 * have produced; the nightly TOP_N budget is NOT applied (every hit trades),
 * which is deliberate — the score has shown no ranking power, and the point
 * is expectancy per setup, not per budget slot.
 *
 * Both sides are always replayed regardless of SHADOW.LONG_ONLY so the
 * long-vs-short comparison that motivated it stays visible.
 *
 *   npx tsx scripts/shadow-backtest.ts [from] [to] [--limit N] [--out file.json]
 *   npx tsx scripts/shadow-backtest.ts --report file.json   # re-print tables only
 *
 * Read-only against the DB. Takes several minutes over the full universe.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { tenEmaTag, tenEmaTagWeekly, tenEmaTagMonthly } from '../src/ideas/setups/ten-ema';
import { applyBarToArmed, applyBarToOpen, BracketPlan } from '../src/shadow/simulator';
import { isoWeekFriday, isoWeekId, monthEnd, monthId } from '../src/util/market-hours';
import type { DailyBar } from '../src/ideas/types';

interface Trade {
  ticker: string;
  setup: string;
  side: 'long' | 'short';
  scanDate: string;
  fillDate: string;
  exitDate: string | null;
  r: number;
  reason: string;
  entryKind: 'stop' | 'limit';
  score: number;
}

// ── args ──
const argv = process.argv.slice(2);
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const positional = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
const REPORT_ONLY = flag('--report');
const SCAN_FROM = positional[0] ?? '2024-01-01';
const SCAN_TO = positional[1] ?? '2099-12-31';
const TICKER_LIMIT = Number(flag('--limit') ?? 0);
const OUT = flag('--out');
const MAX_HOLD = 60; // bars; then mark at the close
const WARMUP_BARS = 260; // scanner needs ~a year of history before its first look
const LIVE_FROM = '2026-07-22'; // first shadow-engine session

if (REPORT_ONLY) {
  report(JSON.parse(fs.readFileSync(REPORT_ONLY, 'utf8')) as Trade[]);
  process.exit(0);
}

// ── replay ──
const dbPath = process.env.DB_PATH ?? path.resolve(__dirname, '../data/portfolio.db');
const db = new Database(dbPath, { readonly: true });
let symbols = (db.prepare('SELECT DISTINCT symbol FROM idea_bars ORDER BY symbol').all() as { symbol: string }[]).map((r) => r.symbol);
if (TICKER_LIMIT) symbols = symbols.slice(0, TICKER_LIMIT);
const barsStmt = db.prepare(
  'SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date >= ? ORDER BY date',
);
// Enough history before SCAN_FROM for the warm-up window.
const historyFrom = new Date(Date.parse(SCAN_FROM) - 600 * 86_400_000).toISOString().slice(0, 10);

const trades: Trade[] = [];
let scans = 0;

function simulate(
  ticker: string, setup: string, plan: BracketPlan, bars: DailyBar[], i: number,
  expiresOn: string, scanDate: string, score: number,
): void {
  const riskPlanned = Math.abs(plan.entry - plan.stop);
  const push = (fillDate: string, fill: number, exit: number, exitDate: string | null, reason: string) => {
    const pnl = plan.side === 'long' ? exit - fill : fill - exit;
    trades.push({
      ticker, setup, side: plan.side, scanDate, fillDate, exitDate,
      r: pnl / riskPlanned, reason, entryKind: plan.entryKind, score,
    });
  };
  let fill: number | null = null;
  let fillDate = '';
  for (let j = i + 1; j < bars.length; j++) {
    const bar = bars[j];
    if (fill === null) {
      // Daily tags get exactly the next session; HTF tags any bar in their period.
      const eligible = setup === 'ten-ema-tag' ? j === i + 1 : bar.date <= expiresOn;
      if (!eligible) return; // expired unfilled
      const t = applyBarToArmed(plan, bar);
      if (t.kind === 'none') continue;
      fill = t.fillPrice;
      fillDate = bar.date;
      if (t.kind === 'fill-exit') {
        push(fillDate, fill, t.exitPrice, bar.date, t.reason);
        return;
      }
      continue;
    }
    const t = applyBarToOpen(plan, bar, true);
    if (t.kind === 'exit') {
      push(fillDate, fill, t.exitPrice, bar.date, t.reason);
      return;
    }
    if (j - i > MAX_HOLD) {
      push(fillDate, fill, bar.close, null, 'mark');
      return;
    }
  }
  if (fill !== null) push(fillDate, fill, bars[bars.length - 1].close, null, 'open');
}

function sideOf(stats: Record<string, unknown>): 'long' | 'short' {
  const d = stats['direction'];
  return d === 'long' || d === 'short' ? d : stats['side'] === 'above' ? 'long' : 'short';
}

const t0 = Date.now();
for (const sym of symbols) {
  const bars = barsStmt.all(sym, historyFrom) as DailyBar[];
  if (bars.length < WARMUP_BARS + 40) continue;
  const seenPeriod = new Set<string>();
  for (let i = WARMUP_BARS; i < bars.length; i++) {
    const d = bars[i].date;
    if (d < SCAN_FROM || d > SCAN_TO) continue;
    const slice = bars.slice(0, i + 1);
    scans++;
    const daily = tenEmaTag.scan(sym, slice);
    if (daily && daily.levels.entry !== null && daily.levels.stop !== null && daily.levels.target !== null) {
      simulate(sym, 'ten-ema-tag', {
        side: sideOf(daily.stats), entryKind: 'stop',
        entry: daily.levels.entry, stop: daily.levels.stop, target: daily.levels.target,
      }, bars, i, d, d, daily.score);
    }
    for (const [scanner, tf] of [[tenEmaTagWeekly, 'weekly'], [tenEmaTagMonthly, 'monthly']] as const) {
      const hit = scanner.scan(sym, slice);
      if (!hit) continue;
      const periodId = tf === 'weekly' ? isoWeekId(d) : monthId(d);
      const expiresOn = tf === 'weekly' ? isoWeekFriday(d) : monthEnd(d);
      const side = sideOf(hit.stats);
      const l = hit.levels;
      const baseKey = `${tf}|${periodId}`;
      if (!seenPeriod.has(baseKey) && l.entry !== null && l.stop !== null && l.target !== null) {
        seenPeriod.add(baseKey);
        simulate(sym, `ten-ema-tag-${tf}`, { side, entryKind: 'limit', entry: l.entry, stop: l.stop, target: l.target }, bars, i, expiresOn, d, hit.score);
      }
      const cl = hit.levelsConfirm;
      const cKey = `${tf}-confirm|${periodId}`;
      if (cl && !seenPeriod.has(cKey) && cl.entry !== null && cl.stop !== null && cl.target !== null) {
        seenPeriod.add(cKey);
        simulate(sym, `ten-ema-tag-${tf}-confirm`, { side, entryKind: 'stop', entry: cl.entry, stop: cl.stop, target: cl.target }, bars, i, expiresOn, d, hit.score);
      }
    }
  }
}
console.error(`scanned ${symbols.length} symbols, ${scans} scan-days, ${trades.length} trades in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify(trades));
  console.error(`wrote ${OUT}`);
}
report(trades);

// ── report ──
function report(rows: Trade[]): void {
  const half = (d: string) => `${d.slice(0, 4)}-H${+d.slice(5, 7) <= 6 ? 1 : 2}`;
  const bucket = (s: number) => (s >= 90 ? '90+' : s >= 80 ? '80-89' : s >= 70 ? '70-79' : '<70');
  section('By setup × side', rows, (t) => `${t.setup} ${t.side}`);
  section('Pooled by half-year × side', rows, (t) => `${half(t.scanDate)} ${t.side}`);
  section('Longs by score bucket', rows.filter((t) => t.side === 'long'), (t) => bucket(t.score));
  section(`Live window (≥ ${LIVE_FROM}) by setup × side`, rows.filter((t) => t.scanDate >= LIVE_FROM), (t) => `${t.setup} ${t.side}`);
}

function section(title: string, rows: Trade[], key: (t: Trade) => string): void {
  const groups = new Map<string, Trade[]>();
  for (const t of rows) {
    const k = key(t);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(t);
  }
  const cols = ['group', 'n', 'win%', 'avgR', 'sumR', 'targets', 'stops', 'mark/open'];
  const lines = [...groups.keys()].sort().map((k) => {
    const g = groups.get(k)!;
    const n = g.length;
    const wins = g.filter((t) => t.r > 0).length;
    const sumR = g.reduce((a, t) => a + t.r, 0);
    const tgt = g.filter((t) => t.reason === 'target').length;
    const stp = g.filter((t) => t.reason === 'stop').length;
    return [k, n, Math.round((wins / n) * 100), (sumR / n).toFixed(2), sumR.toFixed(0), tgt, stp, n - tgt - stp].map(String);
  });
  const w = cols.map((c, i) => Math.max(c.length, ...lines.map((l) => l[i].length)));
  console.log(`\n## ${title}\n`);
  console.log(cols.map((c, i) => c.padEnd(w[i])).join(' | '));
  console.log(w.map((n) => '-'.repeat(n)).join('-+-'));
  for (const l of lines) console.log(l.map((v, i) => v.padEnd(w[i])).join(' | '));
}
