/**
 * SEC EDGAR filings for the Filings and Filing viewer panels.
 *
 *  - The filing list comes from data.sec.gov/submissions (works with any
 *    declared User-Agent).
 *  - Documents and exhibit indexes live on www.sec.gov/Archives, which SEC
 *    only serves to a User-Agent that includes a contact email — set
 *    SEC_USER_AGENT in .env (e.g. "Jane Doe jane@example.com"). Without it
 *    the viewer says so instead of failing silently.
 *  - Ticker → CIK: SEC's company_tickers.json when SEC_USER_AGENT is set,
 *    otherwise Massive's ticker details. Cached in jack_ciks.
 *
 * SEC's fair-access limit is 10 requests/second; everything here is
 * on-demand and cached, so normal use stays far below it.
 */
import axios from 'axios';
import { getDb } from '../db/schema';

const DEFAULT_UA = 'PortfolioCommandCenter/1.0 (personal research tool)';
const SUBMISSIONS_TTL_MS = 15 * 60_000;
const CIK_TTL_MS = 30 * 86_400_000;

export function secUserAgent(): string | null {
  const v = process.env.SEC_USER_AGENT?.trim();
  return v && /@/.test(v) ? v : null;
}

const headers = () => ({ 'User-Agent': secUserAgent() ?? DEFAULT_UA, Accept: 'application/json, text/html;q=0.9, */*;q=0.5' });

export class SecAccessError extends Error {}

// ── CIK lookup ───────────────────────────────────────────────────────────────

let tickerMapLoadedAt = 0;

async function loadSecTickerMap(): Promise<void> {
  if (!secUserAgent() || Date.now() - tickerMapLoadedAt < CIK_TTL_MS) return;
  const res = await axios.get<Record<string, { cik_str: number; ticker: string }>>(
    'https://www.sec.gov/files/company_tickers.json', { headers: headers(), timeout: 30_000 },
  );
  const db = getDb();
  const now = new Date().toISOString();
  const up = db.prepare('INSERT INTO jack_ciks (symbol, cik, updated_at) VALUES (?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET cik = excluded.cik, updated_at = excluded.updated_at');
  db.transaction(() => {
    for (const r of Object.values(res.data)) up.run(r.ticker.toUpperCase().replace(/-/g, '.'), r.cik_str, now);
  })();
  tickerMapLoadedAt = Date.now();
}

/** Load (at most monthly) SEC's ticker → CIK map into jack_ciks; needs SEC_USER_AGENT. */
export async function ensureSecTickerMap(): Promise<boolean> {
  await loadSecTickerMap();
  return tickerMapLoadedAt > 0;
}

/** Cached CIKs for many symbols at once (no network; unknown symbols are absent). */
export function cachedCiks(symbols: string[]): Map<string, number> {
  const q = getDb().prepare('SELECT cik FROM jack_ciks WHERE symbol = ?');
  const out = new Map<string, number>();
  for (const s of symbols) {
    const r = q.get(s.toUpperCase()) as { cik: number } | undefined;
    if (r) out.set(s.toUpperCase(), r.cik);
  }
  return out;
}

function saveCik(sym: string, cik: number): void {
  getDb().prepare('INSERT INTO jack_ciks (symbol, cik, updated_at) VALUES (?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET cik = excluded.cik, updated_at = excluded.updated_at')
    .run(sym, cik, new Date().toISOString());
}

/**
 * EDGAR's entity search — served to any declared User-Agent, unlike
 * company_tickers.json. Matches the ticker exactly against each hit's ticker
 * list: ranking alone would hand back "GOOGLE INC" (a dead CIK, no tickers)
 * as a runner-up for GOOGL. Returns null when no registrant carries the
 * ticker; throws when the search itself fails.
 */
export function cikFromEntitySearch(sym: string, hits: { _id: string; _source?: { tickers?: string } }[]): number | null {
  for (const h of hits) {
    const tickers = (h._source?.tickers ?? '').split(',').map((t) => t.trim().toUpperCase().replace(/-/g, '.'));
    const cik = Number(h._id);
    if (tickers.includes(sym) && Number.isInteger(cik) && cik > 0) return cik;
  }
  return null;
}

async function edgarSearchCik(sym: string): Promise<number | null> {
  const res = await axios.get<{ hits?: { hits?: { _id: string; _source?: { tickers?: string } }[] } }>(
    'https://efts.sec.gov/LATEST/search-index', { params: { keysTyped: sym }, headers: headers(), timeout: 15_000 },
  );
  return cikFromEntitySearch(sym, res.data.hits?.hits ?? []);
}

/**
 * Ticker → CIK. Null means no SEC registrant carries the ticker (ETFs and
 * foreign listings often have none). A failed lookup THROWS rather than
 * returning null — callers used to read a rate-limited Massive call as "no
 * registrant" (the Filings panel said so for GOOGL, and the filings watcher
 * would have skipped the name for a day).
 */
