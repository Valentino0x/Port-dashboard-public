import type { HfResult, HfRiskOutput } from '../../types';

interface Props { result: HfResult; tickers: string[]; }

function isRisk(payload: unknown): payload is HfRiskOutput {
  return Boolean(payload && typeof payload === 'object' && 'remaining_position_limit' in payload);
}

export default function RiskPanel({ result, tickers }: Props) {
  // Risk manager output is keyed under 'risk_management_agent_<suffix>' OR 'risk_manager' depending on graph layout
  const riskKey = Object.keys(result.analyst_signals).find((k) => k.startsWith('risk_management_agent') || k === 'risk_manager');
  if (!riskKey) {
    return <div className="text-gray-500 font-mono text-sm py-4">No risk metrics returned.</div>;
  }
  const riskByTicker = result.analyst_signals[riskKey];

  return (
    <div className="bg-gray-900/80 border border-gray-800 rounded overflow-x-auto">
      <table className="w-full text-sm">
        <thead className="border-b border-gray-800">
          <tr className="text-gray-400">
            <th className="px-3 py-2 text-left text-xs font-mono uppercase">Ticker</th>
            <th className="px-3 py-2 text-right text-xs font-mono uppercase">Position Limit</th>
            <th className="px-3 py-2 text-right text-xs font-mono uppercase">Vol (Annual)</th>
            <th className="px-3 py-2 text-right text-xs font-mono uppercase">Vol Pctile</th>
            <th className="px-3 py-2 text-right text-xs font-mono uppercase">Avg Corr</th>
            <th className="px-3 py-2 text-left text-xs font-mono uppercase">Reasoning</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-800/50">
          {tickers.map((t) => {
            const risk = riskByTicker?.[t];
            if (!isRisk(risk)) {
              return (
                <tr key={t}>
                  <td className="px-3 py-2 font-medium">{t}</td>
                  <td colSpan={5} className="px-3 py-2 text-gray-600 text-xs">no data</td>
                </tr>
              );
            }
            const vol = risk.volatility_metrics;
            const corr = risk.correlation_metrics;
            return (
              <tr key={t} className="hover:bg-gray-800/30">
                <td className="px-3 py-2 font-medium">{t}</td>
                <td className="px-3 py-2 font-mono text-right">
                  ${risk.remaining_position_limit.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                </td>
                <td className="px-3 py-2 font-mono text-right text-gray-300">
                  {vol ? `${vol.annualized.toFixed(1)}%` : '—'}
                </td>
                <td className="px-3 py-2 font-mono text-right text-gray-400">
                  {vol ? `${vol.percentile}` : '—'}
                </td>
                <td className="px-3 py-2 font-mono text-right text-gray-300">
                  {corr ? corr.avg_correlation.toFixed(2) : '—'}
                </td>
                <td className="px-3 py-2 text-xs text-gray-400 max-w-[480px]">
                  {risk.reasoning}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
