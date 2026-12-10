/**
 * One-off repair for the 10 EMA tag direction defect (fixed 2026-10-19).
 * Until then the scanner took a tag's direction from the touch bar's close
 * vs the EMA. A touch sits on the EMA, so that is close to a coin flip: a
 * stock that fell for weeks, rallied, and closed a cent above its falling
 * EMA was called a pullback long. The rule is the side the streak ran on,
 * i.e. the 10 EMA's slope into the tag (src/ideas/setups/ten-ema.ts). About
 * a third of tag hits since 2026-07-22 had the wrong direction, and the
 * Shadow Book armed brackets on that side.
 *
 *   npx tsx scripts/repair-tag-direction.ts           # dry run: report only
 *   npx tsx scripts/repair-tag-direction.ts --apply   # back up, then write
 *
 * --apply refuses while the backend (or its idle VS Code task) or a CLI scan
 * is running against the database (stop it first).
 * Idempotent: a second run finds nothing to change.
 *
 * Idea hits: every 10 EMA tag hit is re-scanned by the fixed scanner on the
 * bars up to its scan date (the nightly scan's window). Where the direction
 * flips, its stats, levels and score are replaced (plus a 'direction
 * corrected' stat), and its memo, X thread and workup get a warning line at
 * the top; memo/workup files already under memos/ are rewritten to match.
 * Hits whose direction holds are left exactly as they are.
 *
 * Shadow Book: every row whose side disagrees with the corrected direction
 * of its scan night is voided (voidTrades): kept for the record, out of
 * every stat, never watched again.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { env } from '../src/config/env';
import { closeDb, getDb } from '../src/db/schema';
import type { HitRow } from '../src/db/ideas';
import { voidTrades, type ShadowTradeRow } from '../src/db/shadow-trades';
import { hitFilePaths, writeHitMemoFile, writeWorkupFile } from '../src/ideas/scanner';
import { getSetup } from '../src/ideas/setups';
import { tagDirection } from '../src/ideas/setups/ten-ema';
import { dbUsers, findBackend } from '../src/transfer/procs';
import type { DailyBar, SetupHit } from '../src/ideas/types';

const APPLY = process.argv.includes('--apply');
const FIX_DATE = '2026-10-19';
const BARS_FOR_SCAN = 1400; // the nightly scan's window (src/ideas/scanner.ts)
const TAG_KEYS = ['ten-ema-tag', 'ten-ema-tag-weekly', 'ten-ema-tag-monthly'];
const MARK = '> **Direction corrected';
const VOID_REASON = `wrong side: direction came from the tag bar's close instead of the 10 EMA's slope (fixed ${FIX_DATE})`;

type Dir = 'long' | 'short';
type Tf = 'daily' | 'weekly' | 'monthly';

const tfOf = (setupKey: string): Tf =>
  setupKey.startsWith('ten-ema-tag-weekly') ? 'weekly' : setupKey.startsWith('ten-ema-tag-monthly') ? 'monthly' : 'daily';

function warning(was: Dir, now: Dir): string {
  const slope = now === 'short' ? 'falling' : 'rising';
  return `${MARK} ${FIX_DATE}:** drafted as a ${was.toUpperCase()}, but the 10 EMA was ${slope} into this tag, ` +
    `so the setup is a ${now.toUpperCase()} (the trade follows the EMA's slope). ` +
    "The direction and levels below are superseded; the hit's stats show the corrected plan.";
}

const flag = (text: string | null, was: Dir, now: Dir): string | null =>
  text == null || text.startsWith(MARK) ? text : `${warning(was, now)}\n\n${text}`;

/**
 * What would write next to this repair: the backend, or a CLI scan holding
 * the database. Found from the process tree, not an HTTP probe — a backend
 * mid-scan blocks its event loop for seconds and wouldn't answer one, yet
 * its scan still upserts hits (with the old rule, if it runs older code).
 */
function dbWriters(dbPath: string): string[] {
  const root = path.resolve(__dirname, '..');
  const backend = findBackend(root);
  const exclude = new Set((backend?.tree ?? []).map((p) => p.pid));
  return [
    ...(backend ? ['the dashboard backend (or its idle VS Code task)'] : []),
    ...dbUsers(root, dbPath, exclude).blocking.map((u) => u.what),
  ];
}

