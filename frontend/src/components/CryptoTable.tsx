import { useState } from 'react';
import type { UnifiedPosition } from '../types';
import { formatCurrency, formatSignedCurrency, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  positions: UnifiedPosition[];
  totalValue: number;
}

type SortKey = 'symbol' | 'chain' | 'quantity' | 'currentPrice' | 'marketValue' | 'dayPnL' | 'openPnL';

/** Crypto quantities are fractional — scale decimals to magnitude. */
function cryptoQty(qty: number): string {
  const abs = Math.abs(qty);
  if (abs >= 1000) return formatNumber(qty, 2);
  if (abs >= 1) return formatNumber(qty, 4);
  return formatNumber(qty, 6);
}

export default function CryptoTable({ positions, totalValue }: Props) {
  const [sortKey, setSortKey] = useState<SortKey>('marketValue');
  const [sortAsc, setSortAsc] = useState(false);

  if (positions.length === 0) return null;

  const sorted = [...positions].sort((a, b) => {
    const aVal = (a[sortKey] ?? '') as string | number;
    const bVal = (b[sortKey] ?? '') as string | number;
    const cmp = typeof aVal === 'string' ? aVal.localeCompare(bVal as string) : (aVal as number) - (bVal as number);
    return sortAsc ? cmp : -cmp;
  });

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc(!sortAsc);
    else { setSortKey(key); setSortAsc(key === 'symbol' || key === 'chain'); }
  };

  const header = (label: string, key: SortKey) => (
    <th
      className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase cursor-pointer hover:text-gray-200 select-none whitespace-nowrap"
      onClick={() => handleSort(key)}
    >
      {label} {sortKey === key ? (sortAsc ? '▲' : '▼') : ''}
    </th>
  );

  const total = positions.reduce((s, p) => s + p.marketValue, 0);
  const dayTotal = positions.reduce((s, p) => s + p.dayPnL, 0);
  const denom = totalValue || 1;

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="flex items-center gap-4 mb-4">
        <span className="text-xs text-gray-500 uppercase tracking-wider">Crypto</span>
        <span className="text-sm text-gray-300">{formatCurrency(total)}</span>
        <span className={`text-sm ${pnlColor(dayTotal)}`}>{formatSignedCurrency(dayTotal)} today</span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-800">
            <tr>
              {header('Symbol', 'symbol')}
              {header('Chain', 'chain')}
              {header('Qty', 'quantity')}
              {header('Price', 'currentPrice')}
              {header('Mkt Value', 'marketValue')}
              {header('Day P&L', 'dayPnL')}
              {header('Open P&L', 'openPnL')}
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Source</th>
              <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase whitespace-nowrap">% Port</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {sorted.map((pos) => {
              const pct = (Math.abs(pos.marketValue) / denom) * 100;
              return (
                <tr key={pos.id} className="hover:bg-gray-800/30">
                  <td className="px-3 py-2 font-medium">{pos.symbol}</td>
                  <td className="px-3 py-2 text-gray-400 capitalize">{pos.chain ?? '—'}</td>
                  <td className="px-3 py-2 font-mono">{cryptoQty(pos.quantity)}</td>
                  <td className="px-3 py-2 font-mono">{formatCurrency(pos.currentPrice, pos.currentPrice < 1 ? 4 : 2)}</td>
                  <td className="px-3 py-2 font-mono">{formatCurrency(pos.marketValue)}</td>
                  <td className={`px-3 py-2 font-mono ${pnlColor(pos.dayPnL)}`}>{formatSignedCurrency(pos.dayPnL)}</td>
                  <td className={`px-3 py-2 font-mono ${pos.costBasisAvailable ? pnlColor(pos.openPnL) : 'text-gray-600'}`} title={pos.costBasisAvailable ? undefined : 'No cost basis for on-chain wallets'}>
                    {pos.costBasisAvailable ? formatSignedCurrency(pos.openPnL) : '—'}
                  </td>
                  <td className="px-3 py-2"><AccountTag tag={pos.accountTag} /></td>
                  <td className="px-3 py-2 font-mono text-gray-400">{pct.toFixed(1)}%</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
