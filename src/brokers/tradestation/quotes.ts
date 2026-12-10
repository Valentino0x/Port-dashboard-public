import { tsGet } from './client';

export interface TSQuote {
  Symbol: string;
  Last: number;
  Bid: number;
  Ask: number;
  Open: number;
  High: number;
  Low: number;
  Close: number;
  PreviousClose: number;
  Volume: number;
  NetChange: number;
  NetChangePct: number;
  /** ISO timestamp of the last trade — used to detect stale (holiday) quotes. */
  TradeTime?: string;
}

/** Per-symbol failure reported alongside the quotes that did resolve. */
export interface TSQuoteError {
  Symbol: string;
  /** e.g. "FAILED, NOT ENTITLED" when the account lacks the exchange's data. */
  Error: string;
}

interface TSQuotesResponse {
  Quotes?: TSQuote[];
  Errors?: TSQuoteError[];
}

/**
 * Fetch quotes and keep TradeStation's per-symbol Errors array. A symbol the
 * account isn't entitled to (NYMEX without a subscription, say) comes back
 * here rather than as a thrown error, so callers can route it elsewhere.
 */
export async function fetchQuotesDetailed(symbols: string[]): Promise<{ quotes: TSQuote[]; errors: TSQuoteError[] }> {
  if (symbols.length === 0) return { quotes: [], errors: [] };

  const symbolList = symbols.map(encodeURIComponent).join(',');
  const data = await tsGet<TSQuotesResponse>(
    `/marketdata/quotes/${symbolList}`
  );
  return { quotes: data.Quotes ?? [], errors: data.Errors ?? [] };
}

/** Fetch real-time quotes for one or more symbols. */
export async function fetchQuotes(symbols: string[]): Promise<TSQuote[]> {
  const { quotes } = await fetchQuotesDetailed(symbols);
  return quotes;
}

/** Fetch a quote for a single symbol. */
export async function fetchQuote(symbol: string): Promise<TSQuote | undefined> {
  const quotes = await fetchQuotes([symbol]);
  return quotes[0];
}
