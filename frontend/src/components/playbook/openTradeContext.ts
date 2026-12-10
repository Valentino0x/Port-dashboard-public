/**
 * The Playbook tab's own "open this trade" (PlaybookTab's openTrade: Back
 * returns to the view it was opened from). The morning views live inside the
 * Playbook since 2026-11-24, so a trade link in them (the weekly review's
 * trade lines) opens the trade in place through this; outside the Playbook it
 * is null and they use the cross-tab hand-off (lib/handoff.ts showInPlaybook).
 */
import { createContext } from 'react';

export const OpenTradeContext = createContext<((key: string) => void) | null>(null);
