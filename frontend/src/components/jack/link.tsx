/**
 * Per-panel link groups for JACK, layered on lib/groups.ts.
 *
 * Every panel picks a link: 'window' (follow this window's group — the
 * default), a fixed group A–D, or 'none' (its own symbol, kept in the panel's
 * state). Hold is per window and shared by every panel in it: while held, the
 * window ignores group changes from elsewhere, and selections made inside it
 * move the frozen symbol locally instead of re-pointing the whole group.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { publishSymbol, useGroups, useWindowGroup, type GroupId, type WindowGroup } from '../../lib/groups';

export type PanelLink = 'window' | GroupId | 'none';

interface HoldState {
  held: boolean;
  setHeld: (h: boolean) => void;
  frozen: Partial<Record<GroupId, string | null>>;
  setFrozen: (g: GroupId, sym: string | null) => void;
}

const HoldCtx = createContext<HoldState | null>(null);

export function JackLinkProvider({ children }: { children: ReactNode }) {
  const groups = useGroups();
  const [held, setHeldState] = useState(false);
  const [frozen, setFrozenMap] = useState<Partial<Record<GroupId, string | null>>>({});

  const setHeld = useCallback((h: boolean) => {
    // Freeze every group at its current symbol; release snaps back to live.
    if (h) setFrozenMap(Object.fromEntries(Object.entries(groups).map(([g, s]) => [g, s.symbol])) as Record<GroupId, string | null>);
    setHeldState(h);
  }, [groups]);

  const setFrozen = useCallback((g: GroupId, sym: string | null) => {
    setFrozenMap((m) => ({ ...m, [g]: sym }));
  }, []);

  const value = useMemo(() => ({ held, setHeld, frozen, setFrozen }), [held, setHeld, frozen, setFrozen]);
  return <HoldCtx.Provider value={value}>{children}</HoldCtx.Provider>;
}

export function useJackHold(): HoldState {
  const ctx = useContext(HoldCtx);
  if (!ctx) throw new Error('useJackHold outside JackLinkProvider');
  return ctx;
}

export function resolveLink(link: PanelLink, windowGroup: WindowGroup): WindowGroup {
  if (link === 'window') return windowGroup;
  if (link === 'none') return null;
  return link;
}

export interface PanelSymbol {
  group: WindowGroup;
  symbol: string | null;
  publish: (symbol: string) => void;
}

/**
 * The symbol a panel shows and how it publishes a selection. Unlinked panels
 * read/write `local` (persisted in the panel's layout state by the caller).
 */
export function usePanelSymbol(link: PanelLink, local: string | null, setLocal: (s: string) => void): PanelSymbol {
  const [windowGroup] = useWindowGroup();
  const groups = useGroups();
  const hold = useJackHold();
  const group = resolveLink(link, windowGroup);
  const live = group ? groups[group].symbol : local;
  const symbol = group && hold.held ? (hold.frozen[group] !== undefined ? hold.frozen[group] ?? null : live) : live;

  const publish = useCallback((raw: string) => {
    const sym = raw.trim().toUpperCase();
    if (!sym) return;
    if (!group) setLocal(sym);
    else if (hold.held) hold.setFrozen(group, sym);
    else publishSymbol(group, sym, 'jack');
  }, [group, hold, setLocal]);

  return { group, symbol, publish };
}
