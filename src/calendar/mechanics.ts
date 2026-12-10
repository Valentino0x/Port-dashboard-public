/**
 * Market mechanics calendar (pure): the dates that move liquidity and force
 * decisions, independent of any data feed.
 *
 *   Monthly OPEX       3rd Friday; the business day before when that Friday is a holiday
 *                      (Juneteenth 2026-06-19 → Thu 06-18; 2027-06-18 observed → Thu 06-17).
 *   Quad witching      the March / June / September / December OPEX.
 *   VIX expiry         the Wednesday 30 days before the NEXT month's SPX expiry (3rd Friday;
 *                      when that Friday is a holiday, 30 days before the business day before
 *                      it — May 2026 → Tue 05-19); a holiday Wednesday → the business day before.
 *   Index rebalances   S&P 500 and Nasdaq-100 quarterly rebalances take effect after the close
 *                      of the quad-witching Friday (Nasdaq-100's annual reconstitution is the
 *                      December one).
 *   Russell recon      June: 4th Friday (2026-06-26, LSEG's 2026 schedule); December, semi-annual
 *                      from 2026: 2nd Friday (2026-12-11, LSEG notice of 2026-11-13). Both
 *                      effective after the close.
 *   Holidays           NYSE full closures by rule, unioned with src/util/market-hours.ts's list
 *                      (read, never edited) so the two can't disagree for 2026–27.
 *
 * Futures first notice (FND) / last trade (LTD) for held contracts, by root:
 *   COMEX GC MGC SI SIL HG   FND = last business day of the month before delivery;
 *                            LTD = 3rd-last business day of the delivery month
 *                            (GCZ26 11-30 / 12-29, SIH27 02-26-27 / 03-29-27 per Barchart/CME).
 *   CBOT ZN ZB               FND = same; LTD = 7th business day before the month's last
 *                            business day (ZNZ26 11-30 / 12-21). ZT ZF: LTD = last business day.
 *   CME ES MES NQ MNQ RTY M2K YM MYM  cash-settled: no FND; LTD = 3rd Friday (business day
 *                            before if a holiday); roll = the Thursday 8 days earlier (convention).
 *   NYMEX CL                 LTD = 3 business days before the 25th of the month before delivery,
 *                            counted from the last business day before the 25th when the 25th
 *                            isn't one (CLF27 → 2026-12-21, CLF26 → 2025-12-19). FND not modelled.
 *   anything else            null.
 * Business days are NYSE days; CME's own holiday calendar differs on a few
 * days (e.g. a Good Friday with an NFP release), which these rules ignore.
 */
import { isTradingDay } from '../util/market-hours';
import { getFuturesRootSymbol } from '../config/constants';

// ── Dates ────────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');
export const ymdOf = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

function utc(ymd: string): Date {
  return new Date(`${ymd}T12:00:00Z`);
}

