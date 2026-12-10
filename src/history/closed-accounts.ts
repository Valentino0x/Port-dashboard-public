/**
 * Closed accounts in YTD. The brokers' APIs only report open accounts, so the
 * dashboard never saw the old TradeStation taxable account (10000000, closed
 * April 2026), the old Schwab taxable account (...000) and its futures, or
 * IBKR (funded 3/31, emptied 7/20/2026). Their realized P&L lives in the
 * trading-analyzer database (Documents\trading-analyzer\data\trades.db),
 * parsed from the brokers' gain/loss statements; this imports it into
 * `closed_account_trades`, and YTD adds it to the live accounts.
 *
 * One row per analyzer position, at its total P&L: those totals tie to the
 * brokers' own summaries (TS Gainskeeper ST + LT net, verified 2026-11-05).
 * Leg-level P&L doesn't (wash-sale lots carry inflated cost), so legs only
 * supply the entry date.
 *
 * Dates: stock and option rows close on their real dates. A futures row is a
 * month of trades in one contract, dated its last trade (date_approx). IBKR's
 * realized summary carries no trade dates at all — every row is stamped with
 * the statement's end, 8/28, after the account was already empty — so they
 * are dated 7/20, the day it was emptied, as an upper bound (date_approx).
 */
import Database from 'better-sqlite3';
import { getDb } from '../db/schema';

export const SOURCE = 'trading-analyzer';

/** Analyzer account → this dashboard's id and tag. Live accounts stay out: their trades come from the APIs. */
export const CLOSED_ACCOUNTS: Record<string, { accountId: string; tag: string; label: string; closeDateOverride?: string }> = {
  ts_10000000: { accountId: '10000000', tag: 'TS-T', label: 'TradeStation taxable (closed Apr 2026)' },
  schwab_equity: { accountId: '20000000', tag: 'SC-T', label: 'Schwab taxable ...000 (closed Mar 2026)' },
  schwab_futures: { accountId: '20000000-futures', tag: 'SC-F', label: 'Schwab futures ...000 (closed Mar 2026)' },
  ibkr_U00000001: { accountId: 'U00000001', tag: 'IB-T', label: 'IBKR (emptied 7/20/2026)', closeDateOverride: '2026-07-20' },
};

export interface AnalyzerPosition {
  position_id: string;
  account_id: string;
  symbol: string;
  full_name: string | null;
  asset_type: string;
  direction: string | null;
  expiry: string | null;
  strike: number | null;
  open_date: string | null;
  close_date: string;
  total_proceeds: number | null;
  total_cost: number | null;
  total_pnl: number;
  wash_sale_adj: number | null;
  first_leg_open: string | null;
}

export interface ClosedAccountRow {
  sourceKey: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  assetType: 'equity' | 'option' | 'future';
  openDate: string | null;
  closeDate: string;
  dateApprox: boolean;
  proceeds: number | null;
  costBasis: number | null;
  realizedPnl: number;
  washSaleAdj: number | null;
  note: string | null;
}

function assetTypeOf(t: string): 'equity' | 'option' | 'future' {
  const s = t.toLowerCase();
  if (s === 'call' || s === 'put' || s === 'option') return 'option';
  if (s.startsWith('future')) return 'future';
  return 'equity';
}

/** "DELL 260417C150", the shape TradeStation option symbols take elsewhere in the dashboard. */
function optionSymbol(p: Pick<AnalyzerPosition, 'symbol' | 'asset_type' | 'expiry' | 'strike'>): string {
  if (!p.expiry || p.strike == null) return p.symbol;
  const right = p.asset_type.toLowerCase() === 'put' ? 'P' : 'C';
  const ymd = p.expiry.replace(/-/g, '').slice(2);
  return `${p.symbol} ${ymd}${right}${Number(p.strike)}`;
}

