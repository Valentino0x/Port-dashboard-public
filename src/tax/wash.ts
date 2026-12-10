/**
 * Wash sales (§1091) across every account, as facts for the CPA. Pure.
 *
 * A loss on a sale in a taxable account is disallowed when substantially
 * identical stock is acquired within 30 calendar days before or after the sale
 * (ET dates, 61 days in all), in any account the owner controls — the IRA
 * included (Rev. Rul. 2008-5: a loss washed by an IRA purchase is lost for
 * good, since the IRA's basis can't carry it).
 *
 * Sales are taken in time order and each loss draws on one shared pool of
 * replacement acquisitions, earliest acquisition first (Reg. 1.1091-1(b), (e)),
 * share for share (an equity option = 100 shares). A disallowed loss is added
 * to the replacement's basis and carried with those shares: when they are
 * sold, the carried basis comes off that sale's result (and can be washed
 * again, as brokers report). What is still carried at year end on shares
 * still held is deferred to the next year.
 *
 * Choices (each a judgment call to check with the CPA):
 *   - The loss lot's own purchase is never its replacement, nor are the other
 *     shares of that same fill (Rev. Rul. 56-602).
 *   - A purchase before the sale counts only for shares still held when the
 *     loss sale happens: shares bought and already sold (or sold in this same
 *     sale) replace nothing. A purchase after the sale counts in full.
 *   - Strength: "definite" = the same stock or the same option contract;
 *     "likely" = a stock loss and a call bought or a put sold on it (§1091(a):
 *     a contract or option to acquire); "possible" = an option loss and the
 *     stock or another series on the same side. Definite and likely share the
 *     pool and carry basis; possible matches are a separate upper bound that
 *     takes from what is left and carries nothing.
 *   - A short-sale loss is washed by a new short sale of the same stock or
 *     contract, and by a sale of the same stock (§1091(e): "substantially
 *     identical stock ... sold, or another short sale ... entered into" within
 *     30 days of the closing). A sale replaces nothing, so how such a
 *     disallowed loss carries is the CPA's call: those matches (rule 'sale')
 *     carry no basis and stay out of `washEffect`; they draw on the sold
 *     shares, each share once, after the new short sales.
 *   - Section 1256 contracts are out, both as losses and as replacements:
 *     they are marked to market at year end, and brokers report no washes on
 *     them.
 *   - Closed accounts' lots come from the brokers' statements. Their own
 *     wash-sale legs (WS_Adj: the loss the broker disallowed on that sale, by
 *     symbol and sale date) come off those sales first (`brokerWashed`), so a
 *     loss the broker already washed is never washed again elsewhere; the
 *     replacement's statement cost already carries it.
 *   - Only an identical replacement in the same account is on the broker's
 *     1099-B (§6045(g), Reg. 1.6045-1(d)(6)(iii)): a same-account call bought
 *     after a stock loss is the owner's/CPA's adjustment ('same-account-adjust').
 */
import type { AccountClass } from './lots';
import type { InstrumentKind } from './instruments';

export type Strength = 'definite' | 'likely' | 'possible';
/** Where the replacement was bought, which decides who reports the adjustment and whether it comes back. */
export type WashLocation = 'same-account' | 'same-account-adjust' | 'other-taxable' | 'roth' | '401k';
/** 'acquisition' = a purchase (or new short sale) replaces the loss; 'sale' = §1091(e): a sale of the same stock washes a short-sale loss. */
export type WashRule = 'acquisition' | 'sale';

export const WINDOW_DAYS = 30;

export interface WashSale {
  id: string;
  source: 'live' | 'closed';
  accountId: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  kind: InstrumentKind;
  underlying: string;
  /** contractKey: the same for one contract whichever broker spelled it. */
  contract: string;
  side: 'long' | 'short';
  saleDate: string;
  saleTime: string | null;
  acquired: string | null;
  /** Shares-equivalent sold; 0 when the statement gave no quantity (not matchable). */
  shares: number;
  /** Realized result before any basis this engine carries in. */
  pnl: number;
  /** The lot's own acquisition (opening fill id, or the closed lot's key). */
  acquisitionId: string | null;
  is1256: boolean;
  /** Shares and dollars of this sale's loss the broker already washed in the same account (statement WS_Adj legs). */
  brokerWashed?: { shares: number; amount: number };
}

