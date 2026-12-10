import { schwabGet } from './client';
import { OptionGreeks } from '../types';
import { Cache } from '../../engine/cache';

export interface SchwabOptionContract {
  symbol: string;
  description: string;
  putCall: string;
  strikePrice: number;
  expirationDate: string;
  bid: number;
  ask: number;
  last: number;
  mark: number;
  totalVolume: number;
  openInterest: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  rho: number;
  volatility: number;
  daysToExpiration: number;
  multiplier: number;
  inTheMoney: boolean;
}

interface SchwabChainResponse {
  symbol: string;
  status: string;
  callExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
  putExpDateMap: Record<string, Record<string, SchwabOptionContract[]>>;
}

// Schwab is rate-limited at 120 req/min. The WS push loop fires every 2s and
// fans out one chain request per underlying — without caching that's 300+ rpm
// for a 10-underlying book, which triggers throttling/"socket hang up" errors.
const chainCache = new Cache<SchwabOptionContract[]>();
const CHAIN_TTL = 10_000;

// Schwab's chains endpoint uses slash-delimited class shares (e.g. BRK/B), and
// rejects the no-separator forms brokers often report (BRKB / BRK.B → 400
// "Check Param Values"). Map the known class-share tickers to Schwab's format.
const CHAIN_SYMBOL_OVERRIDES: Record<string, string> = {
  BRKB: 'BRK/B',
  BRKA: 'BRK/A',
  BFB: 'BF/B',
  BFA: 'BF/A',
  LENB: 'LEN/B',
};

/** The symbol Schwab's chains endpoint knows a ticker by. */
export function schwabChainSymbol(underlying: string): string {
  const u = underlying.toUpperCase();
  return CHAIN_SYMBOL_OVERRIDES[u] ?? u.replace('.', '/');
}

/** Fetch option chain with Greeks from Schwab. */
export async function fetchOptionChain(
  underlying: string,
  opts?: { fromDate?: string; toDate?: string; strikeCount?: number }
): Promise<SchwabOptionContract[]> {
  const symbol = schwabChainSymbol(underlying);
  const key = `${symbol}|${opts?.fromDate ?? ''}|${opts?.toDate ?? ''}|${opts?.strikeCount ?? ''}`;
  const cached = chainCache.get(key);
  if (cached) return cached;

  const data = await schwabGet<SchwabChainResponse>(
    '/marketdata/v1/chains',
    { params: { symbol, ...opts } }
  );

  const contracts: SchwabOptionContract[] = [];

  // Parse call map
  for (const expDate of Object.values(data.callExpDateMap ?? {})) {
    for (const strikes of Object.values(expDate)) {
      contracts.push(...strikes);
    }
  }

  // Parse put map
  for (const expDate of Object.values(data.putExpDateMap ?? {})) {
    for (const strikes of Object.values(expDate)) {
      contracts.push(...strikes);
    }
  }

  chainCache.set(key, contracts, CHAIN_TTL);
  return contracts;
}

/** Extract Greeks from a Schwab option contract. */
export function extractGreeks(contract: SchwabOptionContract): OptionGreeks {
  return {
    delta: contract.delta,
    gamma: contract.gamma,
    theta: contract.theta,
    vega: contract.vega,
    rho: contract.rho,
    impliedVolatility: contract.volatility,
  };
}

/** Fetch Greeks for specific option symbols. */
export async function fetchGreeksForSymbols(
  underlying: string,
  optionSymbols: string[]
): Promise<Map<string, OptionGreeks>> {
  const chain = await fetchOptionChain(underlying);
  const greeksMap = new Map<string, OptionGreeks>();

  const symbolSet = new Set(optionSymbols);
  for (const contract of chain) {
    if (symbolSet.has(contract.symbol)) {
      greeksMap.set(contract.symbol, extractGreeks(contract));
    }
  }

  return greeksMap;
}
