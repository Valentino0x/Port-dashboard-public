/**
 * Filing events: SEC filings across the tracked universe as JACK events, next
 * to the bar events in the Events panel, the digest and the AI briefs (the
 * filing watcher, filing-watch.ts, still alerts on held names; this covers
 * everything tracked, without alerts).
 *
 * One pass reads each company's recent filing list from data.sec.gov
 * (submissions JSON — one request per company, any User-Agent) at
 * REQUEST_GAP_MS apart, ~2,000 companies in about 8 minutes, well under
 * SEC's 10 requests/second. Only symbols with a CIK in SEC's own ticker map
 * are read — never the slower lookups (EDGAR search, Massive at ~5 req/min).
 * ETFs and benchmarks have no registrant of their own and are skipped.
 * Runs after the nightly pipeline and once before the open (7:30 AM ET) so
 * after-hours 8-Ks are in before the morning briefs.
 *
 * Kept, graded with the filing watcher's classifyFiling:
 *   filing_8k        8-Ks with a warn/critical item — deals, debt, impairment,
 *                    officer changes, unregistered sales, bankruptcy, delisting
 *                    notice, non-reliance. Results / Reg FD / "other events"
 *                    8-Ks are left to the earnings and news feeds.
 *   filing_offering  S-1 / S-3 / F-1 / F-3 / 424B1-4-5-7 under the $10B line,
 *                    where they usually mean new shares (dilution, bearish);
 *                    one event per company per session however many were
 *                    filed. 424B3 is left out: across the universe it is
 *                    mostly resale and fund supplements, not new shares.
 *   filing_13d       an activist / control stake (bullish lean)
 *   filing_late      NT 10-K / NT 10-Q late-filing notice (bearish)
 *
 * Event date comes from EDGAR's acceptance time in ET (its filingDate rolls
 * over at 5:30 PM, so an 8 PM 8-K carries the next day's date): a session
 * day's filing belongs to that session, after-hours included; a weekend or
 * holiday filing to the session before. Past the newest bar, a pre-market
 * filing goes with the session before (what the morning briefs read) and
 * one from inside today's session waits for tonight's bar — the digest
 * reads the newest event date as "the session", so a filing must never
 * open one by itself. An accession is stored once per symbol, whatever
 * date a later pass would give it.
 */
import { getDb } from '../db/schema';
import { allSymbolMeta, insertEvents } from './db';
import { classifyFiling } from './filing-watch';
import { cachedCiks, ensureSecTickerMap, Filing, recentFilings, secUserAgent } from './filings';
import { BENCHMARKS, isIndexSymbol, trackedSymbols } from './universe';
import { NewEvent } from './types';
import { etClock } from './quotes';
import { isTradingDay } from '../util/market-hours';

/** Gap between SEC requests (4/s; SEC allows 10). */
export const REQUEST_GAP_MS = 250;
/** Sessions re-read on every pass; the first pass backfills further. */
const LOOKBACK_SESSIONS = 5;
const BACKFILL_SESSIONS = 60;
/** Filings read per company (Form 4s crowd the list for large caps). */
const PER_COMPANY = 60;
const PER_COMPANY_BACKFILL = 150;
/** Consecutive failures that end a pass (SEC throttling or an outage). */
const MAX_CONSECUTIVE_FAILURES = 25;

export const FILING_TYPES = ['filing_8k', 'filing_offering', 'filing_13d', 'filing_late'] as const;
export const isFilingType = (t: string | undefined | null) => !!t && t.startsWith('filing_');

/** Items that read bearish for the stock. */
const BEARISH_ITEMS = new Set(['1.03', '2.04', '2.06', '3.01', '3.02', '4.02']);

const OPEN_MIN = 9 * 60 + 30;

/** The session a filing belongs to (see the header), or null to wait for tonight's bar. */
export function filingSessionFor(f: { filingDate: string; acceptedAt: string | null }, calendar: string[], latest: string): string | null {
  let day = f.filingDate;
  let minutes: number | null = null;
  const t = f.acceptedAt ? Date.parse(f.acceptedAt) : NaN;
  if (Number.isFinite(t)) {
    const c = etClock(new Date(t));
    day = c.ymd;
    minutes = c.minutes;
  }
  if (day > latest && isTradingDay(day) && (minutes === null || minutes >= OPEN_MIN)) return null;
  return filingSession(day, calendar, latest);
}

/** The last session on or before `filingDate`, capped at `latest`. */
export function filingSession(filingDate: string, calendar: string[], latest: string): string | null {
  const d = filingDate > latest ? latest : filingDate;
  // calendar is ascending; last session ≤ d
  let lo = 0, hi = calendar.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (calendar[mid] <= d) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans >= 0 ? calendar[ans] : null;
}

