/**
 * Words and small formatting rules for trades, shared by the inbox, the
 * trades table, the trade detail and linked entries. Pure (no React, no DOM),
 * so tests/playbook-ui.test.ts can check them.
 */
import type {
  FillAction, OrphanReview, ReviewState, RiskNote, TradeFlag, TradeMark, TradeStatus, TradeSummary, UnpairedClose,
} from './tradeTypes';
import { fmtPrice } from './tradeTypes';
import type { Grade } from './types';

/** The fill timeline's action words (the same as the promoted entry's Trade Management table). */
export const ACTION_WORD: Record<FillAction, string> = {
  buy: 'Buy',
  sell: 'Sell',
  short: 'Sell short',
  cover: 'Cover',
  buy_to_open: 'Buy to open',
  sell_to_close: 'Sell to close',
  sell_to_open: 'Sell to open',
  buy_to_close: 'Buy to close',
  expired: 'Expired (assumed)',
  exercised: 'Exercised/assigned (check statement)',
};

/** Why R reads "—" (or isn't shown), in words. */
export const RISK_NOTE_WORD: Record<RiskNote, string> = {
  no_stop: 'no stop: enter a stop or a typed risk $',
  stop_beyond_entry: 'the stop is at or past the entry (a trailed stop): type the risk in $',
  typed_only: 'a multi-leg trade: only a typed risk $ gives R',
  pnl_incomplete: 'an exercised leg: R is not shown',
};

export const FLAG_WORD: Record<TradeFlag, { label: string; title: string }> = {
  expiry_assumed: { label: 'expiry assumed', title: 'An option closed at expiry by rule: out of the money at 0, cash-settled in the money at intrinsic.' },
  expiry_unverified: { label: 'expiry unverified', title: 'No underlying close to check the expiry against.' },
  exercised: { label: 'exercised', title: 'Exercised or assigned contracts are left out; check the statement.' },
  orphan_close: { label: 'pre-2026 open', title: 'A close here also closed units opened before the fill store began (2026-01-01); that part is left out.' },
  fees_unknown: { label: 'fees unknown', title: 'A fill stored before fees were recorded counts its fees as 0.' },
  manual_group: { label: 'grouped by hand', title: 'Legs merged or split by hand.' },
};

export const STATE_WORD: Record<ReviewState, string> = {
  inbox: 'inbox',
  reviewed: 'reviewed',
  dismissed: 'dismissed',
  promoted: 'promoted',
  history: 'history, not reviewed',
  open: 'open',
};

const STATE_TITLE: Record<ReviewState, string> = {
  inbox: 'Closed from the inbox start on: waiting for a review',
  reviewed: 'Marked reviewed',
  dismissed: 'Dismissed from the inbox',
  promoted: 'Promoted to a Playbook entry',
  history: 'Closed before the inbox start: not reviewed',
  open: 'Still open',
};

/**
 * A trade's review state in words. A history trade whose review has a grade
 * or a setup but was never marked reviewed reads 'history, graded', not
 * 'history, not reviewed'. `short` is one word for a narrow column (the
 * whole label goes in its title).
 */
export function stateLabel(
  state: ReviewState,
  review?: { grade: string | null; setup_id: number | null } | null,
): { text: string; short: string; title: string } {
  const graded = state === 'history' && !!review && (!!review.grade || review.setup_id != null);
  if (graded) {
    return { text: 'history, graded', short: 'history', title: 'Closed before the inbox start: graded or given a setup, not marked reviewed' };
  }
  return { text: STATE_WORD[state] ?? state, short: (STATE_WORD[state] ?? state).split(',')[0], title: STATE_TITLE[state] ?? state };
}

export const ORPHAN_REASON_WORD: Record<OrphanReview['reason'], string> = {
  missing: "its trade's key fill was changed by the broker",
  leg: 'its trade was joined to another',
};

/** Shown after the net of a trade flagged 'exercised': never bare. */
export const EXERCISED_SUFFIX = '+ exercise not counted';
export const EXERCISED_TITLE = 'Exercised or assigned contracts are left out; check the statement.';

export const UNPAIRED_WORD = 'no stored opening fill (opened before 2026, or shares from an exercise)';

export const isExercised = (t: { flags: TradeFlag[] }): boolean => t.flags.includes('exercised');

/**
 * How a Playbook entry's net may show. A linked entry's net is its trade's,
 * but the entry summary doesn't carry the trade's flags: they come from a
 * second request (`exercised` = the linked trades flagged 'exercised', null
 * until it answers). Until then, or when it failed, a linked net isn't shown
 * at all, so an exercised trade's net is never bare.
 */
