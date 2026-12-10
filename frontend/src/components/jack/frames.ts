/**
 * Which panel in this window was clicked last, and which just received a command.
 * A small store of its own so that clicking between panels redraws only their
 * frame marks, not the panels themselves (a screener holds thousands of rows).
 */
import { useSyncExternalStore } from 'react';

const FLASH_MS = 900;

let active: string | null = null;
let flash: string | null = null;
let flashTimer: number | null = null;
const listeners = new Set<() => void>();

const emit = () => { listeners.forEach((l) => l()); };

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => { listeners.delete(l); };
};

export const activePanel = () => active;

export function setActivePanel(id: string): void {
  if (active === id) return;
  active = id;
  emit();
}

export function flashPanel(id: string): void {
  flash = id;
  emit();
  if (flashTimer !== null) window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flash = null;
    emit();
  }, FLASH_MS);
}

export function useFrameMark(id: string): 'flash' | 'active' | null {
  return useSyncExternalStore(subscribe, () => (flash === id ? 'flash' : active === id ? 'active' : null));
}
