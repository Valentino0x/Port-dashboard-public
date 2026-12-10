/**
 * Cross-tab handoff. Tabs are siblings under App with no shared store, so a
 * "Send to Sizer" click on the Ideas tab (or a position row) stashes a
 * prefill here and asks App to switch tabs; the Sizer consumes it on mount.
 * The Playbook takes a trade or a round trip the same way (Phase 4: the
 * round-trip tables' "open ↗"), and from a pop-out by its URL instead; or a
 * view by name (the Today's plan card → the checklist).
 */
import type { TabId } from '../types';

export interface SizerPrefill {
  symbol: string;
  entry?: number | null;
  stop?: number | null;
  target?: number | null;
  direction?: 'long' | 'short';
  instrument?: 'equity' | 'future';
  source?: string;   // e.g. "idea #123 · 10 EMA tag"
}

let sizerPrefill: SizerPrefill | null = null;

export const NAVIGATE_EVENT = 'dashboard-navigate';

export function navigateTo(tab: TabId): void {
  window.dispatchEvent(new CustomEvent(NAVIGATE_EVENT, { detail: { tab } }));
}

export function sendToSizer(prefill: SizerPrefill): void {
  sizerPrefill = prefill;
  navigateTo('sizer');
}

export function consumeSizerPrefill(): SizerPrefill | null {
  const p = sizerPrefill;
  sizerPrefill = null;
  return p;
}

// ── The Playbook: a trade (its key) or a round trip (getRoundTrips' key, the trades in it) ──

export type PlaybookTarget = { trade: string } | { trip: string };

/** Fired when a target is stashed, so a Playbook tab already on screen takes it too. */
export const OPEN_PLAYBOOK_EVENT = 'playbook-open';

let playbookTarget: PlaybookTarget | null = null;

/** Main window: stash the target and switch to the Playbook, which consumes it on mount (or on the event when already mounted). */
export function openPlaybook(target: PlaybookTarget): void {
  playbookTarget = target;
  navigateTo('playbook');
  window.dispatchEvent(new CustomEvent(OPEN_PLAYBOOK_EVENT));
}

export function consumePlaybookTarget(): PlaybookTarget | null {
  const t = playbookTarget;
  playbookTarget = null;
  return t;
}

// A view of the Playbook tab by name ('checklist', 'inbox', …): the Dashboard's
// Today's plan card opens the checklist this way. PlaybookTab checks the name.
let playbookView: string | null = null;

/**
 * Main window, or a Playbook pop-out: switch to that view (consumed like a
 * target, on mount or on the event). Any other pop-out (a Dashboard window)
 * has no Playbook to switch to, so it opens a Playbook window on the view.
 */
export function openPlaybookView(view: string): void {
  if (inOtherPanel(window.location.pathname)) {
    window.open(`/panel/playbook?view=${encodeURIComponent(view)}`);
    return;
  }
  playbookView = view;
  navigateTo('playbook');
  window.dispatchEvent(new CustomEvent(OPEN_PLAYBOOK_EVENT));
}

export function consumePlaybookView(): string | null {
  const v = playbookView;
  playbookView = null;
  return v;
}

/** The pop-out URL that opens the Playbook on the target ('/panel/playbook?trade=…'). Keys hold '|', spaces and '/': encoded. */
export function playbookPanelUrl(target: PlaybookTarget): string {
  return 'trade' in target
    ? `/panel/playbook?trade=${encodeURIComponent(target.trade)}`
    : `/panel/playbook?trip=${encodeURIComponent(target.trip)}`;
}

/** The target a URL's query names (?trade= wins over ?trip=), or null. */
export function playbookTargetOf(search: string): PlaybookTarget | null {
  const q = new URLSearchParams(search);
  const trade = q.get('trade')?.trim();
  if (trade) return { trade };
  const trip = q.get('trip')?.trim();
  return trip ? { trip } : null;
}

/**
 * The same URL without its Playbook target (?trade= / ?trip=), every other
 * parameter (the link group) kept: a pop-out drops the target once it has
 * opened it, so a reload or the desktop app's restored window doesn't open
 * that trade again.
 */
export function withoutPlaybookTarget(href: string): string {
  const u = new URL(href);
  u.searchParams.delete('trade');
  u.searchParams.delete('trip');
  return u.toString();
}

/**
 * A pop-out (/panel/…) that isn't a Playbook window. /panel/brief counts as a
 * Playbook window: the Morning Brief tab folded into the Playbook 2026-11-24
 * and a saved /panel/brief window shows the Playbook.
 */
export function inOtherPanel(pathname: string): boolean {
  return pathname.startsWith('/panel/') && !/^\/panel\/(playbook|brief)\/?$/i.test(pathname);
}

/**
 * From anywhere: inside a pop-out (/panel/…) whose window has no Playbook, a
 * Playbook pop-out opens on the target; in the main window, or a Playbook
 * pop-out, the Playbook tab takes it in place.
 */
export function showInPlaybook(target: PlaybookTarget): void {
  if (inOtherPanel(window.location.pathname)) window.open(playbookPanelUrl(target));
  else openPlaybook(target);
}
