import { useState } from 'react';
import { useStir, useInflation, useRegimes, useFactorMonitor, useVolRegime, useStretch, useCrashRisk, useBottomWatch } from '../../hooks/useMacro';
import StretchStrip from './StretchStrip';
import CrashRiskPanel from './CrashRiskPanel';
import BottomWatchPanel from './BottomWatchPanel';
import { useMarketCurves } from '../../hooks/useMarketCurves';
import StirPanel from './StirPanel';
import InflationPanel from './InflationPanel';
import RegimesPanel from './RegimesPanel';
import CurvesPanel from './CurvesPanel';
import FactorMonitorPanel from './FactorMonitorPanel';
import VolRegimePanel from './VolRegimePanel';

type SubTab = 'crash' | 'stir' | 'inflation' | 'regimes' | 'factors' | 'vol' | 'curves';

const SUB_TABS: { id: SubTab; label: string }[] = [
  { id: 'crash', label: 'Crash Risk' },
  { id: 'stir', label: 'US STIR' },
  { id: 'inflation', label: 'Inflation' },
  { id: 'regimes', label: 'Regimes' },
  { id: 'factors', label: 'Factors' },
  { id: 'vol', label: 'Vol' },
  { id: 'curves', label: 'Curves' },
];

export default function MacroOutlookTab() {
  const [subTab, setSubTab] = useState<SubTab>('crash');
  const [regimeParams, setRegimeParams] = useState({ lookback: 20, vol: 21 });

  const stir = useStir(subTab === 'stir');
  const inflation = useInflation(subTab === 'inflation');
  const regimes = useRegimes(subTab === 'regimes', regimeParams.lookback, regimeParams.vol);
  const factors = useFactorMonitor(subTab === 'factors');
  const vol = useVolRegime(subTab === 'vol');
  const curves = useMarketCurves(subTab === 'curves');
  // The stretch strip sits on the Crash Risk sub-tab only (owner, 2026-11-27; until then every sub-tab but US STIR).
  const stretch = useStretch(subTab === 'crash');
  const crash = useCrashRisk(subTab === 'crash');
  const bottom = useBottomWatch(subTab === 'crash');

  return (
    <div className="p-4 max-w-[1400px] mx-auto">
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-sm font-mono uppercase tracking-[0.2em] text-gray-400">
          Macro Market Outlook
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
      {subTab === 'crash' && (
        <>
          <StretchStrip data={stretch.data} loading={stretch.loading} error={stretch.error} />
          <CrashRiskPanel data={crash.data} loading={crash.loading} error={crash.error} />
          <BottomWatchPanel data={bottom.data} loading={bottom.loading} error={bottom.error} />
        </>
      )}
      {subTab === 'stir' && (
        <StirPanel data={stir.data} loading={stir.loading} error={stir.error} />
      )}
      {subTab === 'inflation' && (
        <InflationPanel data={inflation.data} loading={inflation.loading} error={inflation.error} />
      )}
      {subTab === 'regimes' && (
        <RegimesPanel
          data={regimes.data}
          loading={regimes.loading}
          error={regimes.error}
          onParamsChange={(lookback, vol) => setRegimeParams({ lookback, vol })}
        />
      )}
      {subTab === 'factors' && (
        <FactorMonitorPanel
          data={factors.data}
          loading={factors.loading}
          error={factors.error}
          onReload={factors.reload}
        />
      )}
      {subTab === 'vol' && (
        <VolRegimePanel data={vol.data} loading={vol.loading} error={vol.error} />
      )}
      {subTab === 'curves' && (
        <CurvesPanel data={curves.data} loading={curves.loading} error={curves.error} />
      )}
    </div>
  );
}
