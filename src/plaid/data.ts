import { CountryCode, Products } from 'plaid';
import { plaidClient } from './client';
import { getDb } from '../db/schema';
import { Cache } from '../engine/cache';

// ── DB types ──

interface ItemRow {
  id: number;
  access_token: string;
  item_id: string;
  institution_name: string;
  enrolled_at: string;
  last_synced: string | null;
  active: number;
}

// ── Item CRUD ──

export function getItems(): ItemRow[] {
  const db = getDb();
  return db.prepare('SELECT * FROM plaid_items WHERE active = 1').all() as ItemRow[];
}

export function saveItem(accessToken: string, itemId: string, institutionName: string): void {
  const db = getDb();
  db.prepare(
    'INSERT OR IGNORE INTO plaid_items (access_token, item_id, institution_name) VALUES (?, ?, ?)'
  ).run(accessToken, itemId, institutionName);
}

export function removeItem(id: number): void {
  const db = getDb();
  db.prepare('UPDATE plaid_items SET active = 0 WHERE id = ?').run(id);
}

// ── Link token ──

export async function createLinkToken(): Promise<string> {
  const response = await plaidClient.linkTokenCreate({
    user: { client_user_id: 'portfolio-dashboard-user' },
    client_name: 'Portfolio Dashboard',
    products: [Products.Transactions],
    country_codes: [CountryCode.Us],
    language: 'en',
  });
  return response.data.link_token;
}

// ── Token exchange ──

export async function exchangePublicToken(publicToken: string): Promise<{ accessToken: string; itemId: string }> {
  const response = await plaidClient.itemPublicTokenExchange({ public_token: publicToken });
  return { accessToken: response.data.access_token, itemId: response.data.item_id };
}

// ── Balance types (matches existing frontend FinanceBalance shape) ──

export interface BalanceWithMeta {
  account_id: string;
  available: string | null;
  ledger: string | null;
  name: string;
  type: string;
  subtype: string;
  institution: string;
  last_four: string;
}

const balancesCache = new Cache<BalanceWithMeta[]>();
const BALANCES_TTL = 60_000;

export async function getAccountBalances(): Promise<BalanceWithMeta[]> {
  const cached = balancesCache.get('all');
  if (cached) return cached;

  const items = getItems();
  const results: BalanceWithMeta[] = [];

  for (const item of items) {
    try {
      const response = await plaidClient.accountsGet({ access_token: item.access_token });
      for (const acct of response.data.accounts) {
        const mask = acct.mask ?? '';
        results.push({
          account_id: acct.account_id,
          available: acct.balances.available != null ? String(acct.balances.available) : null,
          ledger: acct.balances.current != null ? String(acct.balances.current) : null,
          name: acct.name,
          type: acct.type,
          subtype: acct.subtype ?? '',
          institution: item.institution_name,
          last_four: mask,
        });
      }
    } catch (err) {
      console.warn(`[plaid] Balance fetch error for item ${item.id}:`, String(err));
    }
  }

  balancesCache.set('all', results, BALANCES_TTL);
  return results;
}

// ── Transactions ──

export interface PlaidTransaction {
  id: string;
  account_id: string;
  amount: string;
  date: string;
  description: string;
  details: {
    category: string;
    counterparty: { name: string; type: string };
    processing_status: string;
  };
  status: string;
  type: string;
}

export async function getTransactions(accountId: string, count = 50): Promise<PlaidTransaction[]> {
  const items = getItems();

  // Plaid transactions require a date range
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  for (const item of items) {
    try {
      const response = await plaidClient.transactionsGet({
        access_token: item.access_token,
        start_date: startDate,
        end_date: endDate,
        options: { account_ids: [accountId], count },
      });

      return response.data.transactions.map((tx) => ({
        id: tx.transaction_id,
        account_id: tx.account_id,
        amount: String(tx.amount),
        date: tx.date,
        description: tx.name ?? tx.merchant_name ?? '',
        details: {
          category: tx.personal_finance_category?.primary ?? tx.category?.join(', ') ?? '',
          counterparty: {
            name: tx.merchant_name ?? '',
            type: tx.payment_channel ?? '',
          },
          processing_status: tx.pending ? 'pending' : 'complete',
        },
        status: tx.pending ? 'pending' : 'posted',
        type: tx.amount < 0 ? 'credit' : 'debit',
      }));
    } catch {
      continue;
    }
  }

  return [];
}
