/**
 * Trading Playbook (SPEC.md §3): trades written up through Bellafiore's five
 * variables, with their screenshots, grouped into the trader's own setups.
 * Phase 2: trades come from the stored broker fills, with charts, and each
 * closed trade lands in the Review Inbox to grade, stop, set up, promote or
 * dismiss. Phase 4: the nightly job's Runs view, setup stats, and deep links
 * (?trade= / ?trip= on a pop-out's URL, or openPlaybook from another tab).
 * Phase 5: Analytics, the setups ranked by expectancy × trades per month and
 * the breakdowns over the whole Playbook (context, not a test).
 * 2026-11-24: the Morning Brief tab folded in (the owner couldn't find the
 * checklist): its Checklist and History (now "Bias history") are the first
 * views, so the whole day is one sidebar tab (tabViews.ts). Its AI brief was
 * removed 2026-11-25.
 * Journaling only: nothing here touches an order.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ReviewState } from './tradeTypes';
import type { PlaybookEntry } from './types';
import { createEntry, getInbox } from './api';
import { ErrorLine, todayEt } from './ui';
import { dismissLateFailure, useLateUploadFailures } from './useImages';
import {
  OPEN_PLAYBOOK_EVENT, consumePlaybookTarget, consumePlaybookView, playbookTargetOf, withoutPlaybookTarget, type PlaybookTarget,
} from '../../lib/handoff';
import ChecklistView from '../brief/checklist/ChecklistView';
import BiasHistoryView from '../brief/checklist/BiasHistoryView';
import { MORNING_TABS, TRADE_TABS, defaultView, isView, type SubTab, type View } from './tabViews';
import { OpenTradeContext } from './openTradeContext';

/**
 * A pop-out keeps its view in its own URL (?view=): the desktop app reloads a
 * window's URL after a frontend build or a renderer recycle and saves it for
 * the next launch, so a Playbook window parked on Runs comes back on Runs.
 * The main window opens by the time of day instead.
 */
const inPanel = () => window.location.pathname.startsWith('/panel/');
function urlView(): View | null {
  if (!inPanel()) return null;
  const v = new URLSearchParams(window.location.search).get('view');
  return isView(v) ? v : null;
}
import PlaybookGrid from './PlaybookGrid';
import EntryPage from './EntryPage';
import EntryForm from './EntryForm';
import SetupsList from './SetupsList';
import SetupPage from './SetupPage';
import SetupForm from './SetupForm';
import ReviewInbox from './ReviewInbox';
import TradesTable from './TradesTable';
import TradeDetail from './TradeDetail';
import RunsView from './RunsView';
import AnalyticsView from './AnalyticsView';

type Route =
  | { v: 'checklist' }
  | { v: 'bias' }
  | { v: 'inbox' }
  | { v: 'trades'; state?: ReviewState; trip?: string }
  | { v: 'runs' }
  | { v: 'analytics' }
  | { v: 'trade'; key: string; back: Route }
  | { v: 'grid' }
  | { v: 'entry'; uid: string; from?: number; back?: Route }
  | { v: 'entry-edit'; uid: string; from?: number; back?: Route }
  | { v: 'setups' }
  | { v: 'setup'; id: number }
  | { v: 'setup-edit'; id: number | null };

function homeOf(v: View): Route {
  switch (v) {
    case 'checklist': return { v: 'checklist' };
    case 'bias': return { v: 'bias' };
    case 'inbox': return { v: 'inbox' };
    case 'trades': return { v: 'trades' };
    case 'setups': return { v: 'setups' };
    case 'runs': return { v: 'runs' };
    case 'analytics': return { v: 'analytics' };
    default: return { v: 'grid' };
  }
}

function viewOf(r: Route): View {
  switch (r.v) {
    case 'checklist': return 'checklist';
    case 'bias': return 'bias';
    case 'inbox': return 'inbox';
    case 'trades': return 'trades';
    case 'runs': return 'runs';
    case 'analytics': return 'analytics';
    case 'trade': return viewOf(r.back);
    case 'grid': case 'entry': case 'entry-edit': return 'playbook';
    default: return 'setups';
  }
}

