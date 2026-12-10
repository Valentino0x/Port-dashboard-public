import { useState } from 'react';
import type { HfAgent, HfAnalystSignal, HfResult } from '../../types';

interface Props {
  result: HfResult;
  tickers: string[];
  selectedAnalysts: string[];
  agentMeta: Map<string, HfAgent>;
}

function signalCellColor(sig: 'bullish' | 'bearish' | 'neutral' | undefined): string {
  if (sig === 'bullish') return 'bg-emerald-500/20 text-emerald-300';
  if (sig === 'bearish') return 'bg-red-500/20 text-red-300';
  if (sig === 'neutral') return 'bg-gray-700/30 text-gray-300';
  return 'bg-gray-900 text-gray-700';
}

function isAnalyst(payload: unknown): payload is HfAnalystSignal {
  return Boolean(payload && typeof payload === 'object' && 'signal' in payload);
}

export default function AnalystGrid({ result, tickers, selectedAnalysts, agentMeta }: Props) {
  const [focused, setFocused] = useState<{ analyst: string; ticker: string } | null>(null);

  const analystKeys = selectedAnalysts.filter((a) => result.analyst_signals[a]);

  if (analystKeys.length === 0) {
    return <div className="text-gray-500 font-mono text-sm py-4">No analyst signals returned.</div>;
  }

  const focusedSignal = focused
    ? result.analyst_signals[focused.analyst]?.[focused.ticker]
    : null;

  return (
    <div className="space-y-3">
      <div className="overflow-x-auto bg-gray-900/80 border border-gray-800 rounded">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-800">
            <tr>
              <th className="px-3 py-2 text-left text-xs font-mono uppercase text-gray-400 sticky left-0 bg-gray-900/80">
                Analyst
              </th>
              {tickers.map((t) => (
                <th key={t} className="px-3 py-2 text-center text-xs font-mono uppercase text-gray-400">
                  {t}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-800/50">
            {analystKeys.map((analyst) => {
              const meta = agentMeta.get(analyst);
              return (
                <tr key={analyst}>
                  <td className="px-3 py-2 text-sm font-medium text-gray-200 sticky left-0 bg-gray-900/80 whitespace-nowrap">
                    {meta?.display_name ?? analyst}
                  </td>
                  {tickers.map((t) => {
                    const sig = result.analyst_signals[analyst]?.[t];
                    const sigData = isAnalyst(sig) ? sig : null;
                    const isFocused = focused?.analyst === analyst && focused?.ticker === t;
                    return (
                      <td
                        key={t}
                        onClick={() => setFocused({ analyst, ticker: t })}
                        className={`px-3 py-2 text-center text-xs font-mono cursor-pointer hover:opacity-80 ${signalCellColor(sigData?.signal)} ${isFocused ? 'ring-2 ring-blue-500/50' : ''}`}
                      >
                        {sigData ? (
                          <div>
                            <div className="font-semibold uppercase">{sigData.signal}</div>
                            <div className="text-[10px] opacity-70">{sigData.confidence}%</div>
                          </div>
                        ) : (
                          <span className="text-gray-700">—</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {focused && (
        <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
          <div className="flex items-baseline justify-between mb-2">
            <div className="text-[11px] font-mono uppercase tracking-wider text-gray-400">
              {agentMeta.get(focused.analyst)?.display_name ?? focused.analyst} · {focused.ticker}
            </div>
            <button
              onClick={() => setFocused(null)}
              className="text-[11px] font-mono text-gray-500 hover:text-gray-300"
            >
              close ✕
            </button>
          </div>
          {isAnalyst(focusedSignal) ? (
            <>
              <div className="text-xs font-mono text-gray-400 mb-1">
                Signal: <span className={`font-bold uppercase ${
                  focusedSignal.signal === 'bullish' ? 'text-emerald-300' :
                  focusedSignal.signal === 'bearish' ? 'text-red-300' : 'text-gray-300'
                }`}>{focusedSignal.signal}</span> · Confidence: {focusedSignal.confidence}%
              </div>
              <div className="text-xs text-gray-300 whitespace-pre-wrap leading-relaxed">
                {typeof focusedSignal.reasoning === 'string'
                  ? focusedSignal.reasoning
                  : JSON.stringify(focusedSignal.reasoning, null, 2)}
              </div>
            </>
          ) : (
            <div className="text-xs text-gray-500">No signal for this cell.</div>
          )}
        </div>
      )}
    </div>
  );
}
