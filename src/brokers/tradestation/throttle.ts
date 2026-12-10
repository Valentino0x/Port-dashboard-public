/**
 * Shared backoff for TradeStation market-data bursts (barcharts). TS answers
 * a burst with HTTP 429 — observed 2026-10-14 after ~500 bar requests in a
 * couple of minutes, when the tracked universe grew to ~2,300 names. A single
 * retry after 2s (the old handling) dropped ~6% of symbols once throttling
 * started. Here every caller (nightly bar refresh, JACK onboarding, Doji &
 * Coil) shares one pause, so the whole pool backs off together while the
 * quota window resets, and retries escalate instead of giving up.
 */
import { AxiosError } from 'axios';

/** Pause before each retry; past the last one the 429 is thrown. */
export const BACKOFF_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

let pauseUntil = 0;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(e: AxiosError): number | null {
  const s = Number(e.response?.headers?.['retry-after']);
  return Number.isFinite(s) && s > 0 ? s * 1000 : null;
}

/**
 * Share a pause from a caller that retries by itself (the research fetch
 * job, src/research/fetch/runner.ts, which re-checks its own pause windows
 * between attempts): every withTsBackoff caller waits until it has passed.
 * Bounded by the caller; it only ever moves the pause later.
 */
export function extendSharedPause(ms: number): void {
  if (ms > 0) pauseUntil = Math.max(pauseUntil, Date.now() + ms);
}

/** Run a TradeStation request, waiting out (and sharing) any 429 backoff. */
export async function withTsBackoff<T>(fn: () => Promise<T>, backoff: number[] = BACKOFF_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const wait = pauseUntil - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await fn();
    } catch (e) {
      const ax = e as AxiosError;
      if (ax.response?.status !== 429 || attempt >= backoff.length) throw e;
      pauseUntil = Math.max(pauseUntil, Date.now() + (retryAfterMs(ax) ?? backoff[attempt]));
    }
  }
}
