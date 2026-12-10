/**
 * JACK workspace layout: a tree of splits whose leaves are panels. Each panel
 * has a type (what it shows), a link (which group it follows) and free-form
 * state (its symbol when unlinked, chart timeframe, screener formula, …).
 * The tree is saved per window kind in localStorage.
 */
import type { PanelLink } from './link';

export type PanelType = 'screener' | 'chart' | 'events' | 'news' | 'filings' | 'filing' | 'brief' | 'console' | 'profile' | 'positions' | 'market' | 'factors' | 'trades' | 'movers' | 'alerts' | 'review' | 'flow' | 'options' | 'check' | 'winners' | 'futures';

export const PANEL_LABELS: Record<PanelType, string> = {
  screener: 'Watchlist screener',
  chart: 'Chart',
  market: 'Market monitor',
  factors: 'Factor baskets',
  movers: 'Live movers',
  flow: 'Options flow',
  options: 'Options',
  check: 'Pre-trade check',
  winners: 'Held winners',
  futures: 'Futures',
  trades: 'Position & history',
  review: 'Day review',
  alerts: 'Alert rules',
  events: 'Events',
  news: 'News',
  filings: 'Filings',
  filing: 'Filing viewer',
  brief: 'AI brief',
  console: 'Console',
  profile: 'Profile',
  positions: 'Positions',
};

export const PANEL_TYPES = Object.keys(PANEL_LABELS) as PanelType[];

export type PanelState = Record<string, unknown>;

export interface PanelNode {
  kind: 'panel';
  id: string;
  type: PanelType;
  link: PanelLink;
  state: PanelState;
}

export interface SplitNode {
  kind: 'split';
  id: string;
  /** 'h' = children side by side, 'v' = stacked. */
  dir: 'h' | 'v';
  children: LayoutNode[];
  /** Percentages, one per child. */
  sizes: number[];
}

export type LayoutNode = PanelNode | SplitNode;

let seq = 0;
export const newId = (p: string) => `${p}${Date.now().toString(36)}${(seq++).toString(36)}`;

const panel = (type: PanelType, state: PanelState = {}, link: PanelLink = 'window'): PanelNode =>
  ({ kind: 'panel', id: newId('p'), type, link, state });
const split = (dir: 'h' | 'v', children: LayoutNode[], sizes: number[]): SplitNode =>
  ({ kind: 'split', id: newId('s'), dir, children, sizes });

export type LayoutPreset = 'morning' | 'session' | 'review' | 'research' | 'portfolio' | 'trade';

export const PRESET_LABELS: Record<LayoutPreset, string> = {
  trade: 'Trade — pre-trade check, held winners, chart, futures, console',
  morning: 'Morning — market, top events, chart, news/filings, positions',
  session: 'Session — live movers, 5m chart, news, positions, options flow',
  review: 'Review — the day\'s trades with fills, 5m chart, position & history',
  research: 'Research — screener, chart, news/filings, AI brief, console',
  portfolio: 'Portfolio — positions, chart, profile, position & history, AI brief',
};

export function presetLayout(p: LayoutPreset): LayoutNode {
  if (p === 'trade') {
    return split('h', [
      split('v', [panel('check'), panel('winners')], [52, 48]),
      split('v', [panel('chart'), panel('console')], [70, 30]),
      split('v', [panel('futures'), panel('positions')], [50, 50]),
    ], [28, 46, 26]);
  }
  if (p === 'session') {
    return split('h', [
      split('v', [panel('movers'), panel('events', { mode: 'top' })], [62, 38]),
      split('v', [panel('chart', { tf: '5' }), panel('news')], [74, 26]),
      split('v', [panel('positions'), panel('flow', { mode: 'all' })], [50, 50]),
    ], [27, 47, 26]);
  }
  if (p === 'review') {
    return split('h', [
      panel('review'),
      split('v', [panel('chart', { tf: '5' }), panel('trades')], [64, 36]),
    ], [38, 62]);
  }
  if (p === 'morning') {
    return split('h', [
      split('v', [panel('market'), panel('events', { mode: 'top' })], [55, 45]),
      split('v', [panel('chart'), split('h', [panel('news'), panel('filings')], [56, 44])], [68, 32]),
      split('v', [panel('positions'), panel('news', { market: true })], [52, 48]),
    ], [26, 48, 26]);
  }
  if (p === 'portfolio') {
    return split('h', [
      split('v', [panel('positions'), panel('events', { mode: 'top' })], [60, 40]),
      split('v', [panel('chart'), split('h', [panel('news'), panel('filings')], [56, 44])], [72, 28]),
      split('v', [panel('profile'), panel('trades'), panel('brief')], [30, 40, 30]),
    ], [26, 48, 26]);
  }
  return split('h', [
    split('v', [panel('screener'), panel('events')], [68, 32]),
    split('v', [panel('chart'), split('h', [panel('news'), panel('filings')], [56, 44])], [72, 28]),
    split('v', [panel('brief'), panel('console')], [62, 38]),
  ], [24, 50, 26]);
}

