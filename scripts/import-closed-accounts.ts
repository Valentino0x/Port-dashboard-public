/**
 * Import closed accounts from the trading-analyzer database (see
 * src/history/closed-accounts.ts):
 *   - closed_account_trades: realized P&L per position, so YTD counts them;
 *   - closed_account_lots: each sale (the analyzer's legs), plus TS-M's and
 *     SC-M's broker wash-sale legs, for the tax desk (src/tax/);
 *   - tax_prior_1256: last year's net Section 1256 (SC-F futures), for the
 *     carryback sheet. A year entered by hand on the Tax panel is never overwritten.
 *
 *   npx tsx scripts/import-closed-accounts.ts            # dry run: what would be written
 *   npx tsx scripts/import-closed-accounts.ts --write    # replace this source's rows
 *   options: --db <analyzer trades.db>   (default ../trading-analyzer/data/trades.db, or ANALYZER_DB)
 *            --from <YYYY-MM-DD>         (default Jan 1 of this year)
 *            --prior-year <YYYY>         (default last year; the 1256 year imported)
 *
 * Safe to re-run: each run replaces the rows it owns from --from on. The
 * analyzer is opened read-only. Refuses while this computer is handed off
 * (getDb throws), like the backend.
 */
import path from 'path';
import {
  CLOSED_ACCOUNTS, LOT_ACCOUNTS, mapLegs, mapPositions, readAnalyzer, readAnalyzer1256, readAnalyzerLegs,
  writeClosedAccountLots, writeClosedAccountRows, writePrior1256,
} from '../src/history/closed-accounts';

const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const dbPath = path.resolve(opt('--db') ?? process.env.ANALYZER_DB ?? path.join(process.cwd(), '..', 'trading-analyzer', 'data', 'trades.db'));
const from = opt('--from') ?? `${new Date().getFullYear()}-01-01`;
const priorYear = Number(opt('--prior-year') ?? new Date().getFullYear() - 1);
const write = args.includes('--write');

const rows = mapPositions(readAnalyzer(dbPath, from));
const money = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US');

console.log(`Analyzer: ${dbPath}`);
console.log(`Closed on or after ${from}: ${rows.length} positions\n`);
for (const acct of Object.values(CLOSED_ACCOUNTS)) {
  const mine = rows.filter((r) => r.accountTag === acct.tag);
  if (!mine.length) continue;
  const by = (t: string) => mine.filter((r) => r.assetType === t).reduce((s, r) => s + r.realizedPnl, 0);
  const dates = mine.map((r) => r.closeDate).sort();
  console.log(`${acct.tag.padEnd(5)} ${acct.label}`);
  console.log(`      ${String(mine.length).padStart(4)} rows  ${dates[0]} → ${dates[dates.length - 1]}  total ${money(mine.reduce((s, r) => s + r.realizedPnl, 0)).padStart(10)}` +
    `  (stocks ${money(by('equity'))}, options ${money(by('option'))}, futures ${money(by('future'))})` +
    `${mine.some((r) => r.dateApprox) ? `  ${mine.filter((r) => r.dateApprox).length} approx dates` : ''}`);
}
const total = rows.reduce((s, r) => s + r.realizedPnl, 0);
console.log(`\nAll closed accounts: ${money(total)}`);

// ── Lots ──
const lots = mapLegs(readAnalyzerLegs(dbPath, from));
console.log(`\nLots (analyzer legs) sold on or after ${from}: ${lots.length}`);
const tags = [...new Set(Object.values(LOT_ACCOUNTS).map((a) => a.tag))];
for (const tag of tags) {
  const mine = lots.filter((l) => l.accountTag === tag);
  if (!mine.length) continue;
  const recs = [...new Set(mine.map((l) => l.recType))].sort();
  const parts = recs.map((r) => {
    const x = mine.filter((l) => l.recType === r);
    return `${r} ${x.length} ${money(x.reduce((s, l) => s + l.pnl, 0))}`;
  });
  const sum = mine.reduce((s, l) => s + l.pnl, 0);
  const pos = rows.filter((r) => r.accountTag === tag).reduce((s, r) => s + r.realizedPnl, 0);
  const tie = LOT_ACCOUNTS[Object.keys(LOT_ACCOUNTS).find((k) => LOT_ACCOUNTS[k].tag === tag)!].washLegsOnly
    ? '(broker wash legs only)'
    : `sum ${money(sum)} vs positions ${money(pos)}${Math.abs(sum - pos) > 1 ? '  ← legs and positions differ (a position closing later than its leg, or vice versa)' : ''}`;
  console.log(`  ${tag.padEnd(5)} ${parts.join(' · ')}  ${tie}`);
}

// ── Prior-year Section 1256 ──
const prior = readAnalyzer1256(dbPath, priorYear);
console.log(`\nSection 1256, ${priorYear} (for the carryback sheet): ${money(prior.net)}`);
console.log(`  = SC-F futures trade legs ${money(prior.trades.pnl)} (${prior.trades.legs} legs, each a day's P&L in one contract)`);
console.log(`  + SC-F commission/fee legs ${money(prior.fees.pnl)} (${prior.fees.legs} monthly legs)`);
if (prior.indexOptions.length) {
  console.log(`  not included: index options closed in ${priorYear} in ${prior.indexOptions.map((r) => `${r.account} ${money(r.pnl)}`).join(', ')}`);
  console.log('  (also 1256 if the 1099-B reports them so; enter the year by hand on the Tax panel to include them)');
}
for (const y of [priorYear - 2, priorYear - 1]) {
  const p = readAnalyzer1256(dbPath, y);
  if (p.trades.legs || p.indexOptions.length) console.log(`  ${y}: SC-F futures ${money(p.net)}; ${p.indexOptions.map((r) => `${r.account} index options ${money(r.pnl)}`).join(', ') || 'no index options'} (not imported: enter by hand)`);
}

if (write) {
  const n = writeClosedAccountRows(rows, from);
  console.log(`\nWrote ${n} rows to closed_account_trades.`);
  const m = writeClosedAccountLots(lots, from);
  console.log(`Wrote ${m} rows to closed_account_lots.`);
  console.log(writePrior1256(prior)
    ? `Wrote ${priorYear} to tax_prior_1256 (${money(prior.net)}).`
    : `Kept ${priorYear} in tax_prior_1256: it was entered by hand.`);
} else {
  console.log('\nDry run. Add --write to import.');
}
