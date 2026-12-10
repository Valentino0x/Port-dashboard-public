/**
 * The rule ledger: the year replayed through every discipline rule, entry by
 * entry, with what each flagged entry went on to make or lose. Pure: the
 * database side is data.ts ruleLedger().
 *
 * Every flag joins to money by fill id, never by date: an entry's opening
 * fills (Entry.fillIds) are the opening half of closed_trades.trade_id
 * (`${broker}-${openRawId}-${closeRawId}`, trade-sync matchLifo), and those
 * lots are grouped into round trips exactly as the journal groups them
 * (round-trips.ts groupLots / tripKeyOf). A date join would lose every
 * evening futures fill, whose UTC date is the next day.
 *
 * Per rule: entries flagged, the round trips they sit in, the flagged lots'
 * own P&L (what the breach itself made), the whole trips' P&L, the five worst,
 * the year without the flagged lots and without the whole trips, and whether
 * a live alert actually fired for each flag since the alerts began
 * (2026-11-09). The whole-trip figure is hindsight: an add or a re-entry only
 * happens after the trade went against you, so dropping the trip also drops
 * the loss that came before the flag (each rule's `caveat` says so).
 *
 * A flag belongs to its entry's year. Lots it opened that closed in a later
 * year (a December add sold in January) show beside it as `laterPnl`, never
 * in the year's money; the later year counts them in its realized P&L and
 * never flags the entry.
 */
import { groupLots, tripKeyOf, type LotRow } from '../db/round-trips';
import { biasOf } from '../db/trip-context';
import { etClock, etDateOf } from '../util/market-hours';
import {
  averagingDown, carryTrips, etDay, futuresAdds, futuresAfterLosingWeek, futuresFamily, nearMoneyLongCalls,
  reentriesAfterLoss, type DFill, type DLot, type Entry,
} from './rules';

export type LedgerLot = LotRow & DLot;
export interface LedgerAlert { dedupe_key: string; created_at: string }

export interface LedgerInput {
  year: number;
  today: string;
  /** First stored fill (ET date): the replay starts flat here. */
  from: string;
  /** First day the discipline alerts ran. */
  alertsFrom: string;
  fills: DFill[];
  entries: Entry[];
  heldBefore: (accountId: string, symbol: string, date: string) => boolean;
  /** Lots closed in the year (closed_trades rows; by the session of the close). */
  lots: LedgerLot[];
  /**
   * Lots closed just before the year: the rules that look back (a re-entry
   * after a loss that day, a losing week in a futures instrument) see them;
   * the year's money, trips and same-day count never include them.
   */
  lookback?: LedgerLot[];
  /**
   * Lots closed after the year (by session) that may hold the year's entries:
   * a flagged December add sold in January. Shown beside the flag (laterPnl),
   * never in the year's money; the later year counts them and never flags the
   * entry, which isn't its own.
   */
  later?: LedgerLot[];
  alerts: LedgerAlert[];
  priorClose: (underlying: string, date: string) => { date: string; close: number } | null;
  trendAt: (underlying: string, date: string, minutes: number | null, bias: ReturnType<typeof biasOf>) => { trend: 'up' | 'down' | 'mixed'; session: string } | null;
  /** NAV at the last snapshot before a date. */
  navBefore: (date: string) => number | null;
  settings: { sameDayAllowed: string[]; maxFirstFill: number | null; maxFuturesNotionalNw: number | null };
}

export interface LedgerItem {
  /** The flag's date: the entry's (futures: Globex session), or a same-day trip's. */
  date: string;
  symbol: string;
  accountTag: string;
  detail: string;
  /** P&L of the flagged lots themselves that closed in the year: the entry's own lots, or the same-day trip's. */
  flaggedPnl: number;
  /** The flagged entry's lots that closed after the year (a December add sold in January): later years' money, in none of this year's figures. */
  laterPnl: number;
  /** The whole round trips holding those lots. */
  tripPnl: number;
  tripKeys: string[];
  tripOpen: string | null;
  tripClose: string | null;
  /** Nothing from this flag has closed yet, in the year or after it. */
  open: boolean;
  /** The dedupe keys a live alert for this flag carries. */
  alertKeys: string[];
  /** A live rule alerts on this kind of flag now. */
  covered: boolean;
  /** Since alertsFrom: whether one of those keys pushed; null before it. */
  alerted: boolean | null;
}

