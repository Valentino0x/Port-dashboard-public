import { lazy, Suspense, useEffect, useState } from 'react';
import { usePortfolioConnected, usePortfolioSnapshot } from './hooks/usePortfolio';
import { NAVIGATE_EVENT } from './lib/handoff';
import { currentPanelTab } from './lib/groups';
import type { TabId } from './types';
import Sidebar from './components/Sidebar';
import AlertsHost from './components/AlertsHost';
import ErrorBoundary from './components/ErrorBoundary';
import { PanelChrome, TAB_LABELS } from './components/LinkControls';

const Dashboard = lazy(() => import('./components/Dashboard'));
const HistoryTab = lazy(() => import('./components/history/HistoryTab'));
const MacroOutlookTab = lazy(() => import('./components/macro/MacroOutlookTab'));
const RiskTab = lazy(() => import('./components/risk/RiskTab'));
const FinanceTab = lazy(() => import('./components/FinanceTab'));
const ReportCardTab = lazy(() => import('./components/reportcard/ReportCardTab'));
const PlaybookTab = lazy(() => import('./components/playbook/PlaybookTab'));
const AiFundTab = lazy(() => import('./components/aifund/AiFundTab'));
const IdeasTab = lazy(() => import('./components/ideas/IdeasTab'));
const ShadowBookTab = lazy(() => import('./components/shadow/ShadowBookTab'));
const PositionSizerTab = lazy(() => import('./components/sizer/PositionSizerTab'));
const DojiCoilTab = lazy(() => import('./components/dojicoil/DojiCoilTab'));
const ChartPanel = lazy(() => import('./components/ChartPanel'));
const JackTab = lazy(() => import('./components/jack/JackTab'));
const TweetFeedTab = lazy(() => import('./components/tweetfeed/TweetFeedTab'));

const TAB_IDS = Object.keys(TAB_LABELS) as TabId[];

function readInitialTab(): TabId {
  try {
    const raw = new URLSearchParams(window.location.search).get('tab');
    if (raw && (TAB_IDS as string[]).includes(raw)) {
      return raw === 'brief' ? 'playbook' : (raw as TabId);
    }
  } catch {
    // ignore malformed URL
  }
  return 'portfolio';
}

function writeTabToUrl(tab: TabId): void {
  try {
    const url = new URL(window.location.href);
    if (tab === 'portfolio') {
      url.searchParams.delete('tab');
    } else {
      url.searchParams.set('tab', tab);
    }
    window.history.replaceState(null, '', url.toString());
  } catch {
    // ignore history errors
  }
}

/** Isolates 2-second portfolio snapshot updates so non-portfolio tabs don't re-render. */
function PortfolioTabView() {
  const snapshot = usePortfolioSnapshot();
  const connected = usePortfolioConnected();
  if (!snapshot) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <div className="text-2xl font-bold text-gray-300 mb-4">Portfolio Command Center</div>
          <div className="text-gray-500 mb-6">Connecting to server...</div>
          <div className="text-sm text-gray-600">
            <p className="mb-2">Make sure both brokers are authenticated:</p>
            <a href="/auth/ts" className="text-blue-400 hover:underline block">Authorize TradeStation</a>
            <a href="https://127.0.0.1:3000/auth/schwab" className="text-purple-400 hover:underline block mt-1">Authorize Schwab</a>
          </div>
        </div>
      </div>
    );
  }
  return <Dashboard snapshot={snapshot} connected={connected} />;
}

function JackTabView({ popout }: { popout?: boolean }) {
  const snapshot = usePortfolioSnapshot();
  return <JackTab snapshot={snapshot} popout={popout} />;
}

function SizerTabView() {
  const snapshot = usePortfolioSnapshot();
  return <PositionSizerTab nav={snapshot?.allocation.total.value ?? null} />;
}

const TabFallback = (
  <div className="min-h-[300px] flex items-center justify-center text-sm text-gray-400">
    Loading...
  </div>
);

function TabContent({ tab }: { tab: TabId }) {
  let content: React.ReactNode;
  switch (tab) {
    case 'portfolio': content = <PortfolioTabView />; break;
    case 'history': content = <HistoryTab />; break;
    case 'macro': content = <MacroOutlookTab />; break;
    case 'risk': content = <RiskTab />; break;
    case 'finance': content = <FinanceTab />; break;
    case 'reportcard': content = <ReportCardTab />; break;
    case 'playbook': content = <PlaybookTab />; break;
    case 'aifund': content = <AiFundTab />; break;
    // Folded into the Playbook (2026-11-24); a pop-out saved at /panel/brief opens its checklist.
    case 'brief': content = <PlaybookTab start="checklist" />; break;
    case 'ideas': content = <IdeasTab />; break;
    case 'shadow': content = <ShadowBookTab />; break;
    case 'dojicoil': content = <DojiCoilTab />; break;
    case 'chart': content = <ChartPanel />; break;
    case 'jack': content = <JackTabView />; break;
    case 'tweetfeed': content = <TweetFeedTab />; break;
    case 'sizer': content = <SizerTabView />; break;
  }
  return (
    <ErrorBoundary key={tab} label={TAB_LABELS[tab]}>
      <Suspense fallback={TabFallback}>{content}</Suspense>
    </ErrorBoundary>
  );
}

/**
 * A popped-out window: one tab, full-bleed, with the link-group bar on top.
 * Reached via /panel/<tab>?group=A (see lib/groups.ts → openPanel). Alerts
 * toast only in the main window so a breach doesn't fire N notifications.
 */
function PanelWindow({ tab }: { tab: TabId }) {
  // Keep WS alive for cross-window link-group sync without re-rendering on 2s ticks.
  usePortfolioConnected();
  useEffect(() => { if (tab !== 'jack') document.title = `${TAB_LABELS[tab]} · Portfolio`; }, [tab]);
  // JACK brings its own top bar (group, hold, symbol) and sets its own title.
  if (tab === 'jack') {
    return (
      <ErrorBoundary label="JACK">
        <Suspense fallback={TabFallback}>
          <JackTabView popout />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return (
    <div className="flex flex-col min-h-screen bg-gray-950">
      <PanelChrome tab={tab} />
      <main className="flex-1 overflow-auto">
        <TabContent tab={tab} />
      </main>
    </div>
  );
}

function MainWindow() {
  const connected = usePortfolioConnected();
  const [activeTab, setActiveTab] = useState<TabId>(readInitialTab);

  const handleTabChange = (next: TabId) => {
    const resolved = next === 'brief' ? 'playbook' : next;
    setActiveTab(resolved);
    writeTabToUrl(resolved);
  };

  // Cross-tab handoff (e.g. "Send to Sizer" from an idea or a position row).
  useEffect(() => {
    const onNav = (ev: Event) => {
      const tab = (ev as CustomEvent).detail?.tab as TabId | undefined;
      if (tab) handleTabChange(tab);
    };
    window.addEventListener(NAVIGATE_EVENT, onNav);
    return () => window.removeEventListener(NAVIGATE_EVENT, onNav);
  }, []);

  return (
    <div className="flex min-h-screen bg-gray-950">
      <Sidebar activeTab={activeTab} onTabChange={handleTabChange} connected={connected} />
      <AlertsHost />
      <main className="flex-1 overflow-auto">
        <TabContent tab={activeTab} />
      </main>
    </div>
  );
}

export default function App() {
  const panel = currentPanelTab();
  if (panel && (TAB_IDS as string[]).includes(panel)) {
    return <PanelWindow tab={panel as TabId} />;
  }
  return <MainWindow />;
}
