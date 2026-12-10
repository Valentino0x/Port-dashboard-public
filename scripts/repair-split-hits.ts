/**
 * Clean-up after the idea_bars split heal (src/ideas/bars.ts, 2026-11-25):
 * the CLI for src/ideas/split-repair.ts, which has the rules (what confirms a
 * step, which hits and Shadow Book rows it touches, the JACK rows it purges).
 *
 *   npx tsx scripts/find-split-steps.ts --out data/split-steps.json   # BEFORE the heal
 *   npx tsx scripts/repair-split-hits.ts --steps data/split-steps.json           # dry run: report only
 *   npx tsx scripts/repair-split-hits.ts --steps data/split-steps.json --write   # back up, then void + purge
 *   [--db path] [--include-closed]
 *
 * Acts only on steps a logged heal confirms as the same split. --write refuses
 * while the backend (or its idle VS Code task) or a CLI scan is running against
 * the database (stop it first), and backs the database up first.
 */
import fs from 'fs';
import path from 'path';
import type { NonPositive, SplitStep } from '../src/ideas/split-repair';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const STEPS = arg('--steps');
const WRITE = argv.includes('--write');
const INCLUDE_CLOSED = argv.includes('--include-closed');

async function dbWriters(dbPath: string): Promise<string[]> {
  const { dbUsers, findBackend } = await import('../src/transfer/procs');
  const root = path.resolve(__dirname, '..');
  try {
    const backend = findBackend(root);
    const exclude = new Set((backend?.tree ?? []).map((p) => p.pid));
    return [
      ...(backend ? ['the dashboard backend (or its idle VS Code task)'] : []),
      ...dbUsers(root, dbPath, exclude).blocking.map((u) => u.what),
    ];
  } catch (e) {
    // Fails closed: a process list it can't read, or :8080 held by another folder's backend.
    return [(e as Error).message];
  }
}

async function main(): Promise<void> {
  if (!STEPS) {
    console.error('usage: npx tsx scripts/repair-split-hits.ts --steps <find-split-steps JSON> [--write] [--include-closed] [--db path]');
    process.exit(2);
  }
  const file = JSON.parse(fs.readFileSync(STEPS, 'utf8')) as { generatedAt?: string; steps?: SplitStep[]; nonPositive?: NonPositive[] };
  const steps = (file.steps ?? []).filter((s) => s && typeof s.symbol === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.date));
  // Before anything reads env: getDb() (the write path) opens DB_PATH.
  if (arg('--db')) process.env.DB_PATH = path.resolve(arg('--db')!);
  const { env } = await import('../src/config/env');
  const dbPath = path.resolve(env.DB_PATH);
  const { runSplitRepair } = await import('../src/ideas/split-repair');

  const r = await runSplitRepair({ dbPath, steps, write: WRITE, includeClosed: INCLUDE_CLOSED, writers: () => dbWriters(dbPath) });
  if (r.refused.length) {
    console.error(`Stop these first, then re-run with --write:\n${r.refused.map((w) => `  - ${w}`).join('\n')}`);
    process.exit(1);
  }
  const { plan } = r;
  console.log(`${dbPath}${WRITE ? '' : ' (read-only)'}; steps from ${STEPS}${file.generatedAt ? ` (taken ${file.generatedAt})` : ''}`);
  if (r.backup) console.log(`backup: ${r.backup}`);
  if (!plan.hasHealLog) console.log('no heal log (idea_bar_heals) in this database yet: nothing is confirmed, so nothing will be voided');

  let confirmed = 0;
  let hitsListed = 0;
  for (const s of plan.steps) {
    const st = s.step;
    const head = `${st.symbol.padEnd(9)} ${st.date} ×${st.ratio.toFixed(3)} ${(st.split ?? st.kind).padEnd(7)}`;
    hitsListed += s.hits.length;
    if (!s.heal) {
      console.log(`  ${head} not confirmed (${s.unconfirmed}): ${s.hits.length} hit(s) since, listed only`);
      continue;
    }
    confirmed++;
    const counts = s.hits.reduce((m, h) => ({ ...m, [h.verdict!]: (m[h.verdict!] ?? 0) + 1 }), {} as Record<string, number>);
    console.log(`  ${head} healed ${s.heal.healed_at} (${s.heal.label}, ${s.heal.source}): ${s.hits.length} hit(s) ${st.date} … ${s.end} ${JSON.stringify(counts)}`);
    for (const { hit, verdict } of s.hits) {
      console.log(`      #${hit.id} ${hit.scan_date} ${hit.setup_key.padEnd(22)} score ${hit.score} → ${verdict}${hit.taken ? ' (taken)' : ''}`);
    }
  }

  console.log(`\nsteps: ${plan.steps.length}; ${confirmed} confirmed by a split heal, ${plan.steps.length - confirmed} not`);
  console.log(`hits listed: ${hitsListed} (confirmed steps, re-scanned on healed bars: ${JSON.stringify(plan.verdicts)})`);
  console.log(`\nShadow Book rows to void (armed/open): ${plan.toVoid.length}`);
  for (const { row, why } of plan.toVoid) console.log(`  #${row.id} ${row.ticker} ${row.setup_key} ${row.side} ${row.status} — ${why}`);
  console.log(`closed/expired rows the steps touched: ${plan.closed.length}${INCLUDE_CLOSED ? ' (voided too: --include-closed)' : ' (listed; --include-closed voids them)'}`);
  for (const { row, why } of plan.closed) console.log(`  #${row.id} ${row.ticker} ${row.setup_key} ${row.side} ${row.status}${row.r_multiple !== null ? ` ${row.r_multiple.toFixed(2)}R` : ''} — ${why}`);
  console.log(`\nJACK rows built on the mixed bars: ${plan.events.length} bar event(s), ${plan.members.length} screen membership row(s)`);
  for (const e of plan.events.slice(0, 40)) console.log(`  ${e.symbol} ${e.date} ${e.type}: ${e.title}`);
  if (plan.events.length > 40) console.log(`  … ${plan.events.length - 40} more`);
  if (file.nonPositive?.length) {
    console.log(`\nnon-positive prices in the steps file (the heal fixes these only if TradeStation's own bars are positive): ${file.nonPositive.map((n) => `${n.symbol} ${n.count}`).join(', ')}`);
  }

  if (!WRITE) {
    const n = plan.toVoid.length + (INCLUDE_CLOSED ? plan.closed.length : 0);
    console.log(`\ndry run: nothing written. Re-run with --write (dashboard stopped) to void ${n} row(s) and purge ${plan.events.length + plan.members.length} JACK row(s).`);
    return;
  }
  console.log(`\nwrote: ${r.voided} shadow row(s) voided ('split-unadjusted bars'), ${r.eventsDeleted} bar event(s) and ${r.membersDeleted} screen row(s) purged; idea hits untouched`);
  const { closeDb } = await import('../src/db/schema');
  closeDb();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
