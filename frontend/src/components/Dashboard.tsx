import { useState } from 'react';
import type { DashboardSnapshot } from '../types';
import { useHeat } from '../hooks/useActionable';
import { NAVIGATE_EVENT } from '../lib/handoff';
import PortfolioHeader from './PortfolioHeader';
import TickerStrip from './TickerStrip';
import KpiGrid from './KpiGrid';
import TodaysPlanCard from './TodaysPlanCard';
import DisciplinePanel from './DisciplinePanel';
import AllocationBar from './AllocationBar';
import GreeksPanel from './GreeksPanel';
import PositionsByAsset from './PositionsByAsset';
import AccountsSummary from './AccountsSummary';
import FuturesAdminPanel from './FuturesAdminPanel';

interface Props {
  snapshot: DashboardSnapshot;
  connected: boolean;
}

export default function Dashboard({ snapshot, connected }: Props) {
  const { heat, reload: reloadHeat } = useHeat(true, 15_000);
  const [showFuturesAdmin, setShowFuturesAdmin] = useState(false);

  const openPerformanceTab = () => {
    try { localStorage.setItem('history.view', 'performance'); } catch { /* ignore */ }
    window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: { tab: 'history' } }));
  };

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100">
      <PortfolioHeader connected={connected} timestamp={snapshot.timestamp} />
      <TickerStrip />
      <KpiGrid snapshot={snapshot} heat={heat} />
      <TodaysPlanCard />
      <DisciplinePanel />
      <AllocationBar allocation={snapshot.allocation} exposure={snapshot.exposure} />
      <GreeksPanel greeks={snapshot.greeks} />
      <PositionsByAsset
        allocation={snapshot.allocation}
        positions={snapshot.positions}
        heat={heat}
        onPlanSaved={reloadHeat}
      />
      <AccountsSummary accounts={snapshot.accounts} />

      {/* Footer utility bar: Performance & Edge jump + collapsible Manual Futures Admin */}
      <div className="px-6 py-3 border-b border-gray-800 flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
        <button
          type="button"
          onClick={() => setShowFuturesAdmin((v) => !v)}
          className="text-gray-400 hover:text-gray-200"
        >
          {showFuturesAdmin ? '▾ Hide Manual Futures Admin' : '▸ Manual Futures Admin'}
        </button>
        <button
          type="button"
          onClick={openPerformanceTab}
          className="text-gray-400 hover:text-gray-200 underline decoration-dotted"
        >
          YTD P&amp;L, Holding Periods, Contribution &amp; Edge → History · Performance &amp; Edge ↗
        </button>
      </div>
      {showFuturesAdmin && <FuturesAdminPanel />}
    </div>
  );
}
