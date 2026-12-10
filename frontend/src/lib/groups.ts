/**
 * Link groups — client side of the multi-window "follow the same symbol"
 * mechanism (server side: src/server/groups.ts).
 *
 * Every dashboard window belongs to one group (A–D) or none. The group's
 * state ({ symbol, source, updatedAt }) is owned by the backend; this module
 * mirrors it from the WebSocket (`groups` on connect, `group` on change) and
 * publishes selections back with a POST, so the same code works from the main
 * window, a popped-out panel, an Electron child window, or a phone.
 *
 * A window's own group lives in its URL (`?group=B`), so a reload — or Electron
 * restoring the window — brings it back in the same group. "Hold" is per-window
 * and never leaves the browser: a held window keeps the symbol it had when
 * hold was switched on until it is released.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TabId } from '../types';

export const GROUP_IDS = ['A', 'B', 'C', 'D'] as const;
export type GroupId = (typeof GROUP_IDS)[number];
/** null = this window is not linked to any group. */
export type WindowGroup = GroupId | null;

export interface GroupState {
  symbol: string | null;
  source: string | null;
  updatedAt: string | null;
}
export type GroupsSnapshot = Record<GroupId, GroupState>;

export const GROUP_COLORS: Record<GroupId, string> = {
  A: 'text-amber-300 border-amber-400/60',
  B: 'text-sky-300 border-sky-400/60',
  C: 'text-emerald-300 border-emerald-400/60',
  D: 'text-fuchsia-300 border-fuchsia-400/60',
};

const EMPTY: GroupState = { symbol: null, source: null, updatedAt: null };

export function isGroupId(v: unknown): v is GroupId {
  return typeof v === 'string' && (GROUP_IDS as readonly string[]).includes(v);
}

// ── Shared store (one per window) ──────────────────────────────────────────

let groups: GroupsSnapshot = Object.fromEntries(GROUP_IDS.map((g) => [g, { ...EMPTY }])) as GroupsSnapshot;
const listeners = new Set<() => void>();
let wired = false;

function emit(): void {
  for (const l of listeners) l();
}

function applyState(id: unknown, s: Partial<GroupState> | undefined): boolean {
  if (!isGroupId(id) || !s) return false;
  const next: GroupState = {
    symbol: typeof s.symbol === 'string' ? s.symbol : null,
    source: typeof s.source === 'string' ? s.source : null,
    updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
  };
  const cur = groups[id];
  if (cur.symbol === next.symbol && cur.updatedAt === next.updatedAt) return false;
  groups = { ...groups, [id]: next };
  return true;
}

function wire(): void {
  if (wired || typeof window === 'undefined') return;
  wired = true;
  // Typed WS frames are re-dispatched as DOM events by useWebSocket.
  window.addEventListener('dashboard-ws-message', (ev) => {
    const msg = (ev as CustomEvent).detail as Record<string, unknown> | undefined;
    if (!msg) return;
    let changed = false;
    if (msg.type === 'groups' && msg.groups && typeof msg.groups === 'object') {
      for (const [id, s] of Object.entries(msg.groups as Record<string, Partial<GroupState>>)) {
        changed = applyState(id, s) || changed;
      }
    } else if (msg.type === 'group') {
      changed = applyState(msg.group, msg as Partial<GroupState>);
    }
    if (changed) emit();
  });
  // Initial state via REST in case the socket is slow or never connects.
  fetch('/api/groups')
    .then((r) => (r.ok ? r.json() : null))
    .then((data: Record<string, Partial<GroupState>> | null) => {
      if (!data) return;
      let changed = false;
      for (const [id, s] of Object.entries(data)) changed = applyState(id, s) || changed;
      if (changed) emit();
    })
    .catch(() => {});
}