export function defaultLayout(): LayoutNode {
  return presetLayout('research');
}

export function singlePanelLayout(type: PanelType): LayoutNode {
  return panel(type);
}

// ── Persistence ──────────────────────────────────────────────────────────────

const KEY_PREFIX = 'dashboard.jack.layout.v1';

export function layoutKey(single: PanelType | null): string {
  return single ? `${KEY_PREFIX}.single.${single}` : KEY_PREFIX;
}

export function isLayout(n: unknown): n is LayoutNode {
  if (!n || typeof n !== 'object') return false;
  const x = n as LayoutNode;
  if (x.kind === 'panel') return typeof x.id === 'string' && PANEL_TYPES.includes(x.type);
  if (x.kind === 'split') {
    return Array.isArray(x.children) && x.children.length > 0 && x.children.every(isLayout)
      && Array.isArray(x.sizes) && x.sizes.length === x.children.length;
  }
  return false;
}

export function loadLayout(single: PanelType | null): LayoutNode {
  try {
    const raw = localStorage.getItem(layoutKey(single));
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (isLayout(parsed)) return parsed;
    }
  } catch { /* private mode / corrupt */ }
  return single ? singlePanelLayout(single) : defaultLayout();
}

export function saveLayout(single: PanelType | null, node: LayoutNode): void {
  try { localStorage.setItem(layoutKey(single), JSON.stringify(node)); } catch { /* ignore */ }
}

// ── Immutable edits ──────────────────────────────────────────────────────────

export function mapPanel(node: LayoutNode, id: string, f: (p: PanelNode) => PanelNode): LayoutNode {
  if (node.kind === 'panel') return node.id === id ? f(node) : node;
  let changed = false;
  const children = node.children.map((c) => {
    const n = mapPanel(c, id, f);
    if (n !== c) changed = true;
    return n;
  });
  return changed ? { ...node, children } : node;
}

export function setSizes(node: LayoutNode, splitId: string, sizes: number[]): LayoutNode {
  if (node.kind === 'panel') return node;
  if (node.id === splitId) return { ...node, sizes };
  let changed = false;
  const children = node.children.map((c) => {
    const n = setSizes(c, splitId, sizes);
    if (n !== c) changed = true;
    return n;
  });
  return changed ? { ...node, children } : node;
}

/** Split a panel in two; the new half gets a copy of its type and link. */
export function splitPanel(node: LayoutNode, id: string, dir: 'h' | 'v'): LayoutNode {
  if (node.kind === 'panel') {
    if (node.id !== id) return node;
    return split(dir, [node, panel(node.type, {}, node.link)], [50, 50]);
  }
  // Splitting along the parent's own direction adds a sibling instead of nesting.
  const idx = node.children.findIndex((c) => c.kind === 'panel' && c.id === id);
  if (idx >= 0 && node.dir === dir) {
    const src = node.children[idx] as PanelNode;
    const half = node.sizes[idx] / 2;
    const children = [...node.children];
    children.splice(idx + 1, 0, panel(src.type, {}, src.link));
    const sizes = [...node.sizes];
    sizes.splice(idx, 1, half, half);
    return { ...node, children, sizes };
  }
  let changed = false;
  const children = node.children.map((c) => {
    const n = splitPanel(c, id, dir);
    if (n !== c) changed = true;
    return n;
  });
  return changed ? { ...node, children } : node;
}

/** Remove a panel; its space goes to its neighbors. Never removes the last panel. */
export function closePanel(node: LayoutNode, id: string): LayoutNode {
  if (node.kind === 'panel') return node;
  const idx = node.children.findIndex((c) => c.kind === 'panel' && c.id === id);
  if (idx >= 0) {
    const children = node.children.filter((_, i) => i !== idx);
    const freed = node.sizes[idx];
    const rest = node.sizes.filter((_, i) => i !== idx);
    const total = rest.reduce((a, b) => a + b, 0) || 1;
    const sizes = rest.map((s) => s + (freed * s) / total);
    if (children.length === 1) return children[0];
    return { ...node, children, sizes };
  }
  let changed = false;
  const children = node.children.map((c) => {
    const n = closePanel(c, id);
    if (n !== c) changed = true;
    return n;
  });
  return changed ? { ...node, children } : node;
}

export function countPanels(node: LayoutNode): number {
  return node.kind === 'panel' ? 1 : node.children.reduce((a, c) => a + countPanels(c), 0);
}

export function allPanels(node: LayoutNode): PanelNode[] {
  return node.kind === 'panel' ? [node] : node.children.flatMap(allPanels);
}
