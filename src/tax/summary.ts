/**
 * The tax desk's numbers for one tax year, from what the database holds:
 * realized gains by treatment and account, Section 1256 (with open positions
 * marked to today) and the §1212(c) carryback sheet, wash sales, and the
 * harvest list. Facts for the owner's CPA, never advice: reconcile every
 * number to the 1099-Bs. Pure: src/tax/data.ts loads the inputs.
 *
 * Sources:
 *   - live accounts (TS-R, TS-M, SC-4k, SC-M): every stored fill, FIFO
 *     (src/tax/lots.ts); the Roth and the 401k are shown, untaxed;
 *   - closed accounts (TS-T, SC-T, SC-F, IB-T): the brokers' gain/loss
 *     statements via the trading-analyzer (closed_account_lots), whose net
 *     already includes the brokers' own wash-sale adjustments (WS_Adj legs).
 *
 * Judgment calls are shown as labelled readings, never folded into one
 * figure: the 401k (Rev. Rul. 2008-5 names IRAs only) and calls bought on a
 * stock sold at a loss ("options to acquire") each in or out.
 */
import { ACCOUNTS } from '../config/accounts';
import { CLOSED_ACCOUNTS } from '../history/closed-accounts';
import {
  contractKey, instrumentKind, is1256, sharesPerUnit, underlyingName,
} from './instruments';
import {
  accountClassOf, compareFifoLifo, fifoLots, split6040, termOf, treatmentOf,
  type AccountClass, type FifoResult, type MethodCompare, type TaxFill, type TaxLot, type Treatment,
} from './lots';
import {
  addDays, daysBetween, findWashSales, strengthOf, washEffect, washTotals, WINDOW_DAYS,
  type WashAcquisition, type WashEffect, type WashMatch, type WashResult, type WashSale, type WashSaleEvent, type WashTotals,
} from './wash';

export interface ClosedLotRow {
  source_key: string;
  account_tag: string;
  symbol: string;
  asset_type: string;
  open_date: string | null;
  sale_date: string;
  quantity: number | null;
  proceeds: number | null;
  cost: number | null;
  pnl: number;
  rec_type: string;
  date_approx: number;
}

export interface Prior1256Row {
  year: number;
  /** That year's net Section 1256 gain or loss (Form 6781 line 7). */
  net: number;
  /** That year's capital gain net income (Schedule D line 16 when a gain), which also caps the carryback; null = not entered. */
  capital_gain_net?: number | null;
  source: 'analyzer' | 'manual';
  note: string | null;
  updated_at?: string | null;
}

export interface TaxInputs {
  year: number;
  /** Today, ET. */
  asOf: string;
  fills: TaxFill[];
  closedLots: ClosedLotRow[];
  /** closed_trades (LIFO), for the method comparison. */
  lifo: { account_tag: string; symbol: string; realized_pnl: number }[];
  prior: Prior1256Row[];
  /**
   * Underlying closes on option expiry dates, `${underlying}|${date}` → close
   * (idea_bars), to tell an option that expired worthless from one exercised.
   */
  expiryCloses?: Record<string, number>;
}

export interface TaxModel {
  year: number;
  asOf: string;
  yearStart: string;
  yearEnd: string;
  fifo: FifoResult;
  closedLots: ClosedLotRow[];
  sales: WashSale[];
  acquisitions: WashAcquisition[];
  saleEvents: WashSaleEvent[];
  wash: WashResult;
  compare: MethodCompare[];
  prior: Prior1256Row[];
}

/** A position as the tax desk needs it (UnifiedPosition's fields). */
export interface TaxPosition {
  accountId: string;
  accountTag: string;
  symbol: string;
  assetType: string;
  quantity: number;
  averageCost: number;
  currentPrice: number;
  marketValue: number;
  openPnL: number;
  contractMultiplier?: number;
}

const STATEMENT_TAGS = new Set(Object.values(CLOSED_ACCOUNTS).map((a) => a.tag));
const assetOf = (t: string) => (t === 'option' || t === 'future' || t === 'crypto' ? t : 'equity');

export function accountLabel(tag: string): string {
  return ACCOUNTS.find((a) => a.tag === tag)?.label ?? Object.values(CLOSED_ACCOUNTS).find((a) => a.tag === tag)?.label ?? tag;
}

// ── Building the model ──

function liveSale(l: TaxLot): WashSale {
  return {
    id: l.id, source: 'live', accountId: l.accountId, accountTag: l.accountTag, accountClass: l.accountClass,
    symbol: l.symbol, kind: l.kind, underlying: l.underlying, contract: contractKey(l.symbol, l.assetType), side: l.side,
    saleDate: l.sold, saleTime: l.closeTime, acquired: l.acquired, shares: l.quantity * sharesPerUnit(l.assetType),
    pnl: l.pnl, acquisitionId: l.openFillId, is1256: l.is1256,
  };
}

