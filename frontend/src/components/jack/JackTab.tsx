/**
 * JACK — the research terminal workspace. A resizable grid of linked panels
 * (screener, chart, events, profile, positions) between a command/top bar and
 * a status line. Runs as a tab in the main window, as a pop-out
 * (/panel/jack?group=A), or as a single popped-out panel
 * (/panel/jack?group=A&panel=chart).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useWindowGroup } from '../../lib/groups';
import type { DashboardSnapshot } from '../../types';
import { jackApi, type JackStatus } from './api';
import { placeCommand, type JackCommand } from './commands';
import { activePanel, flashPanel, setActivePanel } from './frames';
import { usePoll } from './hooks';
import {
  closePanel, countPanels, defaultLayout, isLayout, loadLayout, mapPanel, PANEL_TYPES, presetLayout, saveLayout, setSizes,
  singlePanelLayout, splitPanel, type LayoutNode, type PanelNode, type PanelType,
} from './layout';
import { JackLinkProvider, usePanelSymbol } from './link';
import { JackSnapshotContext } from './snapshot';
import StatusBar from './StatusBar';
import TopBar from './TopBar';
import { LayoutView, type LayoutApi } from './Workspace';
import { openJackWindow } from './windows';

const LOCK_KEY = 'dashboard.jack.locked';

function singleFromUrl(): PanelType | null {
  const p = new URLSearchParams(window.location.search).get('panel');
  return p && (PANEL_TYPES as string[]).includes(p) ? (p as PanelType) : null;
}

function Terminal({ popout }: { popout: boolean }) {
  const single = useMemo(() => (popout ? singleFromUrl() : null), [popout]);
  const [layout, setLayout] = useState<LayoutNode>(() => loadLayout(single));
  const [locked, setLockedState] = useState<boolean>(() => {
    try { return localStorage.getItem(LOCK_KEY) === '1'; } catch { return false; }
  });
  const [windowGroup] = useWindowGroup();
  const [localSymbol, setLocalSymbol] = useState<string | null>(null);
  const top = usePanelSymbol('window', localSymbol, setLocalSymbol);
  const status = usePoll<JackStatus>('status', () => jackApi<JackStatus>('/status'), 10_000);

  // Persist the layout (debounced — drags fire often).
  useEffect(() => {
    const t = window.setTimeout(() => saveLayout(single, layout), 300);
    return () => window.clearTimeout(t);
  }, [layout, single]);

  useEffect(() => {
    if (!popout) return;
    document.title = `JACK · ${top.symbol ?? '—'} · ${windowGroup ? `Group ${windowGroup}` : 'unlinked'}`;
  }, [popout, top.symbol, windowGroup]);

  const setLocked = useCallback((v: boolean) => {
    setLockedState(v);
    try { localStorage.setItem(LOCK_KEY, v ? '1' : '0'); } catch { /* ignore */ }
  }, []);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const publishTop = top.publish;

  const runCommand = useCallback((command: JackCommand, symbol: string | null) => {
    if (symbol) publishTop(symbol);
    const placed = placeCommand(layoutRef.current, command, { activeId: activePanel(), windowGroup, locked, symbol });
    if (!placed) {
      openJackWindow(windowGroup, command.panel);
      return;
    }
    setLayout(placed.layout);
    setActivePanel(placed.panelId);
    flashPanel(placed.panelId);
  }, [publishTop, windowGroup, locked]);

  /** False when a saved tree can't be used here, e.g. it has a panel this build doesn't know. */
  const loadSaved = useCallback((tree: unknown) => {
    if (!isLayout(tree)) return false;
    setLayout(tree);
    return true;
  }, []);

  const panelCount = countPanels(layout);
  const api: LayoutApi = useMemo(() => ({
    updatePanel: (id, f) => setLayout((l) => mapPanel(l, id, f)),
    setSizes: (splitId, sizes) => setLayout((l) => setSizes(l, splitId, sizes)),
    split: (id, dir) => setLayout((l) => splitPanel(l, id, dir)),
    close: (id) => setLayout((l) => closePanel(l, id)),
    popOut: (p: PanelNode) => openJackWindow(p.link === 'window' ? windowGroup : p.link === 'none' ? null : p.link, p.type),
    canClose: panelCount > 1,
    locked,
  }), [windowGroup, panelCount, locked]);

  return (
    <>
      <div className="h-screen flex flex-col bg-black text-zinc-200 overflow-hidden">
        <TopBar
          symbol={top.symbol}
          publish={top.publish}
          locked={locked}
          setLocked={setLocked}
          onPopOut={() => openJackWindow(windowGroup)}
          onResetLayout={() => setLayout(single ? singlePanelLayout(single) : defaultLayout())}
          onPreset={(p) => { if (!single) setLayout(presetLayout(p)); }}
          status={status.data}
          onCommand={runCommand}
          savedLayouts={single ? null : { current: layout, load: loadSaved }}
        />
        <div className="flex-1 min-h-0 p-[2px]">
          <LayoutView node={layout} api={api} />
        </div>
        <StatusBar status={status.data} error={status.error} />
      </div>
    </>
  );
}

export default function JackTab({ snapshot, popout = false }: { snapshot: DashboardSnapshot | null; popout?: boolean }) {
  return (
    <JackSnapshotContext.Provider value={snapshot}>
      <JackLinkProvider>
        <Terminal popout={popout} />
      </JackLinkProvider>
    </JackSnapshotContext.Provider>
  );
}
