/**
 * Pre-trade check: before the trader clicks in TradeStation or thinkorswim,
 * JACK says whether an entry of this size in this name would break their own
 * rules, using the same numbers the discipline monitor alerts on afterwards
 * (src/discipline/) plus the 2026-11-11 review's size guides, which are shown
 * as guides, not limits, because they were recommended, not adopted.
 *
 * It is not an order ticket and places nothing. JACK can't see an order as
 * it's placed, so this only helps when it's opened first.
 *
 * Lines, worst first in the verdict:
 *   daily stop · ticket size (first fill cap, % of NW guides) · single-name
 *   concentration · commodity futures limit · monthly turnover · book beta ·
 *   50/200 trend (a flag) · re-entry after a loss · futures: a losing week in
 *   the root · earnings within 7 days · a wash sale (a taxable loss in the
 *   name sold in the last 30 days) · stop → risk vs the per-position limit ·
 *   adding to a winner vs averaging down · your record in the name.
 */
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { getFuturesRootSymbol } from '../config/constants';
import { getBars } from '../db/ideas';
import { getDb } from '../db/schema';
import { getAllSettings } from '../db/settings';
import { biasOf, chartAt, prepSeries } from '../db/trip-context';
import { buildDisciplineReport } from '../discipline/monitor';
import { betaOf, FUTURES_PROXY, underlyingOf } from '../discipline/rules';
import { getDashboardSnapshot } from '../engine/portfolio';
import { refreshBars } from '../ideas/bars';
import type { DailyBar } from '../ideas/types';
import { computeHeat, type PositionHeat } from '../risk/heat';
import { taxModel } from '../tax/data';
import { normName } from '../tax/instruments';
import { washExposure, washOnBuy } from '../tax/summary';
import { etClock, prevTradingDay } from '../util/market-hours';
import { nextEarnings, reportLabel } from './earnings';
import { futureSpec, futuresQuote, isCommodity, isFuturesSymbol } from './futures';
import { positionView, type TradeStats } from './position';
import { quoteNow } from './quotes';

export type CheckStatus = 'ok' | 'info' | 'warn' | 'breach';
export type CheckKind = 'stock' | 'option' | 'future';

export interface CheckInput {
  symbol: string;
  side: 'buy' | 'short';
  /** Defaults from the symbol: '/NQ' → future, else stock. */
  kind?: CheckKind;
  /** An option ticket's type, when known: only a call bought is an option to acquire (a wash-sale replacement). */
  right?: 'call' | 'put' | null;
  /** Shares or contracts. */
  quantity?: number | null;
  /** Ticket dollars: stock size, or the premium for an option ticket. */
  dollars?: number | null;
  stop?: number | null;
}

export interface CheckLine { id: string; label: string; status: CheckStatus; detail: string }

export interface PreTradeCheck {
  asOf: string;
  symbol: string;
  kind: CheckKind;
  side: 'buy' | 'short';
  price: number | null;
  priceSource: 'quote' | 'close' | null;
  quantity: number | null;
  /** Ticket dollars; for futures the notional. */
  dollars: number | null;
  pointValue: number | null;
  nav: number | null;
  verdict: CheckStatus;
  counts: Record<CheckStatus, number>;
  lines: CheckLine[];
  held: { side: 'long' | 'short'; exposure: number; openPnl: number; accounts: string[] } | null;
  record: TradeStats | null;
  problems: string[];
}

export class CheckInputError extends Error {}

const RANK: Record<CheckStatus, number> = { ok: 0, info: 1, warn: 2, breach: 3 };
/** 2026-11-11 review guides (recommended, not adopted): shown as warnings, never breaches. */
export const GUIDES = { stockFirstEntryNwPct: 5, optionTicketNwPct: 0.8, futuresNotionalNw: 1, reentrySessions: 5 };

const usd = (v: number) => `${v < 0 ? '-' : ''}$${Math.round(Math.abs(v)).toLocaleString('en-US')}`;
const pct = (v: number, dp = 1) => `${v.toFixed(dp)}%`;

