import { AccountConfig } from '../brokers/types';

export const ACCOUNTS: AccountConfig[] = [
  {
    id: '10000001',
    broker: 'tradestation',
    type: 'roth_ira',
    label: 'TS Roth IRA',
    tag: 'TS-R',
    capabilities: ['equity', 'option'],
  },
  {
    id: '10000002',
    broker: 'tradestation',
    type: 'taxable',
    label: 'Main',
    tag: 'TS-M',
    capabilities: ['equity', 'option'],
  },
  {
    id: '20000001',
    broker: 'schwab',
    type: '401k',
    label: 'Schwab 401k',
    tag: 'SC-4k',
    capabilities: ['equity', 'option'],
  },
  // Futures ride along inside this account: the linked futures division
  // account (SCHFUT01) is INVISIBLE to the Trader API (verified 2026-08-04
  // — /accounts and /accountNumbers return securities accounts only), so
  // futures positions + cash are user-maintained via the dashboard's
  // Futures Admin panel under THIS account id, marked live off TradeStation
  // quotes, and added to the account total — matching Schwab's own website
  // presentation (aggregatedBalance = securities + futures).
  {
    id: '20000002',
    broker: 'schwab',
    type: 'taxable',
    label: 'Schwab Main',
    tag: 'SC-M',
    capabilities: ['equity', 'option', 'future'],
  },
  // ── Crypto sources (populate once the matching .env keys/addresses are set) ──
  {
    id: 'coinbase',
    broker: 'coinbase',
    type: 'crypto',
    label: 'Coinbase',
    tag: 'CB',
    capabilities: ['crypto'],
  },
  {
    id: 'wallet-evm',
    broker: 'wallet',
    type: 'crypto',
    label: 'EVM Wallets',
    tag: 'W-EVM',
    capabilities: ['crypto'],
  },
  {
    id: 'wallet-sol',
    broker: 'wallet',
    type: 'crypto',
    label: 'Solana Wallets',
    tag: 'W-SOL',
    capabilities: ['crypto'],
  },
];

export function getAccountById(id: string): AccountConfig | undefined {
  return ACCOUNTS.find((a) => a.id === id);
}

export function getAccountByTag(tag: string): AccountConfig | undefined {
  return ACCOUNTS.find((a) => a.tag === tag);
}

export function getAccountsByBroker(broker: string): AccountConfig[] {
  return ACCOUNTS.filter((a) => a.broker === broker);
}