function liveAcquisition(f: TaxFill, fifo: FifoResult): WashAcquisition {
  const per = sharesPerUnit(f.asset_type);
  return {
    id: f.fill_id, source: 'live', accountId: f.account_id, accountTag: f.account_tag, accountClass: accountClassOf(f.account_tag),
    symbol: f.symbol, kind: instrumentKind(f.symbol, f.asset_type), underlying: underlyingName(f.symbol, f.asset_type),
    contract: contractKey(f.symbol, f.asset_type), side: f.side, date: f.et_date ?? (f.time ?? '').slice(0, 10), time: f.time,
    shares: Math.abs(f.quantity) * per,
    disposals: (fifo.disposals.get(f.fill_id) ?? []).map((d) => ({ date: d.date, time: d.time, shares: d.quantity * per })),
    is1256: is1256(f.symbol, f.asset_type),
  };
}

/**
 * Closed accounts' sales and purchases from their statement lots. One purchase
 * per account, contract, side and open date: a buy sold in several pieces
 * shows as several legs with the same open date, and the shares of one
 * purchase never replace each other (Rev. Rul. 56-602). Two separate buys on
 * one day merge too; the dates alone can't tell them apart.
 *
 * The broker's own wash legs (WS_Adj, same account, symbol and sale date)
 * come off that day's losing legs first (`brokerWashed`: a leg whose loss the
 * broker disallowed to the cent, else in order), and the shares they name
 * come off the replacement purchase (its open date), so neither is used again.
 * Same-account identical matches the desk finds beyond them are not on the
 * statement ('same-account-adjust').
 */
export function closedForWash(rows: ClosedLotRow[]): { sales: WashSale[]; acquisitions: WashAcquisition[]; saleEvents: WashSaleEvent[] } {
  const sales: WashSale[] = [];
  const acqs = new Map<string, WashAcquisition>();
  const saleEvents: WashSaleEvent[] = [];
  const brokerLegs: ClosedLotRow[] = [];
  for (const r of rows) {
    if (r.rec_type === 'WS_Adj' && STATEMENT_TAGS.has(r.account_tag)) brokerLegs.push(r);
    if (!STATEMENT_TAGS.has(r.account_tag)) continue;
    if (r.rec_type !== 'Long' && r.rec_type !== 'Short') continue;
    const assetType = assetOf(r.asset_type);
    const side = r.rec_type === 'Short' ? 'short' : 'long';
    const contract = contractKey(r.symbol, assetType);
    const shares = (r.quantity ?? 0) * sharesPerUnit(assetType);
    const s1256 = is1256(r.symbol, assetType);
    const base = {
      source: 'closed' as const, accountId: r.account_tag, accountTag: r.account_tag, accountClass: 'taxable' as AccountClass,
      symbol: r.symbol, kind: instrumentKind(r.symbol, assetType), underlying: underlyingName(r.symbol, assetType), contract, is1256: s1256,
    };
    const acqId = r.open_date && shares > 0 ? `closed:${r.account_tag}:${contract}:${side}:${r.open_date}` : null;
    sales.push({ ...base, id: r.source_key, side, saleDate: r.sale_date, saleTime: null, acquired: r.open_date, shares, pnl: r.pnl, acquisitionId: acqId });
    if (acqId) {
      const a = acqs.get(acqId) ?? acqs.set(acqId, {
        ...base, id: acqId, side: side === 'long' ? 'buy' : 'sell', date: r.open_date!, time: null, shares: 0, disposals: [],
      }).get(acqId)!;
      a.shares += shares;
      a.disposals.push({ date: r.sale_date, time: null, shares });
    }
    if (side === 'long' && base.kind === 'stock' && shares > 0) {
      saleEvents.push({ id: r.source_key, accountTag: r.account_tag, accountClass: 'taxable', symbol: r.symbol, underlying: base.underlying, date: r.sale_date, time: null, shares });
    }
  }

  // The broker's own washes, taken off the losing legs they came from and the purchases they went to.
  const bySale = new Map<string, WashSale[]>();
  for (const s of sales) {
    if (!(s.pnl < 0)) continue;
    const k = `${s.accountTag}|${s.contract}|${s.saleDate}`;
    (bySale.get(k) ?? bySale.set(k, []).get(k)!).push(s);
  }
  const left = (s: WashSale) => ({ amount: -s.pnl - (s.brokerWashed?.amount ?? 0), shares: s.shares - (s.brokerWashed?.shares ?? 0) });
  const consume = (s: WashSale, amount: number, shares: number) => {
    s.brokerWashed = { amount: (s.brokerWashed?.amount ?? 0) + amount, shares: (s.brokerWashed?.shares ?? 0) + shares };
  };
  for (const w of brokerLegs) {
    if (!(w.pnl > 0)) continue;
    const assetType = assetOf(w.asset_type);
    const contract = contractKey(w.symbol, assetType);
    const wShares = w.quantity != null && w.quantity > 0 ? w.quantity * sharesPerUnit(assetType) : null;
    const cands = bySale.get(`${w.account_tag}|${contract}|${w.sale_date}`) ?? [];
    const exact = cands.find((s) => !s.brokerWashed && Math.abs(-s.pnl - w.pnl) <= 0.5);
    if (exact) {
      consume(exact, w.pnl, Math.min(exact.shares, wShares ?? exact.shares));
    } else {
      let amount = w.pnl;
      for (const s of cands) {
        if (amount <= 0.005) break;
        const l = left(s);
        if (l.amount <= 0.005 || l.shares <= 1e-9) continue;
        const a = Math.min(amount, l.amount);
        const sh = Math.min(l.shares, wShares != null ? wShares * (a / w.pnl) : s.shares * (a / -s.pnl));
        consume(s, a, sh);
        amount -= a;
      }
    }
    if (w.open_date && wShares) {
      const repl = acqs.get(`closed:${w.account_tag}:${contract}:long:${w.open_date}`);
      if (repl) repl.brokerUsed = Math.min(repl.shares, (repl.brokerUsed ?? 0) + wShares);
    }
  }
  return { sales, acquisitions: [...acqs.values()], saleEvents };
}

