/**
 * The owner's own trades through the 10 EMA rules (read-only).
 *
 * Inputs from the main database (a read-only handle; never getDb(), which
 * opens it read-write):
 *  - the Playbook trades whose review names a 10 EMA strat setup ("Daily bear
 *    strat", "15m bull strat", "15m bear strat", and "1H bear strat", the same
 *    strat on 60m): playbook_reviews → rc_setups. A trade key is
 *    E|account|symbol|side|opening fill id; the trade is rebuilt from that
 *    fill forward in the account's fills until the position is flat again.
 *  - the biggest carried winners: src/db/round-trips.ts buildRoundTrips
 *    (pure) over closed_trades, equities and futures held at least a day,
 *    by P&L. fills and closed_trades begin 2026-01-02, so 2025's winners are
 *    not in the database and can't be shown (the report says so).
 * For each trade and each timeframe the research store has bars for: the
 * nearest v4 event of the same side around the entry (a fill, a missed touch,
 * or an armed setup waiting), whether it was a primary-rule trade (ordinal 1,
 * HTF 3-bar), the rule's own entry and exit; and, from the owner's own entry,
 * where that timeframe's close-through would have taken them out — so the
 * report can say which timeframe's close-through would have kept a big
 * winner in. Facts, not advice; these trades are 2026 (the holdout's dates)
 * and enter no statistic.
 */
import type Database from 'better-sqlite3';
import {
  alignHtf, contractOf, emaOf, RESEARCH_STOCK_INSTRUMENT, htfAgrees, htfOf, isIntraday, runSeries, SPEC, timeframeBars,
  type TenEmaBar, type TenEmaEvent, type Timeframe,
} from '../../strategies/ten-ema';
import type { DailyLike, RBar } from '../store/pack';
import type { SymbolKind } from './universe';

export const STRAT_SETUPS = ['Daily bear strat', '15m bull strat', '15m bear strat', '1H bear strat'];
export const CARRIED_WINNERS = 10;

export interface OwnerTrade {
  source: 'playbook' | 'carried';
  label: string;
  account: string;
  /** As traded (an equity, or a futures contract such as /GCZ26). */
  traded: string;
  /** In the research store: the equity, or the futures root (/GC). */
  symbol: string;
  side: 'long' | 'short';
  entryTime: string;
  entryDate: string;
  entryPx: number;
  exitTime: string | null;
  exitDate: string | null;
  exitPx: number | null;
  qty: number;
  pnlUsd: number | null;
}

const MICRO: Record<string, string> = { '/MNQ': '/NQ', '/MES': '/ES', '/MGC': '/GC', '/SIL': '/SI', '/M2K': '/RTY' };

/** '/GCZ26' → '/GC', '/MNQH27' → '/MNQ': the traded root (its own point value); equities unchanged. */
export function tradedRootOf(symbol: string): string {
  const m = /^(\/[A-Z0-9]+?)[FGHJKMNQUVXZ]\d{2}$/.exec(symbol.toUpperCase());
  return m ? m[1] : symbol.toUpperCase();
}

/**
 * A futures fill in the store's units: TradeStation quotes /6J per 100 yen
 * (point value 125,000), CME per yen (0.0067…): a yen price under 0.05 is
 * a per-yen quote and is scaled by 100. Everything else is unchanged.
 */
export function toStoreUnits(root: string, px: number): number {
  return root === '/6J' && px > 0 && px < 0.05 ? px * 100 : px;
}

/** '/GCZ26' → '/GC'; '/MNQH27' → '/NQ' (the research store keeps the full-size root); equities unchanged. */
export function storeSymbolOf(symbol: string): string {
  const m = /^(\/[A-Z0-9]+?)[FGHJKMNQUVXZ]\d{2}$/.exec(symbol.toUpperCase());
  if (!m) return symbol.toUpperCase();
  return MICRO[m[1]] ?? m[1];
}