function subscribe(l: () => void): () => void {
  wire();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useGroups(): GroupsSnapshot {
  return useSyncExternalStore(subscribe, () => groups, () => groups);
}

/** Push a selection to a group. No-op when the window is unlinked. */
export function publishSymbol(group: WindowGroup, symbol: string, source?: string): void {
  if (!group) return;
  const sym = symbol.trim().toUpperCase();
  if (!sym) return;
  // Optimistic local update so the publishing window reacts instantly; the
  // server's broadcast (same symbol, authoritative timestamp) follows.
  if (applyState(group, { symbol: sym, source: source ?? null, updatedAt: new Date().toISOString() })) emit();
  fetch(`/api/groups/${group}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: sym, source }),
  }).catch(() => {});
}

// ── This window's group (URL-backed) ───────────────────────────────────────

const GROUP_PARAM = 'group';
const LAST_GROUP_KEY = 'dashboard.lastGroup';

function readUrlGroup(): WindowGroup | undefined {
  if (typeof window === 'undefined') return undefined;
  const raw = new URLSearchParams(window.location.search).get(GROUP_PARAM);
  if (raw === null) return undefined;       // not specified
  if (raw === '' || raw === 'none') return null;
  const up = raw.toUpperCase();
  return isGroupId(up) ? up : undefined;
}

export function getWindowGroup(): WindowGroup {
  const fromUrl = readUrlGroup();
  if (fromUrl !== undefined) return fromUrl;
  try {
    const saved = localStorage.getItem(LAST_GROUP_KEY);
    if (saved === 'none') return null;
    if (isGroupId(saved)) return saved;
  } catch { /* private mode etc. */ }
  return 'A';
}

let windowGroup: WindowGroup = getWindowGroup();
const windowGroupListeners = new Set<() => void>();

export function setWindowGroup(g: WindowGroup): void {
  windowGroup = g;
  try {
    const url = new URL(window.location.href);
    url.searchParams.set(GROUP_PARAM, g ?? 'none');
    window.history.replaceState(window.history.state, '', url.toString());
    localStorage.setItem(LAST_GROUP_KEY, g ?? 'none');
  } catch { /* ignore */ }
  for (const l of windowGroupListeners) l();
}

export function useWindowGroup(): [WindowGroup, (g: WindowGroup) => void] {
  const g = useSyncExternalStore(
    (l) => { windowGroupListeners.add(l); return () => windowGroupListeners.delete(l); },
    () => windowGroup,
    () => windowGroup,
  );
  return [g, setWindowGroup];
}

// ── Pop-out panel windows ──────────────────────────────────────────────────

export const PANEL_PATH_PREFIX = '/panel/';

export function panelUrl(tab: TabId, group: WindowGroup): string {
  return `${PANEL_PATH_PREFIX}${tab}?${GROUP_PARAM}=${group ?? 'none'}`;
}

/** Which tab this window is a pop-out of, or null for the main window. */
export function currentPanelTab(): string | null {
  if (typeof window === 'undefined') return null;
  const m = window.location.pathname.match(/^\/panel\/([a-z0-9_-]+)\/?$/i);
  return m ? m[1].toLowerCase() : null;
}

/**
 * Open a tab as its own window. In a browser this is a popup; the Electron
 * shell intercepts the same call and creates a native window it remembers
 * (position, monitor, group) across restarts.
 */
export function openPanel(tab: TabId, group: WindowGroup): void {
  const name = `panel-${tab}-${group ?? 'none'}-${Date.now()}`;
  window.open(panelUrl(tab, group), name, 'popup=yes,width=1280,height=860');
}

// ── The one hook components use ────────────────────────────────────────────

export interface LinkedSymbol {
  group: WindowGroup;
  setGroup: (g: WindowGroup) => void;
  /** The symbol this window should show (frozen while held). */
  symbol: string | null;
  source: string | null;
  held: boolean;
  setHeld: (h: boolean) => void;
  /** Publish a selection to this window's group. */
  publish: (symbol: string, source?: string) => void;
}

export function useLinkedSymbol(): LinkedSymbol {
  const [group, setGroup] = useWindowGroup();
  const all = useGroups();
  const live = group ? all[group] : EMPTY;
  const [held, setHeldState] = useState(false);
  const frozen = useRef<GroupState>(EMPTY);

  const setHeld = useCallback((h: boolean) => {
    if (h) frozen.current = live;
    setHeldState(h);
  }, [live]);

  // Releasing hold snaps back to the group's current symbol via `live`.
  useEffect(() => { if (!held) frozen.current = live; }, [held, live]);

  const shown = held ? frozen.current : live;
  const publish = useCallback((symbol: string, source?: string) => publishSymbol(group, symbol, source), [group]);

  return { group, setGroup, symbol: shown.symbol, source: shown.source, held, setHeld, publish };
}