/** Pure mapping, for tests. Rows from accounts not in CLOSED_ACCOUNTS are dropped. */
export function mapPositions(rows: AnalyzerPosition[]): ClosedAccountRow[] {
  const out: ClosedAccountRow[] = [];
  for (const p of rows) {
    const acct = CLOSED_ACCOUNTS[p.account_id];
    if (!acct) continue;
    const assetType = assetTypeOf(p.asset_type);
    const override = acct.closeDateOverride && p.close_date > acct.closeDateOverride ? acct.closeDateOverride : null;
    const legOpen = p.first_leg_open && !acct.closeDateOverride ? p.first_leg_open : null;
    out.push({
      sourceKey: `${SOURCE}:${p.account_id}:${p.position_id}`,
      accountId: acct.accountId,
      accountTag: acct.tag,
      symbol: assetType === 'option' ? optionSymbol(p) : p.symbol,
      assetType,
      openDate: legOpen,
      closeDate: override ?? p.close_date,
      dateApprox: override != null || assetType === 'future',
      proceeds: p.total_proceeds,
      costBasis: p.total_cost,
      realizedPnl: p.total_pnl,
      washSaleAdj: p.wash_sale_adj,
      note: override ? `statement dated ${p.close_date}; closed on or before ${override}` : (p.full_name ?? null),
    });
  }
  return out;
}

/** Read the analyzer's closed-account positions closed on or after `from`. */
export function readAnalyzer(dbPath: string, from: string): AnalyzerPosition[] {
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const ids = Object.keys(CLOSED_ACCOUNTS);
    return src.prepare(`
      SELECT p.position_id, p.account_id, p.symbol, p.full_name, p.asset_type, p.direction, p.expiry, p.strike,
             p.open_date, p.close_date, p.total_proceeds, p.total_cost, p.total_pnl, p.wash_sale_adj,
             (SELECT MIN(l.open_date) FROM legs l WHERE l.position_id = p.position_id AND l.rec_type IN ('Long', 'Short')) AS first_leg_open
      FROM positions p
      WHERE p.account_id IN (${ids.map(() => '?').join(',')}) AND p.close_date >= ?
      ORDER BY p.close_date`).all(...ids, from) as AnalyzerPosition[];
  } finally {
    src.close();
  }
}

