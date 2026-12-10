/**
 * "A symbol's stored daily bars were rewritten" (a split heal or a verify
 * replace in src/ideas/bars.ts), for the caches that hold idea_bars: JACK's
 * series cache (src/jack/series.ts), the bottom-watch breadth cache key
 * (src/bottom-watch/breadth.ts) and the event study's stale flag
 * (src/jack/event-study.ts). Each subscribes when its module loads. Listener
 * errors are logged, never thrown. Plain incremental appends don't fire it.
 */
export type BarsRewrittenListener = (symbol: string) => void;

const listeners = new Set<BarsRewrittenListener>();
let rewrites = 0;

/** Subscribe; returns the unsubscribe. */
export function onBarsRewritten(listener: BarsRewrittenListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function emitBarsRewritten(symbol: string): void {
  rewrites++;
  for (const l of listeners) {
    try { l(symbol); } catch (err) { console.warn(`[ideas] bars-rewritten listener failed for ${symbol}:`, String(err)); }
  }
}

/** Rewrites so far in this process. */
export function barsRewriteCount(): number {
  return rewrites;
}
