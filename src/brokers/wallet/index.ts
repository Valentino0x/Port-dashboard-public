import { UnifiedPosition } from '../types';
import { env, parseAddresses } from '../../config/env';
import { fetchZerionHoldings } from './zerion';
import { fetchHeliusHoldings } from './helius';
import { RawWalletHolding, DUST_USD, aggregateHoldings, buildWalletPosition } from './transform';
import { repriceStablecoins } from './stablecoins';
import { repriceSolanaTokens } from './solana-prices';

export function evmConfigured(): boolean {
  return Boolean(env.ZERION_API_KEY && parseAddresses(env.EVM_WALLET_ADDRESSES).length);
}

/** Solana can come from either provider: Helius (DAS) when its key is set, otherwise
 *  Zerion, which indexes Solana alongside the EVM chains and also supplies 24h change. */
export function solConfigured(): boolean {
  return Boolean((env.HELIUS_API_KEY || env.ZERION_API_KEY) && parseAddresses(env.SOL_WALLET_ADDRESSES).length);
}

export function isConfigured(): boolean {
  return evmConfigured() || solConfigured();
}

/** Zerion's demo tier allows 1 request/second org-wide, so addresses must be fetched
 *  one at a time with spacing — Promise.all across them 429s all but the first.
 *  The pacer is module-global so the EVM and Solana passes don't collide either. */
const MIN_REQUEST_SPACING_MS = 1_100;
let lastRequestAt = 0;

/** Every provider request is serialized through one promise chain, because reading the
 *  timestamp, waiting out the window, and issuing the request must be ATOMIC. The previous
 *  version read `lastRequestAt`, awaited, and only then wrote it back: two concurrent
 *  callers computed the same wait, woke in the same tick and both fired — a guaranteed 429
 *  against a 1 req/sec limit, which is how a whole address went missing from the total. */
let pacerChain: Promise<unknown> = Promise.resolve();

/** The spacing runs from when the previous request FINISHED, not when it was sent. Zerion
 *  counts a request when it arrives: a slow first request (new connection, a big wallet)
 *  arrived late, the next one went out on the warm connection 1.1s after the first was
 *  SENT and landed under a second after it — a 429 for whichever address came second
 *  (0x7972… on 2026-11-10), which marked the feed stale and blocked the snapshot. */
function paced<T>(fn: () => Promise<T>): Promise<T> {
  const result = pacerChain.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_REQUEST_SPACING_MS - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    try {
      return await fn();
    } finally {
      lastRequestAt = Date.now();
    }
  });
  // The chain has to survive a failed request, and swallowing the rejection here keeps it
  // from surfacing as an unhandled rejection — the caller still receives it via `result`.
  pacerChain = result.catch(() => undefined);
  return result;
}

/** Last successful holdings per address. One address failing is routine (429s, provider
 *  blips); letting it drop out of the response is not, because the caller can't tell
 *  "wallet is empty" from "wallet wasn't fetched" and would publish a total silently
 *  missing an entire wallet — which is how W-EVM recorded $0.00 on 2026-08-24. */
const lastGoodByAddress = new Map<string, RawWalletHolding[]>();

function isRateLimited(err: unknown): boolean {
  return (err as { response?: { status?: number } })?.response?.status === 429;
}

interface GatherResult {
  holdings: RawWalletHolding[];
  /** True when at least one address was served from cache rather than freshly fetched. */
  degraded: boolean;
}

/** Fetch holdings across a set of addresses. An address that fails falls back to its own
 *  last-good holdings and marks the pass degraded; an address that fails with nothing
 *  cached sinks the whole pass, since there is no honest number to report in its place. */
async function gather(
  addresses: string[],
  fetcher: (address: string) => Promise<RawWalletHolding[]>,
): Promise<GatherResult> {
  const holdings: RawWalletHolding[] = [];
  const uncovered: string[] = [];
  let degraded = false;

  for (const address of addresses) {
    const short = `${address.slice(0, 10)}…`;
    try {
      const fresh = await paced(() => fetcher(address)).catch((err) => {
        // A per-second 429 clears in a second; one retry through the pacer costs one
        // request of the daily 300 and saves serving the address from cache.
        if (!isRateLimited(err)) throw err;
        return paced(() => fetcher(address));
      });
      lastGoodByAddress.set(address, fresh);
      holdings.push(...fresh);
    } catch (err) {
      const prior = lastGoodByAddress.get(address);
      if (prior) {
        console.warn(`[wallet] fetch failed for ${short}; serving ${prior.length} cached holding(s):`, String(err));
        holdings.push(...prior);
        degraded = true;
      } else {
        console.warn(`[wallet] fetch failed for ${short} with nothing cached:`, String(err));
        uncovered.push(short);
      }
    }
  }

  if (uncovered.length) {
    throw new Error(
      `[wallet] ${uncovered.length}/${addresses.length} address fetch(es) failed with no cached holdings: ${uncovered.join(', ')}`,
    );
  }
  return { holdings, degraded };
}