export async function cikFor(symbol: string): Promise<number | null> {
  const sym = symbol.toUpperCase();
  const row = getDb().prepare('SELECT cik, updated_at FROM jack_ciks WHERE symbol = ?').get(sym) as { cik: number; updated_at: string } | undefined;
  if (row && Date.now() - Date.parse(row.updated_at) < CIK_TTL_MS) return row.cik;
  try {
    await loadSecTickerMap();
    const again = getDb().prepare('SELECT cik, updated_at FROM jack_ciks WHERE symbol = ?').get(sym) as { cik: number; updated_at: string } | undefined;
    if (again && again.updated_at !== row?.updated_at) return again.cik;
  } catch (err) {
    console.warn('[jack] SEC ticker map failed:', String(err));
  }

  const failures: string[] = [];
  try {
    const cik = await edgarSearchCik(sym);
    if (cik) { saveCik(sym, cik); return cik; }
  } catch (e) {
    const status = (e as { response?: { status?: number } }).response?.status;
    failures.push(`EDGAR search ${status ? `HTTP ${status}` : (e as Error).message}`);
  }

  if (process.env.MASSIVE_API_KEY) {
    try {
      const base = (process.env.MASSIVE_BASE_URL || 'https://api.massive.com').replace(/\/+$/, '');
      const res = await axios.get<{ results?: { cik?: string } }>(`${base}/v3/reference/tickers/${encodeURIComponent(sym)}`, {
        params: { apiKey: process.env.MASSIVE_API_KEY }, timeout: 15_000,
      });
      const cik = Number(res.data.results?.cik);
      if (Number.isFinite(cik) && cik > 0) { saveCik(sym, cik); return cik; }
    } catch (e) {
      const status = (e as { response?: { status?: number } }).response?.status;
      // 404 is an answer (unknown ticker); anything else is a failed lookup.
      if (status !== 404) failures.push(`Massive ${status ? `HTTP ${status}` : (e as Error).message}`);
    }
  }

  // A stale cached CIK beats nothing; otherwise only a lookup that actually
  // answered may conclude "no registrant".
  if (row) return row.cik;
  if (failures.length && failures.length >= (process.env.MASSIVE_API_KEY ? 2 : 1)) {
    throw new Error(`CIK lookup for ${sym} failed (${failures.join('; ')})`);
  }
  return null;
}

// ── Filing list ──────────────────────────────────────────────────────────────

export interface Filing {
  accession: string;
  form: string;
  filingDate: string;
  reportDate: string | null;
  acceptedAt: string | null;
  items: string | null;
  primaryDocument: string;
  description: string | null;
  size: number | null;
}

interface Submissions {
  name: string;
  filings: {
    recent: {
      accessionNumber: string[];
      filingDate: string[];
      reportDate: string[];
      acceptanceDateTime: string[];
      form: string[];
      items: string[];
      primaryDocument: string[];
      primaryDocDescription: string[];
      size: number[];
    };
  };
}

const subsCache = new Map<number, { at: number; data: Submissions }>();

