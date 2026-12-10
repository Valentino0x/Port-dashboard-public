/**
 * Filings watcher: polls SEC EDGAR for every held name and raises an alert
 * (through the dashboard's alert engine — toast, browser notification,
 * ALERT_WEBHOOK_URL) when a filing that matters for a position appears:
 *
 *  - 8-K, graded by its items: bankruptcy / non-reliance / delisting notice
 *    are critical; deals, new debt, impairments, unregistered sales, officer
 *    changes warn; results, Reg FD and the rest are info.
 *  - Offerings: S-1 / S-3 / F-1 / F-3 registrations and 424B prospectuses
 *    (dilution risk). 424B2 and FWP are skipped — banks file structured-note
 *    prospectuses under those forms nearly every day.
 *  - 13D (activist / control stake) warns; 13G (passive 5%) is info.
 *  - NT 10-K / NT 10-Q late-filing notices warn; 10-K / 10-Q are info.
 *  - Form 4, only with SEC_USER_AGENT (the transaction detail lives in the
 *    filing document): open-market buys warn, sales of $1M+ are info, and
 *    grants / withholding / option exercises stay quiet.
 *
 * A symbol is baselined on first sight — its existing filings are recorded
 * as seen without alerting — so restarts and newly opened positions don't
 * replay history. The filing LIST works with any User-Agent; everything is
 * cached and paced well under SEC's 10 requests/second.
 */
import { getDb } from '../db/schema';
import { emitAlert, AlertSeverity } from '../alerts/engine';
import { isTradingDay } from '../util/market-hours';
import { getSymbolMeta } from './db';
import { archiveBase, Filing, filingsFor, secGetText, secUserAgent } from './filings';
import { etClock } from './quotes';
import { positionSymbols } from './universe';

const POLL_INTERVAL_MS = 10 * 60_000;
/** EDGAR accepts filings 6:00 AM–10:00 PM ET on business days. */
const EDGAR_OPEN_MIN = 6 * 60;
const EDGAR_CLOSE_MIN = 22 * 60;
/** Only filings this recent can alert — guards against the recent list shifting. */
const MAX_AGE_DAYS = 7;
const RECENT_FILINGS = 40;
const SYMBOL_GAP_MS = 300;
/** Re-try a symbol SEC has no registrant for (ETFs, foreign listings) this often. */
const NO_CIK_RETRY_MS = 24 * 3_600_000;
const INSIDER_SALE_MIN_USD = 1_000_000;

// ── Classification (pure) ────────────────────────────────────────────────────

const ITEMS: Record<string, string> = {
  '1.01': 'material agreement', '1.02': 'agreement terminated', '1.03': 'bankruptcy', '1.05': 'cybersecurity incident',
  '2.01': 'acquisition/disposal', '2.02': 'results', '2.03': 'new debt', '2.04': 'debt acceleration',
  '2.05': 'exit/restructuring costs', '2.06': 'impairment',
  '3.01': 'delisting notice', '3.02': 'unregistered equity sale', '3.03': 'holder rights change',
  '4.01': 'auditor change', '4.02': 'financials no longer reliable',
  '5.01': 'change in control', '5.02': 'officer/director change', '5.03': 'bylaws change', '5.05': 'ethics code',
  '5.07': 'shareholder vote', '5.08': 'director nominations',
  '7.01': 'Reg FD disclosure', '8.01': 'other events', '9.01': 'exhibits',
};
const CRITICAL_ITEMS = new Set(['1.03', '3.01', '4.02']);
const WARN_ITEMS = new Set(['1.01', '1.02', '1.05', '2.01', '2.03', '2.04', '2.05', '2.06', '3.02', '3.03', '4.01', '5.01', '5.02']);

const RANK: Record<AlertSeverity, number> = { info: 0, warn: 1, critical: 2 };

export interface FilingVerdict { severity: AlertSeverity; label: string }

/**
 * Above this market cap a shelf takedown / prospectus is usually a bond
 * issue, not equity dilution (AMZN files 424B5s for notes). The filing list
 * can't tell debt from equity, so size is the tell.
 */
export const LARGE_CAP_USD = 10e9;

/**
 * What a filing means for someone holding the stock, or null when it isn't
 * worth an alert. Form 4 returns null here — it needs its document parsed
 * (see summarizeForm4). `marketCap` grades offering forms (unknown = treated
 * as small, the cautious side).
 */
