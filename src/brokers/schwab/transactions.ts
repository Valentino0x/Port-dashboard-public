import { schwabGet } from './client';
import { getHash, isHashMapInitialized, initAccountHashMap } from './account-hash';
import { getAccountsByBroker } from '../../config/accounts';

export interface SchwabTransaction {
  activityId: number;
  time: string;
  type: string;       // 'TRADE', 'DIVIDEND', etc.
  status: string;
  subAccount: string;
  tradeDate: string;
  netAmount: number;   // Realized P&L for the transaction
  description: string;
  accountNumber: string;
  /** The order the execution belongs to (every TRADE carries one; a spread's legs share it). */
  orderId?: number | string;
  transferItems?: {
    instrument: {
      symbol: string;
      assetType: string;
      description?: string;
      rootSymbol?: string;
    };
    positionEffect?: string; // 'OPENING' | 'CLOSING'
    amount: number;
    cost: number;
    price: number;
  }[];
}

/** Fetch trade transactions for a single Schwab account. */
export async function fetchTransactions(
  accountId: string,
  startDate: string, // ISO date e.g. '2026-01-01'
  endDate: string
): Promise<SchwabTransaction[]> {
  if (!isHashMapInitialized()) {
    await initAccountHashMap();
  }

  const hash = getHash(accountId);
  // Schwab expects ISO 8601 datetime format for startDate/endDate
  const startISO = startDate.includes('T') ? startDate : `${startDate}T00:00:00.000Z`;
  const endISO = endDate.includes('T') ? endDate : `${endDate}T23:59:59.000Z`;
  const data = await schwabGet<SchwabTransaction[]>(
    `/trader/v1/accounts/${hash}/transactions`,
    {
      params: {
        types: 'TRADE',
        startDate: startISO,
        endDate: endISO,
      },
    }
  );

  return data ?? [];
}

/**
 * Fetch trade transactions from all Schwab accounts since a given date.
 * Schwab limits queries to 60-day windows, so we chunk if needed.
 */
export async function fetchAllSchwabTransactions(
  startDate: string,
  endDate?: string
): Promise<SchwabTransaction[]> {
  return (await fetchSchwabTransactionsForSync(startDate, endDate)).txns;
}

/** Schwab documents a 3,000-transaction cap per response; a window that hits it may be cut short. */
const MAX_TXNS_PER_RESPONSE = 3000;

export interface SchwabTransactionsPull {
  txns: SchwabTransaction[];
  /**
   * Accounts whose every window came back (none failed, none at the response
   * cap). Only these may have stored fills that the fetch didn't return
   * removed (src/db/fills.ts mergeBrokerFills).
   */
  completeAccounts: string[];
}

function addUtcDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Back-to-back windows of at most 60 days covering startDate..endDate, both
 * included (YYYY-MM-DD). Whole days in UTC: the old builder stepped with the
 * local-time setDate on UTC-midnight dates, so a window crossing the autumn
 * DST change ended an hour late, the next one began a day late, and that day
 * was never fetched; it also left out the last day when a window ended the
 * day before it.
 */
export function schwabWindows(startDate: string, endDate: string): { start: string; end: string }[] {
  const windows: { start: string; end: string }[] = [];
  const last = endDate.slice(0, 10);
  let start = startDate.slice(0, 10);
  while (start <= last) {
    const capped = addUtcDays(start, 59); // 60-day max window
    const end = capped < last ? capped : last;
    windows.push({ start, end });
    start = addUtcDays(end, 1);
  }
  return windows;
}

/** fetchAllSchwabTransactions, plus which accounts came back complete. */
export async function fetchSchwabTransactionsForSync(
  startDate: string,
  endDate?: string
): Promise<SchwabTransactionsPull> {
  const end = endDate ?? new Date().toISOString().split('T')[0];
  const accounts = getAccountsByBroker('schwab');
  const results: SchwabTransaction[] = [];
  const completeAccounts: string[] = [];

  const windows = schwabWindows(startDate, end);

  // Fetch sequentially to respect rate limits; skip accounts that fail (e.g., missing hash)
  for (const account of accounts) {
    let complete = true;
    for (const window of windows) {
      try {
        const txns = await fetchTransactions(account.id, window.start, window.end);
        results.push(...txns);
        if (txns.length >= MAX_TXNS_PER_RESPONSE) {
          console.warn(`[schwab-txns] ${account.id}: ${txns.length} transactions in ${window.start}..${window.end} — may be truncated`);
          complete = false;
        }
      } catch (err) {
        console.warn(`[schwab-txns] Failed to fetch transactions for ${account.id}: ${String(err)}`);
        complete = false;
      }
    }
    if (complete) completeAccounts.push(account.id);
  }

  return { txns: results, completeAccounts };
}