/** A sale of stock (closing a long), for §1091(e): it washes a short-sale loss in the same stock. */
export interface WashSaleEvent {
  id: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  underlying: string;
  date: string;
  time: string | null;
  shares: number;
}

export interface WashAcquisition {
  id: string;
  /** Shares the broker already used as replacements for its own washes (a closed account's WS_Adj legs). */
  brokerUsed?: number;
  source: 'live' | 'closed';
  accountId: string;
  accountTag: string;
  accountClass: AccountClass;
  symbol: string;
  kind: InstrumentKind;
  underlying: string;
  contract: string;
  /** 'sell' = a short sale (sell to open). */
  side: 'buy' | 'sell';
  date: string;
  time: string | null;
  shares: number;
  /** When its shares left the book (closes, expiries), shares-equivalent. */
  disposals: { date: string; time: string | null; shares: number }[];
  is1256: boolean;
}

export interface WashMatch {
  lossId: string;
  lossAccountTag: string;
  lossSymbol: string;
  lossSide: 'long' | 'short';
  saleDate: string;
  /** The loss lot's whole result after carried-in basis (negative). */
  lossPnl: number;
  lossShares: number;
  acqId: string;
  acqAccountTag: string;
  acqAccountClass: AccountClass;
  acqSymbol: string;
  acqSide: 'buy' | 'sell';
  acqDate: string;
  shares: number;
  /** Positive dollars of loss disallowed by this match. */
  disallowed: number;
  strength: Strength;
  location: WashLocation;
  rule: WashRule;
  /** Basis added to the replacement (0 in an IRA, for possible matches and for §1091(e) sales). */
  basisCarried: number;
  /** Part of the carried basis still on shares held at year end: deferred to the next year. */
  deferred: number;
  /** Replacement shares still held at year end (or now, for the current year). */
  replacementHeld: boolean;
  /** Days from the sale to the acquisition (negative = bought before). */
  offsetDays: number;
}

export interface SaleResult {
  id: string;
  /** Basis carried in from earlier washes and taken off this sale. */
  carriedIn: number;
  adjPnl: number;
  /** The loss open to washing after the broker's own same-account washes (positive; 0 for a gain). */
  loss: number;
  /** Shares that loss is on. */
  lossShares: number;
  /** Shares of a loss sale left unmatched by definite/likely replacements. */
  unmatchedShares: number;
}

export interface WashResult {
  matches: WashMatch[];
  sales: Map<string, SaleResult>;
}

const DAY = 86_400_000;
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / DAY);
}
export function addDays(ymd: string, n: number): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Which tier, if any, an acquisition replaces a loss in. */
export function strengthOf(loss: Pick<WashSale, 'kind' | 'side' | 'contract' | 'underlying'>, acq: Pick<WashAcquisition, 'kind' | 'side' | 'contract' | 'underlying'>): Strength | null {
  if (loss.underlying !== acq.underlying) return null;
  const opensSameSide = (loss.side === 'long') === (acq.side === 'buy');
  if (loss.contract === acq.contract && loss.kind === acq.kind) return opensSameSide ? 'definite' : null;
  if (loss.side === 'long' && loss.kind === 'stock') {
    if (acq.kind === 'call' && acq.side === 'buy') return 'likely';
    if (acq.kind === 'put' && acq.side === 'sell') return 'likely';
    return null;
  }
  if (loss.side === 'long' && loss.kind === 'call') {
    if (acq.kind === 'stock' && acq.side === 'buy') return 'possible';
    if (acq.kind === 'call' && acq.side === 'buy') return 'possible';
    return null;
  }
  if (loss.side === 'long' && loss.kind === 'put') {
    if (acq.kind === 'put' && acq.side === 'buy') return 'possible';
    return null;
  }
  return null;
}

/** The order a sale is processed in: its time, or late in the ET day when only the date is known. */
const saleKey = (s: Pick<WashSale, 'saleTime' | 'saleDate'>) => s.saleTime ?? `${s.saleDate}T21:00:00.000Z`;
const acqKey = (a: Pick<WashAcquisition, 'time' | 'date'>) => a.time ?? `${a.date}T21:00:00.000Z`;