interface Flip { hit: HitRow; was: Dir; now: Dir; fresh: SetupHit }

async function main(): Promise<void> {
  const dbPath = path.resolve(env.DB_PATH);
  if (APPLY) {
    const writers = dbWriters(dbPath);
    if (writers.length) {
      console.error(`Stop these first, then re-run with --apply:\n${writers.map((w) => `  - ${w}`).join('\n')}`);
      process.exit(1);
    }
    // Back up before getDb() runs any migration, so the copy is the pristine DB.
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const backup = path.join(path.dirname(dbPath), `pre-direction-fix-${stamp}.db`);
    const raw = new Database(dbPath, { fileMustExist: true });
    raw.prepare('VACUUM INTO ?').run(backup);
    raw.close();
    console.log(`backup: ${backup}`);
  }

  // A dry run reads through its own read-only handle: getDb() would migrate.
  const db = APPLY ? getDb() : new Database(dbPath, { readonly: true, fileMustExist: true });
  const done = () => (APPLY ? closeDb() : db.close());
  const barsStmt = db.prepare(
    'SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = ? AND date <= ? ORDER BY date DESC LIMIT ?',
  );
  const barsAsOf = (ticker: string, date: string): DailyBar[] | null => {
    const bars = (barsStmt.all(ticker, date, BARS_FOR_SCAN) as DailyBar[]).reverse();
    // The scan only ever ran on a symbol whose newest bar was the scan date.
    return bars.length > 0 && bars[bars.length - 1].date === date ? bars : null;
  };

  // ── Idea hits ──
  const hits = db
    .prepare(`SELECT * FROM idea_hits WHERE setup_key IN (${TAG_KEYS.map(() => '?').join(',')}) ORDER BY scan_date, id`)
    .all(...TAG_KEYS) as HitRow[];
  const flips: Flip[] = [];
  const unresolvedHits: string[] = [];
  for (const hit of hits) {
    const stats = (JSON.parse(hit.stats_json) as { stats?: Record<string, unknown> }).stats ?? {};
    const d = stats['direction'];
    const was: Dir = d === 'long' || d === 'short' ? d : stats['side'] === 'above' ? 'long' : 'short';
    const setup = getSetup(hit.setup_key)!;
    const bars = barsAsOf(hit.ticker, hit.scan_date);
    const fresh = bars && bars.length >= setup.minBars ? setup.scan(hit.ticker, bars) : null;
    if (!fresh) {
      unresolvedHits.push(`${hit.scan_date} ${hit.ticker} ${hit.setup_key}`);
      continue;
    }
    const now = fresh.stats['direction'] as Dir;
    if (now !== was) flips.push({ hit, was, now, fresh });
  }

  // ── Shadow Book ── (runs on the corrected direction of each row's scan night)
  const rows = db
    .prepare("SELECT * FROM shadow_trades WHERE status != 'void' AND setup_key LIKE 'ten-ema-tag%' ORDER BY id")
    .all() as ShadowTradeRow[];
  const toVoid: ShadowTradeRow[] = [];
  const unresolvedRows: string[] = [];
  for (const row of rows) {
    const bars = barsAsOf(row.ticker, row.scan_date);
    const dir = bars ? tagDirection(bars, tfOf(row.setup_key)) : null;
    if (!dir) {
      unresolvedRows.push(`#${row.id} ${row.scan_date} ${row.ticker} ${row.setup_key} ${row.side} ${row.status}`);
      continue;
    }
    if (dir !== row.side) toVoid.push(row);
  }

  // ── Report ──
  const count = <T>(xs: T[], key: (x: T) => string) => {
    const m: Record<string, number> = {};
    for (const x of xs) m[key(x)] = (m[key(x)] ?? 0) + 1;
    return m;
  };
  console.log(`\nidea hits: ${hits.length} tag hits, ${flips.length} flip direction, ${unresolvedHits.length} could not be re-scanned`);
  console.table(count(flips, (f) => `${f.hit.setup_key} ${f.was}→${f.now}`));
  const memoFlips = flips.filter((f) => f.hit.memo_md || f.hit.thread_md || f.hit.workup_md);
  console.log(`hits with a memo / thread / workup to flag: ${memoFlips.length}`);
  if (unresolvedHits.length) console.log('  not re-scannable (no bar on the scan date, or the tag no longer reproduces):', unresolvedHits.slice(0, 20).join('; '), unresolvedHits.length > 20 ? '…' : '');

  console.log(`\nshadow rows: ${rows.length} checked, ${toVoid.length} to void, ${unresolvedRows.length} undetermined`);
  console.table(count(toVoid, (r) => `${r.setup_key} ${r.side} ${r.status}`));
  const live = toVoid.filter((r) => r.status === 'open' || r.status === 'armed');
  console.log(`open/armed among them (${live.length}): ${live.map((r) => `${r.ticker} ${r.side} ${r.status}`).join(', ')}`);
  if (unresolvedRows.length) console.log('  undetermined (kept as is):', unresolvedRows.join('; '));

  const voidIds = new Set(toVoid.map((r) => r.id));
  const closed = rows.filter((r) => r.status === 'closed');
  const kept = closed.filter((r) => !voidIds.has(r.id));
  const summary = (xs: ShadowTradeRow[]) => {
    const n = xs.length;
    const sum = xs.reduce((a, r) => a + (r.r_multiple ?? 0), 0);
    const wins = xs.filter((r) => (r.r_multiple ?? 0) > 0).length;
    return n ? `${n} trades, avg ${(sum / n).toFixed(2)}R, win ${Math.round((wins / n) * 100)}%, total ${sum.toFixed(1)}R` : '0 trades';
  };
  console.log('\nclosed-trade expectancy, all → after voiding:');
  for (const key of [...new Set(closed.map((r) => r.setup_key))].sort()) {
    for (const side of ['long', 'short'] as const) {
      const all = closed.filter((r) => r.setup_key === key && r.side === side);
      if (!all.length) continue;
      console.log(`  ${`${key} ${side}`.padEnd(36)} ${summary(all).padEnd(48)} → ${summary(kept.filter((r) => r.setup_key === key && r.side === side))}`);
    }
  }
  console.log(`  ${'overall'.padEnd(36)} ${summary(closed).padEnd(48)} → ${summary(kept)}`);

  if (!APPLY) {
    console.log('\ndry run: nothing written. Re-run with --apply (dashboard stopped) to write.');
    done();
    return;
  }

  // ── Write ──
  const updateHit = db.prepare(
    'UPDATE idea_hits SET score = ?, stats_json = ?, memo_md = ?, thread_md = ?, workup_md = ? WHERE id = ?',
  );
  db.transaction(() => {
    for (const { hit, was, now, fresh } of flips) {
      const statsJson = JSON.stringify({
        stats: { ...fresh.stats, 'direction corrected': `${FIX_DATE} (was ${was})` },
        levels: fresh.levels,
        levelsConfirm: fresh.levelsConfirm ?? null,
      });
      updateHit.run(fresh.score, statsJson, flag(hit.memo_md, was, now), flag(hit.thread_md, was, now), flag(hit.workup_md, was, now), hit.id);
    }
  })();
  const voided = voidTrades([...voidIds], VOID_REASON);

  let files = 0;
  const getHit = db.prepare('SELECT * FROM idea_hits WHERE id = ?');
  for (const { hit } of memoFlips) {
    const row = getHit.get(hit.id) as HitRow;
    const p = hitFilePaths(row);
    if (row.memo_md && fs.existsSync(p.memo)) { writeHitMemoFile(row); files++; }
    if (row.workup_md && fs.existsSync(p.workup)) { writeWorkupFile(row); files++; }
  }
  console.log(`\nwrote: ${flips.length} hits corrected, ${voided} shadow rows voided, ${files} memo/workup files rewritten`);
  done();
}

main().catch((e) => {
  console.error(e);
  closeDb();
  process.exit(1);
});
