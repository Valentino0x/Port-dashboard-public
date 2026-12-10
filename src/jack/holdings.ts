/**
 * Top holdings of the Market panel's sector ETFs, from the issuers' own daily
 * holdings files, with today's move per name and its contribution to the
 * fund's move (weight × change).
 *
 * Sources, checked 2026-10-20:
 *   · State Street (the XL* sector funds, KRE, XBI): a plain .xlsx download.
 *   · VanEck (SMH): .xlsx, served only to a session that has visited the
 *     fund's holdings page (cookies), with every XML tag namespace-prefixed
 *     (`<x:row>`) — exceljs can't read that, so sheets are parsed here.
 *   · iShares (IGV): every download URL answers with the product page; no
 *     file is reachable without a browser, so IGV has no holdings.
 *
 * Holdings change slowly: each fund's file is fetched at most twice a day and
 * kept in jack_etf_holdings; a failed refresh serves the last copy. Quotes are
 * one batched TradeStation call per fund, cached briefly.
 */
import JSZip from 'jszip';
import { getDb } from '../db/schema';
import { fetchQuotesDetailed, TSQuote } from '../brokers/tradestation/quotes';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { MonitorQuote, toMonitorQuote } from './market';
import { sessionPhase } from './quotes';

type Issuer = 'State Street' | 'VanEck';
interface Source { issuer: Issuer; url: string; page?: string }

const ssga = (etf: string): Source => ({
  issuer: 'State Street',
  url: `https://www.ssga.com/library-content/products/fund-data/etfs/us/holdings-daily-us-en-${etf.toLowerCase()}.xlsx`,
});

export const HOLDINGS_SOURCES: Record<string, Source> = {
  ...Object.fromEntries(
    ['XLK', 'XLC', 'XLY', 'XLF', 'XLI', 'XLV', 'XLE', 'XLB', 'XLP', 'XLU', 'XLRE', 'KRE', 'XBI'].map((e) => [e, ssga(e)]),
  ),
  SMH: {
    issuer: 'VanEck',
    page: 'https://www.vaneck.com/us/en/investments/semiconductor-etf-smh/holdings/',
    url: 'https://www.vaneck.com/us/en/investments/semiconductor-etf-smh/downloads/holdings/',
  },
};

/** Why a fund has no holdings here, for the panel to say so. */
const UNAVAILABLE: Record<string, string> = {
  IGV: "iShares doesn't serve its holdings file outside a browser",
};

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const REFRESH_MS = 12 * 3_600_000;
const RETRY_MS = 15 * 60_000;

export interface Holding { symbol: string; name: string; weight: number }

// ── Minimal .xlsx reading ────────────────────────────────────────────────────

const decode = (s: string) =>
  s.replace(/&#(\d+);/g, (_m, n: string) => String.fromCharCode(Number(n)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** Text of every <t> in a fragment, tag prefixes (`x:t`) allowed. */
const texts = (xml: string) => [...xml.matchAll(/<(?:\w+:)?t\b[^>]*>([\s\S]*?)<\/(?:\w+:)?t>/g)].map((m) => decode(m[1])).join('');

function colIndex(ref: string): number {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** The first worksheet as rows of cell text. */
export async function readSheet(buf: Buffer): Promise<string[][]> {
  const zip = await JSZip.loadAsync(buf);
  const shared = zip.file('xl/sharedStrings.xml');
  const strings = shared
    ? [...(await shared.async('string')).matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g)].map((m) => texts(m[1]))
    : [];
  const sheetName = Object.keys(zip.files).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort()[0];
  if (!sheetName) throw new Error('no worksheet in the file');
  const xml = await zip.file(sheetName)!.async('string');
  const rows: string[][] = [];
  for (const r of xml.matchAll(/<(?:\w+:)?row\b[^>]*>([\s\S]*?)<\/(?:\w+:)?row>/g)) {
    const row: string[] = [];
    for (const c of r[1].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const attrs = c[1];
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1];
      const type = /\bt="(\w+)"/.exec(attrs)?.[1];
      const body = c[2] ?? '';
      const v = /<(?:\w+:)?v>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
      const value = type === 's' ? strings[Number(v)] ?? '' : type === 'inlineStr' ? texts(body) : v !== undefined ? decode(v) : '';
      row[ref ? colIndex(ref) : row.length] = value;
    }
    rows.push(Array.from(row, (x) => x ?? ''));
  }
  return rows;
}