/** Bought before the sale? Same day without both times counts as before (it must then still be held). */
function before(a: WashAcquisition, s: WashSale): boolean {
  if (a.time && s.saleTime) return a.time < s.saleTime;
  return a.date <= s.saleDate;
}

/** Shares of a purchase made before the sale that are still held when the sale happens. */
function heldAtSale(a: WashAcquisition, s: WashSale): number {
  const gone = a.disposals
    .filter((d) => (d.time && s.saleTime ? d.time <= s.saleTime : d.date <= s.saleDate))
    .reduce((t, d) => t + d.shares, 0);
  return Math.max(0, a.shares - gone);
}

function heldAt(a: WashAcquisition, date: string): number {
  return Math.max(0, a.shares - a.disposals.filter((d) => d.date <= date).reduce((t, d) => t + d.shares, 0));
}

/** Where a replacement sits; a same-account one is broker-reported only when identical (definite, a purchase). */
export function locationOf(
  lossAccountTag: string, acq: Pick<WashAcquisition, 'accountTag' | 'accountClass'>, strength: Strength = 'definite', rule: WashRule = 'acquisition',
): WashLocation {
  if (acq.accountClass === 'roth') return 'roth';
  if (acq.accountClass === '401k') return '401k';
  if (acq.accountTag !== lossAccountTag) return 'other-taxable';
  return strength === 'definite' && rule === 'acquisition' ? 'same-account' : 'same-account-adjust';
}

/** Locations whose replacement takes the disallowed loss into its basis (a taxable account). */
const TAXABLE_LOCATIONS: WashLocation[] = ['same-account', 'same-account-adjust', 'other-taxable'];

interface Block { matchIdx: number; shares: number; amount: number }

/**
 * Find the wash sales among `sales` (all taxable disposals, gains included:
 * a gain on shares carrying a washed loss can turn into a loss) against
 * `acquisitions` (every account's opening fills and closed-account lots).
 * `yearEnd` decides what is deferred: carried basis still on shares held then.
 */