/** Sales of stock (long positions closed) in every account, for §1091(e). */
function liveSaleEvents(fifo: FifoResult): WashSaleEvent[] {
  return fifo.lots
    .filter((l) => l.kind === 'stock' && l.side === 'long' && l.closeFillId)
    .map((l) => ({ id: l.id, accountTag: l.accountTag, accountClass: l.accountClass, symbol: l.symbol, underlying: l.underlying, date: l.sold, time: l.closeTime, shares: l.quantity }));
}

export function buildTaxModel(inputs: TaxInputs): TaxModel {
  const yearStart = `${inputs.year}-01-01`;
  const yearEnd = `${inputs.year}-12-31`;
  const fills = inputs.fills.filter((f) => f.asset_type !== 'crypto');
  const closes = inputs.expiryCloses;
  const fifo = fifoLots(fills, { asOf: inputs.asOf, closeOn: closes ? (u, d) => closes[`${u}|${d}`] ?? null : undefined });
  const closed = closedForWash(inputs.closedLots);
  const sales = [
    ...fifo.lots.filter((l) => l.accountClass === 'taxable' && !l.is1256).map(liveSale),
    ...closed.sales.filter((s) => !s.is1256),
  ];
  const acquisitions = [
    ...fills.filter((f) => f.effect === 'open').map((f) => liveAcquisition(f, fifo)),
    ...closed.acquisitions,
  ];
  const saleEvents = [...liveSaleEvents(fifo), ...closed.saleEvents];
  // Deferral is judged on shares held at year end; for the current year that is today's book.
  const wash = findWashSales(sales, acquisitions, { yearEnd, saleEvents });
  return {
    year: inputs.year, asOf: inputs.asOf, yearStart, yearEnd, fifo, closedLots: inputs.closedLots, sales, acquisitions, saleEvents, wash,
    compare: compareFifoLifo(fifo, inputs.lifo), prior: inputs.prior,
  };
}

// ── Realized by treatment and account ──

export interface RealizedRow {
  accountTag: string;
  label: string;
  accountClass: AccountClass;
  source: 'fills' | 'statement';
  lots: number;
  st: number;
  lt: number;
  /** Section 1256 net, and its 60/40 split. */
  s1256: number;
  s1256Lt: number;
  s1256St: number;
  /** Roth/401k: realized, but not taxed. */
  untaxed: number;
  total: number;
  /** Statement accounts: the broker's wash-sale add-backs (in `st`). */
  brokerWashAddBack: number;
  /** Options with no closing fill past expiry, closed at 0 or (cash-settled, in the money) at intrinsic (in the totals). */
  expiredAssumed: { lots: number; pnl: number; unverified: number; cashSettled: number };
  /** Equity options past expiry that closed in the money: exercised/assigned, left out (check the statement). */
  exercised: { lots: number; premium: number };
}

export function realizedRows(model: TaxModel): RealizedRow[] {
  const rows = new Map<string, RealizedRow>();
  const row = (tag: string, cls: AccountClass, source: RealizedRow['source']) => rows.get(tag) ?? rows.set(tag, {
    accountTag: tag, label: accountLabel(tag), accountClass: cls, source, lots: 0, st: 0, lt: 0, s1256: 0, s1256Lt: 0, s1256St: 0,
    untaxed: 0, total: 0, brokerWashAddBack: 0, expiredAssumed: { lots: 0, pnl: 0, unverified: 0, cashSettled: 0 }, exercised: { lots: 0, premium: 0 },
  }).get(tag)!;
  const add = (r: RealizedRow, t: Treatment, pnl: number) => {
    r.lots++;
    r.total += pnl;
    if (t === 'untaxed') r.untaxed += pnl;
    else if (t === '1256') r.s1256 += pnl;
    else if (t === 'LT') r.lt += pnl;
    else r.st += pnl;
  };
  for (const l of model.fifo.lots) {
    if (l.sold < model.yearStart || l.sold > model.yearEnd) continue;
    const r = row(l.accountTag, l.accountClass, 'fills');
    add(r, l.treatment, l.pnl);
    if (l.expiredAssumed) {
      r.expiredAssumed.lots++;
      r.expiredAssumed.pnl += l.pnl;
      if (l.expiryClose == null) r.expiredAssumed.unverified++;
      if (l.cashSettledAt) r.expiredAssumed.cashSettled++;
    }
  }
  for (const x of model.fifo.exercised) {
    if (x.expiry < model.yearStart || x.expiry > model.yearEnd) continue;
    const r = row(x.accountTag, x.accountClass, 'fills');
    r.exercised.lots++;
    r.exercised.premium += x.premium;
  }
  for (const c of model.closedLots) {
    if (!STATEMENT_TAGS.has(c.account_tag) || c.sale_date < model.yearStart || c.sale_date > model.yearEnd) continue;
    const r = row(c.account_tag, 'taxable', 'statement');
    const assetType = assetOf(c.asset_type);
    const s1256 = c.rec_type === 'Fee' || is1256(c.symbol, assetType);
    const term = c.open_date && c.rec_type !== 'Short' ? termOf(c.open_date, c.sale_date) : 'ST';
    add(r, treatmentOf('taxable', s1256, term), c.pnl);
    if (c.rec_type === 'WS_Adj') r.brokerWashAddBack += c.pnl;
  }
  for (const r of rows.values()) {
    const s = split6040(r.s1256);
    r.s1256Lt = s.lt;
    r.s1256St = s.st;
  }
  const order = (r: RealizedRow) => (r.source === 'fills' ? 0 : 1);
  return [...rows.values()].sort((a, b) => order(a) - order(b) || a.accountTag.localeCompare(b.accountTag));
}