export type EntryNet = 'none' | 'plain' | 'exercised' | 'checking' | 'unchecked';
export function entryNetOf(
  e: { trade_key: string | null; net_pnl: number | null },
  exercised: ReadonlySet<string> | null,
  failed: boolean,
): EntryNet {
  if (e.net_pnl == null) return 'none';
  if (e.trade_key == null) return 'plain';
  if (exercised) return exercised.has(e.trade_key) ? 'exercised' : 'plain';
  return failed ? 'unchecked' : 'checking';
}

/** Which input the stop goes in: a multi-leg trade has no one price, so only a typed risk $. */
export function stopFieldOf(t: Pick<TradeSummary, 'leg_count' | 'asset_type'>): { field: 'planned_stop' | 'planned_risk_usd'; label: string } {
  if (t.leg_count > 1) return { field: 'planned_risk_usd', label: 'typed risk $' };
  return { field: 'planned_stop', label: t.asset_type === 'option' ? 'premium stop' : 'stop' };
}

const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
});

/** A UTC ISO time as ET 'YYYY-MM-DD HH:MM'; the bare ET date when there is no time. */
export function etWall(iso: string | null, etDate = ''): string {
  if (!iso) return etDate;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return etDate;
  const p = ET_PARTS.formatToParts(d);
  const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00';
  const hh = g('hour') === '24' ? '00' : g('hour');
  return `${g('year')}-${g('month')}-${g('day')} ${hh}:${g('minute')}`;
}

/** 45m, 3h 10m, 2d 4h. */
export function holdText(minutes: number | null): string {
  if (minutes == null || !Number.isFinite(minutes)) return '';
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m}m`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
  const d = Math.floor(m / (24 * 60));
  const h = Math.floor((m % (24 * 60)) / 60);
  return `${d}d${h ? ` ${h}h` : ''}`;
}

/** A quantity as stored (fractional shares kept), with thousands separators. */
export const qtyText = (n: number | null): string =>
  (n == null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 8 }));

/** '145.20 → 147.10', '145.20 → …' while nothing closed; '—' for multi-leg. */
export function avgText(t: Pick<TradeSummary, 'avg_entry' | 'avg_exit'>): string {
  if (t.avg_entry == null) return '—';
  return `${fmtPrice(t.avg_entry)} → ${t.avg_exit != null ? fmtPrice(t.avg_exit) : '…'}`;
}

/** Fees and other unsigned dollars, always 2 decimals: $2.10. The sign follows the printed cents: a −0.001 fee reads $0.00, never -$0.00. */
export function usd2(v: number): string {
  const abs = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${v < 0 && abs !== '0.00' ? '-' : ''}$${abs}`;
}

/**
 * A round trip's key ('10000002|DD|2026-11-20': account, contract, open
 * date) as a trader reads it: 'TS-M · DD · 11-20'. The trade's own account
 * shows by its tag; any other keeps its number. A key of another shape is
 * shown as it is.
 */
export function tripKeyText(key: string, accountId: string, accountTag: string): string {
  const parts = key.split('|');
  if (parts.length < 3) return key;
  const date = parts[parts.length - 1];
  const account = parts[0];
  const symbol = parts.slice(1, -1).join('|');
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date.slice(5) : date;
  return `${account === accountId ? accountTag : account} · ${symbol} · ${day}`;
}

/**
 * P&L with its sign, always to the cent: +$1,234.50, -$1,399.80, $0.00. The
 * app's formatSignedCurrency drops cents from $1,000 up, which put "-$1,950"
 * gross beside "$192.00" fees. The sign follows the printed cents, so -0.004
 * reads $0.00, never -$0.00.
 */
export function pnlText(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (abs === '0.00') return '$0.00';
  return `${v > 0 ? '+' : '-'}$${abs}`;
}

/**
 * What a trade's (or leg's) net cell shows. Closed: its realized net. Open:
 * the unrealized P&L on the dashboard's mark, labelled 'open', after any
 * realized part a partial close already took; nothing ('—') with no mark and
 * nothing realized, since the realized net alone reads $0.00 while the
 * position is still on. Legs carry no mark.
 */
export interface NetPart { value: number; label: 'realized' | 'open' | null }
export function netPartsOf(t: { status: TradeStatus; net: number; mark?: TradeMark | null }): NetPart[] {
  if (t.status !== 'open') return [{ value: t.net, label: null }];
  const parts: NetPart[] = [];
  if (pnlText(t.net) !== '$0.00') parts.push({ value: t.net, label: 'realized' });
  if (t.mark) parts.push({ value: t.mark.unrealized, label: 'open' });
  return parts;
}

