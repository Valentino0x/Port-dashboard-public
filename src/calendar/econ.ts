/**
 * Economic calendar from Nasdaq's public JSON
 * (api.nasdaq.com/api/calendar/economicevents?date=YYYY-MM-DD, via nasdaqGet in
 * src/jack/meta.ts — same browser-like headers as the earnings calendar).
 *
 * Two quirks, both checked by hand on 2026-11-20:
 *   - date=D returned D−1's events on every date tried (2023-09-21 → the
 *     2023-09-20 FOMC, 2024-06-13 → the 06-12 CPI + FOMC, 2026-07-30 → the
 *     07-29 FOMC, 2026-10-29 → the 10-28 FOMC, 2026-11-11 → the 11-10 CPI with
 *     NFIB and Redbook, 2026-11-24 → Monday 11-23's bill auctions). The offset
 *     is never assumed: every response is calibrated against weekday anchors —
 *     MBA Mortgage Applications = Wednesday, NFIB / Redbook = Tuesday, 3- and
 *     6-Month Bill Auction = Monday (secondary, only when none of those is
 *     there: Initial Jobless Claims = Thursday, Crude Oil Inventories =
 *     Wednesday, Baker Hughes rig count = Friday), each moved the way it moves
 *     in a holiday week (the bill auctions after Labor Day sat on Tuesday
 *     2026-09-08 next to NFIB; counted as Monday they outvoted it and put the
 *     day two days back — so anchors follow holidays, Columbus and Veterans
 *     Day included, and each anchor type votes once). A response with events but
 *     no anchor (weekends, holidays) takes the shift of the nearest calibrated
 *     request within a week; with neither it is stored as unresolved and
 *     refetched on the next run. "No record found" (Saturdays) is 'empty'.
 *     On weekdays it is also a transient answer (half the forward window at
 *     once on 2026-11-20): a Tuesday–Saturday request is asked twice, an empty
 *     answer never replaces a stored list, and an empty weekday is retried on
 *     later runs until it has been empty three times.
 *     The calibration (2026-11-20 review): every anchor type votes once,
 *     primary ones (MBA, NFIB, Redbook, bill auctions, Nasdaq's "United States
 *     - <holiday>" rows) with weight 2, secondary ones (claims, EIA crude, rig
 *     count) with 1; releases whose holiday-week day is irregular abstain in
 *     those weeks. Run over all 1,192 requests stored by then, it found no
 *     disagreeing anchors; the offset was −1 except a few days at 0
 *     (2023-12-14, 2024-10-23/24, 2024-11-04/05, 2025-09-02/03), when Nasdaq
 *     returned one day for two consecutive dates (stored once).
 *   - `gmt` is a fixed UTC−5 clock, not GMT: CPI shows 07:30 in June and 08:30
 *     in November. Times are converted to America/New_York (so +1h in DST).
 *     'All Day' / '24H' rows have no time.
 * Values arrive as display strings with &nbsp; and single blanks for "none";
 * both become NULL.
 *
 * Fetching: the next 14 days (plus a day either side) every morning from 8 AM
 * ET and at startup; the backfill to 2023-09-01 runs behind it at one request
 * per 2 s, newest first, resumable (econ_days records each request) and
 * idempotent (a response replaces whatever an earlier one stored for the same
 * request or day). A past day fetched before it was over is fetched once more
 * so its actuals land.
 *
 * Release-day ranges: for each major US release type, the median high−low of
 * /NQ /ES /GC /SI daily bars (idea_bars; futures sessions are dated by the day
 * they end, so an 8:30 or 2 PM release falls in its own day's bar) on release
 * days vs days with no major release, in units of the prior close's ATR14,
 * and in $ on the owner's current net size in that root family.
 */
import type Database from 'better-sqlite3';
import { nasdaqGet } from '../jack/meta';
import { getBars } from '../db/ideas';
import { FUTURES_MULTIPLIERS, canonicalFuturesRoot } from '../config/constants';
import type { UnifiedPosition } from '../brokers/types';
import { calendarDb } from './schema';
import { addDays, dow, isBusinessDay, nthWeekday } from './mechanics';
import { etWallClock } from './et-time';

export { etInstant, etWallClock } from './et-time';

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface NasdaqEconRow {
  gmt?: string;
  country?: string;
  eventName?: string;
  actual?: string;
  consensus?: string;
  previous?: string;
  description?: string;
}

export interface NasdaqEconResponse {
  data?: { asOf?: string; rows?: NasdaqEconRow[] | null } | null;
  status?: { rCode?: number; bCodeMessage?: { code?: number; errorMessage?: string }[] | null } | null;
}

export interface EconEvent {
  date: string;
  time_et: string | null;
  country: string;
  event: string;
  actual: string | null;
  consensus: string | null;
  previous: string | null;
  importance: 1 | 2 | 3;
  release: string | null;
  seq: number;
}

export type ShiftSource = 'anchor' | 'anchor2' | 'neighbor' | 'prior' | 'empty';

export interface CalibratedDay {
  requestDate: string;
  /** Day offset of the response (events_date = requestDate + shift); null = unresolved. */
  shift: number | null;
  source: ShiftSource | null;
  eventsDate: string | null;
  events: EconEvent[];
  /** Raw rows in the response (0 for "No record found"). */
  nRows: number;
  nUs: number;
  /** Anchor votes seen: shift → count. */
  votes: Record<string, number>;
}

// ── Cleaning and time ────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