export function findWashSales(
  sales: WashSale[], acquisitions: WashAcquisition[], opts: { yearEnd: string; saleEvents?: WashSaleEvent[] },
): WashResult {
  const byName = new Map<string, WashAcquisition[]>();
  for (const a of acquisitions) {
    if (a.is1256 || !(a.shares > 0)) continue;
    (byName.get(a.underlying) ?? byName.set(a.underlying, []).get(a.underlying)!).push(a);
  }
  for (const list of byName.values()) list.sort((x, y) => x.date.localeCompare(y.date) || acqKey(x).localeCompare(acqKey(y)) || x.id.localeCompare(y.id));
  const salesByName = new Map<string, WashSaleEvent[]>();
  for (const e of opts.saleEvents ?? []) {
    if (!(e.shares > 0)) continue;
    (salesByName.get(e.underlying) ?? salesByName.set(e.underlying, []).get(e.underlying)!).push(e);
  }
  for (const list of salesByName.values()) list.sort((x, y) => x.date.localeCompare(y.date) || acqKey(x).localeCompare(acqKey(y)) || x.id.localeCompare(y.id));
  const usedSale = new Map<string, number>();

  const used = new Map<string, number>();
  for (const list of byName.values()) for (const a of list) if (a.brokerUsed) used.set(a.id, a.brokerUsed);
  const usedPossible = new Map<string, number>();
  const blocks = new Map<string, Block[]>();
  const matches: WashMatch[] = [];
  const results = new Map<string, SaleResult>();

  const ordered = [...sales].filter((s) => s.saleDate <= opts.yearEnd)
    .sort((a, b) => saleKey(a).localeCompare(saleKey(b)) || a.id.localeCompare(b.id));

  for (const s of ordered) {
    // Basis carried onto this sale's shares by earlier washes, oldest first.
    let carriedIn = 0;
    const bl = s.acquisitionId ? blocks.get(s.acquisitionId) : undefined;
    if (bl && s.shares > 0) {
      let need = s.shares;
      for (const b of bl) {
        if (need <= 1e-9) break;
        if (b.shares <= 1e-9) continue;
        const take = Math.min(b.shares, need);
        const amt = b.amount * (take / b.shares);
        carriedIn += amt;
        b.amount -= amt;
        b.shares -= take;
        need -= take;
      }
    }
    const adjPnl = s.pnl - carriedIn;
    // The broker's own same-account washes on this sale (closed accounts' statements) come off first.
    const bw = s.brokerWashed;
    const lossShares = Math.max(0, s.shares - (bw?.shares ?? 0));
    const loss = Math.max(0, -(adjPnl + (bw?.amount ?? 0)));
    const result: SaleResult = { id: s.id, carriedIn, adjPnl, loss: 0, lossShares: 0, unmatchedShares: 0 };
    results.set(s.id, result);
    if (s.is1256 || s.accountClass !== 'taxable' || !(loss > 0.005) || !(lossShares > 1e-9)) continue;
    result.loss = loss;
    result.lossShares = lossShares;

    const cands = (byName.get(s.underlying) ?? []).filter((a) => a.id !== s.acquisitionId
      && Math.abs(daysBetween(s.saleDate, a.date)) <= WINDOW_DAYS);
    let left = lossShares;
    const take = (a: WashAcquisition, strength: Strength, avail: number) => {
      const q = Math.min(left, avail);
      if (q <= 1e-9) return;
      const disallowed = loss * (q / lossShares);
      let location = locationOf(s.accountTag, a, strength);
      // A closed account's statement already carries the broker's own washes (taken off first): one the desk finds beyond them isn't on it.
      if (location === 'same-account' && s.source === 'closed' && a.source === 'closed') location = 'same-account-adjust';
      const carries = strength !== 'possible' && TAXABLE_LOCATIONS.includes(location);
      const m: WashMatch = {
        lossId: s.id, lossAccountTag: s.accountTag, lossSymbol: s.symbol, lossSide: s.side, saleDate: s.saleDate,
        lossPnl: -loss, lossShares,
        acqId: a.id, acqAccountTag: a.accountTag, acqAccountClass: a.accountClass, acqSymbol: a.symbol, acqSide: a.side,
        acqDate: a.date, shares: q, disallowed, strength, location, rule: 'acquisition',
        basisCarried: carries ? disallowed : 0,
        deferred: 0, replacementHeld: heldAt(a, opts.yearEnd) > 1e-9, offsetDays: daysBetween(s.saleDate, a.date),
      };
      matches.push(m);
      if (carries) (blocks.get(a.id) ?? blocks.set(a.id, []).get(a.id)!).push({ matchIdx: matches.length - 1, shares: q, amount: disallowed });
      if (strength === 'possible') usedPossible.set(a.id, (usedPossible.get(a.id) ?? 0) + q);
      else used.set(a.id, (used.get(a.id) ?? 0) + q);
      left -= q;
    };
    const avail = (a: WashAcquisition, possible: boolean) =>
      (before(a, s) ? heldAtSale(a, s) : a.shares) - (used.get(a.id) ?? 0) - (possible ? usedPossible.get(a.id) ?? 0 : 0);

    for (const tier of ['definite', 'likely'] as const) {
      for (const a of cands) {
        if (left <= 1e-9) break;
        if (strengthOf(s, a) !== tier) continue;
        take(a, tier, avail(a, false));
      }
    }
    // §1091(e): a short sale's loss and a sale of the same stock within the window.
    if (s.side === 'short' && s.kind === 'stock') {
      for (const e of salesByName.get(s.underlying) ?? []) {
        if (left <= 1e-9) break;
        if (Math.abs(daysBetween(s.saleDate, e.date)) > WINDOW_DAYS) continue;
        const q = Math.min(left, e.shares - (usedSale.get(e.id) ?? 0));
        if (q <= 1e-9) continue;
        matches.push({
          lossId: s.id, lossAccountTag: s.accountTag, lossSymbol: s.symbol, lossSide: s.side, saleDate: s.saleDate,
          lossPnl: -loss, lossShares,
          acqId: e.id, acqAccountTag: e.accountTag, acqAccountClass: e.accountClass, acqSymbol: e.symbol, acqSide: 'sell',
          acqDate: e.date, shares: q, disallowed: loss * (q / lossShares), strength: 'definite',
          location: locationOf(s.accountTag, e, 'definite', 'sale'), rule: 'sale',
          basisCarried: 0, deferred: 0, replacementHeld: false, offsetDays: daysBetween(s.saleDate, e.date),
        });
        usedSale.set(e.id, (usedSale.get(e.id) ?? 0) + q);
        left -= q;
      }
    }
    result.unmatchedShares = left;
    for (const a of cands) {
      if (left <= 1e-9) break;
      if (strengthOf(s, a) !== 'possible') continue;
      take(a, 'possible', avail(a, true));
    }
  }

  // What is still carried on shares held at year end is deferred.
  for (const list of blocks.values()) {
    for (const b of list) {
      if (b.amount > 0.005) matches[b.matchIdx].deferred += b.amount;
    }
  }
  return { matches, sales: results };
}

