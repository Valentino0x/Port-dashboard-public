import { useState } from 'react';
import type { UnifiedPosition } from '../types';
import { formatCurrency, formatSignedCurrency, formatNumber, formatDelta, formatPercent } from '../utils/format';
import { pnlColor } from '../utils/colors';
import AccountTag from './AccountTag';

interface Props {
  positions: UnifiedPosition[];
}

type SortKey = 'symbol' | 'marketValue' | 'dayPnL' | 'delta' | 'theta' | 'daysToExpiration';

export default function OptionsTable({ positions }: Props) {
  const [sortKey, setSortKey] = useState<SortKey>('marketValue');
  const [sortAsc, setSortAsc] = useState(false);

  const getSortValue = (pos: UnifiedPosition, key: SortKey): number | string => {
    switch (key) {
      case 'symbol': return pos.symbol;
      case 'delta': return pos.greeks?.delta ?? 0;
      case 'theta': return pos.greeks?.theta ?? 0;
      case 'daysToExpiration': return pos.daysToExpiration ?? 999;
      default: return pos[key] as number;
    }
  };

  const sorted = [...positions].sort((a, b) => {
    const aVal = getSortValue(a, sortKey);
    const bVal = getSortValue(b, sortKey);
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
            {header('Mkt Value', 'marketValue')}
            {header('Day P&L', 'dayPnL')}
            {header('DTE', 'daysToExpiration')}
            {header('Delta', 'delta')}
            {header('Theta', 'theta')}
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">IV</th>
            <th className="px-3 py-2 text-left text-xs font-medium text-gray-400 uppercase">Acct</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-800/50">
          {sorted.map((pos) => (
            <tr key={pos.id} className="hover:bg-gray-800/30">
              <td className="px-3 py-2">
                <span className="font-medium">{pos.symbol}</span>
                <span className="ml-2 text-xs text-gray-500">
                  {pos.optionType === 'call' ? 'C' : 'P'}{pos.strikePrice}
                </span>
              </td>
              <td className="px-3 py-2 font-mono">{formatNumber(pos.quantity)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.currentPrice, 2)}</td>
              <td className="px-3 py-2 font-mono">{formatCurrency(pos.marketValue)}</td>
              <td className={`px-3 py-2 font-mono ${pnlColor(pos.dayPnL)}`}>
                {formatSignedCurrency(pos.dayPnL)}
              </td>
              <td className="px-3 py-2 font-mono text-gray-300">{pos.daysToExpiration ?? '—'}</td>
              <td className="px-3 py-2 font-mono">{pos.greeks ? formatDelta(pos.greeks.delta) : '—'}</td>
              <td className="px-3 py-2 font-mono">{pos.greeks ? pos.greeks.theta.toFixed(2) : '—'}</td>
              <td className="px-3 py-2 font-mono text-gray-300">
                {pos.greeks ? `${(pos.greeks.impliedVolatility * 100).toFixed(0)}%` : '—'}
              </td>
              <td className="px-3 py-2"><AccountTag tag={pos.accountTag} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