function labelOf(r: Route): string {
  switch (r.v) {
    case 'checklist': return 'Checklist';
    case 'bias': return 'Bias history';
    case 'inbox': return 'Inbox';
    case 'trades': return 'Trades';
    case 'runs': return 'Runs';
    case 'analytics': return 'Analytics';
    case 'trade': return 'Trade';
    case 'grid': return 'Entries';
    case 'entry': case 'entry-edit': return 'Entry';
    case 'setup': case 'setup-edit': return 'Setup';
    default: return 'Setups';
  }
}

// A pop-out opened on a trade or a round trip (/panel/playbook?trade=…, from
// a round-trip table in another pop-out) shows it once; moving around the
// Playbook afterwards doesn't snap back to it. The target also leaves the
// URL, which the desktop app saves for the window and reloads after every
// frontend build: either would otherwise reopen that trade.
let urlTargetTaken = false;
function urlTarget(): PlaybookTarget | null {
  if (urlTargetTaken) return null;
  urlTargetTaken = true;
  const target = playbookTargetOf(window.location.search);
  if (target) {
    try {
      window.history.replaceState(window.history.state, '', withoutPlaybookTarget(window.location.href));
    } catch { /* the URL keeps it: this load still takes it once */ }
  }
  return target;
}

// Kept for the session (not across reloads): switching to another tab and
// back returns to the entry being written, and an entry made here stays
// discardable while it holds only what it was created with (the server may
// pre-fill Big Picture from the morning checklist), kept here as created.
let lastRoute: { route: Route; k: number } | null = null;
const freshEntries = new Map<string, PlaybookEntry>();

/**
 * `start`: the view a fresh load opens on (a pop-out at /panel/brief, from
 * before the Morning Brief tab folded in, opens the checklist); otherwise the
 * time of day picks it (tabViews.ts defaultView).
 */
