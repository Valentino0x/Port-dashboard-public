import type { PortfolioGreeks } from '../types';
import { formatDelta, formatSignedCurrency, formatNumber } from '../utils/format';

interface Props {
  greeks: PortfolioGreeks;
}

export default function GreeksPanel({ greeks }: Props) {
  const items = [
    { label: 'Delta', value: formatDelta(greeks.totalDelta) },
    { label: 'Gamma', value: formatDelta(greeks.totalGamma) },
    { label: 'Theta', value: `${formatSignedCurrency(greeks.totalTheta)}/d` },
    { label: 'Vega', value: formatSignedCurrency(greeks.totalVega) },
    { label: 'Beta-Wtd Delta', value: `${formatSignedCurrency(greeks.betaWeightedDelta)} SPY` },
  ];

  return (
    <div className="px-6 py-4 border-b border-gray-800">
      <div className="text-xs text-gray-500 uppercase tracking-wider mb-3">
        Portfolio Greeks <span className="text-gray-600">(all options across all accounts)</span>
      </div>
      <div className="grid grid-cols-5 gap-4">
        {items.map((item) => (
          <div key={item.label} className="bg-gray-900 rounded-lg p-3 text-center">
            <div className="text-xs text-gray-400 mb-1">{item.label}</div>
            <div className="text-lg font-semibold font-mono">{item.value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
