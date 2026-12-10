import type { HfResult } from '../../types';

interface Props { result: HfResult; tickers: string[]; }

const ACTION_COLORS: Record<string, string> = {
  buy: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30',
  sell: 'bg-red-500/20 text-red-300 border-red-500/30',
  short: 'bg-orange-500/20 text-orange-300 border-orange-500/30',
  cover: 'bg-blue-500/20 text-blue-300 border-blue-500/30',
  hold: 'bg-gray-700/30 text-gray-300 border-gray-700',
};

export default function DecisionCard({ result, tickers }: Props) {
  const decisions = tickers.map((t) => ({ ticker: t, decision: result.decisions[t] })).filter((x) => x.decision);
  if (decisions.length === 0) {
    return <div className="text-gray-500 font-mono text-sm py-4">No portfolio decisions returned.</div>;
  }

  return (
    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
      {decisions.map(({ ticker, decision }) => {
        const colorClass = ACTION_COLORS[decision.action] ?? ACTION_COLORS.hold;
        const price = result.current_prices?.[ticker];
        return (
          <div key={ticker} className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-2">
            <div className="flex items-baseline justify-between">
              <div className="font-mono font-bold text-lg">{ticker}</div>
              {price != null && (
                <div className="text-[11px] font-mono text-gray-500">
                  ${price.toFixed(2)}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2">
              <span className={`text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded border ${colorClass}`}>
                {decision.action}
              </span>
              <span className="text-sm font-mono text-gray-200">
                qty {decision.quantity}
              </span>
              <span className="ml-auto text-[10px] font-mono text-gray-500">
                {decision.confidence}% confidence
              </span>
            </div>
            <div className="text-xs text-gray-400 leading-relaxed">
              {decision.reasoning}
            </div>
          </div>
        );
      })}
    </div>
  );
}
