import { getDb } from './schema';

export interface ClosedTradeRecord {
  tradeId: string;
  accountId: string;
  accountTag: string;
  broker: string;
  symbol: string;
  description: string | null;
  assetType: string;
  quantity: number;
  openDate: string | null;
  closeDate: string;
  proceeds: number;
  costBasis: number;
  realizedPnL: number;
  isShortTerm: boolean | null;
  /** ISO timestamps of the opening and closing fills (when the source has them). */
  openTime?: string | null;
  closeTime?: string | null;
  side?: 'long' | 'short' | null;
  /**
   * Rebuilt from a fill stored before fills carried fees (2026-11-20), so its
   * fees count as 0 here; replaceBrokerTrades carries them over from the
   * stored row of the same trade_id. Not a column.
   */
  feesUnknown?: boolean;
}

/** Upsert closed trades, deduplicating by trade_id. Returns count and the set of trade_ids that didn't exist beforehand. */
export function upsertClosedTrades(trades: ClosedTradeRecord[]): { inserted: number; newTrades: ClosedTradeRecord[] } {
  const db = getDb();

  const exists = db.prepare('SELECT 1 FROM closed_trades WHERE trade_id = ?');
  const insert = db.prepare(`
    INSERT OR REPLACE INTO closed_trades
      (trade_id, account_id, account_tag, broker, symbol, description,
       asset_type, quantity, open_date, close_date, proceeds, cost_basis,
       realized_pnl, is_short_term, open_time, close_time, side)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let inserted = 0;
  const newTrades: ClosedTradeRecord[] = [];

  const transaction = db.transaction(() => {
    for (const t of trades) {
      const wasNew = !exists.get(t.tradeId);
      const result = insert.run(
        t.tradeId,
        t.accountId,
        t.accountTag,
        t.broker,
        t.symbol,
        t.description,
        t.assetType,
        t.quantity,
        t.openDate,
        t.closeDate,
        t.proceeds,
        t.costBasis,
        t.realizedPnL,
        t.isShortTerm != null ? (t.isShortTerm ? 1 : 0) : null,
        t.openTime ?? null,
        t.closeTime ?? null,
        t.side ?? null,
      );
      if (result.changes > 0) inserted++;
      if (wasNew) newTrades.push(t);
    }
  });

  transaction();
  return { inserted, newTrades };
}

interface ClosedTradeRow {
  trade_id: string;
  account_id: string;
  account_tag: string;
  symbol: string;
  description: string | null;
  asset_type: string;
  quantity: number;
  open_date: string | null;
  close_date: string;
  proceeds: number;
  cost_basis: number;
  realized_pnl: number;
  is_short_term: number | null;
  open_time: string | null;
  close_time: string | null;
  side: string | null;
}

function sameTrade(r: ClosedTradeRow, t: ClosedTradeRecord): boolean {
  return r.account_id === t.accountId && r.account_tag === t.accountTag && r.symbol === t.symbol
    && r.description === (t.description ?? null) && r.asset_type === t.assetType && r.quantity === t.quantity
    && r.open_date === (t.openDate ?? null) && r.close_date === t.closeDate
    && r.proceeds === t.proceeds && r.cost_basis === t.costBasis && r.realized_pnl === t.realizedPnL
    && r.is_short_term === (t.isShortTerm != null ? (t.isShortTerm ? 1 : 0) : null)
    && r.open_time === (t.openTime ?? null) && r.close_time === (t.closeTime ?? null) && r.side === (t.side ?? null);
}

const grossOf = (side: string | null | undefined, costBasis: number, proceeds: number): number =>
  side === 'short' ? costBasis - proceeds : proceeds - costBasis;

/**
 * A lot rebuilt from a fill whose fees weren't stored (`feesUnknown`) takes
 * its fees from the stored row of the same trade_id, the one the old sync
 * computed from the broker's fees: the stored realized P&L as is when the lot
 * is unchanged, else the stored fees prorated by quantity against the new
 * gross. With no stored row (a new close against such an open) the unknown
 * side's fees stay 0 (`carried` false).
 */
export function carryStoredFees(
  t: ClosedTradeRecord,
  stored: Pick<ClosedTradeRow, 'quantity' | 'cost_basis' | 'proceeds' | 'realized_pnl' | 'side'> | undefined,
): { trade: ClosedTradeRecord; carried: boolean } {
  if (!t.feesUnknown || !stored || !(stored.quantity > 0)) return { trade: t, carried: false };
  if (stored.quantity === t.quantity && stored.cost_basis === t.costBasis && stored.proceeds === t.proceeds
    && stored.side === (t.side ?? null)) {
    return { trade: { ...t, realizedPnL: stored.realized_pnl }, carried: true };
  }
  const storedFees = grossOf(stored.side, stored.cost_basis, stored.proceeds) - stored.realized_pnl;
  const fees = storedFees * (t.quantity / stored.quantity);
  return { trade: { ...t, realizedPnL: grossOf(t.side, t.costBasis, t.proceeds) - fees }, carried: true };
}

/**
 * Make a broker's closed trades exactly `trades` (a full rebuild from its
 * stored fills), in one transaction, writing only rows that changed. A lot
 * rebuilt from a fill stored without fees keeps the fees of its stored row
 * (carryStoredFees), so an old fill the broker no longer serves never freezes
 * or reprices anything.
 */
export function replaceBrokerTrades(
  broker: string,
  trades: ClosedTradeRecord[],
): { written: number; removed: number; total: number; carried: number; feesUnknown: number } {
  const db = getDb();
  let wanted = trades;
  let written = 0;
  let removed = 0;
  let carried = 0;
  const feesUnknown = wanted.filter((t) => t.feesUnknown).length;
  db.transaction(() => {
    const existing = new Map<string, ClosedTradeRow>();
    for (const r of db.prepare('SELECT * FROM closed_trades WHERE broker = ?').all(broker) as ClosedTradeRow[]) {
      existing.set(r.trade_id, r);
    }
    wanted = wanted.map((t) => {
      const c = carryStoredFees(t, existing.get(t.tradeId));
      if (c.carried) carried++;
      return c.trade;
    });
    const wantedIds = new Set(wanted.map((t) => t.tradeId));
    const del = db.prepare('DELETE FROM closed_trades WHERE trade_id = ?');
    for (const id of existing.keys()) if (!wantedIds.has(id)) removed += del.run(id).changes;
    const changed = wanted.filter((t) => {
      const r = existing.get(t.tradeId);
      return !r || !sameTrade(r, t);
    });
    written = upsertClosedTrades(changed).inserted;
  })();
  const total = (db.prepare('SELECT COUNT(*) FROM closed_trades WHERE broker = ?').pluck().get(broker) as number) ?? 0;
  return { written, removed, total, carried, feesUnknown };
}

/**
 * Delete all closed trades for a given broker. The trade sync no longer uses
 * this: it rebuilds from the durable fills (replaceBrokerTrades), where a wipe
 * plus a re-import from this year's fetch erased last year's trades every
 * January.
 */
export function clearBrokerTrades(broker: string): number {
  const db = getDb();
  const result = db.prepare('DELETE FROM closed_trades WHERE broker = ?').run(broker);
  return result.changes;
}

/** Get the timestamp of the last synced trade. */
export function getLastSyncTimestamp(): string | null {
  const db = getDb();
  const row = db.prepare(
    'SELECT close_date FROM closed_trades ORDER BY close_date DESC LIMIT 1'
  ).get() as { close_date: string } | undefined;
  return row?.close_date ?? null;
}
