import { useMemo, useState } from 'react';
import { useHfAgents, useHedgeFundBacktest } from '../../hooks/useHedgeFund';
import { loadSettings } from './hfSettings';
import AnalystGrid from './AnalystGrid';
import DecisionCard from './DecisionCard';
import type { HfAgent } from '../../types';

function daysAgo(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

export default function BacktestPanel() {
  const [tickerInput, setTickerInput] = useState<string>('AAPL, MSFT');
  const [startDate, setStartDate] = useState(daysAgo(180));
  const [endDate, setEndDate] = useState(daysAgo(1));
  const [initialCapital, setInitialCapital] = useState<number>(100_000);
  const { agents } = useHfAgents(true);
  const { run, cancel, isRunning, progress, currentAgent, result, error } = useHedgeFundBacktest();
  const settings = useMemo(() => loadSettings(), []);

  const agentMeta = useMemo(() => {
    const m = new Map<string, HfAgent>();
    for (const a of agents) m.set(a.key, a);
    return m;
  }, [agents]);

  const tickers = useMemo(
    () => tickerInput.split(/[,\s]+/).map((t) => t.trim().toUpperCase()).filter(Boolean),
    [tickerInput],
  );

  const start = () => {
    if (tickers.length === 0) return;
    run({
      tickers,
      selectedAnalysts: settings.selectedAnalysts,
      startDate,
      endDate,
      modelName: settings.modelName,
      modelProvider: settings.modelProvider,
      initialCash: initialCapital,
    });
  };

  return (
    <div className="space-y-4">
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
        <div className="flex items-baseline gap-3">
          <label className="text-[10px] font-mono uppercase text-gray-500 w-28">Tickers</label>
          <input value={tickerInput} onChange={(e) => setTickerInput(e.target.value)}
            className="flex-1 text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200" />
        </div>
        <div className="flex items-baseline gap-3">
          <label className="text-[10px] font-mono uppercase text-gray-500 w-28">Date range</label>
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)}
            className="text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200" />
          <span className="text-gray-600">→</span>
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)}
            className="text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200" />
        </div>
        <div className="flex items-baseline gap-3">
          <label className="text-[10px] font-mono uppercase text-gray-500 w-28">Initial capital</label>
          <input type="number" value={initialCapital} onChange={(e) => setInitialCapital(Number(e.target.value) || 100_000)}
            className="text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200 w-32" />
        </div>
        <div className="flex items-center justify-between pt-2 border-t border-gray-800/60">
          <div className="text-[11px] font-mono text-gray-500">
            Using analysts from Run panel: {settings.selectedAnalysts.length}
          </div>
          <div className="flex items-center gap-2">
            {isRunning && (
              <button onClick={cancel} className="text-xs font-mono px-3 py-1 text-red-400 hover:text-red-300">Cancel</button>
            )}
            <button
              onClick={start}
              disabled={isRunning || tickers.length === 0}
              className="text-xs font-mono px-4 py-1.5 bg-blue-500/30 text-blue-200 hover:bg-blue-500/40 rounded disabled:opacity-40"
            >
              {isRunning ? 'Backtesting…' : 'Run Backtest'}
            </button>
          </div>
        </div>
      </div>

      {(isRunning || error || progress.length > 0) && (
        <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
          <div className="flex items-baseline justify-between mb-2">
            <div className="text-[10px] font-mono uppercase text-gray-500">
              {isRunning ? 'In progress' : error ? 'Error' : 'Last backtest'}
            </div>
            {currentAgent && isRunning && (
              <div className="text-[11px] font-mono text-blue-300">{agentMeta.get(currentAgent)?.display_name ?? currentAgent}…</div>
            )}
          </div>
          {error && <div className="text-xs font-mono text-red-400 bg-red-500/10 rounded px-2 py-1">{error}</div>}
          <div className="text-[11px] font-mono text-gray-500 max-h-32 overflow-y-auto space-y-0.5">
            {progress.slice(-20).map((p, i) => (
              <div key={i} className="flex gap-2">
                <span className="text-gray-600 w-20 truncate">{p.agent}</span>
                {p.ticker && <span className="text-gray-400 w-12">{p.ticker}</span>}
                <span className="text-gray-300 flex-1 truncate">{p.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {result && (
        <>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Backtest Signals (final period)</div>
            <AnalystGrid result={result} tickers={tickers} selectedAnalysts={settings.selectedAnalysts} agentMeta={agentMeta} />
          </div>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Backtest Decisions</div>
            <DecisionCard result={result} tickers={tickers} />
          </div>
        </>
      )}
    </div>
  );
}
