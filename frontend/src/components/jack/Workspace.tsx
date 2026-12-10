/**
 * Renders the layout tree: nested resizable groups (react-resizable-panels)
 * whose leaves are PanelFrames. Each frame has a type picker, a link picker
 * and a slot the panel fills with its own controls, plus split / pop-out /
 * close actions.
 */
import { Component, Fragment, useCallback, useState, type ComponentType, type ReactNode } from 'react';
import { Group, Panel, Separator } from 'react-resizable-panels';
import { GROUP_COLORS, GROUP_IDS, useWindowGroup, type GroupId } from '../../lib/groups';
import { PANEL_LABELS, PANEL_TYPES, type LayoutNode, type PanelNode, type PanelState, type PanelType } from './layout';
import { resolveLink, usePanelSymbol, type PanelLink } from './link';
import { setActivePanel, useFrameMark } from './frames';
import ScreenerPanel from './panels/ScreenerPanel';
import ChartPanel from './panels/ChartPanel';
import EventsPanel from './panels/EventsPanel';
import ProfilePanel from './panels/ProfilePanel';
import PositionsPanel from './panels/PositionsPanel';
import NewsPanel from './panels/NewsPanel';
import FilingsPanel from './panels/FilingsPanel';
import FilingViewerPanel from './panels/FilingViewerPanel';
import BriefPanel from './panels/BriefPanel';
import ConsolePanel from './panels/ConsolePanel';
import MarketPanel from './panels/MarketPanel';
import PositionHistoryPanel from './panels/PositionHistoryPanel';
import MoversPanel from './panels/MoversPanel';
import AlertRulesPanel from './panels/AlertRulesPanel';
import ReviewPanel from './panels/ReviewPanel';
import FactorsPanel from './panels/FactorsPanel';
import FlowPanel from './panels/FlowPanel';
import OptionsPanel from './panels/OptionsPanel';
import PreTradePanel from './panels/PreTradePanel';
import WinnersPanel from './panels/WinnersPanel';
import FuturesPanel from './panels/FuturesPanel';
import type { PanelProps } from './panels/types';

const PANELS: Record<PanelType, ComponentType<PanelProps>> = {
  screener: ScreenerPanel,
  chart: ChartPanel,
  events: EventsPanel,
  news: NewsPanel,
  filings: FilingsPanel,
  filing: FilingViewerPanel,
  brief: BriefPanel,
  console: ConsolePanel,
  profile: ProfilePanel,
  positions: PositionsPanel,
  market: MarketPanel,
  factors: FactorsPanel,
  trades: PositionHistoryPanel,
  movers: MoversPanel,
  alerts: AlertRulesPanel,
  review: ReviewPanel,
  flow: FlowPanel,
  options: OptionsPanel,
  check: PreTradePanel,
  winners: WinnersPanel,
  futures: FuturesPanel,
};

export interface LayoutApi {
  updatePanel: (id: string, f: (p: PanelNode) => PanelNode) => void;
  setSizes: (splitId: string, sizes: number[]) => void;
  split: (id: string, dir: 'h' | 'v') => void;
  close: (id: string) => void;
  popOut: (p: PanelNode) => void;
  canClose: boolean;
  locked: boolean;
}

const SELECT = 'bg-black border border-zinc-800 text-[11px] h-[22px] px-1 rounded-sm focus:outline-none focus:border-zinc-500';

function LinkSelect({ link, onChange }: { link: PanelLink; onChange: (l: PanelLink) => void }) {
  const [windowGroup] = useWindowGroup();
  const g = resolveLink(link, windowGroup);
  const color = g ? GROUP_COLORS[g].split(' ')[0] : 'text-zinc-500';
  return (
    <select
      value={link}
      onChange={(e) => onChange(e.target.value as PanelLink)}
      className={`${SELECT} ${color}`}
      title="Which link group this panel follows. 'window' = this window's group."
    >
      <option value="window">↻ window{windowGroup ? ` (${windowGroup})` : ''}</option>
      {GROUP_IDS.map((id: GroupId) => <option key={id} value={id}>group {id}</option>)}
      <option value="none">unlinked</option>
    </select>
  );
}

/**
 * One panel's crash stays in that panel. Without this, an error rendering any
 * panel unmounts the whole JACK window (a blank page until reload). Keyed by
 * panel type in PanelFrame, so picking another type starts fresh.
 */
