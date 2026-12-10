import { useState } from 'react';
import type { UnifiedPosition } from '../types';
import { formatCurrency, formatSignedCurrency, formatPercent, formatNumber } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  positions: UnifiedPosition[];
}

import { useLinkedSymbol } from '../lib/groups';

type SortKey = 'symbol' | 'quantity' | 'currentPrice' | 'marketValue' | 'dayPnL' | 'openPnL' | 'openPnLPercent';

export default function EquitiesTable({ positions }: Props) {
  const link = useLinkedSymbol();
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
            {header('Qty', 'quantity')}
            {header('Price', 'currentPrice')}
            {header('Mkt Value', 'marketValue')}
            {header('Day P&L', 'dayPnL')}
            {header('Open P&L', 'openPnL')}
            {header('Open %', 'openPnLPercent')}
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Acct</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-800/50">
          {sorted.map((pos) => (
            <tr
              key={pos.id}
              onClick={() => link.publish(pos.symbol, 'positions')}
              title={link.group ? `Send ${pos.symbol} to group ${link.group}` : undefined}
              className={`cursor-pointer ${link.symbol === pos.symbol ? 'bg-gray-800/60' : 'hover:bg-gray-800/30'}`}
            >
              <td className="px-3 py-2 font-medium">{pos.symbol}</td>
              <td className="px-3 py-2 font-mono">{formatNumber(pos.quantity)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.currentPrice, 2)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.marketValue)}</td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.dayPnL)}`}>
                {formatSignedCurrency(pos.dayPnL)}
              </td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnL)}`}>
                {formatSignedCurrency(pos.openPnL)}
              </td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.openPnLPercent)}`}>
                {formatPercent(pos.openPnLPercent)}
              </td>
              <td className="px-3 py-2"><AccountTag tag={pos.accountTag} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