/**
 * A setup's A grades, entries and trades apart. A linked entry's grade is its
 * trade's review's, and that trade is also in the setup's trades: it counts
 * once, as an entry.
 */
export function aGradeCounts(
  entries: { uid: string; grade: Grade | null; trade_key: string | null }[],
  trades: { key: string; entry_uid: string | null; review: { grade: Grade | null } | null }[],
): { entries: number; trades: number } {
  const aEntries = entries.filter((e) => e.grade === 'A');
  const uids = new Set(aEntries.map((e) => e.uid));
  const keys = new Set(aEntries.map((e) => e.trade_key).filter((k): k is string => !!k));
  const aTrades = trades.filter((t) => t.review?.grade === 'A' && !keys.has(t.key) && !(t.entry_uid && uids.has(t.entry_uid)));
  return { entries: aEntries.length, trades: aTrades.length };
}

/**
 * A setup's A grades in one count, the stats' way (an entry with typed
 * numbers is a trade there too), with how many are written up as entries:
 * '8 A-grade trades (2 written up)', '1 A-grade trade', 'no A-grade trades'.
 * Two counts side by side ('2 A-grade entries · 6 A-grade trades') read as
 * disagreeing with the stats' "Grade A 8".
 */
export function aGradeText(c: { entries: number; trades: number }): string {
  const total = c.entries + c.trades;
  if (total === 0) return 'no A-grade trades';
  return `${total} A-grade trade${total === 1 ? '' : 's'}${c.entries ? ` (${c.entries} written up)` : ''}`;
}

/**
 * The inbox's start-date box after a load: the loaded date while the box
 * still shows the date loaded before it (untouched, or blank before the first
 * load), else what the person typed, kept while they edit (a half-typed date
 * input reads ''). `prevLoaded` is read before it's replaced: a setState
 * updater runs later, and reading the ref there once left the box blank.
 */
export function cutoffDraftAfterLoad(draft: string, prevLoaded: string, loaded: string): string {
  return draft === prevLoaded ? loaded : draft;
}

/** "Set" shows (and saves) only for a whole date that differs from the saved start. */
export function cutoffChanged(draft: string, cutoff: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(draft) && draft !== cutoff;
}

/** The parts of an episode key 'E|<account_id>|<symbol>|<long|short>|<fill id>' (an orphan has no trade to read them from). */
export function parseEpisodeKey(key: string): { account_id: string; symbol: string; direction: 'long' | 'short'; fill_id: string } | null {
  const parts = key.split('|');
  if (parts.length < 5 || parts[0] !== 'E') return null;
  const direction = parts[parts.length - 2];
  if (direction !== 'long' && direction !== 'short') return null;
  return {
    account_id: parts[1],
    symbol: parts.slice(2, -2).join('|'),
    direction,
    fill_id: parts[parts.length - 1],
  };
}

/** "Merge selected" needs two or more trades of one account and underlying (the server's rule). */
export function canMerge(trades: Pick<TradeSummary, 'account_id' | 'underlying'>[]): boolean {
  if (trades.length < 2) return false;
  return trades.every((t) => t.account_id === trades[0].account_id && t.underlying === trades[0].underlying);
}

/** 'Sold 900 META @672.77 on 2026-04-28: no stored opening fill; check the statement'. */
export function deliveryText(u: Pick<UnpairedClose, 'side' | 'quantity' | 'symbol' | 'price' | 'et_date'>): string {
  return `${u.side === 'sell' ? 'Sold' : 'Bought'} ${qtyText(u.quantity)} ${u.symbol} @${fmtPrice(u.price)} on ${u.et_date}: no stored opening fill; check the statement`;
}

/**
 * A typed number field: '' → null (cleared), a finite number → it, anything
 * else → undefined (refused; the field is left unsent).
 */
export function parseNumberField(s: string): number | null | undefined {
  const v = s.trim().replace(/[$,\s]/g, '');
  if (v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** A page index (0-based) brought back inside `total` rows: past the end → the last page; no rows → 0. */
export function clampPage(page: number, total: number, size: number): number {
  const last = Math.max(0, Math.ceil(total / size) - 1);
  return Math.max(0, Math.min(page, last));
}

/** An account tag for an account id, from the trades already loaded; the id itself when none is. */
export function accountTagOf(accountId: string, trades: Pick<TradeSummary, 'account_id' | 'account_tag'>[]): string {
  return trades.find((t) => t.account_id === accountId)?.account_tag ?? accountId;
}
