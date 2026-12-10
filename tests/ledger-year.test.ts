import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Scratch database before any src/ import (dotenv never overrides a variable that is already set).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcc-ledger-year-'));
process.env.DB_PATH = path.join(dir, 'portfolio.db');
process.env.ALERT_WEBHOOK_URL = '';

// December 2026 / January 2027 are EST: ET = UTC − 5.
test('rule ledger: one ET year at a time; lots by the session of their close, flags only for the year\'s entries', async () => {
  const { getDb } = await import('../src/db/schema');
  const { replaceBrokerFills } = await import('../src/db/fills');
  const { ruleLedger } = await import('../src/discipline/data');
  const db = getDb();
  assert.ok(db.name.startsWith(dir), 'scratch database');

  const f = (raw: string, symbol: string, time: string, effect: 'open' | 'close', side: 'buy' | 'sell', price: number, over: Record<string, unknown> = {}) => ({
    fillId: `tradestation-${raw}`, broker: 'tradestation', accountId: 'A1', accountTag: 'TS-M', symbol, assetType: 'equity',
    effect, side, quantity: 100, price, multiplier: 1, time,
    etDate: new Date(time).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }), ...over,
  });
  const fut = { assetType: 'future', quantity: 1, multiplier: 20 };
  replaceBrokerFills('tradestation', [
    // Held over New Year: HHH bought 11/2, averaged down 1/20, and the add (LIFO) sold 1/25; the 11/2 lot is still open.
    f('h1', 'HHH', '2026-11-02T15:00:00.000Z', 'open', 'buy', 50),
    f('h2', 'HHH', '2027-01-20T15:00:00.000Z', 'open', 'buy', 40),
    f('h3', 'HHH', '2027-01-25T15:00:00.000Z', 'close', 'sell', 38),
    // A December add sold in January: GGG bought 12/14, averaged down 12/15, all 200 sold 1/5.
    f('g1', 'GGG', '2026-12-14T16:00:00.000Z', 'open', 'buy', 50),
    f('g2', 'GGG', '2026-12-15T16:00:00.000Z', 'open', 'buy', 40),
    f('g3', 'GGG', '2027-01-05T16:00:00.000Z', 'close', 'sell', 35, { quantity: 200 }),
    // 2026: AAA bought 12/14, averaged down 12/15, sold 12/16.
    f('d1', 'AAA', '2026-12-14T15:00:00.000Z', 'open', 'buy', 50),
    f('d2', 'AAA', '2026-12-15T15:00:00.000Z', 'open', 'buy', 45),
    f('d3', 'AAA', '2026-12-16T15:00:00.000Z', 'close', 'sell', 48),
    // Across New Year: BBB bought 12/28, sold 1/5.
    f('b1', 'BBB', '2026-12-28T15:00:00.000Z', 'open', 'buy', 20),
    f('b2', 'BBB', '2027-01-05T15:00:00.000Z', 'close', 'sell', 22),
    // /NQ on 12/31: stopped out at 3 PM ET (2026), back in at 6:30 PM ET (Monday 1/4's session: 2027), out 1/4 at 10 AM.
    f('n1', '/NQH27', '2026-12-31T15:00:00.000Z', 'open', 'buy', 21_000, fut),
    f('n2', '/NQH27', '2026-12-31T20:00:00.000Z', 'close', 'sell', 20_900, fut),
    f('n3', '/NQH27', '2026-12-31T23:30:00.000Z', 'open', 'buy', 20_950, fut),
    f('n4', '/NQH27', '2027-01-04T15:00:00.000Z', 'close', 'sell', 20_960, fut),
    // EEE sold after hours on 12/31 (7:30 PM ET): the UTC date is 1/1, the session 12/31.
    f('e1', 'EEE', '2026-12-30T15:00:00.000Z', 'open', 'buy', 10),
    f('e2', 'EEE', '2027-01-01T00:30:00.000Z', 'close', 'sell', 10.5),
    // 2027: CCC bought 1/6, averaged down an hour later, sold 1/7.
    f('c1', 'CCC', '2027-01-06T15:00:00.000Z', 'open', 'buy', 30),
    f('c2', 'CCC', '2027-01-06T16:00:00.000Z', 'open', 'buy', 28),
    f('c3', 'CCC', '2027-01-07T15:00:00.000Z', 'close', 'sell', 29),
  ]);
  // closed_trades as the sync writes them: UTC dates, trade_id = `${broker}-${openRaw}-${closeRaw}`.
  const lot = db.prepare(`INSERT INTO closed_trades (trade_id, account_id, account_tag, broker, symbol, asset_type, quantity, open_date, close_date, proceeds, cost_basis, realized_pnl, open_time, close_time, side)
                          VALUES (?, 'A1', 'TS-M', 'tradestation', ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, 'long')`);
  lot.run('tradestation-d1-d3', 'AAA', 'equity', 100, '2026-12-14', '2026-12-16', -200, '2026-12-14T15:00:00Z', '2026-12-16T15:00:00Z');
  lot.run('tradestation-d2-d3', 'AAA', 'equity', 100, '2026-12-15', '2026-12-16', 300, '2026-12-15T15:00:00Z', '2026-12-16T15:00:00Z');
  lot.run('tradestation-b1-b2', 'BBB', 'equity', 100, '2026-12-28', '2027-01-05', 200, '2026-12-28T15:00:00Z', '2027-01-05T15:00:00Z');
  lot.run('tradestation-n1-n2', '/NQH27', 'future', 1, '2026-12-31', '2026-12-31', -2_000, '2026-12-31T15:00:00Z', '2026-12-31T20:00:00Z');
  // UTC date 12/31 at 23:30, but its session is 1/4: a 2027 lot.
  lot.run('tradestation-n3-n4', '/NQH27', 'future', 1, '2026-12-31', '2027-01-04', 200, '2026-12-31T23:30:00Z', '2027-01-04T15:00:00Z');
  lot.run('tradestation-e1-e2', 'EEE', 'equity', 100, '2026-12-30', '2027-01-01', 50, '2026-12-30T15:00:00Z', '2027-01-01T00:30:00Z');
  lot.run('tradestation-c1-c3', 'CCC', 'equity', 100, '2027-01-06', '2027-01-07', -100, '2027-01-06T15:00:00Z', '2027-01-07T15:00:00Z');
  lot.run('tradestation-c2-c3', 'CCC', 'equity', 100, '2027-01-06', '2027-01-07', 100, '2027-01-06T16:00:00Z', '2027-01-07T15:00:00Z');
  lot.run('tradestation-h2-h3', 'HHH', 'equity', 100, '2027-01-20', '2027-01-25', -200, '2027-01-20T15:00:00Z', '2027-01-25T15:00:00Z');
  lot.run('tradestation-g1-g3', 'GGG', 'equity', 100, '2026-12-14', '2027-01-05', -1_500, '2026-12-14T16:00:00Z', '2027-01-05T16:00:00Z');
  lot.run('tradestation-g2-g3', 'GGG', 'equity', 100, '2026-12-15', '2027-01-05', -500, '2026-12-15T16:00:00Z', '2027-01-05T16:00:00Z');

  const now = new Date('2027-01-15T17:00:00Z');
  const rule = (L: ReturnType<typeof ruleLedger>, k: string) => L.rules.find((r) => r.key === k)!;
  const flagDates = (L: ReturnType<typeof ruleLedger>) => L.rules.flatMap((r) => r.items.map((it) => it.date));

  // The current ET year by default: 2027.
  const y27 = ruleLedger({ now });
  assert.equal(y27.year, 2027);
  assert.equal(y27.from, '2026-11-02', 'the replay starts flat at the first stored fill, not at the year\'s lots');
  assert.deepEqual([y27.yearLots, y27.lotsWithoutFill, y27.yearPnl], [7, 0, -1_800],
    'BBB, the evening /NQ lot, CCC, HHH\'s add and both GGG lots (sold in January); nothing closed in December');
  assert.deepEqual(rule(y27, 'avg-down').items.map((it) => [it.symbol, it.date, it.flaggedPnl, it.detail]),
    [['CCC', '2027-01-06', 100, '28.00 vs 30.00 avg'], ['HHH', '2027-01-20', -200, '40.00 vs 50.00 avg']],
    'HHH\'s add measures against the 11/2 lot that is still open; December\'s AAA and GGG adds are not 2027 flags');
  const re = rule(y27, 'reentry').items;
  assert.deepEqual(re.map((it) => [it.symbol, it.date, it.flaggedPnl]), [['/NQH27', '2027-01-04', 200]],
    'the 6:30 PM re-entry is Monday\'s session; the 3 PM loss it follows closed in 2026 and is seen as lookback only');
  assert.ok(flagDates(y27).every((d) => d >= '2027-01-01' && d <= '2027-12-31'));

  // ?year=2026 from 2027.
  const y26 = ruleLedger({ year: 2026, now });
  assert.equal(y26.year, 2026);
  assert.deepEqual([y26.yearLots, y26.yearPnl, y26.lotsWithoutFill], [4, -1_850, 0],
    'AAA, the afternoon /NQ lot and EEE (sold 12/31 after hours, UTC-dated 1/1); BBB and the evening /NQ lot closed in 2027');
  // GGG's December add closed in January: its own year flags it, with the January loss beside it, not in 2026's money.
  const avg26 = rule(y26, 'avg-down');
  assert.deepEqual(avg26.items.map((it) => [it.symbol, it.date, it.flaggedPnl, it.laterPnl, it.open]),
    [['AAA', '2026-12-15', 300, 0, false], ['GGG', '2026-12-15', 0, -500, false]]);
  assert.deepEqual([avg26.flagged, avg26.open, avg26.flaggedPnl, avg26.laterPnl, avg26.yearWithoutLots], [2, 0, 300, -500, -2_150]);
  assert.deepEqual(avg26.worst.map((it) => it.symbol), ['GGG', 'AAA'], 'ranked by everything the flagged lots made');
  assert.equal(rule(y26, 'reentry').flagged, 0, 'the re-entry belongs to 2027');
  assert.ok(flagDates(y26).every((d) => d >= '2026-01-01' && d <= '2026-12-31'));
  const sd = rule(y26, 'same-day').items.map((it) => [it.symbol, it.date]);
  assert.deepEqual(sd, [['/NQH27', '2026-12-31']]);

  // Memoized per year: asking again for each gives the same object; a year not yet begun is refused.
  assert.equal(ruleLedger({ year: 2026, now }), y26);
  assert.equal(ruleLedger({ year: 2027, now }), y27);
  assert.throws(() => ruleLedger({ year: 2028, now }), RangeError);
});
