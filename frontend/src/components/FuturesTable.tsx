import { useState } from 'react';
import type { UnifiedPosition } from '../types';
import { formatCurrency, formatSignedCurrency, formatNumber, formatPercent } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  positions: UnifiedPosition[];
}

type SortKey = 'symbol' | 'marketValue' | 'dayPnL' | 'openPnL' | 'openPnLPercent';

export default function FuturesTable({ positions }: Props) {
  const [sortKey, setSortKey] = useState<SortKey>('marketValue');
  const [sortAsc, setSortAsc] = useState(false);

  const sorted = [...positions].sort((a, b) => {
    const aVal = sortKey === 'symbol' ? a.symbol : a[sortKey];
    const bVal = sortKey === 'symbol' ? b.symbol : b[sortKey];
    const cmp = typeof aVal === 'string' ? aVal.localeCompare(bVal as string) : (aVal as number) - (bVal as number);
    return sortAsc ? cmp : -cmp;
  });

  const handleSort = (key: SortKey) => {
    if (sortKey === key) setSortAsc(!sortAsc);
    else { setSortKey(key); setSortAsc(key === 'symbol'); }
  };

  const header = (label: string, key: SortKey) => (
    <th
      className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase cursor-pointer hover:text-gray-200 select-none"
      onClick={() => handleSort(key)}
    >
      {label} {sortKey === key ? (sortAsc ? '▲' : '▼') : ''}
    </th>
  );

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-gray-800">
          <tr>
            {header('Symbol', 'symbol')}
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Qty</th>
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Price</th>
            {header('Notional', 'marketValue')}
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Mult</th>
            {header('Day P&L', 'dayPnL')}
            {header('Open P&L', 'openPnL')}
            {header('Open %', 'openPnLPercent')}
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Margin</th>
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Acct</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-800/50">
          {sorted.map((pos) => (
            <tr key={pos.id} className="hover:bg-gray-800/30">
              <td className="px-3 py-2 font-medium">{pos.symbol}</td>
              <td className="px-3 py-2 font-mono">{formatNumber(pos.quantity)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.currentPrice, pos.currentPrice < 1 ? 6 : 2)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.notionalValue ?? pos.marketValue)}</td>
              <td className="px-3 py-2 font-mono text-gray-400">{pos.contractMultiplier ?? '—'}</td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.dayPnL)}`}>
                {formatSignedCurrency(pos.dayPnL)}
              </td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnL)}`}>
                {formatSignedCurrency(pos.openPnL)}
              </td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnLPercent)}`}>
                {formatPercent(pos.openPnLPercent)}
              </td>
              <td className="px-3 py-2 font-mono text-gray-400">
                {pos.margin ? formatCurrency(pos.margin.maintenance) : '—'}
              </td>
              <td className="px-3 py-2"><AccountTag tag={pos.accountTag} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