// ── Section 1256 and the carryback sheet ──

export interface Open1256 { accountTag: string; symbol: string; assetType: string; quantity: number; openPnl: number }

export interface CarrybackStep {
  year: number;
  prior1256: number | null;
  /** That year's capital gain net income (Schedule D line 16), null when not entered. */
  capitalGainNet: number | null;
  source: string | null;
  /** What the year can take: the lesser of its net 1256 gain and its capital gain net income; null until both are entered. */
  room: number | null;
  /** null while the sheet is incomplete. */
  applied: number | null;
  remaining: number | null;
}

export interface Carryback {
  /** Net 1256 loss (after marking open positions), as a positive number; 0 if a gain. */
  net1256Loss: number;
  /** Net capital loss of the year (all taxable treatments), positive; 0 if a gain. */
  netCapitalLoss: number;
  /** §1211(b): the part of a net capital loss taken against ordinary income ($3,000; $1,500 married filing separately). */
  allowance: number;
  /** §1212(c)(4)(A): the net capital loss on 1256 contracts alone (§1222(10): after the allowance). */
  prong1256: number;
  /** §1212(c)(4)(B): the capital loss carryover without the election (net capital loss after the allowance). */
  prongCarryover: number;
  /** The lesser of the two, if the owner elects (Form 6781 box D). */
  available: number;
  /** All three prior years have both figures; until then no per-year split is shown. */
  complete: boolean;
  /** What is missing for the split, e.g. "2023: capital gain net income". */
  missing: string[];
  steps: CarrybackStep[];
  carriedBack: number | null;
  /** Not absorbed by the three prior years: carried forward. */
  carriedForward: number | null;
}

/**
 * §1212(c): an individual may elect to carry a net Section 1256 contracts
 * loss back three years, earliest first. The amount is the lesser of (A) the
 * year's net capital loss on 1256 contracts alone and (B) its capital loss
 * carryover without the election; both are after the §1211(b) allowance
 * (§1222(10) defines a net capital loss net of it), so each is the loss less
 * $3,000 ($1,500 married filing separately). In each prior year it absorbs at
 * most the lesser of that year's net 1256 gain and its capital gain net
 * income (§1212(c)(5)), and it may not create or increase a net operating
 * loss there (§1212(c)(3)(B): the CPA's check, it needs the whole return).
 * §1212(b)(2)'s adjustment of the carryover for a year with negative taxable
 * income is also left to the CPA. The per-year split is shown only once all
 * three prior years have both figures: an unentered year can't be skipped.
 */
export function carrybackSheet(
  year: number, net1256: number, netCapital: number, prior: Prior1256Row[], opts: { allowance?: number } = {},
): Carryback {
  const allowance = opts.allowance ?? 3000;
  const net1256Loss = net1256 < 0 ? -net1256 : 0;
  const netCapitalLoss = netCapital < 0 ? -netCapital : 0;
  const prong1256 = Math.max(0, net1256Loss - Math.min(allowance, net1256Loss));
  const prongCarryover = Math.max(0, netCapitalLoss - Math.min(allowance, netCapitalLoss));
  const available = Math.min(prong1256, prongCarryover);
  const missing: string[] = [];
  const rows = [year - 3, year - 2, year - 1].map((y) => {
    const p = prior.find((r) => r.year === y) ?? null;
    if (!p) missing.push(`${y}: net §1256 and capital gain net income`);
    else if (p.capital_gain_net == null) missing.push(`${y}: capital gain net income`);
    const cgn = p?.capital_gain_net ?? null;
    const room = p && cgn != null ? Math.max(0, Math.min(p.net, cgn)) : null;
    return { year: y, p, cgn, room };
  });
  const complete = missing.length === 0;
  let left = available;
  const steps: CarrybackStep[] = rows.map(({ year: y, p, cgn, room }) => {
    const applied = complete ? Math.min(left, room ?? 0) : null;
    if (applied != null) left -= applied;
    return { year: y, prior1256: p ? p.net : null, capitalGainNet: cgn, source: p ? p.source : null, room, applied, remaining: complete ? left : null };
  });
  return {
    net1256Loss, netCapitalLoss, allowance, prong1256, prongCarryover, available, complete, missing, steps,
    carriedBack: complete ? available - left : null, carriedForward: complete ? left : null,
  };
}

