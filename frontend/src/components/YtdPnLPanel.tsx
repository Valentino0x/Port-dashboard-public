import { useEffect, useState } from 'react';
import type { YtdPnLSummary } from '../types';
import { fetchYtdPnL } from '../hooks/usePortfolio';
import { formatSignedCurrency, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

export default function YtdPnLPanel() {
  const [ytd, setYtd] = useState<YtdPnLSummary | null>(null);

  useEffect(() => {
    fetchYtdPnL().then(setYtd).catch(() => {});
    const interval = setInterval(() => {
      fetchYtdPnL().then(setYtd).catch(() => {});
    }, 60_000);
    return () => clearInterval(interval);
  }, []);

  if (!ytd) return null;

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">YTD P&L</div>

      <div className="grid grid-cols-3 gap-4 mb-4">
        <div className="bg-gray-900 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">Realized</div>
          <div className={`text-xl font-bold ${pnlColor(ytd.realized.total)}`}>
            {formatSignedCurrency(ytd.realized.total)}
          </div>
          <div className="text-xs text-gray-500 mt-1">
            {formatNumber(ytd.realized.tradeCount)} trades · {formatNumber(ytd.realized.winCount)}W / {formatNumber(ytd.realized.lossCount)}L
          </div>
        </div>
        <div className="bg-gray-900 rounded-lg p-3">
          <div className="text-xs text-gray-400 mb-1">Unrealized</div>
          <div className={`text-xl font-bold ${pnlColor(ytd.unrealized.total)}`}>
            {formatSignedCurrency(ytd.unrealized.total)}
          </div>
        </div>
        <div className="bg-gray-900 rounded-lg p-3 border border-gray-700">
          <div className="text-xs text-gray-400 mb-1">Combined</div>
          <div className={`text-xl font-bold ${pnlColor(ytd.combined.total)}`}>
            {formatSignedCurrency(ytd.combined.total)}
          </div>
        </div>
      </div>

      {/* By asset class */}
      <div className="grid grid-cols-3 gap-4 mb-4">
        {(['equities', 'options', 'futures'] as const).map((cls) => (
          <div key={cls} className="bg-gray-900/50 rounded-lg p-2 text-center">
            <div className="text-xs text-gray-500 capitalize">{cls}</div>
            <div className={`text-sm font-semibold ${pnlColor(ytd.realized.byAssetClass[cls])}`}>
              {formatSignedCurrency(ytd.realized.byAssetClass[cls])}
            </div>
          </div>
        ))}
      </div>

      {/* By account */}
      <div className="flex flex-wrap gap-3">
        {ytd.combined.byAccount.map((a) => {
          const closed = ytd.closedAccounts?.find((c) => c.accountTag === a.accountTag);
          return (
            <div
              key={a.accountTag}
              className={`flex items-center gap-2 rounded px-3 py-1.5 ${closed ? 'bg-gray-900/30 border border-dashed border-gray-700' : 'bg-gray-900/50'}`}
              title={closed ? `${closed.label}: ${closed.trades} closed positions, last ${closed.lastClose ?? '—'}. Realized only, from the trading-analyzer import.` : undefined}
            >
              <AccountTag tag={a.accountTag} />
              <span className={`text-sm font-mono ${pnlColor(a.pnl)}`}>
                {formatSignedCurrency(a.pnl)}
              </span>
              {closed && <span className="text-[10px] font-mono text-gray-600">closed</span>}
            </div>
          );
        })}
      </div>
      {ytd.closedAccounts && ytd.closedAccounts.length > 0 && (
        <div className="text-[11px] text-gray-500 mt-2">
          Includes {ytd.closedAccounts.length} closed accounts ({formatSignedCurrency(ytd.closedAccounts.reduce((s, c) => s + c.pnl, 0))} realized).
          Realized counts lots by close date, so gains carried into January from 2025 are in it; NAV-based YTD differs by those.
        </div>
      )}
    </div>
  );
}
