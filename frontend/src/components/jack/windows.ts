/**
 * Opening JACK windows: the whole workspace (/panel/jack?group=A) or a single
 * panel (/panel/jack?group=A&panel=filing). Electron turns these into native
 * windows it remembers; a browser opens popups.
 */
import type { PanelType } from './layout';

export function openJackWindow(group: string | null, panel?: PanelType): void {
  const q = new URLSearchParams({ group: group ?? 'none' });
  if (panel) q.set('panel', panel);
  const name = `jack-${panel ?? 'workspace'}-${Date.now()}`;
  window.open(`/panel/jack?${q.toString()}`, name, panel ? 'popup=yes,width=1100,height=860' : 'popup=yes,width=1600,height=950');
}

/** External links (articles, sec.gov) — Electron routes these to the system browser. */
export function openExternal(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}
