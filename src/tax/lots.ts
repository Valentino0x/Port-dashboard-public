/**
 * Tax lots from the stored fills, matched FIFO — the brokers' default method,
 * so the lots line up with the 1099-Bs. The dashboard's own closed_trades are
 * matched LIFO (src/history/trade-sync.ts matchLifo) and stay that way for
 * the trip analytics; on a position that has gone flat both methods give the
 * same net, and `compareFifoLifo` says where they differ. Pure.
 *
 * Dates are ET calendar dates (fills.et_date), never the UTC dates stored in
 * closed_trades: a fill at 8 PM ET is the next day in UTC.
 *
 * Cost includes the opening fill's fees and proceeds are net of the closing
 * fill's; for a short sale, proceeds are the short sale's and cost the cover's.
 */
import { ACCOUNTS } from '../config/accounts';
import { CLOSED_ACCOUNTS } from '../history/closed-accounts';
import {
  cashSettled, contractMultiplier, instrumentKind, is1256, optionExpiry, optionTerms, sharesPerUnit, underlyingName,
  type InstrumentKind,
} from './instruments';

export type AccountClass = 'taxable' | 'roth' | '401k' | 'crypto' | 'unknown';
export type Treatment = 'ST' | 'LT' | '1256' | 'untaxed';

/** Analyzer accounts that are live here, whose broker wash legs are imported for reconciliation. */
const LIVE_ANALYZER_TAGS = new Set(['TS-M', 'SC-M']);

/**
 * Taxable / Roth / 401k from src/config/accounts.ts (the analyzer calls the
 * Roth "Taxable"; this goes by the dashboard's config). Closed accounts were
 * personal taxable accounts; Trading LLC is single-member disregarded, so
 * TS-M and SC-M are taxable to the owner.
 */
export function accountClassOf(tagOrId: string): AccountClass {
  const a = ACCOUNTS.find((x) => x.tag === tagOrId || x.id === tagOrId);
  if (a) {
    switch (a.type) {
      case 'roth_ira': return 'roth';
      case '401k': return '401k';
      case 'crypto': return 'crypto';
      case 'taxable': case 'futures': return 'taxable';
      default: return 'unknown';
    }
  }
  if (Object.values(CLOSED_ACCOUNTS).some((c) => c.tag === tagOrId || c.accountId === tagOrId)) return 'taxable';
  if (LIVE_ANALYZER_TAGS.has(tagOrId)) return 'taxable';
  return 'unknown';
}

export const isTaxed = (c: AccountClass) => c === 'taxable';

/** A stored fill as the lot matcher reads it (the fills table's columns). */
export interface TaxFill {
  fill_id: string;
  broker: string;
  account_id: string;
  account_tag: string;
  symbol: string;
  asset_type: string;
  effect: 'open' | 'close';
  side: 'buy' | 'sell';
  quantity: number;
  price: number;
  time: string | null;
  et_date: string | null;
  fees: number | null;
  seq?: number | null;
}

export interface TaxLot {
  /** `${openFillId}|${closeFillId}` (`|expired` for an assumed expiry). */
  id: string;
  accountId: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  assetType: string;
  kind: InstrumentKind;
  underlying: string;
  side: 'long' | 'short';
  /** Shares or contracts. */
  quantity: number;
  multiplier: number;
  openFillId: string;
  closeFillId: string | null;
  /** ET dates. */
  acquired: string;
  sold: string;
  openTime: string | null;
  closeTime: string | null;
  proceeds: number;
  cost: number;
  pnl: number;
  term: 'ST' | 'LT';
  is1256: boolean;
  treatment: Treatment;
  /**
   * No closing fill: an option past its expiry, closed on that day at 0 (out
   * of the money at the underlying's close) or, for a cash-settled index
   * option in the money, at its intrinsic value (`cashSettledAt`).
   */
  expiredAssumed?: boolean;
  /** The underlying's close on the expiry date; null when no bar was found (the expiry is then unverified). */
  expiryClose?: number | null;
  /** In the money at expiry and cash-settled: the intrinsic value per unit it was closed at. */
  cashSettledAt?: number;
  /** A fill stored before fees were recorded: its fees count as 0. */
  feesUnknown?: boolean;
}

export interface OpenTaxLot {
  accountId: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  assetType: string;
  kind: InstrumentKind;
  underlying: string;
  side: 'long' | 'short';
  quantity: number;
  originalQuantity: number;
  multiplier: number;
  openFillId: string;
  acquired: string;
  openTime: string | null;
  price: number;
  /** Remaining cost (long) or proceeds (short) of the open part, fees in. */
  basis: number;
}

