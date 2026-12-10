import { useState, useEffect, useCallback } from 'react';
import { usePlaidLink } from 'react-plaid-link';
import {
  useFinanceOverview,
  createLinkToken,
  exchangeToken,
  removeEnrollmentApi,
  fetchTransactions,
} from '../hooks/useFinance';
import type { FinanceBalance, FinanceTransaction } from '../types';
import { formatCurrency } from '../utils/format';

export default function FinanceTab() {
  const { enrollments, balances, loading, error, refresh } = useFinanceOverview(true);
  const [linkToken, setLinkToken] = useState<string | null>(null);

  const fetchLinkToken = useCallback(async () => {
    try {
      const token = await createLinkToken();
      setLinkToken(token);
    } catch (err) {
      console.error('[plaid] Failed to create link token:', err);
    }
  }, []);

  useEffect(() => {
    fetchLinkToken();
  }, [fetchLinkToken]);

  const { open, ready } = usePlaidLink({
    token: linkToken,
    onSuccess: async (publicToken, metadata) => {
      const name = metadata.institution?.name ?? 'Unknown';
      await exchangeToken(publicToken, name);
      refresh();
      // Get a fresh link token for next use
      fetchLinkToken();
    },
  });

  const depository = balances.filter((b) => b.type === 'depository');
  const credit = balances.filter((b) => b.type === 'credit');

  const totalCash = depository.reduce((sum, b) => sum + parseFloat(b.available || b.ledger || '0'), 0);
  const totalCredit = credit.reduce((sum, b) => sum + parseFloat(b.ledger || b.available || '0'), 0);

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100">
      {/* Header */}
      <div className="px-6 py-4 border-b border-gray-800 flex items-center justify-between">
        <h1 className="text-xl font-bold tracking-wide">PERSONAL FINANCE</h1>
        <button
          onClick={() => open()}
          disabled={!ready}
          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded text-sm text-white transition-colors"
        >
          Link Account
        </button>
      </div>

      {error && (
        <div className="mx-6 mt-4 rounded bg-red-500/10 px-3 py-2 text-xs text-red-400">{error}</div>
      )}

      {loading && balances.length === 0 && (
        <div className="flex items-center justify-center py-20 text-gray-500">Loading...</div>
      )}

      {enrollments.length === 0 && !loading && (
        <div className="flex flex-col items-center justify-center py-20 text-gray-500">
          <p className="mb-4">No bank accounts linked yet.</p>
          <button onClick={() => open()} disabled={!ready} className="text-blue-400 hover:underline text-sm">
            Link your first account
          </button>
        </div>
      )}

      {balances.length > 0 && (
        <>
          {/* Summary cards */}
          <div className="px-6 py-4 border-b border-gray-800">
            <div className="grid grid-cols-2 gap-4">
              <div className="bg-gray-900 rounded-lg p-4">
                <div className="text-xs text-gray-500 uppercase tracking-wider">Cash & Savings</div>
                <div className="text-2xl font-bold text-emerald-400 mt-1">{formatCurrency(totalCash)}</div>
                <div className="text-xs text-gray-500 mt-1">{depository.length} account(s)</div>
              </div>
              <div className="bg-gray-900 rounded-lg p-4">
                <div className="text-xs text-gray-500 uppercase tracking-wider">Credit Card Balances</div>
                <div className="text-2xl font-bold text-red-400 mt-1">{formatCurrency(totalCredit)}</div>
                <div className="text-xs text-gray-500 mt-1">{credit.length} card(s)</div>
              </div>
            </div>
          </div>

          {/* Account details */}
          <div className="px-6 py-4 border-b border-gray-800">
            <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Accounts</div>
            <div className="space-y-2">
              {balances.map((b) => (
                <AccountRow key={b.account_id} balance={b} />
              ))}
            </div>
          </div>

          {/* Linked institutions */}
          <div className="px-6 py-4 border-b border-gray-800">
            <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Linked Institutions</div>
            {enrollments.map((e) => (
              <div key={e.id} className="flex items-center justify-between py-2 text-sm">
                <span className="text-gray-300">{e.institution_name}</span>
                <button
                  onClick={async () => { await removeEnrollmentApi(e.id); refresh(); }}
                  className="text-xs text-red-400 hover:text-red-300"
                >
                  Unlink
                </button>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function AccountRow({ balance }: { balance: FinanceBalance }) {
  const [expanded, setExpanded] = useState(false);
  const [transactions, setTransactions] = useState<FinanceTransaction[]>([]);

  useEffect(() => {
    if (expanded && transactions.length === 0) {
      fetchTransactions(balance.account_id, 25).then(setTransactions).catch(() => {});
    }
  }, [expanded, balance.account_id, transactions.length]);

  const amount = parseFloat(balance.available || balance.ledger || '0');

  return (
    <div className="bg-gray-900/50 rounded-lg">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center justify-between px-4 py-3 hover:bg-gray-800/50 rounded-lg transition-colors"
      >
        <div className="flex items-center gap-3">
          <span className="text-gray-300 font-medium">{balance.name}</span>
          <span className="text-xs text-gray-500">{balance.institution} ****{balance.last_four}</span>
        </div>
        <span className="text-gray-200 font-mono">{formatCurrency(amount)}</span>
      </button>
      {expanded && transactions.length > 0 && (
        <div className="px-4 pb-3 overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-800">
                <th className="py-1 text-left text-gray-500 font-medium">Date</th>
                <th className="py-1 text-left text-gray-500 font-medium">Description</th>
                <th className="py-1 text-left text-gray-500 font-medium">Category</th>
                <th className="py-1 text-right text-gray-500 font-medium">Amount</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-800/50">
              {transactions.map((tx) => {
                const txAmt = parseFloat(tx.amount);
                return (
                  <tr key={tx.id} className="text-gray-400">
                    <td className="py-1 pr-3 font-mono whitespace-nowrap">{tx.date}</td>
                    <td className="py-1 pr-3">{tx.description}</td>
                    <td className="py-1 pr-3">{tx.details?.category ?? '-'}</td>
                    <td className={`py-1 text-right font-mono ${txAmt < 0 ? 'text-red-400' : 'text-emerald-400'}`}>
                      {formatCurrency(txAmt, 2)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
