/**
 * Symbol metadata (name, sector, industry, market cap) for the screener and
 * the top bar, plus the Nasdaq-100 membership list. Source: Nasdaq's public
 * screener JSON (the data behind nasdaq.com/market-activity/stocks/screener)
 * — one request covers every US-listed stock, another every ETF, no key.
 * It's an undocumented endpoint, so failures are logged and the previous
 * metadata stays in place; nothing else depends on it being fresh.
 */
import axios from 'axios';
import { replaceList, symbolMetaUpdatedAt, upsertSymbolMeta } from './db';
import { SymbolMeta } from './types';

const BASE = 'https://api.nasdaq.com/api';
const HEADERS = {
  // The API rejects requests without a browser-like UA.
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
};
/** Refresh at most this often (market caps drift; sectors rarely change). */
const STALE_MS = 3 * 86_400_000;

interface NasdaqStockRow {
  symbol: string;
  name: string;
  marketCap: string;
  country: string;
  ipoyear: string;
  industry: string;
  sector: string;
}
interface NasdaqEtfRow { symbol: string; companyName: string }
interface NasdaqListRow { symbol: string }

const num = (s: string | undefined): number | null => {
  const n = Number(String(s ?? '').replace(/[$,%]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const text = (s: string | undefined): string | null => (s && s.trim() ? s.trim() : null);

/**
 * Nasdaq writes class shares with a slash or caret (BRK/B, PBR^A); TradeStation
 * and the rest of the app use a dot.
 */
export function normalizeNasdaqSymbol(s: string): string {
  return s.trim().toUpperCase().replace(/[/^]/g, '.');
}

/** GET a path on Nasdaq's public API (the earnings calendar uses it too). */
export async function nasdaqGet<T>(path: string, timeout = 45_000): Promise<T> {
  const res = await axios.get<T>(`${BASE}${path}`, { headers: HEADERS, timeout });
  return res.data;
}

export async function refreshSymbolMeta(force = false): Promise<{ stocks: number; etfs: number; ndx: number } | null> {
  const last = symbolMetaUpdatedAt();
  if (!force && last && Date.now() - Date.parse(last) < STALE_MS) return null;

  const stocksRes = await nasdaqGet<{ data?: { rows?: NasdaqStockRow[] } }>('/screener/stocks?tableonly=true&download=true');
  const stocks: SymbolMeta[] = (stocksRes.data?.rows ?? []).map((r) => ({
    symbol: normalizeNasdaqSymbol(r.symbol),
    name: text(r.name),
    sector: text(r.sector),
    industry: text(r.industry),
    marketCap: num(r.marketCap),
    country: text(r.country),
    ipoYear: num(r.ipoyear),
    kind: 'stock' as const,
  }));
  if (stocks.length < 1000) throw new Error(`Nasdaq screener returned only ${stocks.length} stocks`);

  let etfs: SymbolMeta[] = [];
  try {
    const etfRes = await nasdaqGet<{ data?: { data?: { rows?: NasdaqEtfRow[] } } }>('/screener/etf?tableonly=true&download=true');
    etfs = (etfRes.data?.data?.rows ?? []).map((r) => ({
      symbol: normalizeNasdaqSymbol(r.symbol),
      name: text(r.companyName),
      sector: 'ETF',
      industry: null,
      marketCap: null,
      country: null,
      ipoYear: null,
      kind: 'etf' as const,
    }));
  } catch (err) {
    console.warn('[jack] ETF list fetch failed:', String(err));
  }

  // Stocks win on a symbol collision (they carry sector + market cap).
  const stockSyms = new Set(stocks.map((s) => s.symbol));
  upsertSymbolMeta([...etfs.filter((e) => !stockSyms.has(e.symbol)), ...stocks]);

  let ndx = 0;
  try {
    const ndxRes = await nasdaqGet<{ data?: { data?: { rows?: NasdaqListRow[] } } }>('/quote/list-type/nasdaq100');
    const members = (ndxRes.data?.data?.rows ?? []).map((r) => normalizeNasdaqSymbol(r.symbol));
    if (members.length >= 90) {
      replaceList('ndx100', members);
      ndx = members.length;
    }
  } catch (err) {
    console.warn('[jack] Nasdaq-100 list fetch failed:', String(err));
  }

  return { stocks: stocks.length, etfs: etfs.length, ndx };
}
