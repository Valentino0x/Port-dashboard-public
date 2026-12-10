import { schwabGet } from './client';

export interface SchwabQuote {
  symbol: string;
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  closePrice: number;
  netChange: number;
  netPercentChangeInDouble: number;
  totalVolume: number;
  mark: number;
}

/**
 * Keyed by symbol. The nested quote object does not repeat the symbol (a
 * futures quote, for one, carries only prices), so it is taken from the
 * entry. A symbol Schwab can't resolve lands under an "errors" key with no
 * quote at all.
 */
type SchwabQuotesResponse = Record<string, { symbol?: string; quote?: SchwabQuote }>;

/** Fetch quotes for one or more symbols. Rate limit: 120 req/min. */
export async function fetchQuotes(symbols: string[]): Promise<SchwabQuote[]> {
  if (symbols.length === 0) return [];

  const data = await schwabGet<SchwabQuotesResponse>(
    '/marketdata/v1/quotes',
    { params: { symbols: symbols.join(',') } }
  );

  return Object.entries(data).flatMap(([key, entry]) => {
    if (!entry || typeof entry !== 'object' || !entry.quote) return [];
    return [{ ...entry.quote, symbol: entry.quote.symbol ?? entry.symbol ?? key }];
  });
}

/** Fetch a single symbol quote. */
export async function fetchQuote(symbol: string): Promise<SchwabQuote | undefined> {
  const quotes = await fetchQuotes([symbol]);
  return quotes[0];
}
