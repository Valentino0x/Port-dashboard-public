import { useState } from 'react';
import RunPanel from './RunPanel';
import BacktestPanel from './BacktestPanel';
import FlowsPanel from './FlowsPanel';
import AgentsPanel from './AgentsPanel';
import SettingsPanel from './SettingsPanel';

type SubTab = 'run' | 'backtest' | 'flows' | 'agents' | 'settings';

const SUB_TABS: { id: SubTab; label: string }[] = [
  { id: 'run', label: 'Run' },
  { id: 'backtest', label: 'Backtest' },
  { id: 'flows', label: 'Flows' },
  { id: 'agents', label: 'Agents' },
  { id: 'settings', label: 'Settings' },
];

export default function AiFundTab() {
  const [subTab, setSubTab] = useState<SubTab>('run');

  return (
    <div className="p-4 max-w-[1600px] mx-auto">
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-sm font-mono uppercase tracking-[0.2em] text-gray-400">
          AI Hedge Fund
        </h1>
        <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
          {SUB_TABS.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setSubTab(tab.id)}
              className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider transition-colors ${
                subTab === tab.id
                  ? 'bg-gray-700 text-white'
                  : 'text-gray-500 hover:text-gray-300'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'run' && <RunPanel />}
      {subTab === 'backtest' && <BacktestPanel />}
      {subTab === 'flows' && <FlowsPanel />}
      {subTab === 'agents' && <AgentsPanel />}
      {subTab === 'settings' && <SettingsPanel />}
    </div>
  );
}