class PanelBoundary extends Component<{ label: string; children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[jack] ${this.props.label} panel crashed:`, error);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="p-2 font-mono text-[11.5px] leading-[16px]">
        <div className="text-red-300">The {this.props.label} panel hit an error. The rest of JACK is fine.</div>
        <div className="mt-1 text-zinc-500 break-all">{error.message}</div>
        <div className="mt-2 flex gap-2">
          <button className="h-[22px] px-2 rounded-sm border border-zinc-700 text-zinc-300 hover:text-zinc-100" onClick={() => this.setState({ error: null })}>retry</button>
          <button className="h-[22px] px-2 rounded-sm border border-zinc-700 text-zinc-300 hover:text-zinc-100" onClick={() => window.location.reload()}>reload window</button>
        </div>
      </div>
    );
  }
}

/** The last-clicked panel gets a thin outline, since a command code may land in it; a command flashes its target. */
function FrameMark({ id }: { id: string }) {
  const mark = useFrameMark(id);
  if (!mark) return null;
  return <div className={`absolute inset-0 z-30 pointer-events-none ring-inset ${mark === 'flash' ? 'ring-2 ring-amber-400' : 'ring-1 ring-zinc-600'}`} />;
}

function PanelFrame({ node, api }: { node: PanelNode; api: LayoutApi }) {
  const [toolbarEl, setToolbarEl] = useState<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState(false);
  const setState = useCallback(
    (patch: PanelState) => api.updatePanel(node.id, (p) => ({ ...p, state: { ...p.state, ...patch } })),
    [api, node.id],
  );
  const setLocal = useCallback((s: string) => setState({ symbol: s }), [setState]);
  const { group, symbol, publish } = usePanelSymbol(node.link, (node.state.symbol as string) ?? null, setLocal);
  const Body = PANELS[node.type];

  return (
    <div className="relative h-full flex flex-col min-h-0 min-w-0 bg-black border border-zinc-800/90" onMouseDownCapture={() => setActivePanel(node.id)}>
      <FrameMark id={node.id} />
      <div className="h-[28px] shrink-0 flex items-center gap-1 px-1 border-b border-zinc-800 bg-zinc-950">
        <select
          value={node.type}
          disabled={api.locked}
          onChange={(e) => api.updatePanel(node.id, (p) => ({ ...p, type: e.target.value as PanelType, state: p.state.symbol ? { symbol: p.state.symbol } : {} }))}
          className={`${SELECT} text-zinc-200 max-w-[150px]`}
        >
          {PANEL_TYPES.map((t) => <option key={t} value={t}>{PANEL_LABELS[t]}</option>)}
        </select>
        <LinkSelect link={node.link} onChange={(l) => api.updatePanel(node.id, (p) => ({ ...p, link: l, state: l === 'none' && symbol ? { ...p.state, symbol } : p.state }))} />
        <div ref={setToolbarEl} className="flex items-center gap-1 min-w-0 overflow-visible" />
        <div className="ml-auto relative shrink-0">
          <button onClick={() => setMenu((m) => !m)} className="h-[22px] w-[22px] text-zinc-500 hover:text-zinc-100 text-[13px] leading-none" title="Panel menu">⋯</button>
          {menu && (
            <div className="absolute right-0 top-[24px] z-40 w-[150px] bg-zinc-950 border border-zinc-700 rounded-sm shadow-xl py-1 text-[11.5px]" onMouseLeave={() => setMenu(false)}>
              {!api.locked && <button className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800" onClick={() => { setMenu(false); api.split(node.id, 'h'); }}>split right</button>}
              {!api.locked && <button className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800" onClick={() => { setMenu(false); api.split(node.id, 'v'); }}>split down</button>}
              <button className="block w-full text-left px-2 py-1 text-zinc-300 hover:bg-zinc-800" onClick={() => { setMenu(false); api.popOut(node); }}>pop out window</button>
              {!api.locked && api.canClose && <button className="block w-full text-left px-2 py-1 text-red-300 hover:bg-zinc-800" onClick={() => { setMenu(false); api.close(node.id); }}>close panel</button>}
            </div>
          )}
        </div>
      </div>
      <div className="flex-1 min-h-0 relative">
        <PanelBoundary key={node.type} label={PANEL_LABELS[node.type] ?? node.type}>
          {Body
            ? <Body node={node} symbol={symbol} group={group} publish={publish} setState={setState} toolbarEl={toolbarEl} />
            : <div className="p-2 text-zinc-500 text-[11.5px]">Unknown panel type "{node.type}". Reload the window to pick up new panels.</div>}
        </PanelBoundary>
      </div>
    </div>
  );
}

export function LayoutView({ node, api }: { node: LayoutNode; api: LayoutApi }) {
  if (node.kind === 'panel') return <PanelFrame node={node} api={api} />;
  const horizontal = node.dir === 'h';
  // Remount on structural change so new children take their sizes from the tree.
  const shape = node.children.map((c) => c.id).join('|');
  return (
    <Group
      key={shape}
      orientation={horizontal ? 'horizontal' : 'vertical'}
      className="h-full w-full"
      disabled={api.locked}
      onLayoutChanged={(layout, meta) => {
        if (!meta.isUserInteraction) return;
        const sizes = node.children.map((c, i) => layout[c.id] ?? node.sizes[i]);
        api.setSizes(node.id, sizes);
      }}
    >
      {node.children.map((c, i) => (
        <Fragment key={c.id}>
          {i > 0 && (
            <Separator
              className={`${horizontal ? 'w-[3px]' : 'h-[3px]'} bg-black hover:bg-amber-500/40 data-[separator=active]:bg-amber-500/60 transition-colors`}
            />
          )}
          <Panel id={c.id} defaultSize={`${node.sizes[i]}%`} minSize="4%">
            <LayoutView node={c} api={api} />
          </Panel>
        </Fragment>
      ))}
    </Group>
  );
}
