/**
 * Terminal command codes for the top bar's symbol box: `NVDA OMON` selects NVDA
 * and brings up its options, `/GP` does the same for the current symbol. A lone
 * word is always a ticker (GP and ER are real tickers too).
 *
 * A code goes to a panel of its type that follows this window, if one is showing.
 * Otherwise it turns the last-clicked panel into that type, or, when the layout
 * is locked or no panel was clicked, opens it in its own window. A panel on a
 * different link group doesn't count: the selection wouldn't reach it.
 */
import { allPanels, mapPanel, type LayoutNode, type PanelNode, type PanelState, type PanelType } from './layout';
import { isFuturesInput } from './futures';

export interface JackCommand {
  code: string;
  panel: PanelType;
  label: string;
  /** Panel settings the code implies. */
  state?: PanelState;
}

export const COMMANDS: JackCommand[] = [
  { code: 'GP', panel: 'chart', label: 'Chart, daily', state: { tf: 'D' } },
  { code: 'GPW', panel: 'chart', label: 'Chart, weekly', state: { tf: 'W' } },
  { code: 'GIP', panel: 'chart', label: 'Chart, 5-minute', state: { tf: '5' } },
  { code: 'OMON', panel: 'options', label: 'Options: term structure and chain', state: { mode: 'both' } },
  { code: 'IV', panel: 'options', label: 'Options: term structure', state: { mode: 'term' } },
  { code: 'FLOW', panel: 'flow', label: 'Options flow on this name', state: { mode: 'symbol' } },
  { code: 'DES', panel: 'profile', label: 'Profile' },
  { code: 'ER', panel: 'profile', label: 'Earnings, in the Profile panel' },
  { code: 'CN', panel: 'news', label: 'News on this name', state: { market: false } },
  { code: 'FIL', panel: 'filings', label: 'SEC filings' },
  { code: 'EVT', panel: 'events', label: 'Events on this name', state: { mode: 'symbol' } },
  { code: 'TRD', panel: 'trades', label: 'My position and history' },
  { code: 'BRIEF', panel: 'brief', label: 'AI brief' },
  { code: 'POS', panel: 'positions', label: 'All positions' },
  { code: 'MKT', panel: 'market', label: 'Market monitor' },
  { code: 'TOP', panel: 'events', label: 'Top events today', state: { mode: 'top' } },
  { code: 'EQS', panel: 'screener', label: 'Screener' },
  { code: 'MOV', panel: 'movers', label: 'Live movers' },
  { code: 'FAC', panel: 'factors', label: 'Factor baskets' },
  { code: 'REV', panel: 'review', label: 'Day review' },
  { code: 'CHK', panel: 'check', label: 'Pre-trade check on this name' },
  { code: 'WIN', panel: 'winners', label: 'Held positions vs same-volatility peers' },
  { code: 'FUT', panel: 'futures', label: 'Futures: CME, CBOT, COMEX' },
];

const byCode = new Map(COMMANDS.map((c) => [c.code, c]));

export type ParsedInput =
  | { kind: 'empty' }
  | { kind: 'symbol'; symbol: string }
  | { kind: 'command'; symbol: string | null; command: JackCommand }
  | { kind: 'unknown'; code: string };

export function parseInput(text: string): ParsedInput {
  const parts = text.trim().toUpperCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { kind: 'empty' };
  // A futures root or contract ('/NQ', '/NQZ26') is a symbol, not a code on the current symbol.
  if (isFuturesInput(parts[0])) {
    if (parts.length === 1) return { kind: 'symbol', symbol: parts[0] };
    if (parts.length > 2) return { kind: 'unknown', code: parts.slice(1).join(' ') };
    const command = byCode.get(parts[1]);
    return command ? { kind: 'command', symbol: parts[0], command } : { kind: 'unknown', code: parts[1] };
  }
  if (parts[0].startsWith('/')) {
    const code = parts[0].slice(1) || parts[1] || '';
    const command = byCode.get(code);
    return command ? { kind: 'command', symbol: null, command } : { kind: 'unknown', code: code || '/' };
  }
  if (parts.length === 1) return { kind: 'symbol', symbol: parts[0] };
  if (parts.length > 2) return { kind: 'unknown', code: parts.slice(1).join(' ') };
  const command = byCode.get(parts[1]);
  return command ? { kind: 'command', symbol: parts[0], command } : { kind: 'unknown', code: parts[1] };
}

/** Codes to offer while typing: only once the input can be a command, narrowed by what's typed. */
export function commandHints(text: string): { command: JackCommand; input: string }[] {
  const upper = text.toUpperCase().trimStart();
  const slash = upper.startsWith('/');
  const space = upper.indexOf(' ');
  if (!slash && space < 0) return [];
  const prefix = slash ? upper.slice(1).trim() : upper.slice(space + 1).trim();
  const head = slash ? '/' : `${upper.slice(0, space)} `;
  if (prefix.includes(' ')) return [];
  return COMMANDS.filter((c) => c.code.startsWith(prefix)).map((command) => ({ command, input: `${head}${command.code}` }));
}

export interface PlaceOptions {
  activeId: string | null;
  windowGroup: string | null;
  locked: boolean;
  symbol: string | null;
}

/**
 * Where a command lands: the new layout and the panel showing it, or null when it
 * should open in its own window. A panel with no group shows only what's in its
 * own state, so the symbol is written there.
 */
export function placeCommand(layout: LayoutNode, command: JackCommand, opts: PlaceOptions): { layout: LayoutNode; panelId: string } | null {
  const panels = allPanels(layout);
  const groupOf = (p: PanelNode) => (p.link === 'window' ? opts.windowGroup : p.link === 'none' ? null : p.link);
  const followsWindow = (p: PanelNode) => groupOf(p) === null || groupOf(p) === opts.windowGroup;
  const withSymbol = (p: PanelNode, state: PanelState): PanelState => (opts.symbol && groupOf(p) === null ? { ...state, symbol: opts.symbol } : state);

  const same = panels.filter((p) => p.type === command.panel && followsWindow(p));
  const hit = same.find((p) => p.id === opts.activeId) ?? same[0];
  if (hit) {
    return {
      panelId: hit.id,
      layout: mapPanel(layout, hit.id, (p) => ({ ...p, state: withSymbol(p, { ...p.state, ...command.state }) })),
    };
  }
  if (opts.locked) return null;

  const active = panels.find((p) => p.id === opts.activeId) ?? (panels.length === 1 ? panels[0] : null);
  if (!active || !followsWindow(active)) return null;
  return {
    panelId: active.id,
    layout: mapPanel(layout, active.id, (p) => ({
      ...p,
      type: command.panel,
      // As when changing a panel's type by hand: only its own symbol carries over.
      state: withSymbol(p, { ...(p.state.symbol ? { symbol: p.state.symbol } : {}), ...command.state }),
    })),
  };
}