export interface LedgerRule {
  key: string;
  /** The money map / review rule it enforces. */
  rule: string;
  label: string;
  note: string;
  flagged: number;
  /** Flags with nothing closed yet. */
  open: number;
  trips: number;
  flaggedPnl: number;
  /** Flagged lots that closed after the year (LedgerItem.laterPnl), kept out of every figure here. */
  laterPnl: number;
  tripPnl: number;
  /** The year's realized P&L without the flagged lots themselves: what the breaches made. */
  yearWithoutLots: number;
  /**
   * The year without the whole round trips the flags sit in. Hindsight: it
   * also drops what happened before the flag (an add or a re-entry only
   * happens after the trade went against you), so it selects on the path.
   */
  yearWithout: number;
  /** Why yearWithout overstates what the rule would have saved, where it does. */
  caveat: string | null;
  worst: LedgerItem[];
  alerts: {
    since: string;
    /** Flags dated on or after `since`. */
    flagged: number;
    alerted: number;
    /** Of those, flags no live rule alerts on. */
    notCovered: number;
    /** First alert of this kind (UTC, SQLite time). */
    first: string | null;
    /** Since this kind of alert first fired (its ET date): flags and how many pushed. */
    live: { from: string | null; flagged: number; alerted: number };
  };
  items: LedgerItem[];
}

export interface RuleLedger {
  asOf: string;
  year: number;
  from: string;
  today: string;
  alertsFrom: string;
  /** Realized P&L and round trips of lots closed in the year (live accounts). */
  yearPnl: number;
  yearTrips: number;
  yearLots: number;
  /** Lots whose opening fill isn't stored (opened before the fills begin): reachable only through same-day trips. */
  lotsWithoutFill: number;
  sameDayByAccount: { accountTag: string; trips: number; pnl: number }[];
  /** Futures trips that are one Globex session but two ET dates: entered in the evening, closed the next morning. */
  eveningFutures: { trips: number; pnl: number; items: { symbol: string; accountTag: string; open: string; close: string; pnl: number }[] };
  rules: LedgerRule[];
}

const money = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US');
const px = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const isSecurity = (t: string) => t === 'equity' || t === 'option';

/**
 * The opening fill of a lot. trade_id = `${broker}-${openRaw}-${closeRaw}` and
 * fill ids are `${broker}-${raw}`; raw ids can hold dashes (TradeStation
 * "1346518701-0"), so every split is tried, preferring one where both halves
 * are stored fills.
 */
export function openFillOf(tradeId: string, broker: string, fillIds: Set<string>): string | null {
  const start = broker.length + 1;
  if (!tradeId.startsWith(`${broker}-`)) return null;
  let openOnly: string | null = null;
  for (let i = tradeId.indexOf('-', start); i > 0; i = tradeId.indexOf('-', i + 1)) {
    const open = tradeId.slice(0, i);
    if (!fillIds.has(open)) continue;
    if (fillIds.has(`${broker}-${tradeId.slice(i + 1)}`)) return open;
    openOnly ??= open;
  }
  return openOnly;
}

interface TripInfo { key: string; pnl: number; open: string; close: string }