export interface Sheet1256 {
  year: number;
  realized: { accountTag: string; pnl: number }[];
  realizedTotal: number;
  open: Open1256[];
  /** null when the positions couldn't be read. */
  openTotal: number | null;
  net: number;
  lt: number;
  st: number;
  prior: Prior1256Row[];
  /** On the base reading of the year's net capital: identical washes, the Roth in, the 401k out. */
  carryback: Carryback;
}

/** One reading of the year's net capital, by which judgment calls are counted. */
export interface NetCapitalReading {
  key: 'before' | 'identical' | 'identical+401k' | 'options' | 'options+401k';
  label: string;
  /** Calls bought (or puts sold) on a stock sold at a loss counted as replacements ("options to acquire", §1091(a)). */
  options: boolean;
  /** The 401k counted like an IRA (lost for good). */
  with401k: boolean;
  net: number;
  /** The §1212(c) carryback on this reading. */
  carryback: number;
}

export function open1256(positions: TaxPosition[]): Open1256[] {
  return positions
    .filter((p) => accountClassOf(p.accountTag) === 'taxable' && is1256(p.symbol, p.assetType) && p.quantity !== 0)
    .map((p) => ({ accountTag: p.accountTag, symbol: p.symbol, assetType: p.assetType, quantity: p.quantity, openPnl: p.openPnL }));
}

// ── Wash sales, for the panel ──

export interface WashRow extends WashMatch {
  lossAccountLabel: string;
  acqAccountLabel: string;
  /** Who reports or adjusts it. */
  who: string;
}

export const LOCATION_LABEL: Record<WashMatch['location'], string> = {
  'same-account': 'same account, identical: broker-reported',
  'same-account-adjust': 'same account, not on the 1099-B: you/CPA adjust',
  'other-taxable': 'other taxable account: you/CPA adjust',
  roth: 'TS-R Roth: lost for good',
  '401k': 'SC-4k 401k: possibly lost for good',
};

export function washRows(model: TaxModel): WashRow[] {
  return model.wash.matches
    .filter((m) => m.saleDate >= model.yearStart && m.saleDate <= model.yearEnd)
    .map((m) => ({ ...m, lossAccountLabel: accountLabel(m.lossAccountTag), acqAccountLabel: accountLabel(m.acqAccountTag), who: LOCATION_LABEL[m.location] }));
}

// ── The year in one object ──

export interface TaxSummary {
  year: number;
  asOf: string;
  realized: RealizedRow[];
  taxable: { st: number; lt: number; s1256Realized: number; s1256Open: number | null; s1256: number; untaxed: number };
  wash: {
    totals: WashTotals[];
    /** Definite + likely: what the washes add back to the year (lost in the Roth, or deferred; the 401k apart). */
    effect: WashEffect;
    effectDefinite: WashEffect;
  };
  /**
   * The year's taxable net (ST + LT + 1256): before the cross-account washes
   * the 1099s don't show; `definite` = identical washes (the Roth in, the 401k
   * out), the carryback sheet's base; `likely` = with options to acquire too.
   * `readings` = every combination, each with its carryback: the CPA's call.
   */
  netCapital: { beforeWash: number; definite: number; likely: number; readings: NetCapitalReading[] };
  sheet1256: Sheet1256;
  compare: MethodCompare[];
  reconcile: {
    /**
     * Brokers' own wash add-backs (statement WS_Adj legs) vs the desk's
     * same-account matches, per account; `deskThrough` counts the desk's only
     * to the broker legs' last sale date (the statements' end).
     */
    brokerWash: {
      accountTag: string;
      /** fills = a live account matched by the desk from its fills; statement = a closed account, whose broker washes the desk takes as reported. */
      source: 'fills' | 'statement';
      broker: number;
      brokerThrough: string | null;
      /** fills: the desk's same-account identical matches; statement: identical same-account matches beyond the broker's (not on the statement). */
      desk: number;
      deskThrough: number;
      deskDeferred: number;
      /** §1091(e) same-account matches (a short-sale loss and a sale of the stock), apart: whether the broker counts them is open. */
      deskSale: number;
      deskSaleThrough: number;
    }[];
  };
  unmatchedCloses: { accountTag: string; count: number; quantity: number }[];
  notes: string[];
}