/** On-chain balances move on the order of minutes, but the engine caches positions for
 *  only 5s (CACHE_TTL.POSITIONS) — tuned for broker quotes, not REST wallet aggregators.
 *  Zerion's demo tier also caps the whole org at 300 requests/DAY, and every configured
 *  address costs one request per refresh. At 15 min that is 4 refreshes/hr x N addresses
 *  (~288/day for 3 addresses running around the clock) — just inside the budget. Raise
 *  this if you add addresses, or lower it if you move off the demo tier. */
const WALLET_CACHE_TTL_MS = 15 * 60 * 1_000;
/** A degraded pass (an address served from cache) is retried after 2 min instead of 15:
 *  holding it the full TTL kept the feed stale, so every snapshot attempt for the next
 *  quarter hour was refused. At most 3 requests per retry against the 300/day budget. */
const DEGRADED_CACHE_TTL_MS = 2 * 60 * 1_000;
let walletCache: { at: number; positions: UnifiedPosition[]; degraded: boolean } | null = null;

/** True when the positions currently being served include cached holdings for an address
 *  that couldn't be fetched. The engine promotes this to feed staleness, so the dashboard
 *  flags it and the 4:15 PM snapshot guard refuses to persist a half-live NAV. */
export function walletFeedDegraded(): boolean {
  return walletCache?.degraded ?? false;
}

/** A full pass takes ~3s (one paced request per address, plus the price cross-checks), but
 *  the engine's position cache lives 5s and the WS loop pushes every 2s — so without this
 *  guard each refresh kicked off 2-3 overlapping passes, multiplying request volume against
 *  a 300/day quota and colliding on the 1 req/sec limit. Concurrent callers share one pass. */
let inFlight: Promise<UnifiedPosition[]> | null = null;

/** All on-chain wallet holdings (EVM + Solana) as UnifiedPositions. */
export async function fetchWalletPositions(): Promise<UnifiedPosition[]> {
  const ttl = walletCache?.degraded ? DEGRADED_CACHE_TTL_MS : WALLET_CACHE_TTL_MS;
  if (walletCache && Date.now() - walletCache.at < ttl) return walletCache.positions;
  if (inFlight) return inFlight;

  inFlight = loadWalletPositions().finally(() => { inFlight = null; });
  return inFlight;
}

async function loadWalletPositions(): Promise<UnifiedPosition[]> {
  const positions: UnifiedPosition[] = [];
  let degraded = false;

  if (evmConfigured()) {
    const res = await gather(parseAddresses(env.EVM_WALLET_ADDRESSES), fetchZerionHoldings);
    degraded ||= res.degraded;
    const evm = await repriceStablecoins(aggregateHoldings(res.holdings));
    positions.push(...evm.map((h) => buildWalletPosition(h, 'wallet-evm', 'W-EVM')));
  }

  if (solConfigured()) {
    const fetcher = env.HELIUS_API_KEY ? fetchHeliusHoldings : fetchZerionHoldings;
    // Helius applies the dust floor itself; Zerion doesn't, so enforce it here for parity.
    const res = await gather(parseAddresses(env.SOL_WALLET_ADDRESSES), fetcher);
    degraded ||= res.degraded;
    const raw = aggregateHoldings(res.holdings);
    // Reprice before the dust filter so the floor is applied to corrected values. Jupiter
    // first (mint-keyed, covers every Solana token), then the stablecoin pass so CoinGecko
    // stays authoritative for stables.
    const priced = await repriceSolanaTokens(raw);
    const sol = (await repriceStablecoins(priced)).filter((h) => h.value >= DUST_USD);
    positions.push(...sol.map((h) => buildWalletPosition(h, 'wallet-sol', 'W-SOL')));
  }

  walletCache = { at: Date.now(), positions, degraded };
  return positions;
}