export function buildLedger(input: LedgerInput): RuleLedger {
  const { year, today, alertsFrom, settings } = input;
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // By ET date (futures: session), so tonight's futures entry, dated by tomorrow's session, is in.
  const inYear = (d: string) => d >= yearStart && d <= yearEnd;

  // ── Lots → round trips, and opening fill → lots ──
  const lots = input.lots;
  const tripOf = new Map<string, TripInfo>();
  const trips: TripInfo[] = [];
  for (const g of groupLots(lots)) {
    const info: TripInfo = {
      key: tripKeyOf(g),
      pnl: g.reduce((s, l) => s + (l.realized_pnl ?? 0), 0),
      open: g.reduce((m, l) => ((l.open_date ?? l.close_date) < m ? (l.open_date ?? l.close_date) : m), g[0].open_date ?? g[0].close_date).slice(0, 10),
      close: g.reduce((m, l) => (l.close_date > m ? l.close_date : m), g[0].close_date).slice(0, 10),
    };
    trips.push(info);
    for (const l of g) tripOf.set(l.trade_id, info);
  }
  const tripByKey = new Map(trips.map((t) => [t.key, t]));
  const fillIds = new Set(input.fills.map((f) => f.fill_id));
  const lotsByOpen = new Map<string, LedgerLot[]>();
  let lotsWithoutFill = 0;
  for (const l of lots) {
    const open = openFillOf(l.trade_id, l.broker, fillIds);
    if (!open) { lotsWithoutFill++; continue; }
    (lotsByOpen.get(open) ?? lotsByOpen.set(open, []).get(open)!).push(l);
  }
  const laterByOpen = new Map<string, LedgerLot[]>();
  for (const l of input.later ?? []) {
    const open = openFillOf(l.trade_id, l.broker, fillIds);
    if (open) (laterByOpen.get(open) ?? laterByOpen.set(open, []).get(open)!).push(l);
  }
  const yearPnl = lots.reduce((s, l) => s + (l.realized_pnl ?? 0), 0);

  // ── Alerts ──
  const alertKeys = new Set(input.alerts.map((a) => a.dedupe_key));
  const firstAlert = (prefix: string) => input.alerts
    .filter((a) => a.dedupe_key.startsWith(prefix)).map((a) => a.created_at).sort()[0] ?? null;

  const item = (o: { date: string; symbol: string; accountTag: string; detail: string; lots: LedgerLot[]; later?: LedgerLot[]; keys: string[]; covered: boolean }): LedgerItem => {
    const ts = new Map<string, TripInfo>();
    for (const l of o.lots) { const t = tripOf.get(l.trade_id); if (t) ts.set(t.key, t); }
    const tl = [...ts.values()];
    const later = o.later ?? [];
    return {
      date: o.date, symbol: o.symbol, accountTag: o.accountTag, detail: o.detail,
      flaggedPnl: o.lots.reduce((s, l) => s + (l.realized_pnl ?? 0), 0),
      laterPnl: later.reduce((s, l) => s + (l.realized_pnl ?? 0), 0),
      tripPnl: tl.reduce((s, t) => s + t.pnl, 0),
      tripKeys: tl.map((t) => t.key),
      tripOpen: tl.length ? tl.map((t) => t.open).sort()[0] : null,
      tripClose: tl.length ? tl.map((t) => t.close).sort().reverse()[0] : null,
      open: o.lots.length === 0 && later.length === 0,
      alertKeys: o.keys, covered: o.covered,
      alerted: o.date >= alertsFrom ? o.keys.some((k) => alertKeys.has(k)) : null,
    };
  };
  const lotsOf = (e: Entry) => e.fillIds.flatMap((id) => lotsByOpen.get(id) ?? []);
  const laterOf = (e: Entry) => e.fillIds.flatMap((id) => laterByOpen.get(id) ?? []);
  const entryItem = (e: Entry, detail: string, keys: string[], covered = true) =>
    item({ date: e.date, symbol: e.symbol, accountTag: e.accountTag, detail, lots: lotsOf(e), later: laterOf(e), keys, covered });
  const etDateOfEntry = (e: Entry) => (e.time ? etDateOf(e.time) : null) ?? e.date;

  const rule = (key: string, ruleNo: string, label: string, note: string, prefix: string, items: LedgerItem[], caveat: string | null = null): LedgerRule => {
    // Two flags can share a trip, never a lot (a lot has one opening fill, an entry owns its fills).
    const tripSet = new Map<string, number>();
    for (const it of items) for (const k of it.tripKeys) tripSet.set(k, tripByKey.get(k)?.pnl ?? 0);
    const flaggedPnl = items.reduce((s, it) => s + it.flaggedPnl, 0);
    const tripPnl = [...tripSet.values()].reduce((s, p) => s + p, 0);
    const recent = items.filter((it) => it.date >= alertsFrom);
    const first = firstAlert(prefix);
    const liveFrom = first ? etDateOf(first.includes('T') ? first : `${first.replace(' ', 'T')}Z`) : null;
    const live = liveFrom ? items.filter((it) => it.date >= liveFrom && it.covered) : [];
    return {
      key, rule: ruleNo, label, note,
      flagged: items.length,
      open: items.filter((it) => it.open).length,
      trips: tripSet.size,
      flaggedPnl, laterPnl: items.reduce((s, it) => s + it.laterPnl, 0),
      tripPnl, yearWithoutLots: yearPnl - flaggedPnl, yearWithout: yearPnl - tripPnl, caveat,
      // Ranked by everything the flagged lots made, a December add sold in January included.
      worst: items.filter((it) => !it.open).sort((a, b) => (a.flaggedPnl + a.laterPnl) - (b.flaggedPnl + b.laterPnl)).slice(0, 5),
      alerts: {
        since: alertsFrom,
        flagged: recent.length,
        alerted: recent.filter((it) => it.alerted).length,
        notCovered: recent.filter((it) => !it.covered).length,
        first,
        live: { from: liveFrom, flagged: live.length, alerted: live.filter((it) => it.alerted).length },
      },
      items,
    };
  };

  // Flags only for the year's entries; the replay before January 1 only sets what was already held.
  const entries = input.entries.filter((e) => inYear(e.date));
  const lookLots = [...(input.lookback ?? []), ...lots];
  const rules: LedgerRule[] = [];

  // Rule 1: same-day trips (the scoreboard's: every instrument but crypto, futures by session).
  const allowed = new Set(settings.sameDayAllowed.map((s) => s.toUpperCase()));
  const carry = carryTrips(lots).filter((t) => inYear(t.close));
  const sameDay = carry.filter((t) => t.sameDay);
  rules.push(rule('same-day', '1', 'Same-day round trip',
    'Opened and last closed the same day (futures: the same 6 PM–5 PM session or ET date). Alerts cover stocks and options outside the allowed list; futures have none.',
    'same-day:',
    sameDay.map((t) => {
      const covered = isSecurity(t.assetType) && !allowed.has(t.underlying);
      return item({
        date: t.close, symbol: t.symbol, accountTag: t.accountTag, detail: `${t.lots} lot${t.lots === 1 ? '' : 's'}`,
        lots: t.members as LedgerLot[], keys: covered ? [`same-day:${t.close}|${t.accountId}|${t.underlying}`] : [], covered,
      });
    }),
    'Same-day vs carried is an outcome (a trade that fails gets closed the same day): stopped-out trades naturally close faster, so not all same-day loss is avoidable.'));

  // Rule 1: back into a name after a losing close in it that session.
  rules.push(rule('reentry', '1', 'Re-entry after a loss',
    'An entry in a name (any account, options with their stock) after a losing close in it earlier the same day (futures: the same session or ET date).',
    'reentry:',
    // Keyed by the entry's date (futures: session); an evening futures re-entry pushed before 11-20 carried its ET date.
    reentriesAfterLoss(entries, lookLots).map((x) => entryItem(x.entry, `after ${x.lossSymbol} ${money(x.loss)}`,
      [...new Set([`reentry:${x.entry.date}:${x.entry.underlying}`, `reentry:${etDateOfEntry(x.entry)}:${x.entry.underlying}`])])),
    'Hindsight: a re-entry trip also holds the stop-out before it. The re-entry lots themselves are the flagged-lots figure (right-tail study: re-entries lost 5.8% of net worth over 2024–26).'));

  // Rule 2: averaging down (stocks and options by contract; futures by account + instrument + month).
  const futAdds = futuresAdds(input.fills, input.entries, input.heldBefore).filter((a) => a.against && inYear(a.entry.date));
  rules.push(rule('avg-down', '2', 'Averaging down',
    'An add priced against the average entry: below it for a long, above it for a short. Futures pool micros with their root in the same contract month.',
    'avg-down:',
    [
      ...averagingDown(entries).map((e) => entryItem(e, `${px(e.price)} vs ${px(e.avgBefore!)} avg`, [`avg-down:${e.date}:${e.underlying}`])),
      ...futAdds.map((a) => entryItem(a.entry, `${px(a.entry.price)} vs ${px(a.avgBefore)} avg (/${a.family} ${a.month})`, [`avg-down:${a.entry.date}:/${a.family}`])),
    ].sort((a, b) => a.date.localeCompare(b.date)),
    'Hindsight: trades only get averaged down after they have gone against you, so the whole trip selects on the path (right-tail study §3.3). The adds themselves are the flagged-lots figure; over 2024–26 they netted about flat, and the study set no ban on averaging down.'));

  // Rule 3: long-dated calls struck near the money.
  rules.push(rule('near-call', '3', 'Near-money long calls',
    'A call bought with 60+ days to expiry struck less than 10% above the prior close (in the money included).',
    'near-call:',
    nearMoneyLongCalls(entries, input.priorClose).map((c) =>
      entryItem(c.entry, `${c.otm < 0 ? `${(-c.otm * 100).toFixed(0)}% ITM` : `${(c.otm * 100).toFixed(0)}% OTM`}, ${c.dte}d`, [`near-call:${c.entry.date}:${c.entry.symbol}`]))));

  // Rule 4: a futures entry after a losing week in the instrument.
  rules.push(rule('fut-week', '4', 'Futures after a losing week',
    'A futures entry in an instrument already down on the week (sessions: Sunday evening starts the new week).',
    'fut-week:',
    futuresAfterLosingWeek(entries, lookLots).map((f) => entryItem(f.entry, `/${f.family} week ${money(f.weekPnl)}`,
      [...new Set([`fut-week:${f.entry.date}:${f.family}`, `fut-week:${etDateOfEntry(f.entry)}:${f.family}`])]))));

  // Rule 4: notional per instrument over its multiple of NAV, replayed from the fills.
  rules.push(rule('fut-size', '4', `Futures over ${settings.maxFuturesNotionalNw ?? '—'}x NAV`,
    'An entry that left the instrument (all accounts, micros with their root) over the limit, priced at the entry, against the NAV at the prior snapshot.',
    'fut-size:',
    futuresSizeFlags(input, entries).map(({ e, family, multiple }) => entryItem(e, `/${family} ${multiple.toFixed(1)}x NAV`,
      [...new Set([`fut-size:${e.date}:${family}`, `fut-size:${etDateOfEntry(e)}:${family}`])]))));

  // Review: first fill over the limit; a trip started on a mixed-trend chart.
  const firsts = entries.filter((e) => e.first && e.assetType !== 'future');
  rules.push(rule('first-fill', 'review', `First fill over ${settings.maxFirstFill != null ? money(settings.maxFirstFill) : '—'}`,
    "A new trip's first entry larger than maxFirstFill (stocks and options).",
    'entry:',
    settings.maxFirstFill == null ? [] : firsts.filter((e) => e.dollars > settings.maxFirstFill!).map((e) => entryItem(e, money(e.dollars), [`entry:${e.fillId}`]))));
  rules.push(rule('mixed-trend', 'review', 'Mixed-trend entry',
    "A new trip on a daily chart whose 50/200 trend was mixed at the prior close. Informational flag only — not a hard block.",
    'entry:',
    firsts.flatMap((e) => {
      const minutes = e.time ? etClock(new Date(e.time)).minutes : null;
      const t = input.trendAt(e.underlying, e.date, minutes, biasOf(e.symbol, e.assetType, e.side === 'buy' ? 'long' : 'short'));
      return t?.trend === 'mixed' ? [entryItem(e, `mixed at ${t.session}`, [`entry:${e.fillId}`])] : [];
    })));

  // The daily stop: entries after it fired (only the days its alert fired; day P&L isn't stored intraday).
  const stops = new Map<string, number>();
  for (const a of input.alerts) {
    const m = /^daily-loss-cap:(\d{4}-\d{2}-\d{2})$/.exec(a.dedupe_key);
    if (m) stops.set(m[1], Date.parse(a.created_at.replace(' ', 'T') + (a.created_at.includes('Z') ? '' : 'Z')));
  }
  rules.push(rule('after-stop', 'stop', 'Entry after the daily stop',
    'Only the days the stop alert fired (intraday day P&L is not stored, so earlier days cannot be replayed).',
    'after-stop:',
    entries.filter((e) => {
      const hit = stops.get(etDateOfEntry(e));
      return hit != null && e.time != null && Date.parse(e.time) > hit;
    }).map((e) => entryItem(e, money(e.dollars), [`after-stop:${e.fillId}`]))));

  // Same-day trips by account (the money map's per-account split) and the evening futures the session rule moved.
  const byAcct = new Map<string, { accountTag: string; trips: number; pnl: number }>();
  for (const t of sameDay) {
    const a = byAcct.get(t.accountTag) ?? byAcct.set(t.accountTag, { accountTag: t.accountTag, trips: 0, pnl: 0 }).get(t.accountTag)!;
    a.trips++; a.pnl += t.pnl;
  }
  const evening = sameDay.filter((t) => t.assetType === 'future'
    && t.members.some((l) => etDay(l.open_date, l.open_time) !== etDay(l.close_date, l.close_time)));

  return {
    asOf: '', year, from: input.from, today, alertsFrom,
    yearPnl, yearTrips: trips.length, yearLots: lots.length, lotsWithoutFill,
    sameDayByAccount: [...byAcct.values()].sort((a, b) => a.pnl - b.pnl),
    eveningFutures: {
      trips: evening.length, pnl: evening.reduce((s, t) => s + t.pnl, 0),
      items: evening.map((t) => ({ symbol: t.symbol, accountTag: t.accountTag, open: t.open, close: t.close, pnl: t.pnl })),
    },
    rules,
  };
}

