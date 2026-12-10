import { schwabGet } from './client';
import { AccountConfig } from '../types';
import { getAccountsByBroker } from '../../config/accounts';

/**
 * Schwab returns encrypted account ID hashes in API responses.
 * We need to map these hashes back to our known account IDs.
 *
 * On first call, we fetch all accounts and build the mapping
 * by matching account numbers to our config.
 */

interface SchwabAccountNumber {
  accountNumber: string;
  hashValue: string;
}

// Maps encrypted hash → raw account ID
const hashToIdMap = new Map<string, string>();
// Maps raw account ID → encrypted hash
const idToHashMap = new Map<string, string>();

/** Fetch account number/hash pairs and build the mapping. */
export async function initAccountHashMap(): Promise<void> {
  const accounts = await schwabGet<SchwabAccountNumber[]>('/trader/v1/accounts/accountNumbers');

  const schwabConfigs = getAccountsByBroker('schwab');
  const configMap = new Map(schwabConfigs.map((c) => [c.id, c]));

  for (const acct of accounts) {
    if (configMap.has(acct.accountNumber)) {
      hashToIdMap.set(acct.hashValue, acct.accountNumber);
      idToHashMap.set(acct.accountNumber, acct.hashValue);
    }
  }
}

/** Get the encrypted hash for a raw account ID. */
export function getHash(accountId: string): string {
  const hash = idToHashMap.get(accountId);
  if (!hash) {
    throw new Error(`Schwab: No hash mapping for account ${accountId}. Call initAccountHashMap() first.`);
  }
  return hash;
}

/** Get the raw account ID for an encrypted hash. */
export function getAccountId(hash: string): string {
  const id = hashToIdMap.get(hash);
  if (!id) {
    throw new Error(`Schwab: Unknown account hash ${hash}.`);
  }
  return id;
}

/** Get the AccountConfig for an encrypted hash. */
export function getAccountConfigByHash(hash: string): AccountConfig | undefined {
  const id = hashToIdMap.get(hash);
  if (!id) return undefined;
  return getAccountsByBroker('schwab').find((a) => a.id === id);
}

export function isHashMapInitialized(): boolean {
  return hashToIdMap.size > 0;
}
