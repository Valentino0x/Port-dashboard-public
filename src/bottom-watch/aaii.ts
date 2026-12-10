/**
 * AAII sentiment, logged weekly (the owner's choice, 2026-11-21): AAII's full
 * history is an old-format .xls the project can't read, so the public results
 * page (https://www.aaii.com/sentimentsurvey/sent_results, the last 22 weeks)
 * is scraped and every week it shows is kept in `bottom_watch_aaii`. The
 * history grows from the first scrape (2026-06 weeks); weeks that rolled off
 * the page before then are gone, which is why the table is in the transfer
 * containment checks.
 *
 * The page lists "Reported Date" as "Nov 18" with no year; years are filled
 * in from today going back (a month later than the row above it is the year
 * before). Fetched at startup and every FETCH_EVERY_MS; the site sometimes
 * resets the connection, so each fetch retries. Parsing is pure and tested.
 */
import axios from 'axios';
import { getDb } from '../db/schema';
import type { AaiiWeek } from './math';

export const AAII_URL = 'https://www.aaii.com/sentimentsurvey/sent_results';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MONTHS: Record<string, number> = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * The results table: rows of "Mon D | bull% | neutral% | bear%", newest first.
 * Returns weeks with ISO dates (years inferred from `today`, YYYY-MM-DD) and
 * shares 0–1; a row that doesn't read cleanly is skipped. Throws when the page
 * has no such table (AAII changed the page), so the caller can say so.
 */
export function parseAaiiPage(html: string, today: string): AaiiWeek[] {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((m) => [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => c[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim()));
  const out: AaiiWeek[] = [];
  let year = Number(today.slice(0, 4));
  let prevMonth: number | null = null;
  const todayMd = today.slice(5);
  for (const r of rows) {
    if (r.length < 4) continue;
    const dm = /^([A-Z][a-z]{2})\w*\.?\s+(\d{1,2})$/.exec(r[0]);
    if (!dm || !MONTHS[dm[1]]) continue;
    const pcts = r.slice(1, 4).map((x) => { const m = /^(\d{1,3}(?:\.\d+)?)\s*%$/.exec(x); return m ? Number((Number(m[1]) / 100).toFixed(6)) : NaN; });
    if (pcts.some((x) => !Number.isFinite(x))) continue;
    const month = MONTHS[dm[1]];
    const md = `${pad(month)}-${pad(Number(dm[2]))}`;
    if (prevMonth === null) { if (md > todayMd) year -= 1; }
    else if (month > prevMonth) year -= 1;
    prevMonth = month;
    out.push({ date: `${year}-${md}`, bullish: pcts[0], neutral: pcts[1], bearish: pcts[2] });
  }
  if (!out.length) throw new Error('no sentiment rows found on the AAII results page (layout changed?)');
  return out;
}

export function storeAaii(weeks: AaiiWeek[], now = new Date()): { added: number; changed: number } {
  const db = getDb();
  const at = now.toISOString();
  const get = db.prepare('SELECT bullish, neutral, bearish FROM bottom_watch_aaii WHERE reported_date = ?');
  const ins = db.prepare(`
    INSERT INTO bottom_watch_aaii (reported_date, bullish, neutral, bearish, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(reported_date) DO UPDATE SET bullish = excluded.bullish, neutral = excluded.neutral, bearish = excluded.bearish, last_seen = excluded.last_seen
  `);
  let added = 0;
  let changed = 0;
  db.transaction(() => {
    for (const w of weeks) {
      const had = get.get(w.date) as { bullish: number; neutral: number; bearish: number } | undefined;
      if (!had) added++;
      else if (Math.abs(had.bullish - w.bullish) + Math.abs(had.neutral - w.neutral) + Math.abs(had.bearish - w.bearish) > 1e-9) changed++;
      ins.run(w.date, w.bullish, w.neutral, w.bearish, at, at);
    }
  })();
  return { added, changed };
}

export function loggedAaii(): AaiiWeek[] {
  return getDb().prepare('SELECT reported_date AS date, bullish, neutral, bearish FROM bottom_watch_aaii ORDER BY reported_date').all() as AaiiWeek[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch the page (three tries, the site sometimes resets the connection), parse and log it. */
export async function fetchAndLogAaii(today: string): Promise<{ weeks: number; added: number; changed: number; latest: string }> {
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await axios.get<string>(AAII_URL, {
        headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
        timeout: 30_000, responseType: 'text',
      });
      const weeks = parseAaiiPage(String(r.data), today);
      const s = storeAaii(weeks);
      return { weeks: weeks.length, ...s, latest: weeks[0].date };
    } catch (err) {
      lastErr = err;
      if (err instanceof Error && /no sentiment rows/.test(err.message)) throw err;
      await sleep(5_000 * (attempt + 1));
    }
  }
  const e = lastErr as { code?: string; response?: { status?: number }; message?: string };
  throw new Error(`AAII page fetch failed: ${e?.response?.status ? `HTTP ${e.response.status}` : e?.code ?? e?.message ?? String(lastErr)}`);
}
