/**
 * What the panel highlights and the alert rules match against: the Morning
 * Brief watchlist (`watchlist` table) and the symbols currently held
 * (equities + equity-option underlyings, via JACK's positionSymbols()).
 * Cached briefly — both change rarely and the flows endpoint is polled.
 */
import { getWatchlist } from '../db/watchlist';
import { positionSymbols } from '../jack/universe';

export interface HighlightContext {
  watchlist: Set<string>;
  positions: Set<string>;
}

const TTL_MS = 30_000;
let cached: { at: number; ctx: HighlightContext } | null = null;

interface Providers {
  watchlist: () => string[];
  positions: () => Promise<string[]>;
}
const DEFAULT_PROVIDERS: Providers = {
  watchlist: () => getWatchlist().map((w) => w.ticker),
  positions: positionSymbols,
};
let providers: Providers = DEFAULT_PROVIDERS;

/** Tests: replace where the symbols come from (null restores the real sources). Drops the cache. */
export function useHighlightProviders(p: Partial<Providers> | null): void {
  providers = { ...DEFAULT_PROVIDERS, ...(p ?? {}) };
  cached = null;
}

export async function highlightContext(): Promise<HighlightContext> {
  if (cached && Date.now() - cached.at < TTL_MS) return cached.ctx;
  let watchlist = new Set<string>();
  let positions = new Set<string>();
  try {
    watchlist = new Set(providers.watchlist().map((s) => s.toUpperCase()));
  } catch (err) {
    console.warn('[tweet-feed] watchlist lookup failed:', String(err));
  }
  try {
    positions = new Set((await providers.positions()).map((s) => s.toUpperCase()));
  } catch (err) {
    console.warn('[tweet-feed] positions lookup failed:', String(err));
  }
  cached = { at: Date.now(), ctx: { watchlist, positions } };
  return cached.ctx;
}

/** Tests: drop the cache. */
export function resetHighlightContext(): void {
  cached = null;
}
