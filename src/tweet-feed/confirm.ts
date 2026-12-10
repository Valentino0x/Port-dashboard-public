/**
 * Cross-source confirmation: two or more sources posting the same
 * ticker + right + direction within 30 minutes of each other. Cheap, pure,
 * and the natural hypothesis to test once several flow accounts are followed
 * (Phase 6 slices on it; Phase 5's 'confirmed' rule pushes on it).
 */

export const CONFIRM_WINDOW_MS = 30 * 60_000;

export interface ConfirmKey {
  id: number;
  source_id: number;
  ticker: string;
  right: string;
  direction: string;
  /** ISO 8601 UTC. */
  posted_at: string;
}

/**
 * Ids of every row that has a counterpart from a *different* source with the
 * same ticker/right/direction posted within `windowMs`. Both sides are marked.
 */
export function confirmedIds<T extends ConfirmKey>(rows: T[], windowMs = CONFIRM_WINDOW_MS): Set<number> {
  const out = new Set<number>();
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const key = `${r.ticker.toUpperCase()}|${r.right}|${r.direction}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const sorted = g
      .map((r) => ({ r, t: Date.parse(r.posted_at) }))
      .filter((x) => !Number.isNaN(x.t))
      .sort((a, b) => a.t - b.t);
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length && sorted[j].t - sorted[i].t <= windowMs; j++) {
        if (sorted[i].r.source_id === sorted[j].r.source_id) continue;
        out.add(sorted[i].r.id);
        out.add(sorted[j].r.id);
      }
    }
  }
  return out;
}