export interface WashTotals {
  strength: Strength;
  location: WashLocation;
  rule: WashRule;
  matches: number;
  losses: number;
  shares: number;
  disallowed: number;
  deferred: number;
}

/** Totals by strength and location (matches with a sale date in [from, to]). */
export function washTotals(matches: WashMatch[], from = '0000-01-01', to = '9999-12-31'): WashTotals[] {
  const by = new Map<string, WashTotals & { lossIds: Set<string> }>();
  for (const m of matches) {
    if (m.saleDate < from || m.saleDate > to) continue;
    const k = `${m.strength}|${m.location}|${m.rule}`;
    const t = by.get(k) ?? by.set(k, { strength: m.strength, location: m.location, rule: m.rule, matches: 0, losses: 0, shares: 0, disallowed: 0, deferred: 0, lossIds: new Set() }).get(k)!;
    t.matches++;
    t.lossIds.add(m.lossId);
    t.shares += m.shares;
    t.disallowed += m.disallowed;
    t.deferred += m.deferred;
  }
  const order: Strength[] = ['definite', 'likely', 'possible'];
  const locs: WashLocation[] = ['same-account', 'same-account-adjust', 'other-taxable', 'roth', '401k'];
  return [...by.values()]
    .map(({ lossIds, ...t }) => ({ ...t, losses: lossIds.size }))
    .sort((a, b) => a.rule.localeCompare(b.rule) || order.indexOf(a.strength) - order.indexOf(b.strength) || locs.indexOf(a.location) - locs.indexOf(b.location));
}

export interface WashEffect {
  /** Lost in the Roth IRA (Rev. Rul. 2008-5). */
  permanentRoth: number;
  /** Lost in the 401k if the CPA treats it like an IRA (the ruling names IRAs only). */
  possibly401k: number;
  /** Carried into replacements still held at year end. */
  deferred: number;
  /** Roth + deferred: the 401k is a separate reading. */
  total: number;
  /** Roth + 401k + deferred. */
  totalWith401k: number;
}

/**
 * What the washes change in a year's taxable result: losses lost in the Roth,
 * possibly lost in the 401k (a separate reading: Rev. Rul. 2008-5 covers IRAs),
 * and losses deferred into the next year on replacements still held. A loss
 * carried into a replacement that was sold within the year is recognized on
 * that sale, so it nets out. §1091(e) sale matches are left out (no basis to
 * carry; the CPA's call).
 */
export function washEffect(
  matches: WashMatch[], from: string, to: string, strengths: Strength[] = ['definite', 'likely'],
): WashEffect {
  let permanentRoth = 0, possibly401k = 0, deferred = 0;
  for (const m of matches) {
    if (!strengths.includes(m.strength) || m.rule !== 'acquisition' || m.saleDate < from || m.saleDate > to) continue;
    if (m.location === 'roth') permanentRoth += m.disallowed;
    else if (m.location === '401k') possibly401k += m.disallowed;
    else deferred += m.deferred;
  }
  return { permanentRoth, possibly401k, deferred, total: permanentRoth + deferred, totalWith401k: permanentRoth + possibly401k + deferred };
}
