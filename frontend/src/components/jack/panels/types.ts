import type { WindowGroup } from '../../../lib/groups';
import type { PanelNode, PanelState } from '../layout';

/** What every JACK panel receives from its frame. */
export interface PanelProps {
  node: PanelNode;
  /** The symbol this panel shows (its link group's, or its own when unlinked). */
  symbol: string | null;
  group: WindowGroup;
  /** Select a symbol: publishes to the panel's group (or sets its own). */
  publish: (symbol: string) => void;
  /** Merge into the panel's persisted state. */
  setState: (patch: PanelState) => void;
  /** Header slot for panel-specific controls (render into it with a portal). */
  toolbarEl: HTMLElement | null;
}
