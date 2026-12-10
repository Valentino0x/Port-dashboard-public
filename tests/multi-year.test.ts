import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database and no phone relay, before any src/ import (dotenv never
// overrides a variable that is already set, even to '').
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-multi-year-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

/**
 * From 2027-01-01 closed_trades and fills hold 2026 and 2027 (fills are
 * durable since 2026-11-20). Every per-year reader must count only its year.
 *
 * December 2026 and January 2027 are EST: ET = UTC − 5, so 15:00Z is 10:00 ET.
 */
type Lot = [tag: string, accountId: string, symbol: string, assetType: string, openIso: string, closeIso: string, pnl: number];
const LOTS: Lot[] = [
  // 2026
  ['TS-R', '10000001', 'AAPL', 'equity', '2026-03-02T15:00:00.000Z', '2026-03-05T15:00:00.000Z', 100],
  ['TS-M', '10000002', 'TSLA', 'equity', '2026-12-30T14:00:00.000Z', '2026-12-30T14:20:00.000Z', -300],
  ['TS-M', '10000002', 'NVDA', 'equity', '2026-12-31T15:00:00.000Z', '2026-12-31T16:00:00.000Z', -40],
  // 2027 — the /ES lot opened 2026-12-30 (20 minutes after the TSLA loss) and closed in January
  ['SC-M', '20000002', '/ESZ26', 'future', '2026-12-30T14:40:00.000Z', '2027-01-04T15:00:00.000Z', 500],
  ['TS-M', '10000002', 'NVDA 270115C150', 'option', '2027-01-04T15:00:00.000Z', '2027-01-04T17:00:00.000Z', 30],
  ['TS-M', '10000002', 'AMD', 'equity', '2027-01-05T15:00:00.000Z', '2027-01-06T15:00:00.000Z', -20],
];

let seeded = false;
async function seed() {
  if (seeded) return;
  seeded = true;
  const { getDb } = await import('../src/db/schema');
  const db = getDb();
  const ins = db.prepare(`INSERT INTO closed_trades
    (trade_id, account_id, account_tag, broker, symbol, description, asset_type, quantity, open_date, close_date,
     proceeds, cost_basis, realized_pnl, is_short_term, open_time, close_time, side)
    VALUES (?, ?, ?, ?, ?, NULL, ?, 1, ?, ?, ?, 1000, ?, NULL, ?, ?, 'long')`);
  LOTS.forEach(([tag, acct, sym, type, open, close, pnl], i) => {
    ins.run(`t-${i}`, acct, tag, tag.startsWith('TS') ? 'tradestation' : 'schwab', sym, type,
      open.slice(0, 10), close.slice(0, 10), 1000 + pnl, pnl, open, close);
  });
  // A closed account's 2026 history (scripts/import-closed-accounts.ts).
  db.prepare(`INSERT INTO closed_account_trades (source_key, source, account_id, account_tag, symbol, asset_type, close_date, realized_pnl)
              VALUES ('an-1', 'analyzer', '10000000', 'TS-T', 'SPY', 'equity', '2026-03-10', 1000)`).run();
  // Statements: Schwab's YTD field per statement, TradeStation's realized report per date range.
  const st = db.prepare(`INSERT INTO statement_pnl (account_id, account_tag, broker, period_start, period_end, realized_total, ytd_realized, source_file)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  st.run('20000002', 'SC-M', 'schwab', '2026-12-01', '2026-12-31', 0, 1000, 'sc-2026-12');
  st.run('20000002', 'SC-M', 'schwab', '2027-01-01', '2027-01-31', 0, 50, 'sc-2027-01');
  st.run('10000002', 'TS-M', 'tradestation', '2026-01-01', '2026-12-31', 700, 0, 'ts-2026');
  st.run('10000002', 'TS-M', 'tradestation', '2025-06-01', '2027-01-10', 9999, 0, 'ts-spanning'); // two years in one figure: neither year's
  st.run('10000002', 'TS-M', 'tradestation', '2027-01-01', '2027-01-15', 20, 0, 'ts-2027');
}

test('YTD realized: each year counts only its own closes (and its closed accounts)', async () => {
  await seed();
  const { getYtdRealizedPnL, getYtdRealizedTotal } = await import('../src/db/queries');
  const y26 = getYtdRealizedPnL(2026);
  assert.equal(y26.total, 100 - 300 - 40 + 1000);
  assert.equal(y26.tradeCount, 3 + 1);
  assert.deepEqual(y26.byAssetClass, { equities: 100 - 300 - 40 + 1000, options: 0, futures: 0 });
  assert.equal(y26.byAccount.find((a) => a.accountTag === 'SC-M'), undefined); // the /ES lot closed in 2027
  const y27 = getYtdRealizedPnL(2027);
  assert.equal(y27.total, 500 + 30 - 20);
  assert.equal(y27.tradeCount, 3);
  assert.deepEqual(y27.byAssetClass, { equities: -20, options: 30, futures: 500 });
  assert.equal(y27.byAccount.find((a) => a.accountTag === 'TS-T'), undefined);
  assert.equal(getYtdRealizedTotal(2026), y26.total);
});

test('statement YTD and the YTD summary: only the year\'s statements', async () => {
  await seed();
  const { getStatementYtdRealized } = await import('../src/db/queries');
  const { calculateYtdPnL } = await import('../src/history/ytd-calculator');
  const s26 = getStatementYtdRealized(2026);
  assert.deepEqual(s26.byAccount.map((a) => [a.accountTag, a.ytdRealized]).sort(), [['SC-M', 1000], ['TS-M', 700]]);
  const s27 = getStatementYtdRealized(2027);
  assert.deepEqual(s27.byAccount.map((a) => [a.accountTag, a.ytdRealized]).sort(), [['SC-M', 50], ['TS-M', 20]]);

  // Statement accounts take the statement figure; TS-R falls back to its 2026 lot; TS-T is the closed account.
  const r26 = calculateYtdPnL([], 2026).realized;
  assert.equal(r26.total, 700 + 1000 + 100 + 1000);
  assert.equal(r26.byAccount.find((a) => a.accountTag === 'TS-R')?.pnl, 100);
  const r27 = calculateYtdPnL([], 2027).realized;
  assert.equal(r27.total, 20 + 50);
  assert.equal(r27.byAccount.find((a) => a.accountTag === 'TS-R')?.pnl, 0);
  assert.equal(r27.tradeCount, 3);
});

test('holding period: buckets and months by year; "recent" ends with the year shown', async () => {
  await seed();
  const { getHoldingPeriodStats } = await import('../src/db/holding-period');
  const h26 = getHoldingPeriodStats(2026);
  assert.equal(h26.buckets.reduce((s, b) => s + b.n, 0), 3);
  assert.equal(h26.buckets.reduce((s, b) => s + b.pnl, 0), 100 - 300 - 40);
  assert.deepEqual(h26.byMonth.map((m) => m.month), ['2026-03', '2026-12']);
  assert.deepEqual(h26.recent, { intraday20: -340, intraday20N: 2, overnight20: 100 });
  const h27 = getHoldingPeriodStats(2027);
  assert.deepEqual(h27.buckets.map((b) => [b.bucket, b.n, b.pnl]), [['intraday', 1, 30], ['short', 1, -20], ['swing', 1, 500], ['position', 0, 0]]);
  assert.deepEqual(h27.byMonth.map((m) => m.month), ['2027-01']);
});

test('contribution: names, accounts and worst lots by year', async () => {
  await seed();
  const { getContribution } = await import('../src/db/contribution');
  const c26 = getContribution(2026);
  assert.equal(c26.total, -240);
  assert.deepEqual(c26.byAccount.map((a) => [a.accountTag, a.pnl]), [['TS-R', 100], ['TS-M', -340]]);
  assert.equal(c26.namesTraded, 3);
  const c27 = getContribution(2027);
  assert.equal(c27.total, 510);
  assert.deepEqual(c27.winners.map((w) => w.underlying), ['ES', 'NVDA']);
  assert.deepEqual(c27.byAccount.map((a) => [a.accountTag, a.pnl]), [['SC-M', 500], ['TS-M', 10]]);
});

test('day readers: the Report Card auto-fill and the trades list by date range', async () => {
  await seed();
  const { computeAutoStats } = await import('../src/db/reportcard-auto');
  const { getClosedTrades } = await import('../src/db/queries');
  assert.deepEqual([computeAutoStats('2026-12-31').trades.lots, computeAutoStats('2026-12-31').trades.grossPnl], [1, -40]);
  const jan4 = computeAutoStats('2027-01-04').trades;
  assert.deepEqual([jan4.lots, jan4.grossPnl, jan4.intradayLots, jan4.intradayPnl], [2, 530, 1, 30]);
  assert.equal(getClosedTrades({ startDate: '2027-01-01', endDate: '2027-12-31' }).total, 3);
  assert.equal(getClosedTrades({ startDate: '2026-01-01', endDate: '2026-12-31' }).total, 3);
});

test('trip context by year: a trip entered Dec 30 and closed in January sees that day\'s 2026 lots', async () => {
  await seed();
  const { tripContexts } = await import('../src/db/trip-context');
  const k26 = [...tripContexts(2026).contexts.keys()].sort();
  assert.deepEqual(k26, ['10000001|AAPL|2026-03-02', '10000002|NVDA|2026-12-31', '10000002|TSLA|2026-12-30']);
  const c27 = tripContexts(2027).contexts;
  assert.deepEqual([...c27.keys()].sort(), ['10000002|AMD|2027-01-05', '10000002|NVDA 270115C150|2027-01-04', '20000002|/ESZ26|2026-12-30']);
  const es = c27.get('20000002|/ESZ26|2026-12-30')!;
  // TSLA (a 2026 lot) opened and lost −$300 at 9:20 ET; /ES came in at 9:40.
  assert.equal(es.entryOfDay, 2);
  assert.equal(es.dayPnlAtEntry, -300);
  assert.equal(es.closesBefore, 1);
  assert.equal(es.afterLoss, true);
});
