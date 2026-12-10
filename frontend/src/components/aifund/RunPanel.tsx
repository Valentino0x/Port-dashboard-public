import { useMemo, useState } from 'react';
import { useHfAgents, useHfModels, useHedgeFundRun } from '../../hooks/useHedgeFund';
import { loadSettings, saveSettings, type HfSettings } from './hfSettings';
import AnalystGrid from './AnalystGrid';
import DecisionCard from './DecisionCard';
import RiskPanel from './RiskPanel';
import type { HfAgent } from '../../types';

export default function RunPanel() {
  const [settings, setSettings] = useState<HfSettings>(() => loadSettings());
  const [tickerInput, setTickerInput] = useState<string>(settings.defaultTickers.join(', '));
  const { agents } = useHfAgents(true);
  const { models } = useHfModels(true);
  const { run, cancel, isRunning, progress, currentAgent, result, fromCache, error } = useHedgeFundRun();

  const agentMeta = useMemo(() => {
    const m = new Map<string, HfAgent>();
    for (const a of agents) m.set(a.key, a);
    return m;
  }, [agents]);

  const tickers = useMemo(
    () => tickerInput.split(/[,\s]+/).map((t) => t.trim().toUpperCase()).filter(Boolean),
    [tickerInput],
  );

  const handleAnalystToggle = (key: string) => {
    const next = settings.selectedAnalysts.includes(key)
      ? settings.selectedAnalysts.filter((a) => a !== key)
      : [...settings.selectedAnalysts, key];
    const updated = { ...settings, selectedAnalysts: next };
    setSettings(updated);
    saveSettings(updated);
  };

  const handleModelChange = (modelName: string, modelProvider: string) => {
    const updated = { ...settings, modelName, modelProvider };
    setSettings(updated);
    saveSettings(updated);
  };

  const startRun = () => {
    if (tickers.length === 0 || settings.selectedAnalysts.length === 0) return;
    const updated = { ...settings, defaultTickers: tickers };
    saveSettings(updated);
    setSettings(updated);
    run({
      tickers,
      selectedAnalysts: settings.selectedAnalysts,
      modelName: settings.modelName,
      modelProvider: settings.modelProvider,
    });
  };

  const grouped = useMemo(() => {
    const by: Record<string, HfAgent[]> = { investor: [], analysis: [], other: [] };
    for (const a of agents) {
      const isInvestor = !a.key.endsWith('_analyst');
      (isInvestor ? by.investor : by.analysis).push(a);
    }
    return by;
  }, [agents]);

  return (
    <div className="space-y-4">
      {/* Picker */}
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
        <div className="flex items-baseline gap-3">
          <label className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 w-24">Tickers</label>
          <input
            type="text"
            value={tickerInput}
            onChange={(e) => setTickerInput(e.target.value)}
            placeholder="AAPL, MSFT, NVDA"
            className="flex-1 text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200 placeholder-gray-600 focus:border-blue-500/50 focus:outline-none"
          />
        </div>

        <div className="flex items-baseline gap-3">
          <label className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 w-24">Model</label>
          <select
            value={`${settings.modelProvider}::${settings.modelName}`}
            onChange={(e) => {
              const [p, m] = e.target.value.split('::');
              handleModelChange(m, p);
            }}
            className="text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
          >
            <option value={`${settings.modelProvider}::${settings.modelName}`}>
              {settings.modelProvider} · {settings.modelName} (current)
            </option>
            {models.map((m) => (
              <option key={`${m.provider}::${m.model_name}`} value={`${m.provider}::${m.model_name}`}>
                {m.provider} · {m.display_name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex gap-3">
          <label className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500 w-24 pt-1">Analysts</label>
          <div className="flex-1 space-y-2">
            {(['investor', 'analysis'] as const).map((group) => (
              <div key={group}>
                <div className="text-[10px] font-mono uppercase text-gray-600 mb-1">{group}</div>
                <div className="flex flex-wrap gap-1.5">
                  {grouped[group].map((a) => {
                    const on = settings.selectedAnalysts.includes(a.key);
                    return (
                      <button
                        key={a.key}
                        onClick={() => handleAnalystToggle(a.key)}
                        title={a.description}
                        className={`text-[11px] font-mono px-2 py-0.5 rounded border ${
                          on
                            ? 'bg-blue-500/20 text-blue-300 border-blue-500/40'
                            : 'bg-gray-950 text-gray-500 border-gray-800 hover:text-gray-300'
                        }`}
                      >
                        {a.display_name}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-gray-800/60">
          <div className="text-[11px] font-mono text-gray-500">
            {tickers.length} ticker{tickers.length === 1 ? '' : 's'} · {settings.selectedAnalysts.length} analyst{settings.selectedAnalysts.length === 1 ? '' : 's'}
          </div>
          <div className="flex items-center gap-2">
            {isRunning && (
              <button
                onClick={cancel}
                className="text-xs font-mono px-3 py-1 text-red-400 hover:text-red-300"
              >
                Cancel
              </button>
            )}
            <button
              onClick={startRun}
              disabled={isRunning || tickers.length === 0 || settings.selectedAnalysts.length === 0}
              className="text-xs font-mono px-4 py-1.5 bg-blue-500/30 text-blue-200 hover:bg-blue-500/40 rounded disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {isRunning ? 'Running…' : 'Run Analysis'}
            </button>
          </div>
        </div>
      </div>

      {/* Status / progress */}
      {(isRunning || error || progress.length > 0) && (
        <div className="bg-gray-900/80 border border-gray-800 rounded p-3">
          <div className="flex items-baseline justify-between mb-2">
            <div className="text-[10px] font-mono uppercase tracking-[0.15em] text-gray-500">
              {isRunning ? 'In progress' : error ? 'Error' : 'Last run'}
            </div>
            {currentAgent && isRunning && (
              <div className="text-[11px] font-mono text-blue-300">
                {agentMeta.get(currentAgent)?.display_name ?? currentAgent}…
              </div>
            )}
            {fromCache && !isRunning && (
              <div className="text-[10px] font-mono text-amber-400">cache hit</div>
            )}
          </div>
          {error && (
            <div className="text-xs font-mono text-red-400 bg-red-500/10 rounded px-2 py-1">{error}</div>
          )}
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

      {/* Results */}
      {result && (
        <>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Analyst Signals</div>
            <AnalystGrid result={result} tickers={tickers} selectedAnalysts={settings.selectedAnalysts} agentMeta={agentMeta} />
          </div>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Portfolio Decisions</div>
            <DecisionCard result={result} tickers={tickers} />
          </div>
          <div>
            <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500 mb-2">Risk Metrics</div>
            <RiskPanel result={result} tickers={tickers} />
          </div>
        </>
      )}
    </div>
  );
}