/** Replace this source's rows from `from` on. Returns rows written. */
export function writeClosedAccountRows(rows: ClosedAccountRow[], from: string): number {
  const db = getDb();
  const insert = db.prepare(`
    INSERT INTO closed_account_trades
      (source_key, source, account_id, account_tag, symbol, asset_type, open_date, close_date, date_approx,
       proceeds, cost_basis, realized_pnl, wash_sale_adj, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    db.prepare('DELETE FROM closed_account_trades WHERE source = ? AND close_date >= ?').run(SOURCE, from);
    for (const r of rows) {
      insert.run(r.sourceKey, SOURCE, r.accountId, r.accountTag, r.symbol, r.assetType, r.openDate, r.closeDate,
        r.dateApprox ? 1 : 0, r.proceeds, r.costBasis, r.realizedPnl, r.washSaleAdj, r.note);
    }
  })();
  return rows.length;
}

export interface ClosedAccountYtd {
  accountTag: string;
  label: string;
  pnl: number;
  trades: number;
  wins: number;
  losses: number;
  lastClose: string | null;
  byAssetClass: { equities: number; options: number; futures: number };
}

/** Realized P&L per closed account for a calendar year. */
export function closedAccountsYtd(year: number): ClosedAccountYtd[] {
  const rows = getDb().prepare(`
    SELECT account_tag, asset_type, SUM(realized_pnl) AS pnl, COUNT(*) AS n,
           SUM(realized_pnl > 0) AS wins, SUM(realized_pnl < 0) AS losses, MAX(close_date) AS last
    FROM closed_account_trades WHERE close_date >= ? AND close_date <= ?
    GROUP BY account_tag, asset_type`).all(`${year}-01-01`, `${year}-12-31`) as
    { account_tag: string; asset_type: string; pnl: number; n: number; wins: number; losses: number; last: string }[];
  const by = new Map<string, ClosedAccountYtd>();
  for (const r of rows) {
    const label = Object.values(CLOSED_ACCOUNTS).find((a) => a.tag === r.account_tag)?.label ?? r.account_tag;
    const a = by.get(r.account_tag) ?? { accountTag: r.account_tag, label, pnl: 0, trades: 0, wins: 0, losses: 0, lastClose: null, byAssetClass: { equities: 0, options: 0, futures: 0 } };
    a.pnl += r.pnl; a.trades += r.n; a.wins += r.wins; a.losses += r.losses;
    if (!a.lastClose || r.last > a.lastClose) a.lastClose = r.last;
    if (r.asset_type === 'option') a.byAssetClass.options += r.pnl;
    else if (r.asset_type === 'future') a.byAssetClass.futures += r.pnl;
    else a.byAssetClass.equities += r.pnl;
    by.set(r.account_tag, a);
  }
  return [...by.values()].sort((a, b) => a.accountTag.localeCompare(b.accountTag));
}

// ── Lot level (the tax desk, src/tax/) ──
//
// The tax desk needs each sale on its own: its dates, quantity and result,
// to find wash sales across accounts and split short/long-term and 1256. The
// analyzer's legs are those sales, as the brokers' gain/loss statements list
// them. Rec types: 'Long' / 'Short' = a lot sold (cost includes the broker's
// own wash-sale basis adjustments, which is why one leg alone doesn't tie);
// 'WS_Adj' = a disallowed loss the broker added back (pnl > 0, quantity =
// shares washed, open_date = the replacement's purchase); 'Fee' = SC-F's
// monthly commissions and fees. A closed account's legs, WS_Adj and Fee
// included, sum to its positions' totals.

/**
 * Analyzer accounts whose legs become closed_account_lots: the closed ones in
 * full; the live Main accounts (TS-M, SC-M; their trades come from the
 * fills) only for their brokers' WS_Adj legs, to reconcile the desk's
 * same-account wash sales against what the broker will report.
 */
export const LOT_ACCOUNTS: Record<string, { tag: string; washLegsOnly?: boolean; optionQtyInShares?: boolean }> = {
  ts_10000000: { tag: 'TS-T', optionQtyInShares: true },
  schwab_equity: { tag: 'SC-T' },
  schwab_futures: { tag: 'SC-F' },
  ibkr_U00000001: { tag: 'IB-T' },
  ts_10000002: { tag: 'TS-M', washLegsOnly: true, optionQtyInShares: true },
  schwab_llc: { tag: 'SC-M', washLegsOnly: true },
  schwab_llc_futures: { tag: 'SC-M', washLegsOnly: true },
};

export interface AnalyzerLeg {
  leg_id: number;
  position_id: string;
  account_id: string;
  symbol: string;
  full_name: string | null;
  asset_type: string;
  expiry: string | null;
  strike: number | null;
  trade_date: string | null;
  open_date: string | null;
  quantity: number | null;
  proceeds: number | null;
  cost: number | null;
  pnl: number | null;
  rec_type: string | null;
}

export interface ClosedAccountLot {
  sourceKey: string;
  accountTag: string;
  symbol: string;
  assetType: 'equity' | 'option' | 'future';
  openDate: string | null;
  saleDate: string;
  quantity: number | null;
  proceeds: number | null;
  cost: number | null;
  pnl: number;
  recType: string;
  dateApprox: boolean;
}

/**
 * Pure mapping of analyzer legs to lots. IBKR's realized summary has no trade
 * dates or quantities: its legs are stamped with the statement's end (8/28)
 * and a placeholder open date (1/1), so they are dated 7/20 (the account was
 * emptied then) with no open date, no quantity and no proceeds/cost
 * (date_approx). Futures legs carry a day's P&L in one contract, gain as
 * "proceeds" and loss as "cost", as the statement lists them.
 *
 * Quantities are stored as shares or contracts. TradeStation's statements
 * give an option leg's quantity in shares (1 contract = 100: TS-T TSLA 190C,
 * quantity 100, proceeds $469.37), Schwab's in contracts (SC-T CRDO, 2,
 * $3,999), so TradeStation option quantities are divided by 100 here.
 */
export function mapLegs(legs: AnalyzerLeg[]): ClosedAccountLot[] {
  const out: ClosedAccountLot[] = [];
  for (const l of legs) {
    const acct = LOT_ACCOUNTS[l.account_id];
    if (!acct || !l.trade_date || l.pnl == null) continue;
    const recType = l.rec_type ?? 'Long';
    if (acct.washLegsOnly && recType !== 'WS_Adj') continue;
    const assetType = assetTypeOf(l.asset_type);
    const override = CLOSED_ACCOUNTS[l.account_id]?.closeDateOverride;
    const ibkr = override != null;
    const saleDate = override && l.trade_date > override ? override : l.trade_date;
    out.push({
      sourceKey: `${SOURCE}:${l.account_id}:leg:${l.leg_id}`,
      accountTag: acct.tag,
      symbol: assetType === 'option' ? optionSymbol(l) : l.symbol,
      assetType,
      openDate: ibkr ? null : l.open_date,
      saleDate,
      quantity: ibkr || !l.quantity ? null : assetType === 'option' && acct.optionQtyInShares ? l.quantity / 100 : l.quantity,
      proceeds: ibkr ? null : l.proceeds,
      cost: ibkr ? null : l.cost,
      pnl: l.pnl,
      recType,
      dateApprox: ibkr || saleDate !== l.trade_date,
    });
  }
  return out;
}

/** The analyzer's legs for LOT_ACCOUNTS sold from `from` to `to` (read-only). */
export function readAnalyzerLegs(dbPath: string, from: string, to = '9999-12-31'): AnalyzerLeg[] {
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const ids = Object.keys(LOT_ACCOUNTS);
    return src.prepare(`
      SELECT l.leg_id, l.position_id, p.account_id, p.symbol, p.full_name, p.asset_type, p.expiry, p.strike,
             l.trade_date, l.open_date, l.quantity, l.proceeds, l.cost, l.pnl, l.rec_type
      FROM legs l JOIN positions p ON p.position_id = l.position_id
      WHERE p.account_id IN (${ids.map(() => '?').join(',')}) AND l.trade_date >= ? AND l.trade_date <= ?
      ORDER BY l.trade_date, l.leg_id`).all(...ids, from, to) as AnalyzerLeg[];
  } finally {
    src.close();
  }
}

/**
 * Replace the imported lots sold from `from` on with `lots` (rows before
 * `from` are kept). Returns rows written.
 */
export function writeClosedAccountLots(lots: ClosedAccountLot[], from: string): number {
  const db = getDb();
  const insert = db.prepare(`
    INSERT OR REPLACE INTO closed_account_lots
      (source_key, account_tag, symbol, asset_type, open_date, sale_date, quantity, proceeds, cost, pnl, rec_type, date_approx)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const drop = db.prepare(`DELETE FROM closed_account_lots WHERE source_key LIKE ? AND sale_date >= ?`);
  db.transaction(() => {
    drop.run(`${SOURCE}:%`, from);
    for (const r of lots) {
      insert.run(r.sourceKey, r.accountTag, r.symbol, r.assetType, r.openDate, r.saleDate, r.quantity, r.proceeds,
        r.cost, r.pnl, r.recType, r.dateApprox ? 1 : 0);
    }
  })();
  return lots.length;
}

export interface Prior1256 {
  year: number;
  net: number;
  /** The legs that make up `net`. */
  trades: { legs: number; pnl: number };
  fees: { legs: number; pnl: number };
  /** Broad-based index options (SPX/SPXW/VIX…) closed that year in the closed taxable accounts, NOT in `net`. */
  indexOptions: { account: string; pnl: number }[];
  note: string;
}

const INDEX_OPTION_ROOTS = ['SPX', 'SPXW', 'XSP', 'NDX', 'NDXP', 'RUT', 'RUTW', 'VIX', 'VIXW', 'DJX', 'OEX'];

/**
 * A prior year's net Section 1256 from the analyzer: SC-F's futures legs sold
 * that year plus its commission-and-fee legs (Schwab's futures statement
 * nets them into the year's result). Index options closed that year in TS-T
 * and SC-T are also 1256 contracts on the 1099-B; they are listed beside the
 * number, not in it, for the owner to add if the 1099s report them so.
 *
 * Realized legs only: Form 6781 takes the 1099-B's aggregate (box 11 = box 8
 * realized − box 9 last year's 12/31 mark + box 10 this year's 12/31 mark on
 * contracts still open). The analyzer keeps no open futures, and SC-F traded
 * silver across 2025's year end, so the 1099-B figure can differ; the note
 * says so, and a figure typed in by hand replaces this one for good.
 */
export function readAnalyzer1256(dbPath: string, year: number): Prior1256 {
  const src = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const from = `${year}-01-01`, to = `${year}-12-31`;
    const fut = src.prepare(`
      SELECT l.rec_type AS rec, COUNT(*) AS n, COALESCE(SUM(l.pnl), 0) AS pnl
      FROM legs l JOIN positions p ON p.position_id = l.position_id
      WHERE p.account_id = 'schwab_futures' AND l.trade_date >= ? AND l.trade_date <= ?
      GROUP BY l.rec_type`).all(from, to) as { rec: string; n: number; pnl: number }[];
    const sum = (rows: typeof fut) => rows.reduce((a, r) => ({ legs: a.legs + r.n, pnl: a.pnl + r.pnl }), { legs: 0, pnl: 0 });
    const trades = sum(fut.filter((r) => r.rec !== 'Fee'));
    const fees = sum(fut.filter((r) => r.rec === 'Fee'));
    const idx = src.prepare(`
      SELECT p.account_id AS account, COALESCE(SUM(l.pnl), 0) AS pnl
      FROM legs l JOIN positions p ON p.position_id = l.position_id
      WHERE p.account_id IN ('ts_10000000', 'schwab_equity') AND p.symbol IN (${INDEX_OPTION_ROOTS.map(() => '?').join(',')})
        AND l.trade_date >= ? AND l.trade_date <= ?
      GROUP BY p.account_id`).all(...INDEX_OPTION_ROOTS, from, to) as { account: string; pnl: number }[];
    const indexOptions = idx.map((r) => ({ account: CLOSED_ACCOUNTS[r.account]?.tag ?? r.account, pnl: r.pnl }));
    const net = trades.pnl + fees.pnl;
    const usd = (n: number) => `${n < 0 ? '-' : '+'}$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
    const note = `SC-F futures ${year}: ${trades.legs} trade legs ${usd(trades.pnl)}, ${fees.legs} commission/fee legs ${usd(fees.pnl)}; realized only.`
      + (indexOptions.length
        ? ` Not included: index options (SPX/SPXW/VIX) ${indexOptions.map((r) => `${r.account} ${usd(r.pnl)}`).join(', ')}, also 1256 if the 1099-B reports them so.`
        : '')
      + ` Reconcile to SC-F's ${year} 1099-B box 11 (realized + the 12/31 mark on contracts still open − the prior year's mark) and replace this with that figure.`;
    return { year, net, trades, fees, indexOptions, note };
  } finally {
    src.close();
  }
}

/** Store a prior year's 1256 net from the analyzer; never overwrites one entered by hand. Returns true if written. */
export function writePrior1256(p: Pick<Prior1256, 'year' | 'net' | 'note'>): boolean {
  return getDb().prepare(`
    INSERT INTO tax_prior_1256 (year, net, source, note, updated_at) VALUES (?, ?, 'analyzer', ?, datetime('now'))
    ON CONFLICT(year) DO UPDATE SET net = excluded.net, note = excluded.note, updated_at = excluded.updated_at
    WHERE tax_prior_1256.source = 'analyzer'`).run(p.year, p.net, p.note).changes > 0;
}