export function buildSummary(model: TaxModel, positions: TaxPosition[] | null, opts: { allowance?: number } = {}): TaxSummary {
  const realized = realizedRows(model);
  const taxed = realized.filter((r) => r.accountClass === 'taxable');
  const st = taxed.reduce((s, r) => s + r.st, 0);
  const lt = taxed.reduce((s, r) => s + r.lt, 0);
  const s1256Realized = taxed.reduce((s, r) => s + r.s1256, 0);
  const untaxed = realized.reduce((s, r) => s + r.untaxed, 0);
  const isCurrent = model.asOf <= model.yearEnd;
  const open = positions && isCurrent ? open1256(positions) : [];
  const s1256Open = positions ? (isCurrent ? open.reduce((s, p) => s + p.openPnl, 0) : 0) : null;
  const s1256 = s1256Realized + (s1256Open ?? 0);
  const effect = washEffect(model.wash.matches, model.yearStart, model.yearEnd);
  const effectDefinite = washEffect(model.wash.matches, model.yearStart, model.yearEnd, ['definite']);
  const beforeWash = st + lt + s1256;
  const cb = (net: number) => carrybackSheet(model.year, s1256, net, model.prior, opts).available;
  const reading = (key: NetCapitalReading['key'], label: string, options: boolean, with401k: boolean, net: number): NetCapitalReading =>
    ({ key, label, options, with401k, net, carryback: cb(net) });
  const readings: NetCapitalReading[] = [
    reading('before', 'before cross-account washes (the 1099-Bs alone)', false, false, beforeWash),
    reading('identical', 'identical washes; the Roth lost, the 401k not', false, false, beforeWash + effectDefinite.total),
    reading('identical+401k', 'identical washes; the 401k lost too', false, true, beforeWash + effectDefinite.totalWith401k),
    reading('options', 'with calls bought on stock sold at a loss; the 401k not', true, false, beforeWash + effect.total),
    reading('options+401k', 'with calls bought, and the 401k lost too', true, true, beforeWash + effect.totalWith401k),
  ];
  const netCapital = { beforeWash, definite: beforeWash + effectDefinite.total, likely: beforeWash + effect.total, readings };
  const sheet1256: Sheet1256 = {
    year: model.year,
    realized: taxed.filter((r) => Math.abs(r.s1256) > 0.005).map((r) => ({ accountTag: r.accountTag, pnl: r.s1256 })),
    realizedTotal: s1256Realized,
    open,
    openTotal: s1256Open,
    net: s1256,
    lt: split6040(s1256).lt,
    st: split6040(s1256).st,
    prior: [...model.prior].sort((a, b) => a.year - b.year),
    carryback: carrybackSheet(model.year, s1256, netCapital.definite, model.prior, opts),
  };

  type BW = TaxSummary['reconcile']['brokerWash'][number];
  const brokerWash = new Map<string, BW>();
  const bw = (tag: string) => brokerWash.get(tag) ?? brokerWash.set(tag, {
    accountTag: tag, source: STATEMENT_TAGS.has(tag) ? 'statement' : 'fills', broker: 0, brokerThrough: null, desk: 0, deskThrough: 0, deskDeferred: 0,
    deskSale: 0, deskSaleThrough: 0,
  }).get(tag)!;
  for (const c of model.closedLots) {
    if (c.rec_type !== 'WS_Adj' || c.sale_date < model.yearStart || c.sale_date > model.yearEnd) continue;
    const r = bw(c.account_tag);
    r.broker += c.pnl;
    if (!r.brokerThrough || c.sale_date > r.brokerThrough) r.brokerThrough = c.sale_date;
  }
  for (const m of model.wash.matches) {
    if (m.strength !== 'definite' || m.acqAccountTag !== m.lossAccountTag) continue;
    if (m.saleDate < model.yearStart || m.saleDate > model.yearEnd) continue;
    if (m.rule === 'sale') {
      if (!brokerWash.has(m.lossAccountTag) && STATEMENT_TAGS.has(m.lossAccountTag)) continue;
      const r = bw(m.lossAccountTag);
      r.deskSale += m.disallowed;
      if (r.brokerThrough && m.saleDate <= r.brokerThrough) r.deskSaleThrough += m.disallowed;
      continue;
    }
    // Live accounts: the desk's identical same-account matches, the broker's to report. Closed accounts: the extras beyond the broker's.
    if (m.location !== (STATEMENT_TAGS.has(m.lossAccountTag) ? 'same-account-adjust' : 'same-account')) continue;
    const r = bw(m.lossAccountTag);
    r.desk += m.disallowed;
    r.deskDeferred += m.deferred;
    if (r.brokerThrough && m.saleDate <= r.brokerThrough) r.deskThrough += m.disallowed;
  }

  const unmatched = new Map<string, { accountTag: string; count: number; quantity: number }>();
  for (const u of model.fifo.unmatched) {
    if (u.date < model.yearStart || u.date > model.yearEnd) continue;
    const r = unmatched.get(u.accountTag) ?? unmatched.set(u.accountTag, { accountTag: u.accountTag, count: 0, quantity: 0 }).get(u.accountTag)!;
    r.count++;
    r.quantity += u.quantity;
  }

  const notes: string[] = [];
  const usd0 = (n: number) => `${n < 0 ? '-' : ''}$${Math.round(Math.abs(n)).toLocaleString('en-US')}`;
  const exp = realized.reduce((a, r) => ({
    lots: a.lots + r.expiredAssumed.lots, pnl: a.pnl + r.expiredAssumed.pnl, unverified: a.unverified + r.expiredAssumed.unverified, cash: a.cash + r.expiredAssumed.cashSettled,
  }), { lots: 0, pnl: 0, unverified: 0, cash: 0 });
  if (exp.lots) {
    notes.push(`${exp.lots} option lot(s) past expiry have no closing fill (TradeStation reports none for an expiry): closed on the expiry date at 0 when out of the money at the underlying's close${exp.cash ? `, or at intrinsic value (${exp.cash} cash-settled index lot(s) in the money)` : ''}; ${usd0(exp.pnl)} in all.${exp.unverified ? ` ${exp.unverified} could not be checked (no close on file) and are taken as worthless.` : ''}`);
  }
  const ex = model.fifo.exercised.filter((x) => x.expiry >= model.yearStart && x.expiry <= model.yearEnd);
  if (ex.length) {
    notes.push(`Exercised or assigned? ${ex.length} equity option lot(s) were in the money at expiry with no closing fill: ${ex.slice(0, 6).map((x) => `${x.accountTag} ${x.symbol} ×${x.quantity} (close ${x.close})`).join(', ')}${ex.length > 6 ? ', …' : ''}. Left out of realized: the premium goes into the shares' basis or proceeds; check the statement.`);
  }
  if (positions === null) notes.push('Positions could not be read: open Section 1256 positions are not marked to market.');
  // TradeStation fills carry commissions only: SEC Section 31 and FINRA TAF fees are on the statement, not in the fills.
  const tsSells = model.fifo.lots.filter((l) => l.accountTag.startsWith('TS-') && l.accountClass === 'taxable' && l.kind === 'stock' && l.closeFillId
    && l.sold >= model.yearStart && l.sold <= model.yearEnd).reduce((s, l) => s + l.proceeds, 0);
  if (tsSells > 0) notes.push(`TradeStation fills carry no SEC or FINRA TAF fees; the 1099-B nets them out of proceeds. On ${usd0(tsSells)} of TS-M stock sales this year that is roughly ${usd0(tsSells * 0.000042)} (about 0.004% of proceeds, the 2026 TS-M statement gap through 8/28), so the desk's TS-M result runs that much high.`);
  if (realized.some((r) => r.accountTag === 'SC-F')) notes.push('SC-F is its realized legs. Form 6781 takes the 1099-B total (box 11), which also reverses the 12/31/2025 mark on any contract held over year end: reconcile 2026 to SC-F\'s 2026 1099-B box 10/11 and 2025 to its box 11.');
  const s1091e = model.wash.matches.filter((m) => m.rule === 'sale' && m.saleDate >= model.yearStart && m.saleDate <= model.yearEnd);
  if (s1091e.length) notes.push(`§1091(e): ${new Set(s1091e.map((m) => m.lossId)).size} short-sale loss(es) with a sale of the same stock within 30 days, ${usd0(s1091e.reduce((s, m) => s + m.disallowed, 0))} (shown as rule "sale"). How such a disallowed loss carries is for the CPA; it is not in the net capital readings.`);
  if (realized.some((r) => r.accountTag === 'IB-T')) notes.push('IB-T: the IBKR statement has no trade dates or quantities: its lots are dated 7/20 (account emptied), counted short-term (funded 3/31), and not checked for wash sales.');
  notes.push('Live accounts are matched FIFO from the stored fills (the brokers\' default); closed accounts use the brokers\' statements as imported by the trading-analyzer.');

  return {
    year: model.year, asOf: model.asOf, realized,
    taxable: { st, lt, s1256Realized, s1256Open, s1256, untaxed },
    wash: { totals: washTotals(model.wash.matches, model.yearStart, model.yearEnd), effect, effectDefinite },
    netCapital, sheet1256, compare: model.compare,
    reconcile: { brokerWash: [...brokerWash.values()].sort((a, b) => a.accountTag.localeCompare(b.accountTag)) },
    unmatchedCloses: [...unmatched.values()],
    notes,
  };
}

