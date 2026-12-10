import { useState } from 'react';
import { useCorrelation, useVaR } from '../../hooks/useRisk';
import { useHeat } from '../../hooks/useActionable';
import CorrelationPanel from './CorrelationPanel';
import VarPanel from './VarPanel';
import LimitsPanel from './LimitsPanel';
import DisciplinePanel from '../DisciplinePanel';
import WhatIfPanel from './WhatIfPanel';
import CalendarPanel, { EconHeatBanner } from './CalendarPanel';
import type { EconHeatLine } from '../../lib/whatif-types';

type SubTab = 'limits' | 'discipline' | 'correlation' | 'var' | 'whatif' | 'calendar';

const SUB_TABS: { id: SubTab; label: string }[] = [
  { id: 'limits', label: 'Limits & Heat' },
  { id: 'discipline', label: 'Discipline' },
  { id: 'correlation', label: 'Correlation' },
  { id: 'var', label: 'VaR & Stress' },
  { id: 'whatif', label: 'What-if' },
  { id: 'calendar', label: 'Calendar' },
];

export default function RiskTab() {
  const [subTab, setSubTab] = useState<SubTab>('limits');

  const heat = useHeat(subTab === 'limits', 15_000);
  const correlation = useCorrelation(subTab === 'correlation');
  const varData = useVaR(subTab === 'var');

  return (
    <div className="p-4 max-w-[1400px] mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-sm font-mono uppercase tracking-[0.2em] text-gray-400">
          Portfolio Risk Analytics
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

      {/* Content */}
      {subTab === 'limits' && (
        <EconHeatBanner lines={(heat.heat as { econ?: EconHeatLine[] } | null)?.econ} />
      )}
      {subTab === 'limits' && (
        <LimitsPanel heat={heat.heat} error={heat.error} onChanged={heat.reload} />
      )}
      {subTab === 'discipline' && <DisciplinePanel expanded />}
      {subTab === 'correlation' && (
        <CorrelationPanel data={correlation.data} loading={correlation.loading} error={correlation.error} />
      )}
      {subTab === 'var' && (
        <VarPanel data={varData.data} loading={varData.loading} error={varData.error} />
      )}
      {subTab === 'whatif' && <WhatIfPanel />}
      {subTab === 'calendar' && <CalendarPanel />}
    </div>
  );
}
