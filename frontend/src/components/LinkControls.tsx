/**
 * Group / hold / pop-out controls shared by the main window's sidebar and the
 * top bar of a popped-out panel window. See lib/groups.ts for the model.
 */
import { GROUP_IDS, GROUP_COLORS, openPanel, useLinkedSymbol } from '../lib/groups';
import type { TabId } from '../types';

export const TAB_LABELS: Record<TabId, string> = {
  portfolio: 'Portfolio',
  history: 'History',
  macro: 'Macro',
  risk: 'Risk',
  finance: 'Finance',
  reportcard: 'Report Card',
  playbook: 'Playbook',
  aifund: 'AI Fund',
  brief: 'Playbook', // folded into the Playbook 2026-11-24: /panel/brief shows it on the checklist
  ideas: 'Idea Engine',
  shadow: 'Shadow Book',
  dojicoil: 'Doji & Coil',
  sizer: 'Position Sizer',
  chart: 'Chart',
  jack: 'JACK',
  tweetfeed: 'Flow Feed',
};

export function GroupPicker({ compact = false }: { compact?: boolean }) {
  const link = useLinkedSymbol();
  return (
    <div className={`flex ${compact ? 'flex-col gap-1' : 'flex-row gap-1'}`} title="Link group: windows in the same group follow the same symbol">
      {GROUP_IDS.map((g) => (
        <button
          key={g}
          onClick={() => link.setGroup(link.group === g ? null : g)}
          className={`w-7 h-7 rounded border text-xs font-bold font-mono transition-colors ${
            link.group === g
              ? `bg-gray-800 ${GROUP_COLORS[g]}`
              : 'border-gray-800 text-gray-600 hover:text-gray-300 hover:border-gray-600'
          }`}
        >
          {g}
        </button>
      ))}
    </div>
  );
}

export function HoldButton({ compact = false }: { compact?: boolean }) {
  const link = useLinkedSymbol();
  if (!link.group) return null;
  return (
    <button
      onClick={() => link.setHeld(!link.held)}
      title={link.held ? 'Held: this window ignores group changes. Click to release.' : 'Hold this window on its current symbol'}
      className={`${compact ? 'w-7 h-7' : 'h-7 px-2'} rounded border text-xs font-semibold transition-colors ${
        link.held
          ? 'bg-red-900/40 border-red-500/60 text-red-300'
          : 'border-gray-800 text-gray-600 hover:text-gray-300 hover:border-gray-600'
      }`}
    >
      {compact ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4 mx-auto">
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 018 0v4" />
        </svg>
      ) : (
        'hold'
      )}
    </button>
  );
}

export function PopOutButton({ tab, compact = false }: { tab: TabId; compact?: boolean }) {
  const link = useLinkedSymbol();
  return (
    <button
      onClick={() => openPanel(tab, link.group)}
      title={`Open ${TAB_LABELS[tab]} in a new window`}
      className={`${compact ? 'w-7 h-7' : 'h-7 px-2'} rounded border border-gray-800 text-gray-600 hover:text-gray-300 hover:border-gray-600 transition-colors text-xs`}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-4 h-4 mx-auto">
        <path d="M14 4h6v6" />
        <path d="M20 4l-9 9" />
        <path d="M19 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1h5" />
      </svg>
    </button>
  );
}

/** Top bar for a popped-out panel window. */
export function PanelChrome({ tab }: { tab: TabId }) {
  const link = useLinkedSymbol();
  return (
    <div className="h-10 shrink-0 flex items-center gap-3 px-3 bg-gray-900 border-b border-gray-800 text-sm">
      <span className="font-semibold text-gray-200">{TAB_LABELS[tab]}</span>
      <GroupPicker />
      <HoldButton />
      <span className="font-mono text-gray-300 min-w-[6ch]">
        {link.group ? (link.symbol ?? <span className="text-gray-600">no symbol</span>) : <span className="text-gray-600">unlinked</span>}
      </span>
      {link.source && link.symbol && (
        <span className="text-xs text-gray-600">via {link.source}</span>
      )}
      <div className="ml-auto flex items-center gap-1">
        <PopOutButton tab={tab} compact />
      </div>
    </div>
  );
}
