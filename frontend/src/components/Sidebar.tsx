import type { ReactNode } from 'react';
import type { TabId } from '../types';
import { GroupPicker, HoldButton, PopOutButton } from './LinkControls';

interface Props {
  activeTab: TabId;
  onTabChange: (tab: TabId) => void;
  connected: boolean;
}

const TABS: { id: TabId; label: string; icon: ReactNode }[] = [
  {
    id: 'jack',
    label: 'JACK terminal',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <rect x="2" y="3" width="20" height="18" rx="2" />
        <path d="M6 9l3 3-3 3" />
        <path d="M12 15h6" />
      </svg>
    ),
  },
  {
    id: 'tweetfeed',
    label: 'Flow Feed (options flow from followed X accounts)',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M4 6h16" />
        <path d="M4 12h10" />
        <path d="M4 18h7" />
        <path d="M17 11l3 3-3 3" />
      </svg>
    ),
  },
  {
    id: 'portfolio',
    label: 'Portfolio',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <rect x="3" y="12" width="4" height="9" rx="1" />
        <rect x="10" y="7" width="4" height="14" rx="1" />
        <rect x="17" y="3" width="4" height="18" rx="1" />
      </svg>
    ),
  },
  {
    id: 'history',
    label: 'History',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M3 3v5h5" />
        <path d="M3.05 13A9 9 0 106 5.3L3 8" />
        <path d="M12 7v5l3 2" />
      </svg>
    ),
  },
  {
    id: 'macro',
    label: 'Macro',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <polyline points="22 7 13.5 15.5 8.5 10.5 2 17" />
        <polyline points="16 7 22 7 22 13" />
      </svg>
    ),
  },
  {
    id: 'risk',
    label: 'Risk',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M12 9v4m0 4h.01" />
        <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
      </svg>
    ),
  },
  {
    id: 'finance',
    label: 'Finance',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <rect x="2" y="5" width="20" height="14" rx="2" />
        <line x1="2" y1="10" x2="22" y2="10" />
      </svg>
    ),
  },
  {
    id: 'reportcard',
    label: 'Report Card',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M9 11l3 3L22 4" />
        <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" />
      </svg>
    ),
  },
  {
    id: 'playbook',
    label: 'Playbook: morning checklist and trade review',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M4 19.5V5a2 2 0 012-2h14v16H6a2 2 0 00-2 2.5z" />
        <path d="M4 19.5A2.5 2.5 0 006.5 22H20v-3" />
        <path d="M9 7h7M9 11h5" />
      </svg>
    ),
  },
  {
    id: 'aifund',
    label: 'AI Fund',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M12 2a4 4 0 014 4v1.5A4.5 4.5 0 0119.5 12 4.5 4.5 0 0116 16.5V18a4 4 0 01-8 0v-1.5A4.5 4.5 0 014.5 12 4.5 4.5 0 018 7.5V6a4 4 0 014-4z" />
        <path d="M9 13h6M9 10h6" />
      </svg>
    ),
  },
  {
    id: 'brief',
    label: 'Morning Brief',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M12 3a6.36 6.36 0 008 8 9 9 0 11-8-8z" />
        <path d="M17 3.5l.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4L15 5.5l1.4-.6z" />
      </svg>
    ),
  },
  {
    id: 'ideas',
    label: 'Idea Engine',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M9 18h6" />
        <path d="M10 21h4" />
        <path d="M12 3a6 6 0 00-3.9 10.56c.57.5.9 1.21.9 1.97V16h6v-.47c0-.76.33-1.47.9-1.97A6 6 0 0012 3z" />
      </svg>
    ),
  },
  {
    id: 'shadow',
    label: 'Shadow Book',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <circle cx="12" cy="12" r="7" />
        <path d="M12 2v4" />
        <path d="M12 18v4" />
        <path d="M2 12h4" />
        <path d="M18 12h4" />
        <circle cx="12" cy="12" r="1.5" fill="currentColor" />
      </svg>
    ),
  },
  {
    id: 'dojicoil',
    label: 'Doji & Coil',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <line x1="7" y1="3" x2="7" y2="21" />
        <line x1="4" y1="12" x2="10" y2="12" />
        <rect x="14" y="8" width="6" height="8" rx="1" />
        <line x1="17" y1="4" x2="17" y2="8" />
        <line x1="17" y1="16" x2="17" y2="20" />
      </svg>
    ),
  },
  {
    id: 'chart',
    label: 'Chart',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <path d="M3 3v18h18" />
        <path d="M7 14l4-5 3 3 5-7" />
      </svg>
    ),
  },
  {
    id: 'sizer',
    label: 'Position Sizer',
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
        <rect x="4" y="2" width="16" height="20" rx="2" />
        <line x1="8" y1="6" x2="16" y2="6" />
        <path d="M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01M8 19h.01M12 19h.01M16 19h.01" />
      </svg>
    ),
  },
];

/**
 * Tabs the owner doesn't use (2026-11-23), off the sidebar only: each still
 * opens at /panel/<id>, and taking one out of this set brings it back. The
 * Morning Brief joined them 2026-11-24, when its Checklist and Bias history
 * became the Playbook's first views: one tab for the whole day.
 */
const HIDDEN = new Set<TabId>(['finance', 'reportcard', 'aifund', 'brief']);
const SHOWN = TABS.filter((tab) => !HIDDEN.has(tab.id));

export default function Sidebar({ activeTab, onTabChange, connected }: Props) {
  return (
    <nav aria-label="Main navigation" className="w-16 h-screen sticky top-0 bg-gray-900 border-r border-gray-800 flex flex-col items-center py-4 shrink-0">
      <div className="space-y-2 flex-1 min-h-0 overflow-y-auto flex flex-col items-center px-1">
        {SHOWN.map((tab) => (
          <button
            key={tab.id}
            onClick={() => onTabChange(tab.id)}
            title={tab.label}
            aria-label={tab.label}
            aria-current={activeTab === tab.id ? 'page' : undefined}
            className={`w-11 h-11 shrink-0 flex items-center justify-center rounded-lg transition-colors ${
              activeTab === tab.id
                ? 'bg-gray-800 text-white'
                : 'text-gray-500 hover:text-gray-300 hover:bg-gray-800/50'
            }`}
          >
            {tab.icon}
          </button>
        ))}
        {/* Basket Builder is a server-rendered staging page (GET /basket), not a
            React tab — link out to it (opens in a new tab). */}
        <a
          href="/basket"
          target="_blank"
          rel="noreferrer"
          title="Basket Builder"
          aria-label="Basket Builder"
          className="w-11 h-11 shrink-0 flex items-center justify-center rounded-lg transition-colors text-gray-500 hover:text-gray-300 hover:bg-gray-800/50"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} className="w-6 h-6">
            <path d="M5 11l2-7h10l2 7" />
            <path d="M3 11h18l-1.5 8.5a2 2 0 01-2 1.5H6.5a2 2 0 01-2-1.5z" />
            <path d="M9 15h6" />
          </svg>
        </a>
      </div>
      {/* Multi-window: this window's link group, hold, and "open this tab in a new window". */}
      <div className="mt-3 shrink-0 flex flex-col items-center gap-1 pt-3 border-t border-gray-800">
        <GroupPicker compact />
        <HoldButton compact />
        <PopOutButton tab={activeTab} compact />
      </div>
      <div className="mt-3 shrink-0" title={connected ? 'Connected' : 'Disconnected'}>
        <div className={`w-2.5 h-2.5 rounded-full ${connected ? 'bg-emerald-400' : 'bg-red-400'}`} />
      </div>
    </nav>
  );
}
