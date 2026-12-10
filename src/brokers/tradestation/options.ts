import { tsGet } from './client';
import { OptionGreeks } from '../types';

export interface TSOptionLeg {
  Symbol: string;
  Underlying: string;
  OptionType: string;
  StrikePrice: number;
  ExpirationDate: string;
  Ask: number;
  Bid: number;
  Last: number;
  Volume: number;
  OpenInterest: number;
  Greeks: {
    Delta: number;
    Gamma: number;
    Theta: number;
    Vega: number;
    Rho: number;
    ImpliedVolatility: number;
  };
}

interface TSOptionChainResponse {
  Expirations: {
    ExpirationDate: string;
    Strikes: {
      StrikePrice: number;
      Call: TSOptionLeg;
      Put: TSOptionLeg;
    }[];
  }[];
}

/** Fetch option chain with Greeks for an underlying symbol. */
export async function fetchOptionChain(underlying: string): Promise<TSOptionLeg[]> {
  const data = await tsGet<TSOptionChainResponse>(
    `/marketdata/options/chains/${encodeURIComponent(underlying)}`
  );

  const legs: TSOptionLeg[] = [];
  for (const exp of data.Expirations ?? []) {
    for (const strike of exp.Strikes ?? []) {
      if (strike.Call) legs.push(strike.Call);
      if (strike.Put) legs.push(strike.Put);
    }
  }
  return legs;
}

/** Extract Greeks from a TradeStation option leg. */
export function extractGreeks(leg: TSOptionLeg): OptionGreeks {
  return {
    delta: leg.Greeks.Delta,
    gamma: leg.Greeks.Gamma,
    theta: leg.Greeks.Theta,
    vega: leg.Greeks.Vega,
    rho: leg.Greeks.Rho,
    impliedVolatility: leg.Greeks.ImpliedVolatility,
  };
}

/**
 * Fetch Greeks for specific option symbols by looking them up in the chain.
 * Returns a map of symbol → OptionGreeks.
 */
export async function fetchGreeksForSymbols(
  underlying: string,
  optionSymbols: string[]
): Promise<Map<string, OptionGreeks>> {
  const chain = await fetchOptionChain(underlying);
  const greeksMap = new Map<string, OptionGreeks>();

  const symbolSet = new Set(optionSymbols);
  for (const leg of chain) {
    if (symbolSet.has(leg.Symbol)) {
      greeksMap.set(leg.Symbol, extractGreeks(leg));
    }
  }

  return greeksMap;
}
