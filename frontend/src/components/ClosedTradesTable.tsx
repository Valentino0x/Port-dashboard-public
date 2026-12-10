import { useEffect, useState } from 'react';
import type { ClosedTrade } from '../types';
import { fetchClosedTrades } from '../hooks/usePortfolio';
import { formatCurrency, formatSignedCurrency, formatPercent, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

export default function ClosedTradesTable({ embedded = false }: { embedded?: boolean } = {}) {
  const [trades, setTrades] = useState<ClosedTrade[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;

  useEffect(() => {
    fetchClosedTrades({ page, pageSize })
      .then((r) => { setTrades(r.trades); setTotal(r.total); })
      .catch(() => {});
  }, [page]);

  const totalPages = Math.ceil(total / pageSize);

  if (trades.length === 0 && page === 1) {
    return (
      <div className="px-6 py-4">
        <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">Closed Trades</div>
        <div className="text-gray-600 text-sm text-center py-8">
          No closed trades synced yet.
        </div>
      </div>
    );
  }

  return (
    <div className={embedded ? '' : 'px-6 py-4'}>
      <div className="flex items-center justify-between mb-3">
        <div className="text-xs text-gray-500 uppercase tracking-wider">
          {embedded ? 'Lots' : 'Closed Trades'} <span className="text-gray-600">({formatNumber(total)} total)</span>
        </div>
        {totalPages > 1 && (
          <div className="flex items-center gap-2 text-sm">
            <button
              onClick={() => setPage(Math.max(1, page - 1))}
              disabled={page === 1}
              className="px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-white disabled:opacity-30"
            >
              Prev
            </button>
            <span className="text-gray-500">{page} / {totalPages}</span>
            <button
              onClick={() => setPage(Math.min(totalPages, page + 1))}
              disabled={page === totalPages}
              className="px-2 py-1 rounded bg-gray-800 text-gray-400 hover:text-white disabled:opacity-30"
            >
              Next
            </button>
          </div>
        )}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-800">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Date</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Symbol</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Type</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Qty</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Proceeds</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Cost</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">P&L</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">P&L %</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Acct</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {trades.map((t) => (
              <tr key={t.tradeId} className="hover:bg-gray-800/30">
                <td className="px-3 py-2 text-gray-400">{t.closeDate}</td>
                <td className="px-3 py-2 font-medium">{t.symbol}</td>
                <td className="px-3 py-2 text-gray-400 text-xs uppercase">{t.assetType}</td>
                <td className="px-3 py-2 font-mono">{formatNumber(t.quantity)}</td>
                <td className="px-3 py-2 font-mono">{formatCurrency(t.proceeds, 2)}</td>
                <td className="px-3 py-2 font-mono">{formatCurrency(t.costBasis, 2)}</td>
                <td className={`px-3 py-2 font-mono ${pnlColor(t.realizedPnL)}`}>
                  {formatSignedCurrency(t.realizedPnL, 2)}
                </td>
                <td className={`px-3 py-2 font-mono ${pnlColor(t.realizedPnLPercent)}`}>
                  {formatPercent(t.realizedPnLPercent)}
                </td>
                <td className="px-3 py-2"><AccountTag tag={t.accountTag} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
