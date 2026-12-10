import { useState } from 'react';
import { useHfModels } from '../../hooks/useHedgeFund';
import { loadSettings, saveSettings, type HfSettings } from './hfSettings';

export default function SettingsPanel() {
  const [settings, setSettings] = useState<HfSettings>(() => loadSettings());
  const { models, loading } = useHfModels(true);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const persist = (next: HfSettings) => {
    setSettings(next);
    saveSettings(next);
    setSavedAt(new Date().toLocaleTimeString());
  };

  return (
    <div className="space-y-4 max-w-2xl">
      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Default model</div>
        <select
          value={`${settings.modelProvider}::${settings.modelName}`}
          onChange={(e) => {
            const [p, m] = e.target.value.split('::');
            persist({ ...settings, modelName: m, modelProvider: p });
          }}
          className="w-full text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
        >
          <option value={`${settings.modelProvider}::${settings.modelName}`}>
            {settings.modelProvider} · {settings.modelName} (current)
          </option>
          {loading
            ? <option disabled>Loading…</option>
            : models.map((m) => (
                <option key={`${m.provider}::${m.model_name}`} value={`${m.provider}::${m.model_name}`}>
                  {m.provider} · {m.display_name}
                </option>
              ))}
        </select>
        <p className="text-[11px] text-gray-500 leading-relaxed">
          API keys are configured via your dashboard's <code className="text-gray-400">.env</code> file (e.g.
          <code className="text-gray-400"> ANTHROPIC_API_KEY</code>,
          <code className="text-gray-400"> OPENAI_API_KEY</code>,
          <code className="text-gray-400"> FINANCIAL_DATASETS_API_KEY</code>) and mounted into the sidecar container.
          The sidecar reads them from the same file.
        </p>
      </div>

      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-3">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Default tickers</div>
        <input
          type="text"
          value={settings.defaultTickers.join(', ')}
          onChange={(e) => persist({
            ...settings,
            defaultTickers: e.target.value.split(/[,\s]+/).map((t) => t.trim().toUpperCase()).filter(Boolean),
          })}
          className="w-full text-sm font-mono bg-gray-950 border border-gray-800 rounded px-2 py-1 text-gray-200"
        />
      </div>

      <div className="bg-gray-900/80 border border-gray-800 rounded p-4 space-y-2">
        <div className="text-[10px] font-mono uppercase tracking-[0.2em] text-gray-500">Sidecar</div>
        <div className="text-xs font-mono text-gray-400">
          Service: <code className="text-gray-300">portfolio-dashboard-ai-hedge-fund</code><br/>
          URL: <code className="text-gray-300">http://localhost:8001</code><br/>
          Start: <code className="text-gray-300">docker compose up -d ai-hedge-fund</code><br/>
          Stop: <code className="text-gray-300">docker compose stop ai-hedge-fund</code><br/>
          Logs: <code className="text-gray-300">docker logs -f portfolio-dashboard-ai-hedge-fund</code>
        </div>
      </div>

      {savedAt && (
        <div className="text-[11px] font-mono text-emerald-400">Saved at {savedAt}</div>
      )}
    </div>
  );
}