async function submissions(cik: number): Promise<Submissions> {
  const hit = subsCache.get(cik);
  if (hit && Date.now() - hit.at < SUBMISSIONS_TTL_MS) return hit.data;
  const res = await axios.get<Submissions>(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, '0')}.json`, {
    headers: headers(), timeout: 20_000,
  });
  subsCache.set(cik, { at: Date.now(), data: res.data });
  return res.data;
}

export async function filingsFor(symbol: string, limit = 200): Promise<{ cik: number | null; name: string | null; filings: Filing[] }> {
  // Futures ('/NQ') have no SEC registrant; skip the lookup and its fallbacks.
  if (symbol.startsWith('/')) return { cik: null, name: null, filings: [] };
  const cik = await cikFor(symbol);
  if (!cik) return { cik: null, name: null, filings: [] };
  return { cik, ...(await recentFilings(cik, limit)) };
}

/** A registrant's most recent filings, newest first (data.sec.gov submissions; cached 15 min). */
export async function recentFilings(cik: number, limit = 200): Promise<{ name: string | null; filings: Filing[] }> {
  const s = await submissions(cik);
  const r = s.filings.recent;
  const n = Math.min(limit, r.accessionNumber.length);
  const out: Filing[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      accession: r.accessionNumber[i],
      form: r.form[i],
      filingDate: r.filingDate[i],
      reportDate: r.reportDate[i] || null,
      acceptedAt: r.acceptanceDateTime[i] || null,
      items: r.items[i] || null,
      primaryDocument: r.primaryDocument[i],
      description: r.primaryDocDescription[i] || null,
      size: r.size[i] ?? null,
    });
  }
  return { name: s.name, filings: out };
}

// ── Documents ────────────────────────────────────────────────────────────────

const ACCESSION_RE = /^\d{10}-\d{2}-\d{6}$/;
const DOC_RE = /^[A-Za-z0-9._\-/]{1,200}$/;

export function archiveBase(cik: number, accession: string): string {
  return `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replace(/-/g, '')}/`;
}

export function validFilingRef(cik: number, accession: string, doc?: string): boolean {
  return Number.isInteger(cik) && cik > 0 && ACCESSION_RE.test(accession) && (doc === undefined || (DOC_RE.test(doc) && !doc.includes('..')));
}

export async function secGetText(url: string): Promise<string> {
  if (!secUserAgent()) {
    throw new SecAccessError('SEC only serves filing documents to a User-Agent with a contact email. Add SEC_USER_AGENT="Your Name you@example.com" to .env and restart the backend.');
  }
  const res = await axios.get<string>(url, { headers: headers(), timeout: 30_000, responseType: 'text', transformResponse: (x) => x });
  return res.data;
}

export interface FilingDoc { seq: string; description: string; document: string; type: string; size: string }

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#160;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();

/** Parse the "Document Format Files" table of an EDGAR -index.htm page. */
export function parseFilingIndex(html: string): FilingDoc[] {
  const table = /<table[^>]*class="tableFile"[^>]*summary="Document Format Files"[^>]*>([\s\S]*?)<\/table>/i.exec(html)
    ?? /<table[^>]*class="tableFile"[^>]*>([\s\S]*?)<\/table>/i.exec(html);
  if (!table) return [];
  const out: FilingDoc[] = [];
  for (const tr of table[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((m) => m[1]);
    if (cells.length < 4) continue;
    const href = /href="([^"]+)"/i.exec(cells[2])?.[1] ?? '';
    // Inline-XBRL viewer links look like /ix?doc=/Archives/.../x.htm — keep the file name.
    const document = decode(href.split('/').pop() ?? '').replace(/^.*doc=/, '');
    const text = (c: string) => decode(c.replace(/<[^>]+>/g, ''));
    if (!document) continue;
    out.push({ seq: text(cells[0]), description: text(cells[1]), document, type: text(cells[3]), size: text(cells[4] ?? '') });
  }
  return out;
}

const indexCache = new Map<string, FilingDoc[]>();

export async function filingDocuments(cik: number, accession: string): Promise<FilingDoc[]> {
  const key = `${cik}/${accession}`;
  const hit = indexCache.get(key);
  if (hit) return hit;
  const html = await secGetText(`${archiveBase(cik, accession)}${accession}-index.htm`);
  const docs = parseFilingIndex(html).filter((d) => /\.(htm|html|txt|xml)$/i.test(d.document));
  indexCache.set(key, docs);
  return docs;
}

/** Dark terminal styling forced over the filing's own inline styles. */
const VIEWER_CSS = `
html, body { background: #000 !important; color: #d4d4d8 !important; }
body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif !important; font-size: 13.5px !important; line-height: 1.45 !important; margin: 0 auto !important; padding: 18px 28px 48px !important; max-width: 1100px; }
* { background-color: transparent !important; color: inherit !important; border-color: #3f3f46 !important; }
b, strong, [style*="font-weight:bold"], [style*="font-weight: bold"], [style*="font-weight:700"], [style*="font-weight: 700"] { color: #fbbf24 !important; }
a { color: #7dd3fc !important; }
table { border-collapse: collapse !important; }
td, th { padding: 1px 4px !important; }
hr { border-color: #3f3f46 !important; }
img { filter: invert(0.88) hue-rotate(180deg); max-width: 100%; }
ix\\:header, .xbrl-hidden { display: none !important; }
`;

/** Strip active content and pin the document to its archive folder. */
export function sanitizeFilingHtml(raw: string, base: string): string {
  let html = raw;
  // Plain-text filings (.txt) → preformatted.
  if (!/<html|<body|<div|<p[\s>]|<table/i.test(html.slice(0, 20000))) {
    const esc = html.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    html = `<pre style="white-space:pre-wrap;font-family:ui-monospace,Consolas,monospace">${esc}</pre>`;
  }
  html = html
    .replace(/<script[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(iframe|object|embed|frame|frameset|applet)[\s\S]*?(<\/\1\s*>|\/?>)/gi, '')
    .replace(/<meta[^>]+http-equiv[^>]*>/gi, '')
    .replace(/<base[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '$1="#"');
  const head = `<base href="${base}" target="_blank"><style>${VIEWER_CSS}</style>`;
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => `${m}${head}`);
  return `<!doctype html><html><head>${head}</head><body>${html}</body></html>`;
}

const docCache = new Map<string, string>();
const DOC_CACHE_MAX = 12;

export async function filingHtml(cik: number, accession: string, document: string): Promise<string> {
  const key = `${cik}/${accession}/${document}`;
  const hit = docCache.get(key);
  if (hit) return hit;
  const base = archiveBase(cik, accession);
  const html = sanitizeFilingHtml(await secGetText(`${base}${document}`), base);
  docCache.set(key, html);
  if (docCache.size > DOC_CACHE_MAX) docCache.delete(docCache.keys().next().value as string);
  return html;
}