/** The worst status and the per-status counts (pure). */
export function summarize(lines: CheckLine[]): { verdict: CheckStatus; counts: Record<CheckStatus, number> } {
  const counts: Record<CheckStatus, number> = { ok: 0, info: 0, warn: 0, breach: 0 };
  let verdict: CheckStatus = 'ok';
  for (const l of lines) {
    counts[l.status]++;
    if (RANK[l.status] > RANK[verdict]) verdict = l.status;
  }
  return { verdict, counts };
}

/** Losses closed in this name within the last N sessions, newest exit first (pure over lot rows). */
export function recentExits(
  lots: { symbol: string; asset_type: string; close_date: string; realized_pnl: number }[],
  underlying: string,
  sinceDate: string,
): { date: string; pnl: number }[] {
  const by = new Map<string, number>();
  for (const l of lots) {
    if (l.close_date < sinceDate) continue;
    const u = l.asset_type === 'future' ? getFuturesRootSymbol(l.symbol.toUpperCase()) : underlyingOf(l.symbol, l.asset_type).toUpperCase();
    if (u !== underlying) continue;
    by.set(l.close_date, (by.get(l.close_date) ?? 0) + l.realized_pnl);
  }
  return [...by.entries()].map(([date, pnl]) => ({ date, pnl })).sort((a, b) => (a.date < b.date ? 1 : -1));
}

function barsBefore(symbol: string, date: string, n: number): DailyBar[] {
  return getBars(symbol, n + 5).filter((b) => b.date < date).slice(-n);
}

function sessionsBack(today: string, n: number): string {
  let d = today;
  for (let i = 0; i < n; i++) d = prevTradingDay(d);
  return d;
}

/** Monday of the ET week containing `ymd`. */
function weekStart(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - back);
  return d.toISOString().slice(0, 10);
}