/** When part of an opening fill left the book: the close (or assumed expiry) and how many units. */
export interface Disposal { date: string; time: string | null; quantity: number }

export interface UnmatchedClose { fillId: string; accountTag: string; symbol: string; date: string; quantity: number }

/**
 * An equity option still open past its expiry that closed in the money: it was
 * most likely exercised or assigned into shares, so its premium belongs in
 * the stock's basis (or proceeds), not in a realized result. Left out of the
 * lots: check the statement.
 */
export interface ExercisedOption {
  openFillId: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  side: 'long' | 'short';
  quantity: number;
  expiry: string;
  strike: number;
  close: number;
  /** Premium paid (long) or received (short), fees in. */
  premium: number;
}
export interface FifoResult {
  lots: TaxLot[];
  open: OpenTaxLot[];
  /** Opening fill id → its disposals, in order. */
  disposals: Map<string, Disposal[]>;
  /** Closing quantity with no open lot before it (opened before the first stored fill). */
  unmatched: UnmatchedClose[];
  /** Equity options past expiry that closed in the money: exercised or assigned, left out of the lots. */
  exercised: ExercisedOption[];
}

/** The underlying's close on a date (idea_bars), for checking options past expiry; null when unknown. */
export type CloseLookup = (underlying: string, date: string) => number | null;