export function classifyFiling(f: { form: string; items: string | null }, opts: { marketCap?: number | null } = {}): FilingVerdict | null {
  const form = f.form.toUpperCase().trim();
  const large = (opts.marketCap ?? 0) >= LARGE_CAP_USD;

  if (form === '8-K' || form === '8-K/A') {
    const items = (f.items ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    // Exhibits alone (9.01) never stands by itself as news.
    const meaningful = items.filter((i) => i !== '9.01');
    let sev: AlertSeverity = 'info';
    for (const i of meaningful) {
      const s: AlertSeverity = CRITICAL_ITEMS.has(i) ? 'critical' : WARN_ITEMS.has(i) ? 'warn' : 'info';
      if (RANK[s] > RANK[sev]) sev = s;
    }
    const desc = meaningful.map((i) => (ITEMS[i] ? `${i} ${ITEMS[i]}` : i)).join(' · ') || 'current report';
    return { severity: sev, label: `${form}: ${desc}` };
  }

  if (/^(S-1|F-1)(\/A)?$/.test(form)) {
    return { severity: 'warn', label: `${form}: registration statement — new shares may be offered (dilution risk)` };
  }
  if (/^(S-3|F-3)(ASR)?(\/A)?$/.test(form)) {
    return large
      ? { severity: 'info', label: `${form}: shelf registration` }
      : { severity: 'warn', label: `${form}: shelf registration — enables future offerings (dilution risk)` };
  }
  if (/^424B[13457]$/.test(form)) {
    return large
      ? { severity: 'info', label: `${form}: offering prospectus — at this size usually debt` }
      : { severity: 'warn', label: `${form}: offering prospectus — likely equity raise (dilution risk)` };
  }
  // Foreign private issuers file these instead of 8-K / 10-K.
  if (form === '6-K' || form === '6-K/A') {
    return { severity: 'info', label: `${form}: foreign-issuer current report` };
  }
  if (/^(20-F|40-F)(\/A)?$/.test(form)) {
    return { severity: 'info', label: `${form}: foreign-issuer annual report` };
  }
  if (/^(SC |SCHEDULE )13D(\/A)?$/.test(form)) {
    return { severity: 'warn', label: `${form}: activist / control stake disclosed` };
  }
  if (/^(SC |SCHEDULE )13G(\/A)?$/.test(form)) {
    return { severity: 'info', label: `${form}: 5%+ passive stake disclosed` };
  }
  if (/^NT 10-[KQ](\/A)?$/.test(form)) {
    return { severity: 'warn', label: `${form}: late-filing notice` };
  }
  if (/^10-[KQ](\/A)?$/.test(form)) {
    return { severity: 'info', label: `${form}: ${form.startsWith('10-K') ? 'annual' : 'quarterly'} report filed` };
  }
  return null;
}

export interface Form4Txn { code: string; shares: number; price: number; acquired: boolean }
export interface Form4 { owner: string | null; title: string | null; tenb51: boolean; txns: Form4Txn[] }

const decodeXml = (s: string) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
  .replace(/&amp;/g, '&'); // last, so "&amp;lt;" stays "&lt;"

/**
 * An element's value: the <value> child when there is one, else its text.
 * The element is located first and the value pulled from inside it, because
 * Form 4s routinely put a <footnoteId/> after the value — sale prices
 * especially ("weighted average of multiple trades") — and a pattern that
 * expects </value> to close the element reads those as missing, i.e. $0.
 */
const tag = (xml: string, name: string): string | null => {
  const block = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  if (!block) return null;
  const v = /<value>([\s\S]*?)<\/value>/i.exec(block[1]);
  return decodeXml((v ? v[1] : block[1].replace(/<[^>]+>/g, '')).trim());
};

/** The parts of a Form 4 ownership document that say what an insider did. */
export function parseForm4(xml: string): Form4 {
  const relationship = /<reportingOwnerRelationship>([\s\S]*?)<\/reportingOwnerRelationship>/i.exec(xml)?.[1] ?? '';
  const isDir = tag(relationship, 'isDirector');
  const title = tag(relationship, 'officerTitle') || (isDir === '1' || isDir === 'true' ? 'Director' : null);
  const txns: Form4Txn[] = [];
  for (const m of xml.matchAll(/<nonDerivativeTransaction>([\s\S]*?)<\/nonDerivativeTransaction>/gi)) {
    const t = m[1];
    txns.push({
      code: (tag(t, 'transactionCode') ?? '').toUpperCase(),
      shares: Number(tag(t, 'transactionShares')) || 0,
      price: Number(tag(t, 'transactionPricePerShare')) || 0,
      acquired: (tag(t, 'transactionAcquiredDisposedCode') ?? '').toUpperCase() === 'A',
    });
  }
  const flag = tag(xml, 'aff10b5One');
  return { owner: tag(xml, 'rptOwnerName'), title, tenb51: flag === '1' || flag === 'true', txns };
}

const usd = (v: number) => (v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}K`);

/** Open-market buys (code P) and large open-market sales (code S) only. */
export function summarizeForm4(f: Form4): FilingVerdict | null {
  const who = [f.owner, f.title].filter(Boolean).join(', ') || 'insider';
  const sum = (code: string) => f.txns.filter((t) => t.code === code).reduce((s, t) => s + t.shares * t.price, 0);
  const shares = (code: string) => f.txns.filter((t) => t.code === code).reduce((s, t) => s + t.shares, 0);
  const bought = sum('P');
  if (bought > 0) {
    return { severity: 'warn', label: `Form 4: insider BUY ${usd(bought)} (${shares('P').toLocaleString('en-US')} sh) — ${who}` };
  }
  const sold = sum('S');
  if (sold >= INSIDER_SALE_MIN_USD) {
    return { severity: 'info', label: `Form 4: insider sale ${usd(sold)}${f.tenb51 ? ' (10b5-1 plan)' : ''} — ${who}` };
  }
  return null;
}

// ── Watcher ──────────────────────────────────────────────────────────────────

const noCik = new Map<string, number>();
const stats = {
  lastPollAt: null as string | null,
  watched: 0,
  alerts: 0,
  error: null as string | null,
  running: false,
};
let timer: NodeJS.Timeout | null = null;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function indexUrl(cik: number, accession: string): string {
  return `${archiveBase(cik, accession)}${accession}-index.htm`;
}

/** Form 4's primaryDocument is the XSL-rendered path; the raw XML sits beside it. */
async function form4Verdict(cik: number, f: Filing): Promise<FilingVerdict | null> {
  if (!secUserAgent()) return null;
  const raw = f.primaryDocument.split('/').pop() ?? '';
  if (!/^[A-Za-z0-9._-]{1,120}\.xml$/i.test(raw)) return null;
  return summarizeForm4(parseForm4(await secGetText(`${archiveBase(cik, f.accession)}${raw}`)));
}

async function checkSymbol(symbol: string): Promise<number> {
  const db = getDb();
  const miss = noCik.get(symbol);
  if (miss && Date.now() - miss < NO_CIK_RETRY_MS) return 0;
  const { cik, filings } = await filingsFor(symbol, RECENT_FILINGS);
  if (!cik) { noCik.set(symbol, Date.now()); return 0; }

  const now = new Date().toISOString();
  const markSeen = db.prepare(`
    INSERT OR IGNORE INTO jack_filings_seen (accession, symbol, form, filing_date, first_seen_at) VALUES (?, ?, ?, ?, ?)
  `);
  const watched = db.prepare('SELECT 1 FROM jack_filing_watch WHERE symbol = ?').get(symbol);
  if (!watched) {
    db.transaction(() => {
      for (const f of filings) markSeen.run(f.accession, symbol, f.form, f.filingDate, now);
      db.prepare('INSERT OR REPLACE INTO jack_filing_watch (symbol, cik, baselined_at) VALUES (?, ?, ?)').run(symbol, cik, now);
    })();
    return 0;
  }

  const cutoff = new Date(Date.now() - MAX_AGE_DAYS * 86_400_000).toISOString().slice(0, 10);
  const marketCap = getSymbolMeta(symbol)?.marketCap ?? null;
  const seen = db.prepare('SELECT 1 FROM jack_filings_seen WHERE accession = ?');
  let raised = 0;
  for (const f of filings) {
    if (seen.get(f.accession)) continue;
    markSeen.run(f.accession, symbol, f.form, f.filingDate, now);
    if (f.filingDate < cutoff) continue;
    let verdict: FilingVerdict | null = null;
    try {
      verdict = /^4(\/A)?$/.test(f.form) ? await form4Verdict(cik, f) : classifyFiling(f, { marketCap });
    } catch (err) {
      console.warn(`[jack] filing ${f.accession} (${symbol}) unreadable:`, String(err));
    }
    if (!verdict) continue;
    const row = emitAlert({
      kind: 'filing',
      severity: verdict.severity,
      title: `${symbol} ${verdict.label}`,
      body: `${f.description ? `${f.description} — ` : ''}filed ${f.filingDate}\n${indexUrl(cik, f.accession)}`,
      dedupeKey: `filing:${f.accession}`,
    });
    if (row) raised++;
  }
  return raised;
}

/** One pass over every held name. Returns how many alerts it raised. */
export async function pollFilings(): Promise<number> {
  if (stats.running) return 0;
  stats.running = true;
  let raised = 0;
  try {
    const symbols = await positionSymbols();
    stats.watched = symbols.length;
    for (const s of symbols) {
      try {
        raised += await checkSymbol(s);
        stats.error = null;
      } catch (err) {
        stats.error = `${s}: ${String(err)}`;
      }
      await sleep(SYMBOL_GAP_MS);
    }
    stats.alerts += raised;
    stats.lastPollAt = new Date().toISOString();
  } finally {
    stats.running = false;
  }
  return raised;
}

function edgarOpen(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= EDGAR_OPEN_MIN && minutes < EDGAR_CLOSE_MIN;
}

function schedule(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    // The first pass always runs (it baselines newly held names quietly).
    const due = edgarOpen() || stats.lastPollAt === null;
    const run = due ? pollFilings() : Promise.resolve(0);
    void run
      .catch((err) => { stats.error = String(err); })
      .finally(() => schedule(POLL_INTERVAL_MS));
  }, ms);
}

export function startFilingWatch(firstPassInMs = 45_000): void {
  schedule(firstPassInMs);
}

export function stopFilingWatch(): void {
  if (timer) clearTimeout(timer);
  timer = null;
}

export function filingWatchStatus() {
  const n = (getDb().prepare('SELECT COUNT(*) AS n FROM jack_filing_watch').get() as { n: number }).n;
  return {
    lastPollAt: stats.lastPollAt,
    held: stats.watched,
    baselined: n,
    alertsRaised: stats.alerts,
    form4Detail: secUserAgent() !== null,
    error: stats.error,
  };
}