export function decodeEntities(s: string): string {
  return s
    .replace(/&(nbsp|amp|lt|gt|quot|apos|#39);/g, (m) => ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

/** A display value, or null for blanks / &nbsp;. */
export function cleanValue(s: string | null | undefined): string | null {
  if (s == null) return null;
  const v = decodeEntities(String(s)).replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  return v === '' || v === '-' ? null : v;
}

/**
 * Nasdaq's `gmt` (a fixed UTC−5 clock) on `day` → ET date and time. Non-clock
 * values ('All Day', '24H', 'Tentative') keep the day with no time.
 */
export function gmtToEt(day: string, gmt: string | null | undefined): { date: string; time: string | null } {
  const m = String(gmt ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { date: day, time: null };
  const [y, mo, d] = day.split('-').map(Number);
  const ms = Date.UTC(y, mo - 1, d, Number(m[1]) + 5, Number(m[2]));
  return etWallClock(ms);
}

// ── Classification ───────────────────────────────────────────────────────────

export interface ReleaseType {
  key: string;
  label: string;
  re: RegExp;
}

/** Major US releases (importance 3). Names as Nasdaq prints them (checked 2023–26). */
export const MAJOR_RELEASES: ReleaseType[] = [
  { key: 'CPI', label: 'CPI', re: /^(Core )?CPI$/i },
  { key: 'PPI', label: 'PPI', re: /^(Core )?PPI$/i },
  { key: 'NFP', label: 'Nonfarm Payrolls', re: /^Nonfarm Payrolls$/i },
  { key: 'PCE', label: 'PCE prices', re: /^(Core )?PCE Price Index$/i },
  { key: 'FOMC', label: 'FOMC decision', re: /^(Fed Interest Rate Decision|FOMC Statement)$/i },
  { key: 'GDP', label: 'GDP', re: /^GDP$/i },
  { key: 'RETAIL', label: 'Retail Sales', re: /^(Core )?Retail Sales$/i },
  { key: 'ISM_MFG', label: 'ISM Manufacturing', re: /^ISM Manufacturing PMI$/i },
  { key: 'ISM_SVC', label: 'ISM Services', re: /^ISM (Non-Manufacturing|Services) PMI$/i },
  { key: 'JOLTS', label: 'JOLTS', re: /^JOLTS? Job Openings$/i },
  { key: 'CLAIMS', label: 'Jobless Claims', re: /^Initial Jobless Claims$/i },
];

export const RELEASE_LABEL: Record<string, string> = Object.fromEntries(MAJOR_RELEASES.map((r) => [r.key, r.label]));

/** Notable US events (importance 2). */
const NOTABLE = [
  /Speaks$/i, /FOMC (Meeting Minutes|Press Conference|Economic Projections)/i, /^ADP Nonfarm Employment/i,
  /^(Michigan|UoM|University of Michigan) Consumer (Sentiment|Expectations)/i, /^Michigan (1|5)-Year Inflation/i,
  /^CB Consumer Confidence/i, /^Durable Goods Orders$/i, /^Core Durable Goods Orders$/i,
  /^Housing Starts$/i, /^Building Permits$/i, /^New Home Sales$/i, /^Existing Home Sales$/i, /^Pending Home Sales$/i,
  /^S&P Global (Manufacturing|Services|Composite) PMI$/i, /^Philadelphia Fed Manufacturing Index$/i, /^NY Empire State Manufacturing Index$/i,
  /^Industrial Production$/i, /^Unemployment Rate$/i, /^Average Hourly Earnings$/i, /^Crude Oil Inventories$/i,
  /^(10|20|30)-Year (Note|Bond) Auction$/i, /^Trade Balance$/i, /^Personal (Income|Spending)$/i, /^Chicago PMI$/i,
  /^Import Price Index$/i, /^Employment Cost Index$/i, /^Nonfarm Productivity$/i, /^Unit Labor Costs$/i,
];

export const US = 'United States';

export function classify(country: string, event: string): { importance: 1 | 2 | 3; release: string | null } {
  if (country !== US) return { importance: 1, release: null };
  const major = MAJOR_RELEASES.find((r) => r.re.test(event));
  if (major) return { importance: 3, release: major.key };
  if (NOTABLE.some((re) => re.test(event))) return { importance: 2, release: null };
  return { importance: 1, release: null };
}

// ── Calibration ──────────────────────────────────────────────────────────────

/**
 * Federal business day: an NYSE business day that isn't Columbus Day or
 * Veterans Day (observed) — the bond-market / federal holidays on which
 * Treasury auctions and EIA data move but stocks trade.
 */
export function isFederalBusinessDay(ymd: string): boolean {
  if (!isBusinessDay(ymd)) return false;
  const y = Number(ymd.slice(0, 4));
  if (ymd === nthWeekday(y, 10, 1, 2)) return false; // Columbus Day
  const vet = `${y}-11-11`;
  const vd = dow(vet);
  const vetObserved = vd === 6 ? addDays(vet, -1) : vd === 0 ? addDays(vet, 1) : vet;
  return ymd !== vetObserved;
}

/** The weekday-`d` date in the Sunday-to-Saturday week of `ymd`. */
const sameWeek = (ymd: string, d: number) => addDays(ymd, d - dow(ymd));
/** Monday–Friday of the week are all NYSE and federal business days. */
const cleanWeek = (ymd: string) => [1, 2, 3, 4, 5].every((d) => isFederalBusinessDay(sameWeek(ymd, d)));

/** Where a weekly release lands in a week: on its weekday, or moved by a holiday. */
type AnchorRule = (eventsDate: string) => boolean;
/** Weekday d, or the next federal business day when that's a holiday (bill auctions after a Monday holiday → Tuesday). */
const slipsLater = (d: number): AnchorRule => (e) => {
  let a = sameWeek(e, d);
  while (!isFederalBusinessDay(a)) a = addDays(a, 1);
  return e === a;
};
/** Weekday d, or the federal business day before when that's a holiday (claims in Thanksgiving week → Wednesday). */
const slipsEarlier = (d: number): AnchorRule => (e) => {
  let a = sameWeek(e, d);
  while (!isFederalBusinessDay(a)) a = addDays(a, -1);
  return e === a;
};
/**
 * MBA mortgage applications: Wednesday. When that Wednesday is an NYSE holiday
 * it has printed on the holiday (Juneteenth 2024), the day after (New Year
 * 2025) or later in the week (Christmas 2024), so it votes for nothing then.
 * It prints on Veterans Day.
 */
const mba: AnchorRule = (e) => dow(e) === 3 && isBusinessDay(e);
/** NFIB: a Tuesday release; no vote when that Tuesday is a holiday. */
const nfib: AnchorRule = (e) => dow(e) === 2 && isBusinessDay(e);
/** Redbook: Tuesday, Wednesday when Monday is an NYSE holiday (MLK, Presidents, Memorial, Labor Day, a Monday Christmas). */
const redbook: AnchorRule = (e) => {
  const mon = sameWeek(e, 1);
  const day = isBusinessDay(mon) ? sameWeek(e, 2) : sameWeek(e, 3);
  return e === day && isBusinessDay(e);
};
/**
 * EIA crude inventories: Wednesday; Thursday after a Monday or Tuesday
 * federal holiday. No vote when Wednesday itself is a holiday (Christmas 2024
 * → Friday, New Year 2025 → Thursday). It has also printed on a Monday after
 * a Thursday Christmas (2025-12-29): that one vote is outweighed.
 */
const eiaCrude: AnchorRule = (e) => {
  const wed = sameWeek(e, 3);
  if (!isFederalBusinessDay(wed)) return false;
  const late = [1, 2].some((d) => !isFederalBusinessDay(sameWeek(e, d)));
  return e === (late ? sameWeek(e, 4) : wed);
};
/** Baker Hughes rig count: Friday in a week without holidays; Wednesday in Thanksgiving week; otherwise no vote (it moves around). */
const rigCount: AnchorRule = (e) => {
  const thu = sameWeek(e, 4);
  if (thu.slice(5, 7) === '11' && !isBusinessDay(thu)) return e === sameWeek(e, 3);
  return cleanWeek(e) && dow(e) === 5;
};
/** A "United States - <holiday>" row sits on the holiday (observed date): a weekday that isn't a federal business day. */
const holidayRow: AnchorRule = (e) => dow(e) >= 1 && dow(e) <= 5 && !isFederalBusinessDay(e);

interface Anchor { key: string; re: RegExp; on: AnchorRule; weight: number }

/** Weekday anchors: weekly US releases whose day is known (holiday moves included). Weight 2. */
export const PRIMARY_ANCHORS: Anchor[] = [
  { key: 'mba', re: /^MBA Mortgage Applications$/i, on: mba, weight: 2 },
  { key: 'nfib', re: /^NFIB Small Business Optimism$/i, on: nfib, weight: 2 },
  { key: 'redbook', re: /^Redbook$/i, on: redbook, weight: 2 },
  { key: 'bills', re: /^[36]-Month Bill Auction$/i, on: slipsLater(1), weight: 2 },
  // Nasdaq's holiday rows ("United States - Christmas"); the early-close rows are not holidays.
  { key: 'holiday', re: /^United States - (?!.*early close)/i, on: holidayRow, weight: 2 },
];
/** Releases that move more around holidays. Weight 1: they settle a response no primary anchor speaks for, or break a tie. */
export const SECONDARY_ANCHORS: Anchor[] = [
  { key: 'claims', re: /^Initial Jobless Claims$/i, on: slipsEarlier(4), weight: 1 },
  { key: 'crude', re: /^Crude Oil Inventories$/i, on: eiaCrude, weight: 1 },
  // Nasdaq: 'U.S. Baker Hughes Oil Rig Count' / '… Total Rig Count'.
  { key: 'rigs', re: /^(U\.S\. )?Baker Hughes (Oil |Total )?Rig Count$/i, on: rigCount, weight: 1 },
];

/**
 * The day shift a response's anchors vote for; null when there are none or
 * the top two tie. Every anchor type votes once, primary ones with weight 2
 * and secondary ones with 1, for each shift in −3…+3 that puts it on its day
 * (normally exactly one). Until 2026-11-20 a lone primary anchor outranked
 * agreeing secondary ones: MBA printed on Thursday 2025-01-02 after the New
 * Year holiday, so date=2025-01-03 read −2 though the claims and EIA crude
 * beside it both said −1. 'anchor' when a primary anchor voted for the
 * winner, 'anchor2' when only secondary ones did.
 */
export function inferShift(requestDate: string, rows: NasdaqEconRow[]): { shift: number | null; source: 'anchor' | 'anchor2' | null; votes: Record<string, number> } {
  const us = rows.filter((r) => cleanValue(r.country) === US);
  const anchors = [...PRIMARY_ANCHORS, ...SECONDARY_ANCHORS];
  const votes: Record<string, number> = {};
  const primaryFor = new Set<number>();
  const seen = new Set<string>();
  for (const r of us) {
    const name = cleanValue(r.eventName) ?? '';
    const a = anchors.find((x) => x.re.test(name));
    if (!a || seen.has(a.key)) continue;
    seen.add(a.key);
    for (let s = -3; s <= 3; s++) {
      if (!a.on(addDays(requestDate, s))) continue;
      votes[String(s)] = (votes[String(s)] ?? 0) + a.weight;
      if (a.weight > 1) primaryFor.add(s);
    }
  }
  const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0 || (ranked.length > 1 && ranked[0][1] === ranked[1][1])) return { shift: null, source: null, votes };
  const shift = Number(ranked[0][0]);
  return { shift, source: primaryFor.has(shift) ? 'anchor' : 'anchor2', votes };
}

/** Rows of a response in a form the parser takes; throws on a non-200 status. */
export function responseRows(json: NasdaqEconResponse): NasdaqEconRow[] {
  const code = json?.status?.rCode;
  if (code != null && code !== 200) throw new Error(`Nasdaq rCode ${code}`);
  return json?.data?.rows ?? [];
}

/** Events of a response on its calibrated day. */
export function eventsOf(rows: NasdaqEconRow[], eventsDate: string): EconEvent[] {
  return rows
    .map((r, seq) => {
      const country = cleanValue(r.country);
      const event = cleanValue(r.eventName);
      if (!country || !event) return null;
      const { date, time } = gmtToEt(eventsDate, r.gmt);
      return {
        date,
        time_et: time,
        country,
        event,
        actual: cleanValue(r.actual),
        consensus: cleanValue(r.consensus),
        previous: cleanValue(r.previous),
        ...classify(country, event),
        seq,
      } as EconEvent;
    })
    .filter((e): e is EconEvent => e != null);
}

/**
 * Calibrate one response. `neighborShift` is the shift of the nearest
 * calibrated request (used only when the response has events but no anchor);
 * `priorShift` (forward requests only) the shift the latest anchored requests
 * agree on, used when there's no neighbour either.
 */
export function calibrate(requestDate: string, json: NasdaqEconResponse, neighborShift: number | null, priorShift: number | null = null): CalibratedDay {
  const rows = responseRows(json);
  const nUs = rows.filter((r) => cleanValue(r.country) === US).length;
  if (rows.length === 0) {
    return { requestDate, shift: null, source: 'empty', eventsDate: null, events: [], nRows: 0, nUs: 0, votes: {} };
  }
  const inf = inferShift(requestDate, rows);
  let shift = inf.shift;
  let source: ShiftSource | null = inf.source;
  if (shift == null && neighborShift != null) { shift = neighborShift; source = 'neighbor'; }
  if (shift == null && priorShift != null) { shift = priorShift; source = 'prior'; }
  if (shift == null) {
    return { requestDate, shift: null, source: null, eventsDate: null, events: [], nRows: rows.length, nUs, votes: inf.votes };
  }
  const eventsDate = addDays(requestDate, shift);
  return { requestDate, shift, source, eventsDate, events: eventsOf(rows, eventsDate), nRows: rows.length, nUs, votes: inf.votes };
}

// ── Storage ──────────────────────────────────────────────────────────────────

export interface EconDayRow {
  date: string;
  events_date: string | null;
  fetched_at: string;
  shift_applied: number | null;
  shift_source: ShiftSource | null;
  n_events: number;
  n_us: number;
  /** "No record found" answers in a row (0 once a response has rows). */
  empty_tries?: number;
}

/** How far a calibration is trusted when two requests claim the same day. */
const RANK: Record<string, number> = { anchor: 3, anchor2: 2, neighbor: 1, prior: 0 };

/** A response's event names (its US ones, else all), to tell a repeated response from a conflicting one. */
function nameSet(events: { country: string; event: string }[]): Set<string> {
  const us = events.filter((e) => e.country === US);
  return new Set((us.length ? us : events).map((e) => e.event.toLowerCase()));
}

/** Jaccard overlap ≥ 0.8: the same day's list (rows get added as a day nears). */
export function sameDayList(a: { country: string; event: string }[], b: { country: string; event: string }[]): boolean {
  const x = nameSet(a);
  const y = nameSet(b);
  if (x.size === 0 && y.size === 0) return true;
  let inter = 0;
  for (const n of x) if (y.has(n)) inter++;
  return inter / (x.size + y.size - inter) >= 0.8;
}

export type StoreOutcome = 'stored' | 'duplicate' | 'conflict' | 'kept';

/**
 * Store one calibrated request, replacing what it stored before. When another
 * request already holds events on the same day:
 *   - the same list (Nasdaq does return one day for two consecutive dates —
 *     2024-10-24/25, 2025-09-03/04): this copy replaces it and the other
 *     request keeps its shift with no events of its own ('duplicate');
 *   - a different list from a less trusted calibration: that request is
 *     cleared and refetched ('stored');
 *   - a different list from an equally or more trusted one: it stays, and this
 *     request is stored unresolved, to be refetched ('conflict').
 * Until 2026-11-20 the second request simply deleted the first one's events,
 * and the stored-day check then refetched both on every run.
 *
 * A "No record found" answer never replaces a list an earlier answer stored
 * ('kept'): on 2026-11-20 at 18:42Z Nasdaq answered half of the forward
 * window that way, minutes after returning those days in full.
 */
export function storeCalibrated(db: Database.Database, day: CalibratedDay, fetchedAt = new Date().toISOString()): StoreOutcome {
  if (day.source === 'empty') {
    const prev = db.prepare('SELECT shift_source AS s FROM econ_days WHERE date = ?').get(day.requestDate) as { s: string | null } | undefined;
    if (prev?.s && prev.s !== 'empty') return 'kept';
  }
  let outcome: StoreOutcome = 'stored';
  db.transaction(() => {
    db.prepare('DELETE FROM econ_events WHERE source_date = ?').run(day.requestDate);
    let store = day;
    if (day.eventsDate && day.events.length) {
      const owners = db.prepare('SELECT DISTINCT source_date AS d FROM econ_events WHERE src_day = ? AND source_date != ?')
        .all(day.eventsDate, day.requestDate) as { d: string }[];
      for (const { d: owner } of owners) {
        const ownerSource = (db.prepare('SELECT shift_source AS s FROM econ_days WHERE date = ?').get(owner) as { s: string | null } | undefined)?.s ?? null;
        const ownerEvents = db.prepare('SELECT country, event FROM econ_events WHERE source_date = ?').all(owner) as { country: string; event: string }[];
        const dup = sameDayList(ownerEvents, day.events);
        if (dup || (RANK[day.source ?? ''] ?? -1) > (RANK[ownerSource ?? ''] ?? -1)) {
          db.prepare('DELETE FROM econ_events WHERE source_date = ?').run(owner);
          if (dup) {
            db.prepare('UPDATE econ_days SET n_events = 0 WHERE date = ?').run(owner);
            outcome = 'duplicate';
          } else {
            db.prepare('UPDATE econ_days SET shift_applied = NULL, shift_source = NULL, events_date = NULL, n_events = 0 WHERE date = ?').run(owner);
          }
        } else {
          store = { ...day, shift: null, source: null, eventsDate: null, events: [] };
          outcome = 'conflict';
          break;
        }
      }
    }
    const ins = db.prepare(`
      INSERT INTO econ_events (date, time_et, country, event, actual, consensus, previous, importance, release, source_date, src_day, seq)
      VALUES (@date, @time_et, @country, @event, @actual, @consensus, @previous, @importance, @release, @source_date, @src_day, @seq)
    `);
    for (const e of store.events) ins.run({ ...e, source_date: store.requestDate, src_day: store.eventsDate });
    const prevTries = (db.prepare('SELECT empty_tries AS t FROM econ_days WHERE date = ?').get(store.requestDate) as { t: number } | undefined)?.t ?? 0;
    db.prepare(`
      INSERT INTO econ_days (date, events_date, fetched_at, shift_applied, shift_source, n_events, n_us, empty_tries)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET events_date = excluded.events_date, fetched_at = excluded.fetched_at,
        shift_applied = excluded.shift_applied, shift_source = excluded.shift_source,
        n_events = excluded.n_events, n_us = excluded.n_us, empty_tries = excluded.empty_tries
    `).run(store.requestDate, store.eventsDate, fetchedAt, store.shift, store.source, store.events.length, store.nUs,
      store.source === 'empty' ? prevTries + 1 : 0);
  })();
  rangeCache = null;
  return outcome;
}

/**
 * Shift of the nearest request within 7 days calibrated from its own anchors.
 * When the nearest ones disagree (equally far, different shifts — Nasdaq's
 * offset does change for a few days at a time), the majority of every
 * anchored request within the week decides; a tie is null.
 */
export function neighborShift(db: Database.Database, requestDate: string): number | null {
  const rows = db.prepare(`
    SELECT shift_applied AS s, ABS(julianday(date) - julianday(?)) AS dist FROM econ_days
    WHERE shift_source IN ('anchor', 'anchor2') AND shift_applied IS NOT NULL
      AND ABS(julianday(date) - julianday(?)) <= 7
    ORDER BY dist
  `).all(requestDate, requestDate) as { s: number; dist: number }[];
  if (rows.length === 0) return null;
  const nearest = rows.filter((r) => r.dist === rows[0].dist);
  if (nearest.every((r) => r.s === nearest[0].s)) return nearest[0].s;
  const tally = new Map<number, number>();
  for (const r of rows) tally.set(r.s, (tally.get(r.s) ?? 0) + 1);
  const ranked = [...tally].sort((a, b) => b[1] - a[1]);
  return ranked.length > 1 && ranked[0][1] === ranked[1][1] ? null : ranked[0][0];
}

/**
 * For the forward window only: the shift of the latest `n` anchored requests
 * up to `requestDate` when they all agree. Dates 8–14 days out carry no weekly
 * anchor (Nasdaq doesn't list them that far ahead) and often no anchored
 * request within a week — on 2026-11-20 that left Nonfarm Payrolls (12-04)
 * and ISM Services (12-03) unresolved. Stored as 'prior', never final, so the
 * next run's refetch replaces it once anchors appear.
 */
export function priorShift(db: Database.Database, requestDate: string, n = 5): number | null {
  const rows = db.prepare(`
    SELECT shift_applied AS s FROM econ_days
    WHERE shift_source IN ('anchor', 'anchor2') AND shift_applied IS NOT NULL AND date <= ?
    ORDER BY date DESC LIMIT ?
  `).all(requestDate, n) as { s: number }[];
  return rows.length === n && rows.every((r) => r.s === rows[0].s) ? rows[0].s : null;
}

export function knownDays(db: Database.Database): Map<string, EconDayRow> {
  const rows = db.prepare('SELECT * FROM econ_days').all() as EconDayRow[];
  return new Map(rows.map((r) => [r.date, r]));
}

/**
 * Re-run the calibration over what's stored (each request's US event names
 * are kept), so a rule change corrects days fetched under the old rules
 * without refetching the rest: an anchored day whose anchors now say a
 * different shift — or a neighbour-calibrated day whose nearest anchored
 * request now says a different one — loses its events and goes back to
 * unresolved, which the next run refetches. A request whose events vanished
 * without the duplicate bookkeeping (stored before it existed) is reset too.
 * A request whose events live under a duplicate (n_events 0) has nothing to
 * re-check. Returns the requests reset.
 */
export function recalibrateStored(db: Database.Database): string[] {
  const reset: string[] = [];
  const names = db.prepare('SELECT event FROM econ_events WHERE source_date = ? AND country = ?');
  const clear = db.transaction((date: string) => {
    db.prepare('DELETE FROM econ_events WHERE source_date = ?').run(date);
    db.prepare('UPDATE econ_days SET shift_applied = NULL, shift_source = NULL, events_date = NULL, n_events = 0 WHERE date = ?').run(date);
  });
  const count = db.prepare('SELECT COUNT(*) AS n FROM econ_events WHERE source_date = ?');
  const rows = db.prepare(`SELECT date, shift_applied, shift_source, n_events FROM econ_days WHERE shift_source IN ('anchor', 'anchor2', 'neighbor') ORDER BY date`).all() as
    { date: string; shift_applied: number; shift_source: ShiftSource; n_events: number }[];
  const stored = (r: { date: string }) => (count.get(r.date) as { n: number }).n;
  for (const r of rows.filter((x) => x.shift_source !== 'neighbor')) {
    const n = stored(r);
    if (n === 0) {
      if (r.n_events > 0) { clear(r.date); reset.push(r.date); }
      continue;
    }
    const evs = (names.all(r.date, US) as { event: string }[]).map((e) => ({ country: US, eventName: e.event }));
    if (inferShift(r.date, evs).shift !== r.shift_applied) { clear(r.date); reset.push(r.date); }
  }
  for (const r of rows.filter((x) => x.shift_source === 'neighbor')) {
    const lost = r.n_events > 0 && stored(r) === 0;
    if (lost || neighborShift(db, r.date) !== r.shift_applied) { clear(r.date); reset.push(r.date); }
  }
  if (reset.length) rangeCache = null;
  return reset;
}

// ── Planning and fetching ────────────────────────────────────────────────────

export const BACKFILL_START = '2023-09-01';
export const FORWARD_DAYS = 14;
/** Pause between requests: at most one every 2 s. */
export const GAP_MS = 2_000;
const MAX_CONSECUTIVE_FAILS = 5;
/** "No record found" this many times in a row on a weekday request: taken as truly empty. */
export const EMPTY_TRIES = 3;

/**
 * True once a stored request can't change any more (fetched after its day was
 * over). Unresolved and 'prior' rows never are. An empty answer is final for a
 * Sunday or Monday request (Saturday's / Sunday's events at the usual −1), or
 * after EMPTY_TRIES empty answers: date=2026-11-17 came back empty once and
 * returned Monday's 61 rows on the next try.
 */
export function isFinal(row: EconDayRow): boolean {
  if (row.shift_source == null || row.shift_source === 'prior') return false;
  const day = row.events_date ?? row.date;
  // The day is over by 6 AM UTC the next day (1–2 AM ET).
  const over = row.fetched_at >= `${addDays(day, 1)}T06:00:00`;
  if (row.shift_source === 'empty') {
    const w = dow(row.date);
    return over && (w === 0 || w === 1 || (row.empty_tries ?? 0) >= EMPTY_TRIES);
  }
  return over;
}

/**
 * Requests for one run: the forward window (today−1 … today+15, which covers
 * the next 14 days at any shift of −1…+1) every time, then the backfill —
 * every older date not stored yet or not final — newest first.
 */
export function planRequests(today: string, known: Map<string, EconDayRow>, start = BACKFILL_START, forwardDays = FORWARD_DAYS): { forward: string[]; backfill: string[] } {
  const forward: string[] = [];
  for (let i = -1; i <= forwardDays + 1; i++) forward.push(addDays(today, i));
  const backfill: string[] = [];
  for (let d = addDays(today, -2); d >= start; d = addDays(d, -1)) {
    const k = known.get(d);
    if (!k || !isFinal(k)) backfill.push(d);
  }
  return { forward, backfill };
}

export type EconFetcher = (date: string) => Promise<NasdaqEconResponse>;

export const nasdaqEconFetcher: EconFetcher = (date) =>
  nasdaqGet<NasdaqEconResponse>(`/calendar/economicevents?date=${date}`, 30_000);

export interface EconStatus {
  running: boolean;
  lastRunAt: string | null;
  lastDoneAt: string | null;
  lastForwardDate: string | null;
  fetchedThisRun: number;
  pending: number;
  backfillRemaining: number | null;
  daysStored: number;
  eventsStored: number;
  shifts: Record<string, number>;
  lastShift: { date: string; shift: number; source: string } | null;
  lastError: string | null;
}

const status: EconStatus = {
  running: false, lastRunAt: null, lastDoneAt: null, lastForwardDate: null, fetchedThisRun: 0, pending: 0,
  backfillRemaining: null, daysStored: 0, eventsStored: 0, shifts: {}, lastShift: null, lastError: null,
};

export function econStatus(): EconStatus {
  try {
    const db = calendarDb();
    status.daysStored = (db.prepare('SELECT COUNT(*) AS n FROM econ_days').get() as { n: number }).n;
    status.eventsStored = (db.prepare('SELECT COUNT(*) AS n FROM econ_events').get() as { n: number }).n;
    const rows = db.prepare(`SELECT COALESCE(shift_source, 'unresolved') || ':' || COALESCE(shift_applied, '') AS k, COUNT(*) AS n FROM econ_days GROUP BY k`).all() as { k: string; n: number }[];
    status.shifts = Object.fromEntries(rows.map((r) => [r.k, r.n]));
  } catch { /* DB not ready */ }
  return { ...status };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fetch, calibrate and store one requested date (`forward`: in the forward window, where 'prior' may calibrate it). */
export async function fetchAndStore(
  db: Database.Database,
  date: string,
  fetcher: EconFetcher,
  forward = false,
  /** Ask once more after this pause when a Tuesday–Saturday request comes back empty (null: don't). */
  retryEmptyMs: number | null = null,
): Promise<CalibratedDay> {
  const once = async () => calibrate(date, await fetcher(date), neighborShift(db, date), forward ? priorShift(db, date) : null);
  let day = await once();
  const w = dow(date);
  if (day.source === 'empty' && retryEmptyMs != null && w !== 0 && w !== 1) {
    if (retryEmptyMs > 0) await sleep(retryEmptyMs);
    day = await once();
  }
  storeCalibrated(db, day);
  if (day.shift != null && (day.source === 'anchor' || day.source === 'anchor2')) {
    status.lastShift = { date, shift: day.shift, source: day.source };
  }
  return day;
}

/**
 * One run: the forward window, then (unless `forwardOnly`) the backfill.
 * Stops after repeated failures; the next run resumes where this one stopped.
 */
export async function refreshEcon(opts: {
  today: string;
  fetcher?: EconFetcher;
  gapMs?: number;
  forwardOnly?: boolean;
  db?: Database.Database;
}): Promise<{ fetched: number; failed: number } | null> {
  if (status.running) return null;
  status.running = true;
  status.lastRunAt = new Date().toISOString();
  status.fetchedThisRun = 0;
  const db = opts.db ?? calendarDb();
  const fetcher = opts.fetcher ?? nasdaqEconFetcher;
  const gap = opts.gapMs ?? GAP_MS;
  let fetched = 0, failed = 0, streak = 0;
  try {
    const reset = recalibrateStored(db);
    if (reset.length) console.log(`[calendar] econ: ${reset.length} stored day(s) disagree with the current calibration; refetching (${reset.slice(0, 5).join(', ')}${reset.length > 5 ? ', …' : ''})`);
    const plan = planRequests(opts.today, knownDays(db));
    const list = opts.forwardOnly ? plan.forward : [...plan.forward, ...plan.backfill];
    status.pending = list.length;
    status.backfillRemaining = plan.backfill.length;
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      try {
        await fetchAndStore(db, d, fetcher, i < plan.forward.length, gap * 2);
        fetched++;
        streak = 0;
        status.fetchedThisRun = fetched;
      } catch (err) {
        failed++;
        status.lastError = `${d}: ${String(err)}`;
        if (++streak >= MAX_CONSECUTIVE_FAILS) {
          console.warn(`[calendar] econ: ${streak} failures in a row, stopping until the next run (${status.lastError})`);
          break;
        }
      }
      status.pending--;
      if (i >= plan.forward.length && status.backfillRemaining) status.backfillRemaining--;
      if (i === plan.forward.length - 1) status.lastForwardDate = opts.today;
      if (i < list.length - 1 && gap > 0) await sleep(gap);
    }
    if (list.length && fetched >= plan.forward.length) status.lastForwardDate = opts.today;
    status.lastDoneAt = new Date().toISOString();
    if (fetched) console.log(`[calendar] econ: ${fetched} day(s) fetched${failed ? `, ${failed} failed` : ''}`);
    return { fetched, failed };
  } finally {
    status.running = false;
  }
}

// ── Queries ──────────────────────────────────────────────────────────────────

export interface EconEventRow extends EconEvent {
  id: number;
}

export function econEvents(from: string, to: string, opts: { usOnly?: boolean; minImportance?: number } = {}): EconEventRow[] {
  const db = calendarDb();
  const where = ['date >= ?', 'date <= ?'];
  const args: (string | number)[] = [from, to];
  if (opts.usOnly) { where.push('country = ?'); args.push(US); }
  if (opts.minImportance) { where.push('importance >= ?'); args.push(opts.minImportance); }
  return db.prepare(`
    SELECT id, date, time_et, country, event, actual, consensus, previous, importance, release, seq
    FROM econ_events WHERE ${where.join(' AND ')}
    ORDER BY date, COALESCE(time_et, ''), country, seq
  `).all(...args) as EconEventRow[];
}

/** '08:30' → '8:30 AM'. */
export function clock12(time: string | null): string {
  if (!time) return 'All day';
  const [h, m] = time.split(':').map(Number);
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${ampm}`;
}

/** Latest FOMC rate decision (decimal), for option repricing; null when none stored. */
export function latestFedRate(asOf: string): { rate: number; date: string } | null {
  try {
    const row = calendarDb().prepare(`
      SELECT date, actual FROM econ_events
      WHERE country = ? AND event = 'Fed Interest Rate Decision' AND actual IS NOT NULL AND date <= ?
      ORDER BY date DESC LIMIT 1
    `).get(US, asOf) as { date: string; actual: string } | undefined;
    if (!row) return null;
    const v = Number(row.actual.replace(/[%\s]/g, ''));
    return Number.isFinite(v) && v >= 0 && v < 25 ? { rate: v / 100, date: row.date } : null;
  } catch {
    return null;
  }
}

// ── Release-day ranges ───────────────────────────────────────────────────────

export interface RangeBar { date: string; high: number; low: number; close: number }

/** Wilder ATR14 per bar (seeded with the SMA of the first 14 true ranges); null before that. */
export function atr14(bars: RangeBar[], n = 14): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  let atr: number | null = null;
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const tr = i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close));
    if (i < n) {
      sum += tr;
      if (i === n - 1) { atr = sum / n; out[i] = atr; }
      continue;
    }
    atr = ((atr as number) * (n - 1) + tr) / n;
    out[i] = atr;
  }
  return out;
}

/** Median (two middles averaged); null for an empty list. */
export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Root families the ranges and the heat line cover: bars symbol + members. */
export const RANGE_FAMILIES: { family: string; bars: string; members: string[] }[] = [
  { family: 'NQ', bars: '/NQ', members: ['/NQ', '/MNQ'] },
  { family: 'ES', bars: '/ES', members: ['/ES', '/MES'] },
  { family: 'GC', bars: '/GC', members: ['/GC', '/MGC'] },
  { family: 'SI', bars: '/SI', members: ['/SI', '/SIL'] },
];

export function familyOf(futuresSymbol: string): string | null {
  let root: string;
  try { root = canonicalFuturesRoot(futuresSymbol); } catch { return null; }
  return RANGE_FAMILIES.find((f) => f.members.includes(root))?.family ?? null;
}

export interface FamilyRangeStat {
  family: string;
  nRelease: number;
  nOther: number;
  /** Median high−low ÷ prior close's ATR14. */
  atrRelease: number | null;
  atrOther: number | null;
  /** atrRelease ÷ atrOther. */
  ratio: number | null;
}

export interface ReleaseRangeTable {
  asOf: string;
  /** Sessions with econ coverage that the stats drew on. */
  coveredSessions: number;
  coverageFrom: string | null;
  coverageTo: string | null;
  /** Latest ATR14 in points and the base contract's point value, per family. */
  atrNow: Record<string, { atr: number | null; date: string | null; pointValue: number }>;
  releases: { release: string; label: string; families: FamilyRangeStat[] }[];
}

/**
 * Pure: per release type and family, the median range on release days vs on
 * covered days with no major release. A day counts only when the econ data
 * covers it (`covered`) and the bar has a prior-close ATR.
 */
export function releaseRangeStats(
  barsByFamily: Map<string, RangeBar[]>,
  releaseDates: Map<string, Set<string>>,
  covered: Set<string>,
): Omit<ReleaseRangeTable, 'asOf' | 'coverageFrom' | 'coverageTo'> {
  const anyRelease = new Set<string>();
  for (const s of releaseDates.values()) for (const d of s) anyRelease.add(d);
  const atrNow: ReleaseRangeTable['atrNow'] = {};
  const unitsByFamily = new Map<string, { date: string; units: number }[]>();
  let coveredSessions = 0;
  for (const f of RANGE_FAMILIES) {
    const bars = barsByFamily.get(f.family) ?? [];
    const atr = atr14(bars);
    const units: { date: string; units: number }[] = [];
    for (let i = 1; i < bars.length; i++) {
      const prev = atr[i - 1];
      if (prev == null || !(prev > 0) || !covered.has(bars[i].date)) continue;
      units.push({ date: bars[i].date, units: (bars[i].high - bars[i].low) / prev });
    }
    coveredSessions = Math.max(coveredSessions, units.length);
    unitsByFamily.set(f.family, units);
    const last = atr.length ? atr[atr.length - 1] : null;
    atrNow[f.family] = {
      atr: last,
      date: bars.length ? bars[bars.length - 1].date : null,
      pointValue: FUTURES_MULTIPLIERS[f.bars]?.multiplier ?? 1,
    };
  }
  const releases = MAJOR_RELEASES.map((r) => {
    const dates = releaseDates.get(r.key) ?? new Set<string>();
    return {
      release: r.key,
      label: r.label,
      families: RANGE_FAMILIES.map((f) => {
        const units = unitsByFamily.get(f.family) ?? [];
        const rel = units.filter((u) => dates.has(u.date)).map((u) => u.units);
        const oth = units.filter((u) => !anyRelease.has(u.date)).map((u) => u.units);
        const a = median(rel);
        const b = median(oth);
        return {
          family: f.family,
          nRelease: rel.length,
          nOther: oth.length,
          atrRelease: a,
          atrOther: b,
          ratio: a != null && b != null && b > 0 ? a / b : null,
        };
      }),
    };
  });
  return { coveredSessions, atrNow, releases };
}

let rangeCache: { at: number; table: ReleaseRangeTable } | null = null;
const RANGE_TTL_MS = 60 * 60_000;

/** The release-range table from idea_bars + econ_events, cached for an hour. */
export function getReleaseRanges(force = false): ReleaseRangeTable {
  if (!force && rangeCache && Date.now() - rangeCache.at < RANGE_TTL_MS) return rangeCache.table;
  const db = calendarDb();
  const releaseDates = new Map<string, Set<string>>();
  const rows = db.prepare(`SELECT DISTINCT release, date FROM econ_events WHERE release IS NOT NULL AND country = ?`).all(US) as { release: string; date: string }[];
  for (const r of rows) (releaseDates.get(r.release) ?? releaseDates.set(r.release, new Set()).get(r.release)!).add(r.date);
  // Covered = a day some request's response was calibrated onto (or an empty Saturday).
  const cov = db.prepare(`SELECT DISTINCT events_date AS d FROM econ_days WHERE events_date IS NOT NULL`).all() as { d: string }[];
  const covered = new Set(cov.map((r) => r.d));
  const barsByFamily = new Map<string, RangeBar[]>();
  for (const f of RANGE_FAMILIES) barsByFamily.set(f.family, getBars(f.bars, 2000));
  const stats = releaseRangeStats(barsByFamily, releaseDates, covered);
  const sorted = [...covered].sort();
  const table: ReleaseRangeTable = {
    asOf: new Date().toISOString(),
    coverageFrom: sorted[0] ?? null,
    coverageTo: sorted[sorted.length - 1] ?? null,
    ...stats,
  };
  rangeCache = { at: Date.now(), table };
  return table;
}

/** Net point value held per family: Σ signed qty × multiplier over the family's futures. */
export function familySizes(positions: UnifiedPosition[]): Record<string, { pointValue: number; contracts: string[] }> {
  const out: Record<string, { pointValue: number; contracts: string[] }> = {};
  for (const f of RANGE_FAMILIES) out[f.family] = { pointValue: 0, contracts: [] };
  for (const p of positions) {
    if (p.assetType !== 'future') continue;
    const fam = familyOf(p.symbol);
    if (!fam) continue;
    const mult = p.contractMultiplier ?? FUTURES_MULTIPLIERS[canonicalFuturesRoot(p.symbol)]?.multiplier ?? 1;
    out[fam].pointValue += p.quantity * mult;
    out[fam].contracts.push(`${p.quantity > 0 ? '+' : ''}${p.quantity} ${p.symbol}`);
  }
  return out;
}

/** Typical release-day range in $ on a net point value: median ATR units × ATR now × |point value|. */
export function dollarsOnSize(table: ReleaseRangeTable, release: string, family: string, pointValue: number): number | null {
  const stat = table.releases.find((r) => r.release === release)?.families.find((f) => f.family === family);
  const atr = table.atrNow[family]?.atr;
  if (!stat || stat.atrRelease == null || atr == null) return null;
  return stat.atrRelease * atr * Math.abs(pointValue);
}