const hasTable = (db: Database.Database, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

interface FillRow { fill_id: string; account_id: string; symbol: string; side: string; quantity: number; price: number; multiplier: number; time: string | null; et_date: string | null; asset_type: string }

/** Rebuild a Playbook trade from its opening fill until flat. */
export function tradeFromFills(fills: FillRow[], openId: string, side: 'long' | 'short'): Omit<OwnerTrade, 'source' | 'label'> | null {
  const i0 = fills.findIndex((f) => f.fill_id === openId);
  if (i0 < 0) return null;
  const dir = side === 'long' ? 1 : -1;
  let pos = 0;
  let inQty = 0; let inCost = 0; let outQty = 0; let outCost = 0;
  let exit: FillRow | null = null;
  for (let i = i0; i < fills.length; i++) {
    const f = fills[i];
    const signed = (f.side === 'buy' ? 1 : -1) * Math.abs(f.quantity);
    if (Math.sign(signed) === dir) { inQty += Math.abs(f.quantity); inCost += Math.abs(f.quantity) * f.price; } else { outQty += Math.abs(f.quantity); outCost += Math.abs(f.quantity) * f.price; }
    pos += signed;
    if (i > i0 && Math.abs(pos) < 1e-9) { exit = f; break; }
  }
  const first = fills[i0];
  const root = storeSymbolOf(fills[i0].symbol);
  const entryPx = toStoreUnits(root, inCost / inQty);
  const exitPx = outQty ? toStoreUnits(root, outCost / outQty) : null;
  const mult = first.multiplier || 1;
  return {
    account: first.account_id, traded: first.symbol, symbol: storeSymbolOf(first.symbol), side,
    entryTime: first.time ?? `${first.et_date}T14:30:00.000Z`, entryDate: first.et_date ?? (first.time ?? '').slice(0, 10), entryPx,
    exitTime: exit?.time ?? null, exitDate: exit?.et_date ?? null, exitPx: exit ? exitPx : null,
    qty: inQty, pnlUsd: exit && exitPx !== null ? dir * (exitPx - entryPx) * Math.min(inQty, outQty) * mult : null,
  };
}

export interface LoadedOwnerTrades { trades: OwnerTrade[]; notes: string[]; fillsFrom: string | null; fillsTo: string | null }

/** The owner's trades to show, from a read-only main database. */
export async function loadOwnerTrades(mdb: Database.Database | null): Promise<LoadedOwnerTrades> {
  const notes: string[] = [];
  if (!mdb) return { trades: [], notes: ['no main database: the owner\'s trades are not shown'], fillsFrom: null, fillsTo: null };
  const trades: OwnerTrade[] = [];
  let fillsFrom: string | null = null;
  let fillsTo: string | null = null;
  if (hasTable(mdb, 'fills')) {
    const r = mdb.prepare('SELECT MIN(et_date) a, MAX(et_date) b FROM fills').get() as { a: string | null; b: string | null };
    fillsFrom = r.a; fillsTo = r.b;
  }
  if (hasTable(mdb, 'playbook_reviews') && hasTable(mdb, 'rc_setups') && hasTable(mdb, 'fills')) {
    const rows = mdb.prepare(`SELECT r.trade_key, s.name FROM playbook_reviews r JOIN rc_setups s ON s.id = r.setup_id
      WHERE s.name IN (${STRAT_SETUPS.map(() => '?').join(',')}) ORDER BY r.trade_key`).all(...STRAT_SETUPS) as { trade_key: string; name: string }[];
    const q = mdb.prepare('SELECT fill_id, account_id, symbol, side, quantity, price, multiplier, time, et_date, asset_type FROM fills WHERE account_id = ? AND symbol = ? ORDER BY time, seq');
    for (const r of rows) {
      const [, account, symbol, side, ...rest] = r.trade_key.split('|');
      const openId = rest.join('|');
      if (side !== 'long' && side !== 'short') continue;
      const t = tradeFromFills(q.all(account, symbol) as FillRow[], openId, side);
      if (!t) { notes.push(`${r.trade_key}: its opening fill is not in fills`); continue; }
      trades.push({ source: 'playbook', label: r.name, ...t });
    }
  } else notes.push('no Playbook reviews in the main database');
  if (hasTable(mdb, 'closed_trades')) {
    const { buildRoundTrips } = await import('../../db/round-trips');
    const lots = mdb.prepare("SELECT * FROM closed_trades WHERE asset_type IN ('equity', 'future')").all() as Parameters<typeof buildRoundTrips>[0];
    const trips = buildRoundTrips(lots).filter((t) => t.daysHeld >= 1 && t.pnl > 0 && (t.side === 'long' || t.side === 'short'))
      .sort((a, b) => b.pnl - a.pnl).slice(0, CARRIED_WINNERS);
    for (const t of trips) {
      const fut = t.assetType === 'future';
      // The traded contract's own point value (a micro's is a tenth of its root's).
      const mult = fut ? (contractOf(tradedRootOf(t.symbol), 'future')?.pointValue ?? contractOf(storeSymbolOf(t.symbol), 'future')?.pointValue ?? 1) : 1;
      const qty = t.quantity;
      const side = t.side as 'long' | 'short';
      // closed_trades keeps cost_basis as the opening leg and proceeds as the closing one on both sides
      // (a short's realized P&L is cost basis − proceeds: GOOGL 2026-11-09, 147,310 − 146,815 = +495).
      const entryUsd = t.costBasis;
      const exitUsd = t.proceeds;
      trades.push({
        source: 'carried', label: 'carried winner', account: t.accountTag, traded: t.symbol, symbol: storeSymbolOf(t.symbol), side,
        entryTime: t.entryTime ?? `${t.openDate}T14:30:00.000Z`, entryDate: t.openDate, entryPx: entryUsd / (qty * mult),
        exitTime: t.exitTime, exitDate: t.closeDate, exitPx: exitUsd / (qty * mult), qty, pnlUsd: t.pnl,
      });
    }
  }
  notes.push(`fills and closed trades in the main database run ${fillsFrom ?? '?'} to ${fillsTo ?? '?'}: 2025's carried winners are not there and can't be shown`);
  notes.push('a carried winner built from several buys (or sells) reads as one trade: its entry is the average cost from the first buy\'s date, its exit the average sale on the last sale\'s date, so the close-through comparison is approximate for it');
  return { trades, notes, fillsFrom, fillsTo };
}

// ── Through the rules ──

export interface TfReading {
  tf: Timeframe;
  /** Why there's no reading: no bars, too few, no 15-minute bars. */
  missing: string | null;
  /** The setup bar holding the owner's entry. */
  entryBar: number | null;
  nearest: null | {
    kind: TenEmaEvent['kind'];
    time: string;
    barsFromEntry: number;
    ordinal: number;
    streak: number;
    limit: number;
    htf3: 'pass' | 'fail' | 'untestable';
    primary: boolean;
    trade: null | { entryTime: string; entryPx: number; exitTime: string; exitPx: number; exitReason: string; rNet: number };
  };
  /** From the owner's own entry: that timeframe's first close through the EMA against the trade. */
  closeThrough: null | { exitTime: string; exitDate: string; exitPx: number; movePct: number; afterOwnerExit: boolean | null; stillOpen: boolean; approx: boolean };
}

export interface OwnerTradeResult { trade: OwnerTrade; ownerMovePct: number | null; byTf: TfReading[] }

const timeStr = (b: TenEmaBar) => (typeof b.time === 'number' ? new Date(b.time).toISOString() : String(b.time));
const lastDate = (b: TenEmaBar) => (b.last ?? b.session ?? String(b.time)) as string;
const firstDate = (b: TenEmaBar) => (b.first ?? b.session ?? String(b.time)) as string;

/** The bar holding an instant (intraday) or a session date (D and up); −1 when outside the bars. */
export function barHolding(bars: TenEmaBar[], entryMs: number, entryDate: string): number {
  for (let i = bars.length - 1; i >= 0; i--) {
    const b = bars[i];
    if (b.start !== undefined && b.end !== undefined) { if (entryMs >= b.start && entryMs < b.end) return i; continue; }
    if (firstDate(b) <= entryDate && entryDate <= lastDate(b)) return i;
  }
  return -1;
}

export function throughRules(t: OwnerTrade, kind: SymbolKind, daily: DailyLike[], m15: RBar[], tfs: Timeframe[] = [...SPEC.timeframes]): OwnerTradeResult {
  const c = contractOf(t.symbol, kind);
  // The research price mode for stocks (as the study), the real tick for futures.
  const instrument = kind === 'future'
    ? { kind: 'future' as const, tick: c?.tick ?? 0.01, pointValue: c?.pointValue ?? 1 }
    : { ...RESEARCH_STOCK_INSTRUMENT };
  const dir = t.side === 'long' ? 1 : -1;
  const entryMs = Date.parse(t.entryTime);
  const ownerExitMs = t.exitTime ? Date.parse(t.exitTime) : null;
  const byTf: TfReading[] = [];
  for (const tf of tfs) {
    const none = (why: string): TfReading => ({ tf, missing: why, entryBar: null, nearest: null, closeThrough: null });
    if (isIntraday(tf) && !m15.length) { byTf.push(none('no 15-minute bars in the store')); continue; }
    const bars = timeframeBars(tf, { daily, m15, kind });
    if (bars.length <= SPEC.warmup + SPEC.minStreak) { byTf.push(none(`${bars.length} bars`)); continue; }
    const j0 = barHolding(bars, entryMs, t.entryDate);
    if (j0 < 0) { byTf.push(none('the entry is outside the bars')); continue; }
    const run = runSeries(bars, { timeframe: tf, instrument });
    const hBars = timeframeBars(htfOf(tf), { daily, m15, kind });
    const hEma = emaOf(hBars.map((b) => b.close));
    const align = alignHtf(bars, hBars);
    // Nearest event of the same side within 10 bars of the entry bar.
    let best: TenEmaEvent | null = null;
    for (const ev of run.events) {
      if (ev.side !== t.side || ev.kind === 'add-candidate') continue;
      const d = Math.abs(ev.t - j0);
      if (d > 10) continue;
      if (!best || d < Math.abs(best.t - j0) || (d === Math.abs(best.t - j0) && ev.kind === 'fill')) best = ev;
    }
    let nearest: TfReading['nearest'] = null;
    if (best) {
      const h = best.t < bars.length ? htfAgrees({ side: best.side, htf: htfOf(tf), bars: hBars, ema: hEma, index: align[best.t] }).verdict : 'untestable';
      const tr = run.trades.find((x) => x.event.t === best!.t && x.event.side === best!.side);
      nearest = {
        kind: best.kind, time: best.t < bars.length ? timeStr(bars[best.t]) : 'next bar', barsFromEntry: best.t - j0,
        ordinal: best.ordinal, streak: best.streak, limit: best.limit, htf3: h,
        primary: best.kind === 'fill' && best.ordinal === 1 && h === 'pass',
        trade: tr ? { entryTime: timeStr(bars[tr.result.entryBar]), entryPx: tr.result.entryPx, exitTime: timeStr(bars[tr.result.exitBar]), exitPx: tr.result.exitPx, exitReason: tr.result.exitReason, rNet: tr.result.rNet } : null,
      };
    }
    // From the owner's entry: the first close through E(j−1) against the trade, j ≥ j0. A futures move is
    // measured on the back-adjusted continuous series from its entry bar's open (the owner's contract price is
    // in other units): approximate, and labelled so.
    const ref = (j: number) => (kind === 'future' ? bars[j].open : t.entryPx);
    const ema = run.ema;
    let ct: TfReading['closeThrough'] = null;
    for (let j = Math.max(1, j0); j < ema.length; j++) {
      if (dir > 0 ? bars[j].close < ema[j - 1] : bars[j].close > ema[j - 1]) {
        const atOpen = isIntraday(tf) && j + 1 < bars.length;
        const xb = atOpen ? bars[j + 1] : bars[j];
        const px = atOpen ? xb.open : bars[j].close;
        const xMs = xb.end ?? Date.parse(`${lastDate(xb)}T21:00:00Z`);
        ct = { exitTime: timeStr(xb), exitDate: lastDate(xb), exitPx: px, movePct: (100 * dir * (px - ref(j0))) / ref(j0), afterOwnerExit: ownerExitMs === null ? null : xMs > ownerExitMs, stillOpen: false, approx: kind === 'future' };
        break;
      }
    }
    if (!ct) {
      const lb = bars[bars.length - 1];
      ct = { exitTime: timeStr(lb), exitDate: lastDate(lb), exitPx: lb.close, movePct: (100 * dir * (lb.close - ref(j0))) / ref(j0), afterOwnerExit: ownerExitMs === null ? null : true, stillOpen: true, approx: kind === 'future' };
    }
    byTf.push({ tf, missing: null, entryBar: j0, nearest, closeThrough: ct });
  }
  const ownerMovePct = t.exitPx !== null ? (100 * dir * (t.exitPx - t.entryPx)) / t.entryPx : null;
  return { trade: t, ownerMovePct, byTf };
}