// ── Holdings from a sheet (pure) ─────────────────────────────────────────────

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

/** "As of 19-Oct-2026" (State Street) or "Daily Holdings (%)  10/19/2026" (VanEck) → 2026-10-19. */
export function asOfDate(rows: string[][]): string | null {
  for (const cell of rows.slice(0, 6).flat()) {
    const a = /(\d{1,2})-([A-Za-z]{3})-(\d{4})/.exec(cell);
    if (a && MONTHS[a[2].toLowerCase()]) return `${a[3]}-${MONTHS[a[2].toLowerCase()]}-${a[1].padStart(2, '0')}`;
    const b = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(cell);
    if (b) return `${b[3]}-${b[1].padStart(2, '0')}-${b[2].padStart(2, '0')}`;
  }
  return null;
}

/**
 * Equity holdings by weight. The header row is the one naming a ticker and a
 * weight column; below it, rows without a listed ticker (cash, futures,
 * "-") or a weight are skipped, as are the issuers' footnotes.
 */
export function parseHoldings(rows: string[][]): Holding[] {
  const h = rows.findIndex((r) => r.some((c) => /^ticker$/i.test(c.trim())) && r.some((c) => /^(weight|% of net assets)/i.test(c.trim())));
  if (h < 0) throw new Error('no holdings header in the file');
  const head = rows[h].map((c) => c.trim());
  const tick = head.findIndex((c) => /^ticker$/i.test(c));
  const wt = head.findIndex((c) => /^(weight|% of net assets)/i.test(c));
  const name = head.findIndex((c) => /^(holding )?name$/i.test(c));
  const out: Holding[] = [];
  for (const r of rows.slice(h + 1)) {
    const symbol = (r[tick] ?? '').trim().toUpperCase();
    const weight = Number((r[wt] ?? '').replace(/[%,\s]/g, ''));
    if (!/^[A-Z][A-Z0-9.]{0,7}$/.test(symbol) || !Number.isFinite(weight) || weight <= 0) continue;
    out.push({ symbol, name: (r[name] ?? '').trim(), weight });
  }
  return out.sort((a, b) => b.weight - a.weight);
}

// ── Fetch + cache ────────────────────────────────────────────────────────────

/**
 * GET with a cookie jar carried across redirects (fetch drops cookies set on
 * a redirect; VanEck sets them on one and checks them on the next hop).
 */
async function sessionGet(url: string, jar: Map<string, string>): Promise<Response> {
  for (let hop = 0; hop < 8; hop++) {
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { 'User-Agent': UA, Accept: '*/*', Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      signal: AbortSignal.timeout(45_000),
    });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0];
      const eq = kv.indexOf('=');
      if (eq > 0) jar.set(kv.slice(0, eq).trim(), kv.slice(eq + 1));
    }
    const loc = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !loc) return res;
    url = new URL(loc, url).href;
  }
  throw new Error('too many redirects');
}