/** A filing as a JACK event, or null when it isn't one worth keeping. Pure. */
export function filingEvent(
  symbol: string,
  cik: number,
  f: Filing,
  opts: { marketCap: number | null; calendar: string[]; latest: string },
): NewEvent | null {
  const verdict = classifyFiling({ form: f.form, items: f.items }, { marketCap: opts.marketCap });
  if (!verdict) return null;
  const form = f.form.toUpperCase().trim();
  let type: string;
  let severity: number;
  let dir = 0;
  if (form === '8-K' || form === '8-K/A') {
    if (verdict.severity === 'info') return null;
    type = 'filing_8k';
    severity = verdict.severity === 'critical' ? 2.5 : 1.5;
    const items = (f.items ?? '').split(',').map((s) => s.trim());
    if (items.some((i) => BEARISH_ITEMS.has(i))) dir = -1;
  } else if (/^(S-1|F-1|S-3|F-3)/.test(form) || /^424B[1457]$/.test(form)) {
    if (verdict.severity === 'info') return null; // large cap: usually debt
    type = 'filing_offering';
    severity = /^424B/.test(form) ? 2.0 : 1.5;
    dir = -1;
  } else if (/13D/.test(form)) {
    type = 'filing_13d';
    severity = 1.5;
    dir = 1;
  } else if (/^NT 10-[KQ]/.test(form)) {
    type = 'filing_late';
    severity = 2.0;
    dir = -1;
  } else {
    return null; // 10-K/Q, 6-K, 20-F, 13G: context, not events
  }
  const date = filingSessionFor(f, opts.calendar, opts.latest);
  if (!date) return null;
  return {
    symbol,
    date,
    type,
    severity,
    title: verdict.label,
    data: {
      accession: f.accession, cik, form: f.form, items: f.items, filingDate: f.filingDate, acceptedAt: f.acceptedAt, document: f.primaryDocument, dir,
      // One offering event per company per session (insertEvents keys on this).
      ...(type === 'filing_offering' ? { dedupe: 'offering' } : {}),
    },
  };
}

// ── Pass ─────────────────────────────────────────────────────────────────────

export interface FilingPassStatus {
  running: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  trigger: string | null;
  done: number;
  total: number;
  added: number;
  failed: number;
  noCik: number;
  error: string | null;
}

let status: FilingPassStatus = { running: false, startedAt: null, finishedAt: null, trigger: null, done: 0, total: 0, added: 0, failed: 0, noCik: 0, error: null };

export function filingPassStatus(): FilingPassStatus {
  return { ...status };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sessions (SPY's calendar) the bar cache knows, ascending. */
function sessionCalendar(): string[] {
  return (getDb().prepare("SELECT date FROM idea_bars WHERE symbol = 'SPY' ORDER BY date").all() as { date: string }[]).map((r) => r.date);
}

/** Read every tracked company's recent filings into jack_events. Never throws; one pass at a time. */
export async function refreshFilingEvents(trigger: string): Promise<FilingPassStatus> {
  if (status.running) return filingPassStatus();
  status = { running: true, startedAt: new Date().toISOString(), finishedAt: null, trigger, done: 0, total: 0, added: 0, failed: 0, noCik: 0, error: null };
  try {
    if (!secUserAgent()) throw new Error('SEC_USER_AGENT is not set — SEC only serves its ticker map to a User-Agent with a contact email');
    await ensureSecTickerMap();
    const calendar = sessionCalendar();
    if (calendar.length === 0) throw new Error('no SPY bars yet');
    const latest = calendar[calendar.length - 1];
    const backfill = !(getDb().prepare("SELECT 1 FROM jack_events WHERE type LIKE 'filing_%' LIMIT 1").get());
    const since = calendar[Math.max(0, calendar.length - (backfill ? BACKFILL_SESSIONS : LOOKBACK_SESSIONS))];
    const perCompany = backfill ? PER_COMPANY_BACKFILL : PER_COMPANY;

    const meta = allSymbolMeta();
    const symbols = trackedSymbols().filter((s) => !BENCHMARKS.includes(s) && !isIndexSymbol(s) && meta.get(s)?.kind !== 'etf');
    const ciks = cachedCiks(symbols);
    const work = symbols.filter((s) => ciks.has(s));
    status.noCik = symbols.length - work.length;
    status.total = work.length;

    let streak = 0;
    let batch: NewEvent[] = [];
    const stored = getDb().prepare("SELECT 1 FROM jack_events WHERE symbol = ? AND type LIKE 'filing_%' AND json_extract(data_json, '$.accession') = ? LIMIT 1");
    for (const sym of work) {
      const cik = ciks.get(sym)!;
      try {
        const { filings } = await recentFilings(cik, perCompany);
        streak = 0;
        for (const f of filings) {
          if (f.filingDate < since) break; // newest first
          const e = filingEvent(sym, cik, f, { marketCap: meta.get(sym)?.marketCap ?? null, calendar, latest });
          if (e && !stored.get(sym, f.accession)) batch.push(e);
        }
      } catch (err) {
        status.failed++;
        if (++streak >= MAX_CONSECUTIVE_FAILURES) throw new Error(`stopped after ${streak} failures in a row (last: ${String(err).slice(0, 120)})`);
      }
      status.done++;
      if (batch.length >= 200) { status.added += insertEvents(batch); batch = []; }
      await sleep(REQUEST_GAP_MS);
    }
    status.added += insertEvents(batch);
    console.log(`[jack] filing events (${trigger}${backfill ? ', backfill' : ''}): ${status.added} new from ${status.done} companies since ${since} (${status.failed} failed, ${status.noCik} without a CIK)`);
  } catch (err) {
    status.error = String(err instanceof Error ? err.message : err);
    console.warn(`[jack] filing events (${trigger}) failed:`, status.error);
  } finally {
    status.running = false;
    status.finishedAt = new Date().toISOString();
  }
  return filingPassStatus();
}
