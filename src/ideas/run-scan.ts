/**
 * Manual scan CLI: `npm run scan:ideas` (add `-- --no-memos` to skip LLM
 * memo generation). Uses the same DB and TradeStation token as the server —
 * authenticate once via the dashboard before first use.
 */
import { closeDb, getDb } from '../db/schema';
import { ensureTokenTable } from '../db/tokens';
import { restoreToken as restoreTS } from '../brokers/tradestation/auth';
import { runIdeaScan } from './scanner';

async function main(): Promise<void> {
  getDb();
  ensureTokenTable();
  if (!restoreTS()) {
    console.error('TradeStation not authenticated — start the dashboard and visit /auth/ts first.');
    process.exit(1);
  }
  const memos = !process.argv.includes('--no-memos');
  const summary = await runIdeaScan('manual', { memos });
  console.log(`Scan ${summary.scanId} for ${summary.scanDate}:`);
  console.log(`  universe: ${summary.universeCount}  hits: ${summary.hitCount}  memos: ${summary.memoCount}  cost: $${summary.costUsd.toFixed(2)}`);
  if (summary.staleSymbols.length) console.log(`  stale (no ${summary.scanDate} bar): ${summary.staleSymbols.join(', ')}`);
  if (summary.failedSymbols.length) {
    console.log(`  failed: ${summary.failedSymbols.map((f) => `${f.symbol} (${f.error})`).join(', ')}`);
  }
  console.log(`  memo files: memos/${summary.scanDate}/`);
}

main()
  .then(() => { closeDb(); process.exit(0); })
  .catch((err) => { console.error('Scan failed:', String(err)); closeDb(); process.exit(1); });
