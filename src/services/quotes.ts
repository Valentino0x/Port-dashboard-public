import { fetchQuotes as tsFetchQuotes } from '../brokers/tradestation';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchCryptoQuotes, isConfigured as cbConfigured } from '../brokers/coinbase';

export interface TickerQuote {
  symbol: string;
  price: number;
  changePct: number;
}

/**
 * Quotes for the ticker strip. Equity/ETF/index symbols come from TradeStation;
 * crypto symbols from Coinbase spot products. Each source is best-effort — a
 * failure in one doesn't sink the other.
 */
export async function getQuotes(equity: string[], crypto: string[]): Promise<TickerQuote[]> {
  const [eq, cr] = await Promise.all([
    tsAuthed() && equity.length ? tsFetchQuotes(equity).catch(() => []) : Promise.resolve([]),
    cbConfigured() && crypto.length
      ? fetchCryptoQuotes(crypto).catch(() => ({} as Record<string, { price: number; changePct: number }>))
      : Promise.resolve({} as Record<string, { price: number; changePct: number }>),
  ]);

  // TradeStation returns Last / NetChangePct as strings despite the typings —
  // coerce everything to numbers so the API contract is clean.
  const out: TickerQuote[] = [];
  for (const q of eq) out.push({ symbol: q.Symbol, price: Number(q.Last), changePct: Number(q.NetChangePct) });
  for (const s of crypto) {
    const c = cr[s];
    if (c) out.push({ symbol: s, price: Number(c.price), changePct: Number(c.changePct) });
  }
  return out;
}