export default function PlaybookTab({ start }: { start?: View } = {}) {
  const [state, setState] = useState<{ route: Route; k: number }>(
    () => lastRoute ?? { route: homeOf(urlView() ?? start ?? defaultView(new Date())), k: 0 },
  );
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [inboxCount, setInboxCount] = useState<number | null>(null);
  const lateFailures = useLateUploadFailures();
  const { route } = state;

  useEffect(() => {
    let cancelled = false;
    const refreshInboxCount = () => {
      getInbox()
        .then((d) => { if (!cancelled) setInboxCount(d.counts.inbox); })
        .catch(() => {});
    };
    refreshInboxCount();
    const id = setInterval(() => {
      if (document.visibilityState !== 'hidden') refreshInboxCount();
    }, 60_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [route.v]);

  // The window scrolls, not <main> (the sidebar is sticky), and the views differ in height: the
  // scrollbar's gutter stays while this tab is open, so the centred page and the view buttons under
  // the cursor don't slide half a scrollbar sideways between views. Put back on leaving.
  useEffect(() => {
    const root = document.documentElement.style;
    const before = root.getPropertyValue('scrollbar-gutter');
    root.setProperty('scrollbar-gutter', 'stable');
    return () => {
      if (before) root.setProperty('scrollbar-gutter', before);
      else root.removeProperty('scrollbar-gutter');
    };
  }, []);

  const commit = useCallback((next: { route: Route; k: number }) => {
    lastRoute = next;
    setState(next);
    if (inPanel()) {
      try {
        const u = new URL(window.location.href);
        u.searchParams.set('view', viewOf(next.route));
        window.history.replaceState(window.history.state, '', u.toString());
      } catch { /* the URL keeps the view it had */ }
    }
  }, []);
  /** A new screen (fresh component state). */
  const go = useCallback((r: Route) => {
    setError(null);
    commit({ route: r, k: (lastRoute?.k ?? 0) + 1 });
  }, [commit]);
  /** The same screen with a new address, e.g. a setup that now has an id. */
  const replace = useCallback((r: Route) => commit({ route: r, k: lastRoute?.k ?? 0 }), [commit]);

  // Deep links: the URL's on mount, and a target or a view another tab
  // stashes (openPlaybook / openPlaybookView), on mount or while this tab is
  // already on screen.
  const openTarget = useCallback((t: PlaybookTarget) => {
    if ('trade' in t) go({ v: 'trade', key: t.trade, back: { v: 'trades' } });
    else go({ v: 'trades', trip: t.trip });
  }, [go]);
  const openStashed = useCallback(() => {
    const t = consumePlaybookTarget();
    if (t) { openTarget(t); return; }
    const v = consumePlaybookView();
    if (isView(v)) go(homeOf(v));
  }, [go, openTarget]);
  useEffect(() => {
    const first = urlTarget();
    if (first) openTarget(first);
    else openStashed();
    const onOpen = () => openStashed();
    window.addEventListener(OPEN_PLAYBOOK_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PLAYBOOK_EVENT, onOpen);
  }, [openTarget, openStashed]);

  const newEntry = async () => {
    setCreating(true);
    setError(null);
    try {
      const e = await createEntry({ title: 'Untitled entry', session_date: todayEt() });
      freshEntries.set(e.uid, e);
      go({ v: 'entry-edit', uid: e.uid });
    } catch (e) {
      setError(`New entry not created: ${(e as Error).message}`);
    } finally {
      setCreating(false);
    }
  };

  const view = viewOf(route);
  const isEntry = route.v === 'entry' || route.v === 'entry-edit';
  const fromSetup = isEntry ? route.from : undefined;
  const entryBackRoute: Route | null = isEntry ? route.back ?? (fromSetup != null ? { v: 'setup', id: fromSetup } : { v: 'grid' }) : null;
  const entryBack = () => go(entryBackRoute ?? { v: 'grid' });
  const backLabel = entryBackRoute ? labelOf(entryBackRoute) : 'Entries';
  /**
   * A trade opened from wherever the person is now; Back returns there. Back
   * to the table keeps the filters it was left with (the table remembers
   * them), and an entry opened from this very trade just goes back to it.
   */
  const openTrade = (key: string) => {
    if (isEntry && route.back?.v === 'trade' && route.back.key === key) { go(route.back); return; }
    go({ v: 'trade', key, back: route.v === 'trades' ? { v: 'trades' } : route });
  };

  /**
   * A view's button. Pressing the one already open goes back to its home (a
   * trade or an entry back to its list, a trade opened from the checklist
   * back to the checklist), except on a morning view itself: there it does
   * nothing, so the checklist being typed in isn't remounted.
   */
  const pick = (id: View) => {
    if (route.v === id && (id === 'checklist' || id === 'bias')) return;
    go(homeOf(id));
  };
  const group = (tabs: SubTab[], label: string) => (
    <div className="flex flex-col gap-1">
      <span className="text-[9px] font-mono uppercase tracking-[0.2em] text-gray-600 pl-1">{label}</span>
      <div className="flex bg-gray-900/80 border border-gray-800 rounded overflow-hidden">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => pick(tab.id)}
            title={tab.hint}
            className={`px-4 py-2 text-[11px] font-mono uppercase tracking-wider whitespace-nowrap transition-colors ${
              view === tab.id ? 'bg-gray-700 text-white' : 'text-gray-500 hover:text-gray-300'
            }`}
          >
            {tab.label}
            {tab.id === 'inbox' && inboxCount != null && inboxCount > 0 && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 text-[10px]">
                {inboxCount}
              </span>
            )}
          </button>
        ))}
      </div>
    </div>
  );

  // The view buttons get their own row, left-aligned: the alert badge is fixed at the window's top
  // right and would cover the last button at ordinary window widths.
  return (
    <div className="p-4 max-w-[1400px] mx-auto">
      <div className="mb-4 space-y-3">
        <div className="flex items-baseline gap-x-5 gap-y-1 flex-wrap pr-28">
          <h1 className="text-xl font-mono uppercase tracking-[0.2em] text-gray-100">Trading Playbook</h1>
          <span className="text-xs font-mono text-gray-500">plan before the open · review after the close</span>
        </div>
        <div className="flex items-end gap-3 flex-wrap">
          {group(MORNING_TABS, 'Morning')}
          {group(TRADE_TABS, 'Review')}
        </div>
      </div>

      {error && <div className="mb-4"><ErrorLine error={error} onDismiss={() => setError(null)} /></div>}
      {lateFailures.length > 0 && (
        <div className="mb-4 space-y-2">
          {lateFailures.map((f) => <ErrorLine key={f.key} error={f.message} onDismiss={() => dismissLateFailure(f.key)} />)}
        </div>
      )}

      <div key={state.k}>
        <OpenTradeContext.Provider value={openTrade}>
        {route.v === 'checklist' && <ChecklistView />}
        {route.v === 'bias' && <BiasHistoryView />}
        {route.v === 'inbox' && (
          <ReviewInbox
            onOpenTrade={openTrade}
            onOpenEntryEdit={(uid) => go({ v: 'entry-edit', uid, back: route })}
            onOpenHistory={() => go({ v: 'trades', state: 'history' })}
          />
        )}
        {route.v === 'trades' && <TradesTable initialState={route.state} initialTrip={route.trip} onOpenTrade={openTrade} />}
        {route.v === 'runs' && <RunsView onOpenTrade={openTrade} />}
        {route.v === 'analytics' && (
          <AnalyticsView
            onOpenTrade={openTrade}
            onOpenEntry={(uid) => go({ v: 'entry', uid, back: route })}
            onOpenSetup={(id) => go({ v: 'setup', id })}
            onNewSetup={() => go({ v: 'setup-edit', id: null })}
          />
        )}
        {route.v === 'trade' && (
          <TradeDetail
            tradeKey={route.key}
            backLabel={labelOf(route.back)}
            onBack={() => go(route.back)}
            onKeyChange={(key) => replace({ v: 'trade', key, back: route.back })}
            onOpenTrade={openTrade}
            onOpenEntry={(uid) => go({ v: 'entry', uid, back: route })}
            onOpenEntryEdit={(uid) => go({ v: 'entry-edit', uid, back: route })}
          />
        )}
        {route.v === 'grid' && (
          <PlaybookGrid
            onOpen={(uid) => go({ v: 'entry', uid })}
            onNew={() => void newEntry()}
            creating={creating}
            onSetupCreated={(id) => go({ v: 'setup-edit', id })}
            onOpenInbox={() => go({ v: 'inbox' })}
          />
        )}
        {route.v === 'entry' && (
          <EntryPage
            uid={route.uid}
            backLabel={backLabel}
            onBack={entryBack}
            onEdit={() => go({ v: 'entry-edit', uid: route.uid, from: route.from, back: route.back })}
            onDeleted={entryBack}
            onOpenSetup={(id) => go({ v: 'setup', id })}
            onOpenTrade={openTrade}
          />
        )}
        {route.v === 'entry-edit' && (
          <EntryForm
            uid={route.uid}
            created={freshEntries.get(route.uid) ?? null}
            backLabel={backLabel}
            onBack={entryBack}
            onDone={() => go({ v: 'entry', uid: route.uid, from: route.from, back: route.back })}
            onDeleted={() => { freshEntries.delete(route.uid); entryBack(); }}
            onOpenTrade={openTrade}
            onOpenEntry={(uid) => go({ v: 'entry', uid, back: route })}
          />
        )}
        {route.v === 'setups' && (
          <SetupsList onOpen={(id) => go({ v: 'setup', id })} onNew={() => go({ v: 'setup-edit', id: null })} onOpenAnalytics={() => go({ v: 'analytics' })} />
        )}
        {route.v === 'setup' && (
          <SetupPage
            id={route.id}
            onBack={() => go({ v: 'setups' })}
            onEdit={() => go({ v: 'setup-edit', id: route.id })}
            onOpenEntry={(uid) => go({ v: 'entry', uid, from: route.id })}
            onOpenTrade={openTrade}
          />
        )}
        {route.v === 'setup-edit' && (
          <SetupForm
            id={route.id}
            onCreated={(id) => replace({ v: 'setup-edit', id })}
            onBack={() => go(route.id != null ? { v: 'setup', id: route.id } : { v: 'setups' })}
            onDone={(id) => go({ v: 'setup', id })}
          />
        )}
        </OpenTradeContext.Provider>
      </div>
    </div>
  );
}