// ── Harvest list ──

export interface HarvestReplacement {
  accountTag: string;
  symbol: string;
  date: string;
  /** Shares-equivalent bought. */
  shares: number;
  /** Of those, still held today. */
  held: number;
  strength: 'definite' | 'likely';
}

export interface HarvestRow {
  accountTag: string;
  symbol: string;
  underlying: string;
  assetType: string;
  quantity: number;
  marketValue: number;
  openPnl: number;
  /** Earliest still-open purchase in this account (FIFO), and the term if sold today. */
  acquired: string | null;
  term: 'ST' | 'LT' | null;
  /** Purchases in any account in the last 30 days that would wash a sale today (not this position's own lots), held or not. */
  replacements: HarvestReplacement[];
  /**
   * The first day a sale is clear of every one of those purchases, held or not
   * (§1091(a) has no held-at-sale condition): the latest + 31 days, today if none.
   */
  firstCleanSale: string;
  /** The same counting only purchases still held (the desk's matching convention, a judgment call for the CPA). */
  firstCleanSaleHeldOnly: string;
  /** After selling on that day, don't buy it (or a call on it) in ANY account, the Roth included, until this date. */
  noRebuyUntil: string;
  /** Roth/401k purchases among the replacements: a sale before firstCleanSale loses that part for good. */
  permanentRisk: boolean;
}