async function download(src: Source): Promise<Buffer> {
  // VanEck serves the file only to a session that has seen the fund's page.
  const jar = new Map<string, string>();
  if (src.page) await sessionGet(src.page, jar);
  const res = await sessionGet(src.url, jar);
  if (!res.ok) throw new Error(`${src.issuer} answered ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.subarray(0, 2).toString() !== 'PK') throw new Error(`${src.issuer} didn't send a spreadsheet`);
  return buf;
}

interface Cached { etf: string; source: string; as_of: string | null; holdings_json: string; fetched_at: string }

const lastFailure = new Map<string, { at: number; error: string }>();
const inflight = new Map<string, Promise<void>>();

/** Download and parse one fund's current holdings file. */
export async function fetchHoldingsFile(src: Source): Promise<{ asOf: string | null; holdings: Holding[] }> {
  const rows = await readSheet(await download(src));
  const holdings = parseHoldings(rows);
  if (holdings.length === 0) throw new Error('the file lists no equity holdings');
  return { asOf: asOfDate(rows), holdings };
}

async function refresh(etf: string, src: Source): Promise<void> {
  const { asOf, holdings } = await fetchHoldingsFile(src);
  getDb().prepare(`
    INSERT INTO jack_etf_holdings (etf, source, as_of, holdings_json, fetched_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(etf) DO UPDATE SET source = excluded.source, as_of = excluded.as_of,
      holdings_json = excluded.holdings_json, fetched_at = excluded.fetched_at
  `).run(etf, src.issuer, asOf, JSON.stringify(holdings), new Date().toISOString());
}

/** The fund's holdings, refreshed when stale; a failed refresh serves the last copy with its error. */
async function holdingsFor(etf: string): Promise<{ row: Cached | null; error: string | null }> {
  const src = HOLDINGS_SOURCES[etf];
  const read = () => getDb().prepare('SELECT * FROM jack_etf_holdings WHERE etf = ?').get(etf) as Cached | undefined ?? null;
  let row = read();
  const stale = !row || Date.now() - Date.parse(row.fetched_at) > REFRESH_MS;
  const failed = lastFailure.get(etf);
  if (stale && !(failed && Date.now() - failed.at < RETRY_MS)) {
    let p = inflight.get(etf);
    if (!p) {
      p = refresh(etf, src)
        .then(() => { lastFailure.delete(etf); })
        .catch((err) => { lastFailure.set(etf, { at: Date.now(), error: (err as Error).message ?? String(err) }); })
        .finally(() => inflight.delete(etf));
      inflight.set(etf, p);
    }
    await p;
    row = read();
  }
  return { row, error: lastFailure.get(etf)?.error ?? null };
}

const quoteCache = new Map<string, { at: number; q: TSQuote }>();

async function quotesFor(symbols: string[]): Promise<Map<string, TSQuote>> {
  const maxAge = sessionPhase() === 'rth' ? 20_000 : 60_000;
  const need = symbols.filter((s) => { const c = quoteCache.get(s); return !c || Date.now() - c.at > maxAge; });
  if (need.length && tsAuthed()) {
    const { quotes } = await fetchQuotesDetailed(need);
    for (const q of quotes) quoteCache.set(q.Symbol.toUpperCase(), { at: Date.now(), q });
  }
  return new Map(symbols.map((s) => [s, quoteCache.get(s)?.q]).filter((e): e is [string, TSQuote] => !!e[1]));
}

export interface HoldingRow extends Holding {
  last: number | null;
  changePct: number | null;
  /** Percentage points of the fund's move from this name: weight × change. */
  contrib: number | null;
}

export interface EtfHoldings {
  etf: string;
  available: boolean;
  source: string | null;
  asOf: string | null;
  fetchedAt: string | null;
  /** Names in the fund, and the weight of the ones shown. */
  count: number;
  shownWeight: number;
  holdings: HoldingRow[];
  error: string | null;
}

export async function etfHoldings(etfRaw: string, top = 10): Promise<EtfHoldings> {
  const etf = etfRaw.toUpperCase();
  const empty: EtfHoldings = { etf, available: false, source: null, asOf: null, fetchedAt: null, count: 0, shownWeight: 0, holdings: [], error: null };
  if (!HOLDINGS_SOURCES[etf]) return { ...empty, error: UNAVAILABLE[etf] ?? 'no holdings source for this fund' };
  const { row, error } = await holdingsFor(etf);
  if (!row) return { ...empty, error: error ?? 'holdings unavailable' };
  const all = JSON.parse(row.holdings_json) as Holding[];
  const shown = all.slice(0, Math.max(1, Math.min(top, 25)));
  let quotes = new Map<string, TSQuote>();
  let quoteError: string | null = null;
  try { quotes = await quotesFor(shown.map((h) => h.symbol)); } catch (err) { quoteError = `quotes: ${String(err)}`; }
  const phase = sessionPhase();
  const holdings = shown.map((h): HoldingRow => {
    const q: MonitorQuote = toMonitorQuote({ symbol: h.symbol, label: h.name, kind: 'equity' }, quotes.get(h.symbol), phase);
    return { ...h, last: q.last, changePct: q.changePct, contrib: q.changePct === null ? null : (h.weight * q.changePct) / 100 };
  });
  return {
    etf,
    available: true,
    source: row.source,
    asOf: row.as_of,
    fetchedAt: row.fetched_at,
    count: all.length,
    shownWeight: shown.reduce((s, h) => s + h.weight, 0),
    holdings,
    error: error ? `refresh failed, showing ${row.as_of ?? 'the last'} file: ${error}` : quoteError,
  };
}
