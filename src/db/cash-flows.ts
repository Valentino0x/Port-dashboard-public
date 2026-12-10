import { getDb } from './schema';

/**
 * Manual external cash flows — deposits, withdrawals, wires.
 *
 * These move account NAV without being trading gains or losses, so recording
 * them lets the History tab strip them out of its NAV-delta P&L (curve,
 * calendar, monthly table, YTD). Amount is signed: a deposit (money in) is
 * positive, a withdrawal (money out) is negative. `date` is the ET day the
 * flow hit the balance, so it lines up with the snapshot that first reflects it.
 */
export interface CashFlow {
  id: number;
  date: string;
  amount: number;
  note: string | null;
  /** Receiving/paying account tag (e.g. 'SC-M') — lets the live per-account
   *  Day P&L strip the flow too. Null = portfolio-level only. */
  account_tag: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** All cash flows, oldest first. */
export function listCashFlows(): CashFlow[] {
  const db = getDb();
  return db.prepare(
    'SELECT id, date, amount, note, account_tag FROM cash_flows ORDER BY date ASC, id ASC'
  ).all() as CashFlow[];
}

/** Record a cash flow. Throws on a malformed date or non-finite amount. */
export function insertCashFlow(date: string, amount: number, note?: string, accountTag?: string): CashFlow {
  if (!DATE_RE.test(date)) throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);
  if (!Number.isFinite(amount) || amount === 0) throw new Error('Amount must be a non-zero number');
  const db = getDb();
  const info = db.prepare(
    'INSERT INTO cash_flows (date, amount, note, account_tag) VALUES (?, ?, ?, ?)'
  ).run(date, amount, note?.trim() || null, accountTag?.trim() || null);
  return db.prepare(
    'SELECT id, date, amount, note, account_tag FROM cash_flows WHERE id = ?'
  ).get(info.lastInsertRowid) as CashFlow;
}

/**
 * Net external flows dated AFTER `afterDate` through `throughDate` inclusive —
 * the window between the Day-P&L baseline snapshot and now. The live NAV-delta
 * Day P&L subtracts these so deposits/withdrawals don't read as gains/losses.
 */
export function getNetFlowsBetween(afterDate: string, throughDate: string): {
  total: number;
  byTag: Map<string, number>;
} {
  const rows = getDb().prepare(
    'SELECT amount, account_tag FROM cash_flows WHERE date > ? AND date <= ?'
  ).all(afterDate, throughDate) as { amount: number; account_tag: string | null }[];
  const byTag = new Map<string, number>();
  let total = 0;
  for (const r of rows) {
    total += r.amount;
    if (r.account_tag) byTag.set(r.account_tag, (byTag.get(r.account_tag) ?? 0) + r.amount);
  }
  return { total, byTag };
}

/** Delete a cash flow by id. Returns true if a row was removed. */
export function deleteCashFlow(id: number): boolean {
  const db = getDb();
  return db.prepare('DELETE FROM cash_flows WHERE id = ?').run(id).changes > 0;
}