function addYears(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const last = new Date(Date.UTC(y + n, m, 0)).getUTCDate();
  return `${y + n}-${String(m).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/** Held more than a year: sold after the acquisition's anniversary. */
export function termOf(acquired: string, sold: string, side: 'long' | 'short' = 'long'): 'ST' | 'LT' {
  if (side === 'short') return 'ST';
  return sold > addYears(acquired, 1) ? 'LT' : 'ST';
}

/** Section 1256: 60% long-term, 40% short-term, whatever the holding period. */
export function split6040(amount: number): { lt: number; st: number } {
  return { lt: amount * 0.6, st: amount * 0.4 };
}

export function treatmentOf(accountClass: AccountClass, oneTwoFiveSix: boolean, term: 'ST' | 'LT'): Treatment {
  if (!isTaxed(accountClass)) return 'untaxed';
  return oneTwoFiveSix ? '1256' : term;
}

const dateOf = (f: TaxFill) => f.et_date ?? (f.time ? f.time.slice(0, 10) : '');
const timeKey = (f: TaxFill) => f.time ?? f.et_date ?? '';

interface QueueLot {
  fill: TaxFill;
  remaining: number;
  direction: 1 | -1;
  feePerUnit: number;
  feesUnknown: boolean;
}

/**
 * FIFO-match every account's fills, per account and contract as stored. Fills
 * stamped with the same instant keep their stored order (seq), as in the LIFO
 * match. A close takes the oldest open lot on the other side first. Options
 * still open past their expiry (TradeStation reports no fill for an expiry),
 * when `asOf` is after it, are judged on the underlying's close that day
 * (`closeOn`): out of the money → closed at 0 (`expiredAssumed`); a
 * cash-settled index option in the money → closed at its intrinsic value; an
 * equity option in the money → `exercised`, left out of the lots. With no
 * close to go on, it is closed at 0 and `expiryClose` is null (unverified).
 */
export function fifoLots(
  fills: TaxFill[], opts: { asOf: string; assumeExpiry?: boolean; closeOn?: CloseLookup } = { asOf: '9999-12-31' },
): FifoResult {
  const ordered = [...fills].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  ordered.sort((a, b) => timeKey(a).localeCompare(timeKey(b)));
  const groups = new Map<string, TaxFill[]>();
  for (const f of ordered) {
    const k = `${f.account_id}|${f.symbol}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(f);
  }

  const lots: TaxLot[] = [];
  const open: OpenTaxLot[] = [];
  const disposals = new Map<string, Disposal[]>();
  const unmatched: UnmatchedClose[] = [];
  const exercised: ExercisedOption[] = [];
  const dispose = (id: string, d: Disposal) => (disposals.get(id) ?? disposals.set(id, []).get(id)!).push(d);

  for (const group of groups.values()) {
    const f0 = group[0];
    const assetType = f0.asset_type;
    const mult = contractMultiplier(f0.symbol, assetType);
    const kind = instrumentKind(f0.symbol, assetType);
    const underlying = underlyingName(f0.symbol, assetType);
    const accountClass = accountClassOf(f0.account_tag);
    const s1256 = is1256(f0.symbol, assetType);
    const base = {
      accountId: f0.account_id, accountTag: f0.account_tag, accountClass, symbol: f0.symbol, assetType, kind,
      underlying, multiplier: mult, is1256: s1256,
    };
    const queue: QueueLot[] = [];

    const emit = (lot: QueueLot, qty: number, close: TaxFill | null, closePrice: number, closeFees: number, closeUnknown: boolean, sold: string, closeTime: string | null) => {
      const open$ = lot.fill.price * qty * mult;
      const close$ = closePrice * qty * mult;
      const openFees = lot.feePerUnit * qty;
      const long = lot.direction > 0;
      const proceeds = long ? close$ - closeFees : open$ - openFees;
      const cost = long ? open$ + openFees : close$ + closeFees;
      const acquired = dateOf(lot.fill);
      const term = termOf(acquired, sold, long ? 'long' : 'short');
      const t: TaxLot = {
        ...base,
        id: `${lot.fill.fill_id}|${close ? close.fill_id : 'expired'}`,
        side: long ? 'long' : 'short',
        quantity: qty,
        openFillId: lot.fill.fill_id,
        closeFillId: close ? close.fill_id : null,
        acquired, sold,
        openTime: lot.fill.time, closeTime,
        proceeds, cost, pnl: proceeds - cost,
        term,
        treatment: treatmentOf(accountClass, s1256, term),
      };
      if (!close) t.expiredAssumed = true;
      if (lot.feesUnknown || closeUnknown) t.feesUnknown = true;
      lots.push(t);
      dispose(lot.fill.fill_id, { date: sold, time: closeTime, quantity: qty });
    };

    for (const f of group) {
      const qty = Math.abs(f.quantity);
      if (!(qty > 0)) continue;
      if (f.effect === 'open') {
        queue.push({
          fill: f, remaining: qty, direction: f.side === 'buy' ? 1 : -1,
          feePerUnit: (f.fees ?? 0) / qty, feesUnknown: f.fees == null,
        });
        continue;
      }
      // A sell closes longs, a buy closes shorts; oldest first.
      const want = f.side === 'sell' ? 1 : -1;
      let left = qty;
      for (const lot of queue) {
        if (left <= 0) break;
        if (lot.remaining <= 0 || lot.direction !== want) continue;
        const m = Math.min(lot.remaining, left);
        emit(lot, m, f, f.price, (f.fees ?? 0) * (m / qty), f.fees == null, dateOf(f), f.time);
        lot.remaining -= m;
        left -= m;
      }
      if (left > 1e-9) unmatched.push({ fillId: f.fill_id, accountTag: f.account_tag, symbol: f.symbol, date: dateOf(f), quantity: left });
    }

    const expiry = assetType === 'option' ? optionExpiry(f0.symbol) : null;
    const terms = expiry ? optionTerms(f0.symbol) : null;
    const close = expiry && terms && opts.closeOn ? opts.closeOn(terms.underlying, expiry) : null;
    const intrinsic = close != null && terms ? Math.max(0, terms.type === 'call' ? close - terms.strike : terms.strike - close) : 0;
    for (const lot of queue) {
      if (lot.remaining <= 1e-9) continue;
      if (expiry && opts.assumeExpiry !== false && expiry < opts.asOf) {
        if (intrinsic > 0 && !cashSettled(f0.symbol, assetType)) {
          const q = lot.remaining;
          const long = lot.direction > 0;
          exercised.push({
            openFillId: lot.fill.fill_id, accountTag: f0.account_tag, accountClass, symbol: f0.symbol, side: long ? 'long' : 'short',
            quantity: q, expiry, strike: terms!.strike, close: close!,
            premium: lot.fill.price * q * mult + (long ? 1 : -1) * lot.feePerUnit * q,
          });
          dispose(lot.fill.fill_id, { date: expiry, time: null, quantity: q });
          lot.remaining = 0;
          continue;
        }
        emit(lot, lot.remaining, null, intrinsic, 0, false, expiry, null);
        const t = lots[lots.length - 1];
        t.expiryClose = close;
        if (intrinsic > 0) t.cashSettledAt = intrinsic;
        lot.remaining = 0;
        continue;
      }
      const q = lot.remaining;
      open.push({
        ...base,
        side: lot.direction > 0 ? 'long' : 'short',
        quantity: q,
        originalQuantity: Math.abs(lot.fill.quantity),
        openFillId: lot.fill.fill_id,
        acquired: dateOf(lot.fill),
        openTime: lot.fill.time,
        price: lot.fill.price,
        basis: lot.direction > 0 ? lot.fill.price * q * mult + lot.feePerUnit * q : lot.fill.price * q * mult - lot.feePerUnit * q,
      });
    }
  }

  lots.sort((a, b) => (a.closeTime ?? a.sold).localeCompare(b.closeTime ?? b.sold) || a.id.localeCompare(b.id));
  return { lots, open, disposals, unmatched, exercised };
}