/**
 * Rule 4's size limit at each futures entry: replay the futures fills (all
 * accounts, flat at the first fill), and after each entry price the
 * instrument family's net position at the entry's price against the NAV at
 * the last snapshot before it. Flags entries that left it over the limit and
 * grew it.
 */
function futuresSizeFlags(input: LedgerInput, entries: Entry[]): { e: Entry; family: string; multiple: number }[] {
  const limit = input.settings.maxFuturesNotionalNw;
  if (limit == null) return [];
  const byFill = new Map<string, Entry>();
  for (const e of entries) if (e.assetType === 'future') for (const id of e.fillIds) byFill.set(id, e);
  const lastFill = new Map<Entry, string>();
  for (const e of byFill.values()) lastFill.set(e, e.fillIds[e.fillIds.length - 1]);
  const pos = new Map<string, { qty: number; mult: number; family: string }>();
  const familyUnits = (family: string) => [...pos.values()].filter((p) => p.family === family).reduce((s, p) => s + p.qty * p.mult, 0);
  const before = new Map<Entry, number>();
  const out: { e: Entry; family: string; multiple: number }[] = [];
  const sorted = input.fills.filter((f) => f.asset_type === 'future').sort((a, b) =>
    (a.time ?? a.et_date ?? '').localeCompare(b.time ?? b.et_date ?? '') || a.fill_id.localeCompare(b.fill_id));
  for (const f of sorted) {
    const family = futuresFamily(f.symbol);
    const e = byFill.get(f.fill_id);
    if (e && e.fillId === f.fill_id) before.set(e, Math.abs(familyUnits(family)));
    const key = `${f.account_id}|${f.symbol}`;
    const p = pos.get(key) ?? pos.set(key, { qty: 0, mult: f.multiplier || 1, family }).get(key)!;
    const q = Math.abs(f.quantity);
    if (f.effect === 'open') p.qty += f.side === 'buy' ? q : -q;
    else if (p.qty > 0 && f.side === 'sell') p.qty = Math.max(0, p.qty - q);
    else if (p.qty < 0 && f.side === 'buy') p.qty = Math.min(0, p.qty + q);
    if (e && lastFill.get(e) === f.fill_id) {
      const units = Math.abs(familyUnits(family));
      const nav = input.navBefore(e.date);
      if (nav && nav > 0 && units > (before.get(e) ?? 0)) {
        const multiple = (units * e.price) / nav;
        if (multiple > limit) out.push({ e, family, multiple });
      }
    }
  }
  return out;
}