/** Taxable open losses (non-1256), with the dates a sale stays clear of wash sales. */
export function harvestList(model: TaxModel, positions: TaxPosition[]): HarvestRow[] {
  const today = model.asOf;
  const since = addDays(today, -WINDOW_DAYS);
  const out: HarvestRow[] = [];
  for (const p of positions) {
    if (accountClassOf(p.accountTag) !== 'taxable') continue;
    if (p.assetType !== 'equity' && p.assetType !== 'option') continue;
    if (is1256(p.symbol, p.assetType) || !(p.openPnL < 0) || p.quantity === 0) continue;
    const contract = contractKey(p.symbol, p.assetType);
    const lossLike = {
      kind: instrumentKind(p.symbol, p.assetType), side: (p.quantity > 0 ? 'long' : 'short') as 'long' | 'short',
      contract, underlying: underlyingName(p.symbol, p.assetType),
    };
    const ownOpen = model.fifo.open.filter((o) => o.accountTag === p.accountTag && contractKey(o.symbol, o.assetType) === contract);
    const ownIds = new Set(ownOpen.map((o) => o.openFillId));
    const replacements: HarvestReplacement[] = [];
    for (const a of model.acquisitions) {
      if (a.date < since || a.date > today || a.is1256 || ownIds.has(a.id)) continue;
      const strength = strengthOf(lossLike, a);
      if (strength !== 'definite' && strength !== 'likely') continue;
      const held = Math.max(0, a.shares - a.disposals.reduce((s, d) => s + d.shares, 0));
      replacements.push({ accountTag: a.accountTag, symbol: a.symbol, date: a.date, shares: a.shares, held, strength });
    }
    replacements.sort((x, y) => y.date.localeCompare(x.date));
    const cleanAfter = (list: HarvestReplacement[]) => {
      const latest = list[0]?.date ?? null;
      const clean = latest ? addDays(latest, WINDOW_DAYS + 1) : today;
      return clean > today ? clean : today;
    };
    const firstCleanSale = cleanAfter(replacements);
    const firstCleanSaleHeldOnly = cleanAfter(replacements.filter((r) => r.held > 1e-9));
    const acquired = ownOpen.map((o) => o.acquired).sort()[0] ?? null;
    out.push({
      accountTag: p.accountTag, symbol: p.symbol, underlying: lossLike.underlying, assetType: p.assetType, quantity: p.quantity,
      marketValue: p.marketValue, openPnl: p.openPnL, acquired,
      term: acquired ? termOf(acquired, firstCleanSale, lossLike.side) : null,
      replacements, firstCleanSale, firstCleanSaleHeldOnly, noRebuyUntil: addDays(firstCleanSale, WINDOW_DAYS + 1),
      permanentRisk: replacements.some((r) => accountClassOf(r.accountTag) !== 'taxable'),
    });
  }
  return out.sort((a, b) => a.openPnl - b.openPnl);
}

// ── A buy now: what would it wash? (pre-trade check, alerts) ──

export interface WashExposure {
  lossId: string;
  accountTag: string;
  symbol: string;
  saleDate: string;
  /** The loss still unmatched by earlier replacements (positive dollars). */
  unwashed: number;
  /** The shares-equivalent that loss is on: a buy washes at most this many shares' worth. */
  unmatchedShares: number;
  loss: number;
  strength: 'definite' | 'likely';
}

/**
 * Taxable losses in `underlying` sold within the last 30 days (to `date`) that
 * an opening `kind`/`side` trade today would replace, with the part not yet
 * washed by earlier purchases.
 */
export function washExposure(
  model: TaxModel, underlying: string, trade: { kind: 'stock' | 'call' | 'put'; side: 'buy' | 'sell'; contract?: string }, date: string,
): WashExposure[] {
  const out: WashExposure[] = [];
  const name = underlying;
  for (const s of model.sales) {
    if (s.underlying !== name || s.is1256 || s.accountClass !== 'taxable') continue;
    if (s.saleDate > date || daysBetween(s.saleDate, date) > WINDOW_DAYS) continue;
    const r = model.wash.sales.get(s.id);
    if (!r || !(r.loss > 0) || !(r.lossShares > 0)) continue;
    const strength = strengthOf(s, { kind: trade.kind, side: trade.side, contract: trade.contract ?? (trade.kind === 'stock' ? name : `${name} ?`), underlying: name });
    if (strength !== 'definite' && strength !== 'likely') continue;
    const unwashed = r.loss * (r.unmatchedShares / r.lossShares);
    if (unwashed < 1) continue;
    out.push({ lossId: s.id, accountTag: s.accountTag, symbol: s.symbol, saleDate: s.saleDate, unwashed, unmatchedShares: r.unmatchedShares, loss: r.loss, strength });
  }
  return out.sort((a, b) => b.saleDate.localeCompare(a.saleDate));
}

/**
 * What a buy of `shares` (shares-equivalent; null = size unknown) would wash
 * of these exposures: the earliest losses first (Reg. 1.1091-1(b)), share for
 * share. With no size, the whole unwashed loss is the most it could wash.
 */
export function washOnBuy(exposure: WashExposure[], shares: number | null): { amount: number; shares: number; capped: boolean; used: WashExposure[] } {
  const ordered = [...exposure].sort((a, b) => a.saleDate.localeCompare(b.saleDate));
  let left = shares ?? Infinity;
  let amount = 0, matched = 0;
  const used: WashExposure[] = [];
  for (const e of ordered) {
    if (left <= 1e-9) break;
    const q = Math.min(left, e.unmatchedShares);
    if (q <= 1e-9) continue;
    amount += e.unwashed * (q / e.unmatchedShares);
    matched += q;
    left -= q;
    used.push(e);
  }
  return { amount, shares: matched, capped: shares != null && shares < exposure.reduce((s, e) => s + e.unmatchedShares, 0), used };
}
