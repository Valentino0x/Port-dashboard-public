import { getDb } from './schema';

/**
 * Every broker fill the trade sync has seen, opens included. closed_trades
 * only holds matched lots, so an entry still open, or the size of a trade's
 * first fill, isn't there; this is. Durable since 2026-11-20: a sync merges
 * what the broker reports into it (mergeBrokerFills) and closed_trades is
 * rebuilt from all of it, so last year's fills — and a December open closed
 * in January — outlive the broker's history window.
 */
export interface FillRecord {
  fillId: string;
  broker: string;
  accountId: string;
  accountTag: string;
  symbol: string;
  assetType: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  multiplier: number;
  /** UTC ISO; null when the broker gave a bare date. */
  time: string | null;
  etDate: string | null;
  /** Commissions and fees on this fill (what the LIFO match nets out of P&L). */
  fees?: number | null;
  description?: string | null;
  /** The broker's order id; a spread's legs share it (the Playbook groups them into one trade). */
  orderId?: string | null;
}

export interface FillRow {
  fill_id: string;
  broker: string;
  account_id: string;
  account_tag: string;
  symbol: string;
  asset_type: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  multiplier: number;
  time: string | null;
  et_date: string | null;
  /** NULL on rows stored before 2026-11-20, until a complete fetch rewrites them. */
  fees: number | null;
  description: string | null;
  /** Fetch order, increasing across syncs; breaks ties in fill time. */
  seq: number | null;
  /** NULL on rows stored before 2026-11-22 (and history imports) until the next sync rewrites them. */
  order_id: string | null;
}

const INSERT_FILL = `
  INSERT OR REPLACE INTO fills
    (fill_id, broker, account_id, account_tag, symbol, asset_type, effect, side, quantity, price, multiplier,
     time, et_date, fees, description, seq, order_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/** Write fills in the order given, numbering seq on from the table's highest. */
function insertFills(fills: FillRecord[]): void {
  const db = getDb();
  const insert = db.prepare(INSERT_FILL);
  const base = (db.prepare('SELECT COALESCE(MAX(seq), 0) FROM fills').pluck().get() as number) ?? 0;
  fills.forEach((f, i) => {
    insert.run(f.fillId, f.broker, f.accountId, f.accountTag, f.symbol, f.assetType, f.effect, f.side,
      f.quantity, f.price, f.multiplier, f.time, f.etDate,
      f.fees == null || !Number.isFinite(f.fees) ? null : f.fees, f.description ?? null, base + i + 1, f.orderId ?? null);
  });
}

/**
 * Replace ALL of a broker's fills. The trade sync no longer uses this — it
 * dropped every fill older than the fetch window (all of last year, on the
 * first sync of January). Kept for tests that seed a known set.
 */
export function replaceBrokerFills(broker: string, fills: FillRecord[]): void {
  const db = getDb();
  db.transaction(() => {
    db.prepare('DELETE FROM fills WHERE broker = ?').run(broker);
    insertFills(fills);
  })();
}

/** One account's recent stretch that a fetch reported in full: fills dated `from` (ET) on. */
export interface FillReplaceScope {
  accountId: string;
  from: string;
}

/**
 * Busts and corrections come a few at a time. When more than this share of
 * an account's in-scope stored fills (and more than MAX_REMOVED_ANYWAY of
 * them) are missing from a fetch, the answer is short, not busted: an empty
 * history page beside today's orders, a silently clamped range. Nothing is
 * removed for that account; the next sync tries again.
 */
export const MAX_REMOVED_SHARE = 0.2;
export const MAX_REMOVED_ANYWAY = 3;

/**
 * Merge one fetch into the stored fills without losing history. Every fetched
 * fill is upserted by id (ids are the broker's own and stable across fetches).
 * Within each scope, a stored fill the fetch did not return is deleted (a bust
 * or correction), unless so many are missing that the fetch looks short (the
 * account is then `held`). Nothing outside a scope is ever deleted: older
 * fills, undated ones, and accounts whose fetch failed or came back truncated
 * keep what they have.
 */
export function mergeBrokerFills(
  broker: string,
  fills: FillRecord[],
  scopes: FillReplaceScope[],
): { written: number; removed: number; held: { accountId: string; missing: number; inScope: number }[] } {
  const db = getDb();
  const fetched = new Set(fills.map((f) => f.fillId));
  let removed = 0;
  const held: { accountId: string; missing: number; inScope: number }[] = [];
  db.transaction(() => {
    const inScope = db.prepare(
      'SELECT fill_id FROM fills WHERE broker = ? AND account_id = ? AND et_date >= ?',
    ).pluck();
    const del = db.prepare('DELETE FROM fills WHERE fill_id = ?');
    for (const s of scopes) {
      const ids = inScope.all(broker, s.accountId, s.from) as string[];
      const missing = ids.filter((id) => !fetched.has(id));
      if (missing.length > MAX_REMOVED_ANYWAY && missing.length > MAX_REMOVED_SHARE * ids.length) {
        held.push({ accountId: s.accountId, missing: missing.length, inScope: ids.length });
        continue;
      }
      for (const id of missing) removed += del.run(id).changes;
    }
    insertFills(fills);
  })();
  return { written: fills.length, removed, held };
}

/** All of a broker's stored fills, in the order they were fetched. */
export function brokerFills(broker: string): FillRow[] {
  return getDb().prepare(
    'SELECT * FROM fills WHERE broker = ? ORDER BY COALESCE(seq, rowid), fill_id',
  ).all(broker) as FillRow[];
}

/** Fills from `fromDate` (ET) on, oldest first. */
export function fillsSince(fromDate: string): FillRow[] {
  return getDb().prepare(
    `SELECT * FROM fills WHERE et_date >= ? ORDER BY COALESCE(time, et_date), fill_id`,
  ).all(fromDate) as FillRow[];
}