/** Units of an opening fill still held after `date` (ET, inclusive). */
export function heldAfter(fillQuantity: number, disposals: Disposal[] | undefined, date: string): number {
  return fillQuantity - (disposals ?? []).filter((d) => d.date <= date).reduce((s, d) => s + d.quantity, 0);
}

/** Shares-equivalent of a lot, for wash-sale quantity matching. */
export const lotShares = (assetType: string, quantity: number) => quantity * sharesPerUnit(assetType);

// ── FIFO vs the dashboard's LIFO ──

export interface MethodCompare {
  accountTag: string;
  fifo: number;
  lifo: number;
  diff: number;
  /** Contracts that are flat in the fills: the two methods must agree here. */
  flat: { contracts: number; fifo: number; lifo: number; diff: number };
  /** Contracts still open (the methods leave different lots open). */
  openContracts: number;
  /** Options taken as expired worthless (LIFO has no row for them). */
  expiredAssumed: { lots: number; pnl: number };
  /** Flat contracts where they disagree by more than a dollar. */
  differences: { symbol: string; fifo: number; lifo: number; diff: number }[];
}

/**
 * Per account: FIFO net vs the LIFO closed_trades net, over all stored fills.
 * They must agree on every contract that is flat (all opens closed); where it
 * still has open lots, the realized part differs by which lots are left open.
 */
export function compareFifoLifo(
  fifo: FifoResult,
  lifo: { account_tag: string; symbol: string; realized_pnl: number }[],
): MethodCompare[] {
  const openKeys = new Set(fifo.open.map((o) => `${o.accountTag}|${o.symbol}`));
  const fifoBy = new Map<string, number>();
  const accounts = new Map<string, MethodCompare>();
  const acct = (tag: string) => accounts.get(tag) ?? accounts.set(tag, {
    accountTag: tag, fifo: 0, lifo: 0, diff: 0, flat: { contracts: 0, fifo: 0, lifo: 0, diff: 0 }, openContracts: 0,
    expiredAssumed: { lots: 0, pnl: 0 }, differences: [],
  }).get(tag)!;
  for (const l of fifo.lots) {
    const a = acct(l.accountTag);
    if (l.expiredAssumed) { a.expiredAssumed.lots++; a.expiredAssumed.pnl += l.pnl; continue; }
    a.fifo += l.pnl;
    const k = `${l.accountTag}|${l.symbol}`;
    fifoBy.set(k, (fifoBy.get(k) ?? 0) + l.pnl);
  }
  const lifoBy = new Map<string, number>();
  for (const r of lifo) {
    acct(r.account_tag).lifo += r.realized_pnl;
    const k = `${r.account_tag}|${r.symbol}`;
    lifoBy.set(k, (lifoBy.get(k) ?? 0) + r.realized_pnl);
  }
  const keys = new Set([...fifoBy.keys(), ...lifoBy.keys(), ...openKeys]);
  for (const k of keys) {
    const [tag, symbol] = [k.slice(0, k.indexOf('|')), k.slice(k.indexOf('|') + 1)];
    const a = acct(tag);
    if (openKeys.has(k)) { a.openContracts++; continue; }
    const f = fifoBy.get(k) ?? 0;
    const l = lifoBy.get(k) ?? 0;
    a.flat.contracts++;
    a.flat.fifo += f;
    a.flat.lifo += l;
    if (Math.abs(f - l) > 1) a.differences.push({ symbol, fifo: f, lifo: l, diff: f - l });
  }
  for (const a of accounts.values()) {
    a.diff = a.fifo - a.lifo;
    a.flat.diff = a.flat.fifo - a.flat.lifo;
    a.differences.sort((x, y) => Math.abs(y.diff) - Math.abs(x.diff));
    a.differences = a.differences.slice(0, 20);
  }
  return [...accounts.values()].sort((a, b) => a.accountTag.localeCompare(b.accountTag));
}
