/**
 * Live prices for manually tracked futures (Schwab futures division, which
 * the Trader API can't see). Symbols are stored Schwab/CME style (/CLX26).
 *
 * Source order:
 *   1. TradeStation quotes — converted from Schwab to TS symbols, prices
 *      normalized to CME convention (see TS_QUOTE_SCALE).
 *   2. TradeStation continuous contract (@ROOT) for a specific contract TS
 *      knows but can't quote for a transient reason.
 *   3. Schwab quotes — already CME convention. This is the path for anything
 *      TradeStation reports "NOT ENTITLED" for (NYMEX/COMEX without a data
 *      subscription); those symbols are remembered so TS isn't re-asked on
 *      every snapshot and its quote quota isn't burned on guaranteed misses.
 */
import { fetchQuotesDetailed as tsFetchQuotesDetailed, TSQuote, TSQuoteError } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotes as schwabFetchQuotes, SchwabQuote } from '../brokers/schwab/quotes';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { toTSFuturesSymbol, tsFuturesPriceToCme } from '../config/constants';

export type FuturesPriceSource = 'tradestation' | 'schwab';

export interface FuturesPrice {
  /** Last trade, CME quoting convention. */
  last: number;
  /** Prior session close/settlement, CME quoting convention. */
  prevClose: number;
  source: FuturesPriceSource;
}

export interface FuturesQuoteFetchers {
  ts: (symbols: string[]) => Promise<{ quotes: TSQuote[]; errors: TSQuoteError[] }>;
  tsAuthed: () => boolean;
  schwab: (symbols: string[]) => Promise<SchwabQuote[]>;
  schwabAuthed: () => boolean;
  now: () => number;
  log: (msg: string) => void;
}

/** How long to skip TradeStation for a symbol it reported NOT ENTITLED. */
export const NOT_ENTITLED_TTL_MS = 10 * 60_000;

const defaultFetchers: FuturesQuoteFetchers = {
  ts: tsFetchQuotesDetailed,
  tsAuthed,
  schwab: schwabFetchQuotes,
  schwabAuthed,
  now: Date.now,
  log: (msg) => console.warn(msg),
};

function isNotEntitled(err: TSQuoteError): boolean {
  return /not entitled/i.test(err.Error ?? '');
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Build a resolver with its own not-entitled memo. The default export below
 * is the one the portfolio engine uses; tests construct their own with fakes.
 */
export function createFuturesPriceResolver(overrides: Partial<FuturesQuoteFetchers> = {}) {
  const f: FuturesQuoteFetchers = { ...defaultFetchers, ...overrides };
  /** Schwab symbol → epoch ms until which TS is skipped for it. */
  const notEntitledUntil = new Map<string, number>();
  /** Symbols we've already announced as falling back, to keep the log quiet. */
  const announced = new Set<string>();

  async function fromTradeStation(schwabSymbols: string[], out: Map<string, FuturesPrice>): Promise<void> {
    if (!f.tsAuthed()) return;
    const now = f.now();
    const askable = schwabSymbols.filter((s) => (notEntitledUntil.get(s) ?? 0) <= now);
    if (askable.length === 0) return;

    const tsToSchwab = new Map(askable.map((s) => [toTSFuturesSymbol(s), s]));
    const tsSymbols = [...tsToSchwab.keys()];

    let quotes: TSQuote[] = [];
    let errors: TSQuoteError[] = [];
    try {
      ({ quotes, errors } = await f.ts(tsSymbols));
    } catch (err) {
      f.log(`[futures-quotes] TradeStation quote fetch failed: ${String(err)}`);
      return;
    }

    const take = (schwabSym: string, q: TSQuote) => {
      const last = num(q.Last);
      if (!last) return;
      const prevRaw = num(q.PreviousClose) || num(q.Close) || last;
      out.set(schwabSym, {
        last: tsFuturesPriceToCme(schwabSym, last),
        prevClose: tsFuturesPriceToCme(schwabSym, prevRaw),
        source: 'tradestation',
      });
    };

    for (const q of quotes) {
      const schwabSym = tsToSchwab.get(q.Symbol);
      if (schwabSym) take(schwabSym, q);
    }

    for (const e of errors) {
      const schwabSym = tsToSchwab.get(e.Symbol);
      if (schwabSym && isNotEntitled(e)) notEntitledUntil.set(schwabSym, now + NOT_ENTITLED_TTL_MS);
    }

    // Continuous-contract retry for contracts TS knows but didn't quote for
    // some other reason. Not for NOT ENTITLED — @ROOT is the same exchange.
    for (const [tsSym, schwabSym] of tsToSchwab) {
      if (out.has(schwabSym) || (notEntitledUntil.get(schwabSym) ?? 0) > now) continue;
      const match = tsSym.match(/^([A-Z]+)[FGHJKMNQUVXZ]\d{2}$/);
      if (!match) continue;
      try {
        const alt = await f.ts([`@${match[1]}`]);
        if (alt.quotes[0]) take(schwabSym, alt.quotes[0]);
        if (alt.errors.some(isNotEntitled)) notEntitledUntil.set(schwabSym, now + NOT_ENTITLED_TTL_MS);
      } catch {
        // fall through to Schwab
      }
    }
  }

  async function fromSchwab(schwabSymbols: string[], out: Map<string, FuturesPrice>): Promise<void> {
    if (schwabSymbols.length === 0 || !f.schwabAuthed()) return;
    let quotes: SchwabQuote[] = [];
    try {
      quotes = await f.schwab(schwabSymbols);
    } catch (err) {
      f.log(`[futures-quotes] Schwab quote fetch failed: ${String(err)}`);
      return;
    }
    const bySymbol = new Map(quotes.map((q) => [q.symbol?.toUpperCase(), q]));
    for (const sym of schwabSymbols) {
      const q = bySymbol.get(sym.toUpperCase());
      if (!q) continue;
      const last = num(q.lastPrice) || num(q.mark);
      if (!last) continue;
      out.set(sym, { last, prevClose: num(q.closePrice) || last, source: 'schwab' });
      if (!announced.has(sym)) {
        announced.add(sym);
        f.log(`[futures-quotes] ${sym}: TradeStation gave no quote, using Schwab`);
      }
    }
  }

  /** Resolve prices for Schwab-style futures symbols. Missing = no live quote from either broker. */
  return async function resolveFuturesPrices(schwabSymbols: string[]): Promise<Map<string, FuturesPrice>> {
    const out = new Map<string, FuturesPrice>();
    const symbols = [...new Set(schwabSymbols.map((s) => s.toUpperCase()))];
    if (symbols.length === 0) return out;

    await fromTradeStation(symbols, out);
    await fromSchwab(symbols.filter((s) => !out.has(s)), out);
    return out;
  };
}

export const resolveFuturesPrices = createFuturesPriceResolver();