export function addDays(ymd: string, n: number): string {
  const d = utc(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** 0 = Sunday … 6 = Saturday. */
export function dow(ymd: string): number {
  return utc(ymd).getUTCDay();
}

export function daysBetween(a: string, b: string): number {
  return Math.round((utc(b).getTime() - utc(a).getTime()) / 86_400_000);
}

/** Easter Sunday (anonymous Gregorian algorithm). */
export function easter(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymdOf(year, month, day);
}

/** The n-th `weekday` (0=Sun) of a month; n = -1 for the last one. */
export function nthWeekday(year: number, month: number, weekday: number, n: number): string {
  if (n > 0) {
    const first = dow(ymdOf(year, month, 1));
    const day = 1 + ((weekday - first + 7) % 7) + (n - 1) * 7;
    return ymdOf(year, month, day);
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const last = dow(ymdOf(year, month, lastDay));
  return ymdOf(year, month, lastDay - ((last - weekday + 7) % 7));
}

/** Saturday holidays move to Friday, Sunday ones to Monday. */
function observed(ymd: string): string {
  const w = dow(ymd);
  return w === 6 ? addDays(ymd, -1) : w === 0 ? addDays(ymd, 1) : ymd;
}

const holidayCache = new Map<number, Map<string, string>>();

/**
 * One-off NYSE closures no rule produces. 2025-01-09 (President Carter's
 * national day of mourning) also closed the federal government: the jobless
 * claims moved to Wednesday 01-08 and Nasdaq lists it as "United States -
 * National Day", both of which the econ calendar's anchors read.
 */
const SPECIAL_CLOSURES: Record<string, string> = {
  '2025-01-09': 'National Day of Mourning (President Carter)',
};

/** NYSE full-closure holidays of a year, by rule: date → name. */
export function nyseHolidays(year: number): Map<string, string> {
  const hit = holidayCache.get(year);
  if (hit) return hit;
  const out = new Map<string, string>();
  // New Year's Day on a Saturday is not observed on the Friday before (NYSE rule).
  const ny = ymdOf(year, 1, 1);
  if (dow(ny) !== 6) out.set(observed(ny), "New Year's Day");
  out.set(nthWeekday(year, 1, 1, 3), 'Martin Luther King Jr. Day');
  out.set(nthWeekday(year, 2, 1, 3), "Washington's Birthday");
  out.set(addDays(easter(year), -2), 'Good Friday');
  out.set(nthWeekday(year, 5, 1, -1), 'Memorial Day');
  if (year >= 2022) out.set(observed(ymdOf(year, 6, 19)), 'Juneteenth');
  out.set(observed(ymdOf(year, 7, 4)), 'Independence Day');
  out.set(nthWeekday(year, 9, 1, 1), 'Labor Day');
  out.set(nthWeekday(year, 11, 4, 4), 'Thanksgiving Day');
  out.set(observed(ymdOf(year, 12, 25)), 'Christmas Day');
  for (const [d, name] of Object.entries(SPECIAL_CLOSURES)) if (d.startsWith(`${year}-`)) out.set(d, name);
  holidayCache.set(year, out);
  return out;
}

export function holidayName(ymd: string): string | null {
  return nyseHolidays(Number(ymd.slice(0, 4))).get(ymd) ?? null;
}

const earlyCloseCache = new Map<number, Map<string, string>>();

/**
 * NYSE 1:00 PM early closes of a year, by rule (added 2026-11-25 for the
 * research store's bar counts): the day after Thanksgiving; Christmas Eve when
 * it falls Monday-Thursday (a Friday the 24th is Christmas observed); July 3
 * when it falls Monday-Thursday (a Friday the 3rd is Independence Day
 * observed). One-off schedules aren't modelled.
 */
export function nyseEarlyCloses(year: number): Map<string, string> {
  const hit = earlyCloseCache.get(year);
  if (hit) return hit;
  const out = new Map<string, string>();
  out.set(addDays(nthWeekday(year, 11, 4, 4), 1), 'Day after Thanksgiving');
  const eve = ymdOf(year, 12, 24);
  if (dow(eve) >= 1 && dow(eve) <= 4) out.set(eve, 'Christmas Eve');
  const jul3 = ymdOf(year, 7, 3);
  if (dow(jul3) >= 1 && dow(jul3) <= 4) out.set(jul3, 'Independence Day eve');
  earlyCloseCache.set(year, out);
  return out;
}

/** An NYSE 1:00 PM early close (nyseEarlyCloses). */
export const isEarlyClose = (ymd: string): boolean => nyseEarlyCloses(Number(ymd.slice(0, 4))).has(ymd);

/** A weekday that is neither a rule holiday nor in market-hours.ts's list. */
export function isBusinessDay(ymd: string): boolean {
  const w = dow(ymd);
  if (w === 0 || w === 6) return false;
  return holidayName(ymd) == null && isTradingDay(ymd);
}

export function prevBusinessDay(ymd: string): string {
  let d = addDays(ymd, -1);
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

export function nextBusinessDay(ymd: string): string {
  let d = addDays(ymd, 1);
  while (!isBusinessDay(d)) d = addDays(d, 1);
  return d;
}

/** `ymd` moved `n` business days (negative = earlier). */
export function shiftBusinessDays(ymd: string, n: number): string {
  let d = ymd;
  for (let i = 0; i < Math.abs(n); i++) d = n < 0 ? prevBusinessDay(d) : nextBusinessDay(d);
  return d;
}

/** Business days after `from` up to and including `to` (0 when to ≤ from). */
export function businessDaysUntil(from: string, to: string): number {
  if (to <= from) return 0;
  let n = 0;
  for (let d = addDays(from, 1); d <= to; d = addDays(d, 1)) if (isBusinessDay(d)) n++;
  return n;
}

export function lastBusinessDayOfMonth(year: number, month: number): string {
  const last = ymdOf(year, month, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return isBusinessDay(last) ? last : prevBusinessDay(last);
}

/** The n-th-last business day of a month (1 = the last). */
export function nthLastBusinessDay(year: number, month: number, n: number): string {
  return shiftBusinessDays(lastBusinessDayOfMonth(year, month), -(n - 1));
}

// ── Equity-market mechanics ──────────────────────────────────────────────────

export function thirdFriday(year: number, month: number): string {
  return nthWeekday(year, month, 5, 3);
}

/** Standard monthly options expiration: 3rd Friday, else the business day before. */
export function monthlyOpex(year: number, month: number): string {
  const f = thirdFriday(year, month);
  return isBusinessDay(f) ? f : prevBusinessDay(f);
}

export function isQuarterMonth(month: number): boolean {
  return month % 3 === 0;
}

/** VIX futures/options final settlement for the contract expiring in (year, month). */
export function vixExpiry(year: number, month: number): string {
  const ny = month === 12 ? year + 1 : year;
  const nm = month === 12 ? 1 : month + 1;
  let spx = thirdFriday(ny, nm);
  if (!isBusinessDay(spx)) spx = prevBusinessDay(spx);
  const d = addDays(spx, -30);
  return isBusinessDay(d) ? d : prevBusinessDay(d);
}

/** Russell US index reconstitution effective dates (after the close) in a year. */
export function russellRecon(year: number): string[] {
  const june = nthWeekday(year, 6, 5, 4);
  if (year < 2026) return [june];
  return [june, nthWeekday(year, 12, 5, 2)];
}

export type MechanicsKind = 'opex' | 'quad' | 'vix' | 'rebalance' | 'russell' | 'holiday';

export interface MechanicsEvent {
  date: string;
  kind: MechanicsKind;
  label: string;
}

/** Every mechanics date in [from, to], sorted. */
export function mechanicsEvents(from: string, to: string): MechanicsEvent[] {
  const out: MechanicsEvent[] = [];
  const y0 = Number(from.slice(0, 4));
  const y1 = Number(to.slice(0, 4));
  const inRange = (d: string) => d >= from && d <= to;
  for (let y = y0; y <= y1; y++) {
    for (let m = 1; m <= 12; m++) {
      const opex = monthlyOpex(y, m);
      if (inRange(opex)) {
        if (isQuarterMonth(m)) {
          out.push({ date: opex, kind: 'quad', label: 'Quad witching (quarterly OPEX)' });
          out.push({
            date: opex,
            kind: 'rebalance',
            label: m === 12
              ? 'S&P 500 rebalance + Nasdaq-100 reconstitution (after the close)'
              : 'S&P 500 + Nasdaq-100 quarterly rebalance (after the close)',
          });
        } else {
          out.push({ date: opex, kind: 'opex', label: 'Monthly OPEX' });
        }
      }
      const vix = vixExpiry(y, m);
      if (inRange(vix)) out.push({ date: vix, kind: 'vix', label: 'VIX futures/options expiry' });
    }
    for (const r of russellRecon(y)) {
      if (inRange(r)) out.push({ date: r, kind: 'russell', label: 'Russell reconstitution (after the close)' });
    }
    for (const [d, name] of nyseHolidays(y)) {
      if (inRange(d)) out.push({ date: d, kind: 'holiday', label: `Market closed: ${name}` });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.kind.localeCompare(b.kind)));
}

// ── Futures contracts ────────────────────────────────────────────────────────

const MONTH_CODES = 'FGHJKMNQUVXZ';

/** TradeStation floor roots → CME roots (TYZ26 → /ZNZ26). */
const TS_ROOT_TO_CME: Record<string, string> = {
  TY: 'ZN', US: 'ZB', TU: 'ZT', FV: 'ZF', W: 'ZW', C: 'ZC', S: 'ZS', BO: 'ZL',
};

export interface ParsedContract {
  /** As given, upper-cased. */
  symbol: string;
  /** CME root without the slash, e.g. 'MGC'. */
  root: string;
  /** Delivery / contract month 1–12. */
  month: number;
  year: number;
}

/**
 * '/MGCG27', '/GCZ26', 'TYZ26', '/ZNZ6' → root + month + year. One-digit years
 * resolve to the nearest year not more than 2 years back from `refYear`.
 */
export function parseContract(symbol: string, refYear = new Date().getUTCFullYear()): ParsedContract | null {
  const s = symbol.trim().toUpperCase();
  const withSlash = s.startsWith('/') ? s : `/${s}`;
  const root = getFuturesRootSymbol(withSlash);
  if (root === withSlash) return null;
  const rest = withSlash.slice(root.length);
  const m = rest.match(/^([FGHJKMNQUVXZ])(\d{1,2})$/);
  if (!m) return null;
  const month = MONTH_CODES.indexOf(m[1]) + 1;
  let year: number;
  if (m[2].length === 2) year = 2000 + Number(m[2]);
  else {
    const decade = Math.floor(refYear / 10) * 10;
    year = decade + Number(m[2]);
    if (year < refYear - 2) year += 10;
  }
  const bare = root.slice(1);
  return { symbol: s, root: TS_ROOT_TO_CME[bare] ?? bare, month, year };
}

export type ContractRule = 'comex-metal' | 'cbot-long-treasury' | 'cbot-short-treasury' | 'cme-equity-index' | 'nymex-crude';

const RULES: Record<string, ContractRule> = {
  GC: 'comex-metal', MGC: 'comex-metal', SI: 'comex-metal', SIL: 'comex-metal', HG: 'comex-metal',
  ZN: 'cbot-long-treasury', ZB: 'cbot-long-treasury',
  ZT: 'cbot-short-treasury', ZF: 'cbot-short-treasury',
  ES: 'cme-equity-index', MES: 'cme-equity-index', NQ: 'cme-equity-index', MNQ: 'cme-equity-index',
  RTY: 'cme-equity-index', M2K: 'cme-equity-index', YM: 'cme-equity-index', MYM: 'cme-equity-index',
  CL: 'nymex-crude',
};

export interface ContractDates {
  contract: string;
  root: string;
  rule: ContractRule;
  /** First notice day; null for cash-settled contracts (and CL, not modelled). */
  fnd: string | null;
  /** Last trading day. */
  ltd: string;
  /** Equity-index convention: roll the Thursday 8 days before expiry. */
  roll: string | null;
}

/** FND / LTD / roll for a contract symbol; null for roots without a rule. */
export function contractDates(symbol: string, refYear?: number): ContractDates | null {
  const p = parseContract(symbol, refYear);
  if (!p) return null;
  const rule = RULES[p.root];
  if (!rule) return null;
  const { year, month } = p;
  const prevY = month === 1 ? year - 1 : year;
  const prevM = month === 1 ? 12 : month - 1;
  const base = { contract: p.symbol, root: p.root, rule };
  switch (rule) {
    case 'comex-metal':
      return { ...base, fnd: lastBusinessDayOfMonth(prevY, prevM), ltd: nthLastBusinessDay(year, month, 3), roll: null };
    case 'cbot-long-treasury':
      return {
        ...base,
        fnd: lastBusinessDayOfMonth(prevY, prevM),
        ltd: shiftBusinessDays(lastBusinessDayOfMonth(year, month), -7),
        roll: null,
      };
    case 'cbot-short-treasury':
      return { ...base, fnd: lastBusinessDayOfMonth(prevY, prevM), ltd: lastBusinessDayOfMonth(year, month), roll: null };
    case 'cme-equity-index': {
      const tf = thirdFriday(year, month);
      const ltd = isBusinessDay(tf) ? tf : prevBusinessDay(tf);
      return { ...base, fnd: null, ltd, roll: addDays(tf, -8) };
    }
    case 'nymex-crude': {
      const d25 = ymdOf(prevY, prevM, 25);
      const anchor = isBusinessDay(d25) ? d25 : prevBusinessDay(d25);
      return { ...base, fnd: null, ltd: shiftBusinessDays(anchor, -3), roll: null };
    }
  }
}

export type Milestone = 'fnd' | 'ltd';

export interface ExpiryAlertDue {
  contract: string;
  milestone: Milestone;
  date: string;
  /** Business days from today to the milestone (1–5). */
  sessionsLeft: number;
}

/**
 * Milestones due an alert today: within `lead` business days ahead (from the
 * 5th session before it until the day before). A contract with an FND alerts
 * on the FND; LTD alerts too, so a contract still held after FND isn't missed.
 */
export function expiryAlertsDue(dates: ContractDates, today: string, lead = 5): ExpiryAlertDue[] {
  const out: ExpiryAlertDue[] = [];
  const check = (milestone: Milestone, date: string | null) => {
    if (!date || date <= today) return;
    const left = businessDaysUntil(today, date);
    if (left >= 1 && left <= lead) out.push({ contract: dates.contract, milestone, date, sessionsLeft: left });
  };
  check('fnd', dates.fnd);
  check('ltd', dates.ltd);
  return out;
}