export async function preTradeCheck(input: CheckInput, now = new Date()): Promise<PreTradeCheck> {
  const raw = input.symbol.trim().toUpperCase();
  if (!/^\/?[A-Z0-9.\-]{1,12}$/.test(raw)) throw new CheckInputError(`not a symbol: "${input.symbol}"`);
  const kind: CheckKind = input.kind ?? (isFuturesSymbol(raw) ? 'future' : 'stock');
  if (kind === 'future' && !futureSpec(raw)) throw new CheckInputError(`${raw} is not one of JACK's futures (see the Futures panel)`);
  if (kind !== 'future' && isFuturesSymbol(raw)) throw new CheckInputError(`${raw} is a future: check it as a future`);
  const spec = kind === 'future' ? futureSpec(raw)! : null;
  const sym = spec?.symbol ?? raw;
  const side = input.side === 'short' ? 'short' : 'buy';
  const long = side === 'buy';
  const qtyIn = input.quantity != null && Number(input.quantity) > 0 ? Number(input.quantity) : null;
  const dollarsIn = input.dollars != null && Number(input.dollars) > 0 ? Number(input.dollars) : null;
  const stop = input.stop != null && Number(input.stop) > 0 ? Number(input.stop) : null;
  const problems: string[] = [];
  const s = getAllSettings();
  const { ymd: today, minutes } = etClock(now);

  // ── The book ──
  const snapshot = await getDashboardSnapshot();
  const heat = await computeHeat(snapshot).catch((err) => { problems.push(`risk engine: ${String(err)}`); return null; });
  const report = (() => { try { return buildDisciplineReport(snapshot, now); } catch (err) { problems.push(`discipline report: ${String(err)}`); return null; } })();
  const nav = heat?.nav && heat.nav > 0 ? heat.nav : null;

  // ── Price and ticket ──
  let price: number | null = null;
  let priceSource: PreTradeCheck['priceSource'] = null;
  let pointValue: number | null = null;
  if (spec) {
    const q = await futuresQuote(sym).catch(() => null);
    pointValue = q?.pointValue ?? spec.pointValue;
    if (q?.last) { price = q.last; priceSource = 'quote'; }
  } else if (kind === 'stock') {
    const q = await quoteNow(sym, 10_000).catch(() => null);
    if (q?.last && q.last > 0) { price = q.last; priceSource = 'quote'; }
  }
  let bars = getBars(sym, 260);
  if (!spec && bars.length === 0 && tsAuthed()) {
    await refreshBars([sym]).catch(() => undefined);
    bars = getBars(sym, 260);
  }
  if (price === null && kind !== 'option' && bars.length) { price = bars[bars.length - 1].close; priceSource = 'close'; }

  let quantity: number | null = null;
  let dollars: number | null = null;
  if (kind === 'stock') {
    quantity = qtyIn ?? (dollarsIn && price ? Math.floor(dollarsIn / price) : null);
    dollars = qtyIn && price ? qtyIn * price : dollarsIn;
  } else if (kind === 'option') {
    dollars = dollarsIn;
    quantity = qtyIn;
    if (dollars === null) problems.push('an option ticket needs its premium in dollars');
  } else {
    quantity = qtyIn ?? 1;
    dollars = price && pointValue ? quantity * price * pointValue : null;
  }
  if (price === null && kind !== 'option') problems.push(`no price for ${sym}`);

  // ── What's held in this name ──
  const mine: PositionHeat[] = (heat?.positions ?? []).filter((p) => (spec
    ? p.assetType === 'future' && futureSpec(p.symbol)?.symbol === spec.symbol
    : p.assetType !== 'future' && p.underlying.toUpperCase() === sym));
  const exposure = mine.reduce((a, p) => a + Math.abs(p.exposure), 0);
  const openPnl = mine.reduce((a, p) => a + p.openPnL, 0);
  const heldSide = mine.length ? (mine.reduce((a, p) => a + (biasOf(p.symbol, p.assetType === 'option' ? 'option' : p.assetType, p.side) === 'bearish' ? -Math.abs(p.exposure) : Math.abs(p.exposure)), 0) >= 0 ? 'long' : 'short') : null;
  const held: PreTradeCheck['held'] = heldSide ? { side: heldSide, exposure, openPnl, accounts: [...new Set(mine.map((p) => p.accountTag))] } : null;
  const adding = !!held && (held.side === 'long') === long;

  const lines: CheckLine[] = [];
  const add = (id: string, label: string, status: CheckStatus, detail: string) => lines.push({ id, label, status, detail });

  // Daily stop.
  if (report) {
    const d = report.day;
    if (d.stop === null) add('daily-stop', 'Daily stop', 'info', 'no daily stop is set');
    else if (d.used !== null && d.used >= 1) add('daily-stop', 'Daily stop', 'breach', `hit${d.stopHitAt ? ` at ${new Date(d.stopHitAt).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })} ET` : ''}: realized ${usd(d.pnl)} today against the ${usd(d.stop)} stop. Every entry after it alerts as critical.`);
    else if (d.used !== null && d.used >= 0.75) add('daily-stop', 'Daily stop', 'warn', `realized ${usd(d.pnl)} today is ${Math.round(d.used * 100)}% of the ${usd(d.stop)} stop`);
    else add('daily-stop', 'Daily stop', 'ok', `realized ${usd(d.pnl)} today of the ${usd(d.stop)} stop${d.missingAccounts.length ? ` (not reporting: ${d.missingAccounts.join(', ')})` : ''}`);
  }

  // Ticket size.
  if (dollars !== null && nav) {
    const nwPct = (dollars / nav) * 100;
    if (kind === 'stock') {
      if (adding) {
        add('ticket', 'Ticket size', 'info', `an add of ${usd(dollars)} (${pct(nwPct)} of NW); the first-fill cap applies to new entries`);
      } else if (s.maxFirstFill !== null && dollars > s.maxFirstFill) {
        add('ticket', 'Ticket size', 'breach', `first fill ${usd(dollars)} is over the ${usd(s.maxFirstFill)} cap (${pct(nwPct)} of NW)`);
      } else if (nwPct > GUIDES.stockFirstEntryNwPct) {
        add('ticket', 'Ticket size', 'warn', `${usd(dollars)} is ${pct(nwPct)} of NW, over the 11-11 review's ${GUIDES.stockFirstEntryNwPct}% guide for a first entry`);
      } else {
        add('ticket', 'Ticket size', 'ok', `${usd(dollars)} = ${pct(nwPct)} of NW${s.maxFirstFill !== null ? `, under the ${usd(s.maxFirstFill)} first-fill cap` : ''}`);
      }
    } else if (kind === 'option') {
      add('ticket', 'Option premium', nwPct > GUIDES.optionTicketNwPct ? 'warn' : 'ok',
        `${usd(dollars)} of premium = ${pct(nwPct, 2)} of NW (11-11 guide: 0.5–${GUIDES.optionTicketNwPct}% per option ticket)`);
    } else {
      const after = exposure * (adding || !held ? 1 : -1) + dollars;
      const multiple = Math.abs(after) / nav;
      add('ticket', 'Futures notional', multiple > GUIDES.futuresNotionalNw ? 'warn' : 'ok',
        `${quantity} contract${quantity === 1 ? '' : 's'} = ${usd(dollars)} notional; ${spec!.symbol} after the trade ${usd(Math.abs(after))} = ${multiple.toFixed(2)}× NW (11-11 guide: ≤ ${GUIDES.futuresNotionalNw.toFixed(1)}× per instrument)`);
    }
  } else if (dollars === null && kind !== 'option') {
    add('ticket', 'Ticket size', 'info', 'enter shares, contracts or dollars to size the ticket');
  }

  // Single-name concentration (stocks and options).
  if (kind !== 'future' && dollars !== null && nav) {
    const after = adding || !held ? exposure + dollars : Math.abs(exposure - dollars);
    const p = (after / nav) * 100;
    add('concentration', 'Single name', p > s.maxSingleNamePct ? 'breach' : p > s.maxSingleNamePct * 0.8 ? 'warn' : 'ok',
      `${sym} after the trade ${usd(after)} = ${pct(p)} of NW (limit ${s.maxSingleNamePct}%)`);
  }

  // Commodity futures limit.
  if (spec && isCommodity(spec.symbol) && dollars !== null && nav && report) {
    const after = report.commodities.notional + (adding || !held ? dollars : -Math.min(dollars, exposure));
    const p = (after / nav) * 100;
    const lim = s.maxCommodityFuturesPct;
    add('commodities', 'Commodity futures', lim !== null && p > lim ? 'breach' : 'ok',
      `commodity notional after the trade ${usd(after)} = ${pct(p)} of NW${lim !== null ? ` (limit ${lim}%)` : ''}`);
  }

  // Monthly turnover: stock and option cost basis only, the review's measure.
  if (kind === 'future') {
    add('turnover', 'Monthly turnover', 'info', 'futures don\'t count: the cap measures stock and option cost basis');
  } else if (report && dollars !== null) {
    const t = report.turnover;
    const after = t.dollars + dollars;
    if (t.cap === null) add('turnover', 'Monthly turnover', 'info', `${usd(after)} traded this month after the ticket (no cap set)`);
    else add('turnover', 'Monthly turnover', after > t.cap ? 'breach' : after > 0.75 * t.cap ? 'warn' : 'ok',
      `${usd(after)} of the ${usd(t.cap)} monthly cap after this ticket (${Math.round((after / t.cap) * 100)}%)${t.projected !== null ? `; the month is on pace for ${usd(t.projected)}` : ''}`);
  }

  // Book beta (QQQ-equivalent exposure / NW).
  if (report && report.beta.value !== null && nav && dollars !== null && kind !== 'option' && s.maxBookBeta !== null) {
    const betaSym = spec ? FUTURES_PROXY[spec.symbol.slice(1)] ?? null : sym;
    const prior = prevTradingDay(today);
    const beta = betaSym ? (betaSym === 'QQQ' ? 1 : betaOf(barsBefore(betaSym, today, 121), getBars('QQQ', 130).filter((b) => b.date <= prior).slice(-121))) : null;
    if (beta !== null) {
      const projected = report.beta.value + ((long ? 1 : -1) * dollars * beta) / nav;
      add('beta', 'Book beta', projected > s.maxBookBeta ? 'breach' : 'ok',
        `book QQQ-beta ${report.beta.value.toFixed(2)} → ${projected.toFixed(2)} after the trade (β ${beta.toFixed(2)} vs QQQ${spec ? ` via ${betaSym}` : ''}; limit ${s.maxBookBeta.toFixed(2)})`);
    } else {
      add('beta', 'Book beta', 'info', `book QQQ-beta ${report.beta.value.toFixed(2)}; no beta for ${sym} to project from`);
    }
  }

  // 50/200 trend, a flag only.
  const series = barsBefore(sym, today, 260);
  if (series.length >= 50) {
    const bias = long ? 'bullish' : 'bearish';
    const c = chartAt(prepSeries(series), null, today, minutes, bias);
    if (c) {
      const off = !s.flagMixedTrend;
      if (c.trend === 'mixed') {
        add('trend', '50/200 trend', off ? 'info' : 'warn', `mixed at the ${c.session} close (informational flag)`);
      } else {
        add('trend', '50/200 trend', c.withTrend === 'against' ? 'info' : 'ok', `${c.trend} at the ${c.session} close, ${c.withTrend === 'with' ? 'with' : 'against'} a ${long ? 'long' : 'short'}`);
      }
    }
  } else {
    add('trend', '50/200 trend', 'info', `not enough daily bars for ${sym} (${series.length})`);
  }

  // Re-entry after a loss, and a losing week in a futures root.
  if (!held) {
    const since = sessionsBack(today, GUIDES.reentrySessions);
    const lots = getDb().prepare(
      'SELECT symbol, asset_type, close_date, realized_pnl FROM closed_trades WHERE close_date >= ?',
    ).all(since) as { symbol: string; asset_type: string; close_date: string; realized_pnl: number }[];
    const exits = recentExits(lots, sym, since);
    const last = exits[0];
    if (last && last.pnl < 0) {
      add('reentry', 'Re-entry', 'warn', `you closed ${sym} at a ${usd(last.pnl)} loss on ${last.date}; re-entries after going flat lost 5.8% of NW over 2024–26 (mostly TS-M)`);
    } else if (last) {
      add('reentry', 'Re-entry', 'info', `you closed ${sym} for ${usd(last.pnl)} on ${last.date}`);
    }
  }
  if (spec) {
    const ws = weekStart(today);
    const lots = getDb().prepare(
      "SELECT symbol, asset_type, close_date, realized_pnl FROM closed_trades WHERE asset_type = 'future' AND close_date >= ?",
    ).all(ws) as { symbol: string; asset_type: string; close_date: string; realized_pnl: number }[];
    const week = lots.filter((l) => futureSpec(l.symbol)?.symbol === spec.symbol).reduce((a, l) => a + l.realized_pnl, 0);
    if (week < 0) add('futures-week', 'Losing week', 'warn', `${spec.symbol} has lost ${usd(week)} this week: the 11-11 review's one rule with a tail effect was no adding after a losing week`);
  }

  // Earnings.
  if (!spec) {
    const er = nextEarnings(sym, today);
    if (er && er.days <= 7) add('earnings', 'Earnings', 'warn', `reports ${reportLabel(er.date, er.time)}, ${er.days} day${er.days === 1 ? '' : 's'} away`);
  }

  // Wash sale: an opening trade inside the 30-day window of a taxable loss in
  // this name (src/tax/). A stock buy or a call washes a stock loss; a short
  // washes a short-sale loss; a put bought washes nothing. Any account
  // counts, the Roth included. Only as many shares' loss as the ticket buys
  // (an option = 100 shares), earliest loss first; size unknown = "up to".
  const right = kind === 'option' ? input.right ?? null : null;
  if (!spec && !(kind === 'option' && (!long || right === 'put'))) {
    try {
      const exposure = washExposure(taxModel(), normName(sym),
        kind === 'option' ? { kind: 'call', side: 'buy' } : { kind: 'stock', side: long ? 'buy' : 'sell' }, today);
      const shares = quantity != null ? quantity * (kind === 'option' ? 100 : 1) : null;
      const w = washOnBuy(exposure, shares);
      if (w.amount >= 1) {
        const accounts = [...new Set(w.used.map((e) => e.accountTag))].join(', ');
        const dates = w.used.map((e) => e.saleDate).sort();
        const when = dates.length > 1 ? `between ${dates[0]} and ${dates[dates.length - 1]}` : dates[0];
        const verb = long ? (kind === 'option' ? (right === 'call' ? 'buying calls on' : 'buying calls (not puts) on') : 'buying') : 'shorting';
        const size = shares == null ? 'up to ' : '';
        const more = w.capped ? ` (${Math.round(w.shares).toLocaleString('en-US')} sh-eq of ${Math.round(exposure.reduce((a, e) => a + e.unmatchedShares, 0)).toLocaleString('en-US')} still unwashed)` : '';
        add('wash', 'Wash sale', 'warn',
          `${verb} ${sym} would wash ${size}${usd(w.amount)} of loss sold ${when} in ${accounts}${more}; in TS-R the loss is lost for good`);
      }
    } catch (err) {
      problems.push(`tax desk: ${String(err)}`);
    }
  }

  // Stop → risk.
  const mult = spec ? pointValue ?? spec.pointValue : 1;
  if (kind === 'option' && dollars !== null && nav) {
    const p = (dollars / nav) * 100;
    add('risk', 'Risk', p > s.maxPositionRiskPct ? 'breach' : 'ok', `a long option risks its premium: ${usd(dollars)} = ${pct(p, 2)} of NW (limit ${s.maxPositionRiskPct}% per position)`);
  } else if (stop !== null && price !== null && quantity) {
    const wrong = long ? stop >= price : stop <= price;
    if (wrong) add('risk', 'Risk', 'breach', `the stop ${stop} is on the wrong side of ${price} for a ${long ? 'long' : 'short'}`);
    else if (nav) {
      const risk = Math.abs(price - stop) * quantity * mult;
      const p = (risk / nav) * 100;
      add('risk', 'Risk', p > s.maxPositionRiskPct ? 'breach' : 'ok', `${usd(risk)} if stopped at ${stop} = ${pct(p, 2)} of NW (limit ${s.maxPositionRiskPct}% per position)`);
    }
  } else if (kind !== 'option') {
    add('risk', 'Risk', 'info', `no stop given: add one to see the risk (limit ${s.maxPositionRiskPct}% of NW per position)`);
  }

  // Adding vs averaging down; the other side.
  if (held && adding) {
    if (openPnl > 0) add('add', 'Adding', 'ok', `adding to a winner (${usd(openPnl)} open): adds to winners made +10.5% of NW over 2024–26`);
    else add('add', 'Adding', 'info', `averaging down (${usd(openPnl)} open): flat over 2024–26`);
  } else if (held) {
    add('add', 'Opposite side', 'info', `you hold ${sym} ${held.side} (${usd(held.exposure)}): this trade reduces or flips it`);
  }

  // Same-day exits outside the allowed list.
  if (kind !== 'future' && !s.sameDayAllowed.map((x) => x.toUpperCase()).includes(sym)) {
    add('same-day', 'Same-day exit', 'info', `a same-day round trip in ${sym} will be flagged (allowed: ${s.sameDayAllowed.join(', ') || 'none'})`);
  }

  // Record in the name.
  let record: TradeStats | null = null;
  if (!spec) {
    try {
      record = (await positionView(sym)).history;
      if (record.trips > 0) {
        const negative = record.trips >= 5 && (record.avgPnl ?? 0) < 0;
        add('record', 'Your record', negative ? 'warn' : 'info',
          `${record.trips} round trip${record.trips === 1 ? '' : 's'} in ${sym} over 3 years: ${record.winRate !== null ? `${Math.round(record.winRate * 100)}% won` : ''}, ${usd(record.totalPnl)} total, ${record.avgPnl !== null ? `${usd(record.avgPnl)} per trip` : ''}`);
      }
    } catch (err) {
      problems.push(`trade history: ${String(err)}`);
    }
  }

  if (report && report.firstFills.today.length) {
    add('entries-today', 'Entries today', 'info', `${report.firstFills.today.length} entr${report.firstFills.today.length === 1 ? 'y' : 'ies'} so far today`);
  }

  lines.sort((a, b) => RANK[b.status] - RANK[a.status]);
  const { verdict, counts } = summarize(lines);
  return {
    asOf: now.toISOString(), symbol: sym, kind, side, price, priceSource, quantity, dollars, pointValue: spec ? mult : null,
    nav, verdict, counts, lines, held, record, problems,
  };
}
