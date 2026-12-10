/**
 * The checklist sources' pure half (Playbook Phase 3, contract §5.2–§5.3):
 * the computations each reading needs and the line formatting, with no
 * database, no clock but the `now` passed in, and no network. sources.ts and
 * suggest.ts feed these from the existing functions they cite. Never a fake
 * number: a value that isn't there comes back null, with the reason.
 */
import type { DailyBar } from '../ideas/types';
import type { Bar } from '../playbook/bars';
import { fmtPrice } from '../playbook/trade-types';
import { etWallOf, etWallToUtcMs } from '../util/et-wall';
import { etClock, etDateOf, futuresSessionOf } from '../util/market-hours';
import type { AutoLine, AutoValue } from './types';

// ── Formatting ──

const MINUS = '−';

/** 7,060.25: grouped, `dp` decimals. */
export function num(n: number, dp = 2): string {
  return Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

/** A price: grouped with 2 decimals from 1 up, fmtPrice below 1. */
export function px(n: number): string {
  if (!Number.isFinite(n)) return '—';
  if (Math.abs(n) < 1) return fmtPrice(n);
  return `${n < 0 ? MINUS : ''}${num(n, 2)}`;
}

/** +1.8 / −9.0 / 0.0 (a real minus sign). */
export function signed(n: number, dp = 1): string {
  const r = Number(n.toFixed(dp));
  return `${r > 0 ? '+' : r < 0 ? MINUS : ''}${num(r, dp)}`;
}

export const pct = (n: number, dp = 1): string => `${signed(n, dp)}%`;
export const pts = (n: number, dp = 2): string => `${signed(n, dp)} pts`;
export const bp = (n: number): string => `${signed(Math.round(n), 0)} bp`;
/** $15,000 (whole dollars, a minus sign for a loss). */
export const usd = (n: number): string => `${n < 0 ? MINUS : ''}$${num(Math.round(n), 0)}`;

/** $1.2M / $850K / $900, signed when asked. */
export function usdCompact(n: number, withSign = false): string {
  const a = Math.abs(n);
  const body = a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${Math.round(a / 1e3)}K` : `$${Math.round(a)}`;
  return `${n < 0 ? MINUS : withSign && n > 0 ? '+' : ''}${body}`;
}

/** 'HH:MM' ET of an ISO time. */
export const etHm = (iso: string): string => etWallOf(Date.parse(iso)).slice(11, 16);
/** '11-20' from '2026-11-20'. */
export const mmdd = (ymd: string): string => ymd.slice(5, 10);
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const weekday = (ymd: string): string => DOW[new Date(`${ymd}T12:00:00Z`).getUTCDay()];
/** 'Tue 11-24'. */
export const dayLabel = (ymd: string): string => `${weekday(ymd)} ${mmdd(ymd)}`;
/** '11-20 16:59 ET'. */
export const whenEt = (iso: string): string => { const w = etWallOf(Date.parse(iso)); return `${w.slice(5, 10)} ${w.slice(11, 16)} ET`; };
/** UTC ISO of a session's 16:00 ET close (a settled bar's own time). */
export const closeIso = (ymd: string): string => new Date(etWallToUtcMs(ymd, '16:00')).toISOString();
/** '09:45 ET' from a stored 'HH:MM' ET time (the checklist's one time style); 'All day' for none. */
export function etTime(hhmm: string | null): string {
  if (!hhmm) return 'All day';
  const m = /^(\d{1,2}):(\d{2})/.exec(hhmm);
  return m ? `${m[1].padStart(2, '0')}:${m[2]} ET` : `${hhmm} ET`;
}

/**
 * When a reading's data is from, against the session it was read for: '08:48 ET'
 * that day, '11-20 close' for a settled close (closeIso), else '11-20 16:59 ET'.
 */
export function asOfText(asOf: string, sessionDate: string): string {
  const ms = Date.parse(asOf);
  if (!Number.isFinite(ms)) return asOf;
  const w = etWallOf(ms);
  const ymd = w.slice(0, 10);
  if (ymd === sessionDate) return `${w.slice(11, 16)} ET`;
  if (ms === etWallToUtcMs(ymd, '16:00')) return `${mmdd(ymd)} close`;
  return `${mmdd(ymd)} ${w.slice(11, 16)} ET`;
}

const SMALL_WORDS = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to', 'vs']);
const PERIODS: Record<string, 'MoM' | 'YoY' | 'QoQ'> = { m: 'MoM', y: 'YoY', q: 'QoQ' };

/**
 * A release's name as the checklist prints it. Every word capitalised, small
 * words after the first kept lower, since Nasdaq spells one release two ways
 * ('PCE Price index', 'PCE price index'). A period the name carries ('(MoM)',
 * 'YoY', 'q/q') is written one way, '(MoM)'. Nasdaq's stored names carried
 * none on 2026-11-23 (two rows read 'Core PCE Price Index'), and none is
 * guessed: `period` is then null and `base` names the release for the note
 * on repeated names.
 */
export function econName(event: string): { base: string; period: 'MoM' | 'YoY' | 'QoQ' | null; text: string } {
  const s = event.trim().replace(/\s+/g, ' ');
  const hit = /\s*\(?\b(MoM|YoY|QoQ|m\/m|y\/y|q\/q)\)?$/i.exec(s);
  const period = hit && hit.index > 0 ? PERIODS[hit[1][0].toLowerCase()] : null;
  const base = (period ? s.slice(0, hit!.index) : s).split(' ')
    .map((word, i) => word.split('-').map((p, j) => (/^[a-z]/.test(p) && !(i > 0 && j === 0 && SMALL_WORDS.has(p)) ? p[0].toUpperCase() + p.slice(1) : p)).join('-'))
    .join(' ');
  return { base, period, text: period ? `${base} (${period})` : base };
}

export const addDays = (ymd: string, n: number): string => new Date(Date.parse(`${ymd}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Monday of the calendar week holding `ymd`. */
export function mondayOf(ymd: string): string {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const posNum = (v: number | null | undefined): number | null => (v != null && Number.isFinite(v) && v > 0 ? v : null);
const round2 = (x: number) => Math.round(x * 100) / 100;

// ── Limits (contract §5.1) ──

export const MAX_LINES = 40;
export const MAX_LINE_CHARS = 200;
export const MAX_DATA_BYTES = 16_384;

/** At most 40 lines of at most 200 characters, and `data` within 16 KB (its largest list trimmed), each cut noted. */
export function capReading(v: AutoValue): AutoValue {
  const notes = [...v.notes];
  let lines: AutoLine[] = v.lines.map((l) => {
    const label = l.label.length > 80 ? `${l.label.slice(0, 79)}…` : l.label;
    const room = Math.max(20, MAX_LINE_CHARS - label.length - 3);
    return { ...l, label, value: l.value.length > room ? `${l.value.slice(0, room - 1)}…` : l.value };
  });
  if (lines.length > MAX_LINES) {
    notes.push(`${lines.length - MAX_LINES} more lines not shown`);
    lines = lines.slice(0, MAX_LINES);
  }
  let data = v.data;
  const size = (d: unknown) => Buffer.byteLength(JSON.stringify(d), 'utf8');
  if (size(data) > MAX_DATA_BYTES) {
    data = { ...data };
    // Trim the largest list from its end until the whole fits.
    const lists = Object.entries(data).filter(([, x]) => Array.isArray(x)) as [string, unknown[]][];
    lists.sort((a, b) => size(b[1]) - size(a[1]));
    for (const [key, list] of lists) {
      let kept = list.length;
      while (kept > 0 && size({ ...data, [key]: list.slice(0, kept) }) > MAX_DATA_BYTES) kept--;
      data[key] = list.slice(0, kept);
      if (kept < list.length) notes.push(`${list.length - kept} more ${key} not kept`);
      if (size(data) <= MAX_DATA_BYTES) break;
    }
    if (size(data) > MAX_DATA_BYTES) { data = {}; notes.push('data too large to keep'); }
  }
  return { ...v, lines, data, notes };
}

// ── Moving averages and index rows ──

/** (last close / its SMA − 1) × 100 at the newest bar; null with fewer than `period` closes. */
export function smaDistance(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  const tail = closes.slice(-period);
  const avg = tail.reduce((a, b) => a + b, 0) / period;
  const last = closes[closes.length - 1];
  return avg > 0 && last > 0 ? (last / avg - 1) * 100 : null;
}

/** The simple average of the `period` closes ending at the newest; null when too few. */
export function smaOf(closes: number[], period: number): number | null {
  if (closes.length < period) return null;
  return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
}

export interface IndexRow { symbol: string; last: number | null; date: string | null; d20: number | null; d50: number | null; d200: number | null; live: boolean }

/** A stored-bars index row ($SPX.X): the newest close and its distance from each SMA. */
export function indexRowFromBars(symbol: string, bars: DailyBar[]): IndexRow {
  const closes = bars.map((b) => b.close);
  const last = bars.length ? bars[bars.length - 1] : null;
  return {
    symbol, last: last?.close ?? null, date: last?.date ?? null, live: false,
    d20: smaDistance(closes, 20), d50: smaDistance(closes, 50), d200: smaDistance(closes, 200),
  };
}

/** 'SPY' · '690.63 · 20d −3.1% · 50d −5.4% · 200d −9.0%' (down below the 200-day). */
export function indexLine(r: IndexRow): AutoLine {
  if (r.last == null) return { label: r.symbol, value: 'no stored bars', tone: 'muted' };
  const d = (k: string, v: number | null) => `${k} ${v == null ? '—' : pct(v)}`;
  const value = `${px(r.last)} · ${d('20d', r.d20)} · ${d('50d', r.d50)} · ${d('200d', r.d200)}${r.live ? ' (live)' : ''}`;
  return { label: r.symbol, value, ...(r.d200 != null && r.d200 < 0 ? { tone: 'down' as const } : {}) };
}

// ── Credit ──

export interface CreditReading { ratio: number; sma20: number | null; chg5: number | null; date: string }

/** HYG / LQD on their shared dates: the newest ratio, its 20-day average, its change over 5 sessions (%). */
export function creditReading(hyg: DailyBar[], lqd: DailyBar[]): CreditReading | null {
  const l = new Map(lqd.map((b) => [b.date, b.close]));
  const series = hyg.filter((b) => (l.get(b.date) ?? 0) > 0 && b.close > 0).map((b) => ({ date: b.date, r: b.close / l.get(b.date)! }));
  if (!series.length) return null;
  const rs = series.map((x) => x.r);
  const n = rs.length;
  return { ratio: rs[n - 1], sma20: smaOf(rs, 20), chg5: n >= 6 ? (rs[n - 1] / rs[n - 6] - 1) * 100 : null, date: series[n - 1].date };
}

/** The newest HY OAS (FRED, ascending) and its change in bp against 5 observations back. */
export function oasChange(obs: { date: string; value: number }[]): { value: number; date: string; chg5Bp: number | null } | null {
  const ok = obs.filter((o) => Number.isFinite(o.value));
  if (!ok.length) return null;
  const n = ok.length;
  return { value: ok[n - 1].value, date: ok[n - 1].date, chg5Bp: n >= 6 ? (ok[n - 1].value - ok[n - 6].value) * 100 : null };
}

// ── Futures: the overnight range and freshness ──

/**
 * The overnight high and low of `session`: its Globex bars (futuresSessionOf:
 * Monday's begins Sunday 18:00, Tuesday's Monday 18:00) that start before
 * 09:30 ET that day. Bars are 1-minute, start times in UTC seconds, already
 * scaled to CME quoting. Null when there are none.
 */
export function overnightRange(bars: Bar[], session: string): { high: number; low: number; from: string; to: string; n: number } | null {
  const cut = etWallToUtcMs(session, '09:30') / 1000;
  const on = bars.filter((b) => b.t < cut && futuresSessionOf(new Date(b.t * 1000).toISOString()) === session)
    .sort((a, b) => a.t - b.t);
  if (!on.length) return null;
  return {
    high: Math.max(...on.map((b) => b.h)),
    low: Math.min(...on.map((b) => b.l)),
    from: new Date(on[0].t * 1000).toISOString(),
    to: new Date(on[on.length - 1].t * 1000).toISOString(),
    n: on.length,
  };
}

/** A futures quote is fresh when it printed in the Globex session trading now (a Sunday 18:05 print is Monday's). */
export const futuresFresh = (tradeTime: string | null, now: Date): boolean =>
  tradeTime != null && futuresSessionOf(tradeTime) === futuresSessionOf(now.toISOString());

/** A cash quote ($TNX.X, an ETF) is fresh when it printed on today's ET date. */
export const cashFresh = (tradeTime: string | null, now: Date): boolean =>
  tradeTime != null && etDateOf(tradeTime) === etDateOf(now.toISOString());

// ── Stocks in Play: gap (contract §5.3) ──

/** `now` is before 09:30 ET on `sessionDate` (or on an earlier day): a stock's price is its pre-market last. */
export function preMarket(now: Date, sessionDate: string): boolean {
  const { ymd, minutes } = etClock(now);
  return ymd < sessionDate || (ymd === sessionDate && minutes < 9 * 60 + 30);
}

/** The newest bar dated before `sessionDate` (bars ascending, as getBars returns them); null when none. */
export function priorBarOf<T extends { date: string }>(bars: T[], sessionDate: string): T | null {
  for (let i = bars.length - 1; i >= 0; i--) if (bars[i].date < sessionDate) return bars[i];
  return null;
}

/** Gap % for one ticker at `now` (contract §5.3). Never a fake number: null with the reason in `note`. */
export function sipGap(o: {
  /** A LiveQuote (src/jack/types.ts:18; toLive, src/jack/quotes.ts:95-116, writes 0 for a missing number) or a FuturesQuote (src/jack/futures.ts:132-146, null for one; no tradeDate). */
  quote: { last: number | null; open: number | null; prevClose: number | null; tradeTime: string | null; tradeDate?: string | null } | null;
  /** Equities: priorBarOf(the stored daily bars, sessionDate). Ignored for a future. */
  priorBar: { date: string; close: number } | null;
  sessionDate: string;
  now: Date;
  /** A '/' ticker: the base is the quote's prevClose (the settle) and freshness is the Globex session. */
  future: boolean;
}): { gap_pct: number | null; note: string } {
  const q = o.quote;
  if (!q) return { gap_pct: null, note: 'no quote' };
  const tradeTime = q.tradeTime || null;
  const fresh = o.future
    ? tradeTime != null && futuresSessionOf(tradeTime) === o.sessionDate
    : (q.tradeDate ?? (tradeTime ? etDateOf(tradeTime) : null)) === o.sessionDate;
  if (!fresh) {
    const last = tradeTime ? ` (last ${whenEt(tradeTime)})` : q.tradeDate ? ` (last ${mmdd(q.tradeDate)})` : '';
    return { gap_pct: null, note: `no trade yet today${last}` };
  }
  let base: number | null;
  let baseLabel: string;
  if (o.future) {
    base = posNum(q.prevClose);
    baseLabel = 'the last settle';
  } else if (o.priorBar && posNum(o.priorBar.close) != null) {
    base = o.priorBar.close;
    baseLabel = `the ${mmdd(o.priorBar.date)} close`;
  } else {
    // TradeStation's pre-market PreviousClose isn't verified to be the prior session's: only a fallback.
    base = posNum(q.prevClose);
    baseLabel = "TradeStation's previous close (no stored bar)";
  }
  if (base == null) return { gap_pct: null, note: 'no prior close' };
  const at = tradeTime ? ` ${etHm(tradeTime)} ET` : '';
  let price: number | null;
  let priceLabel: string;
  if (o.future) {
    price = posNum(q.last);
    priceLabel = `last${at}`;
    if (price == null) return { gap_pct: null, note: 'no last price' };
  } else {
    if (preMarket(o.now, o.sessionDate)) {
      price = posNum(q.last);
      priceLabel = `pre-market last${at}`;
      if (price == null) return { gap_pct: null, note: 'no pre-market print yet' };
    } else {
      price = posNum(q.open);
      priceLabel = 'open';
      if (price == null) return { gap_pct: null, note: 'no opening print yet' };
    }
  }
  return { gap_pct: round2((price / base - 1) * 100), note: `gap: ${priceLabel} vs ${baseLabel}` };
}

// ── Themes ──

export interface MemberMove { symbol: string; ret: number }
export type Windows<T> = { d1: T; w1: T; m1: T };
export const WINDOW_SESSIONS: Windows<number> = { d1: 1, w1: 5, m1: 21 };

/** Each window's best and worst member by its own return over 1 / 5 / 21 sessions (%), from each member's newest bars. */
export function leadersOf(members: { symbol: string; bars: DailyBar[] }[]): { leaders: Windows<MemberMove | null>; laggards: Windows<MemberMove | null> } {
  const pick = (k: number) => {
    const rets = members.map((m) => {
      const n = m.bars.length;
      if (n <= k || !(m.bars[n - 1 - k].close > 0)) return null;
      return { symbol: m.symbol, ret: (m.bars[n - 1].close / m.bars[n - 1 - k].close - 1) * 100 };
    }).filter((x): x is MemberMove => x !== null);
    if (!rets.length) return { lead: null, lag: null };
    const sorted = [...rets].sort((a, b) => b.ret - a.ret || a.symbol.localeCompare(b.symbol));
    return { lead: sorted[0], lag: sorted[sorted.length - 1] };
  };
  const d1 = pick(WINDOW_SESSIONS.d1), w1 = pick(WINDOW_SESSIONS.w1), m1 = pick(WINDOW_SESSIONS.m1);
  return { leaders: { d1: d1.lead, w1: w1.lead, m1: m1.lead }, laggards: { d1: d1.lag, w1: w1.lag, m1: m1.lag } };
}

// ── Crash Risk ──

/** The inputs behind the index's components (CrashReading.values, src/crash-risk/monitor.ts); belowMa is positive under the 100-day. */
export interface CrashInputs { vix?: number | null; vvix?: number | null; cor1m?: number | null; belowMa?: number | null }

const finite = (v: number | null | undefined): v is number => v != null && Number.isFinite(v);

/**
 * 'VIX 34.70 → 21.8/25 · VVIX 136.1 → 15.7/25 · COR1M 38.4 → 13.1/25 · SPY 8.5% under 100d → 21.3/25':
 * each 0–`points` component score beside the input it scores, so a score never reads as a VIX or VVIX level.
 * A component whose input isn't there is its name and score alone ('VIX 21.8/25').
 */
export function crashComponentsText(components: { key: 'vix' | 'vvix' | 'corr' | 'momentum'; score: number }[], v: CrashInputs | null | undefined, points = 25): string {
  const input = (key: string): string | null => {
    if (!v) return null;
    if (key === 'vix') return finite(v.vix) ? `VIX ${v.vix.toFixed(2)}` : null;
    if (key === 'vvix') return finite(v.vvix) ? `VVIX ${v.vvix.toFixed(1)}` : null;
    if (key === 'corr') return finite(v.cor1m) ? `COR1M ${v.cor1m.toFixed(1)}` : null;
    return finite(v.belowMa) ? `SPY ${Math.abs(v.belowMa * 100).toFixed(1)}% ${v.belowMa >= 0 ? 'under' : 'over'} 100d` : null;
  };
  const NAME: Record<string, string> = { vix: 'VIX', vvix: 'VVIX', corr: 'COR1M', momentum: 'momentum' };
  return components.map((c) => {
    const score = `${c.score.toFixed(1)}/${Number.isInteger(points) ? points : points.toFixed(1)}`;
    const i = input(c.key);
    return i ? `${i} → ${score}` : `${NAME[c.key]} ${score}`;
  }).join(' · ');
}

// ── Portfolio: near stop or target ──

export interface NearStopInput {
  accountTag: string; symbol: string; assetType: string; quantity: number; currentPrice: number;
  stop: number | null; stopSource: string | null; target: number | null; riskIfStopped: number | null; exposure: number; breaches: string[];
}

export interface NearStopRow {
  accountTag: string; symbol: string; assetType: string; qty: number; price: number; stop: number | null; stopSource: string | null;
  target: number | null; distStopPct: number | null; distTargetPct: number | null; kind: 'stop' | 'target' | 'no-stop' | 'premium';
  /** Loss if stopped (a premium-capped option: its premium). */
  risk: number | null;
}

const distPct = (price: number, level: number | null) => (level != null && price > 0 ? (Math.abs(price - level) / price) * 100 : null);

/** Positions within `nearPct` of their stop or target, those without a stop (heat's 'no-stop'), and long options capped by their premium. */
export function nearStopRows(positions: NearStopInput[], nearPct: number): NearStopRow[] {
  const out: NearStopRow[] = [];
  for (const p of positions) {
    const distStopPct = distPct(p.currentPrice, p.stop);
    const distTargetPct = distPct(p.currentPrice, p.target);
    const base = {
      accountTag: p.accountTag, symbol: p.symbol, assetType: p.assetType, qty: p.quantity, price: p.currentPrice, stop: p.stop, stopSource: p.stopSource,
      target: p.target, distStopPct, distTargetPct, risk: p.riskIfStopped,
    };
    if (distStopPct != null && distStopPct <= nearPct) out.push({ ...base, kind: 'stop' });
    else if (p.stop == null && p.breaches.includes('no-stop')) out.push({ ...base, kind: 'no-stop' });
    else if (p.stopSource === 'premium') out.push({ ...base, kind: 'premium' });
    else if (distTargetPct != null && distTargetPct <= nearPct) out.push({ ...base, kind: 'target' });
  }
  const rank = { stop: 0, 'no-stop': 1, premium: 2, target: 3 } as const;
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.distStopPct ?? a.distTargetPct ?? 0) - (b.distStopPct ?? b.distTargetPct ?? 0)
    || a.symbol.localeCompare(b.symbol));
}

/** 'TS-M PGNY 1,000' for shares, 'TS-R MP 280121C50 ×10' for contracts. */
export function positionLabel(accountTag: string, symbol: string, assetType: string, qty: number): string {
  const q = `${qty < 0 ? MINUS : ''}${num(Math.abs(qty), Number.isInteger(qty) ? 0 : 2)}`;
  return assetType === 'equity' ? `${accountTag} ${symbol} ${q}` : `${accountTag} ${symbol} ×${q}`;
}

// ── Portfolio: exposure by theme ──

export interface ExposureGroup { name: string; kind: 'theme' | 'sector' | 'futures' | 'other'; pct: number; exposure: number; names: string[] }

/**
 * Exposure (% NAV) by JACK theme: a name counts in every theme it is in;
 * one in none by its sector, a futures root by its group, else 'Other'.
 * The top `top` groups by % NAV.
 */
export function exposureGroups(
  names: { underlying: string; exposure: number; pct: number }[],
  themes: { name: string; symbols: string[] }[],
  sectorOf: (u: string) => string | null,
  futuresGroupOf: (u: string) => string | null,
  top = 6,
): ExposureGroup[] {
  const by = new Map<string, ExposureGroup>();
  const add = (name: string, kind: ExposureGroup['kind'], n: { underlying: string; exposure: number; pct: number }) => {
    const k = `${kind}|${name}`;
    const g = by.get(k) ?? by.set(k, { name, kind, pct: 0, exposure: 0, names: [] }).get(k)!;
    g.pct += n.pct;
    g.exposure += n.exposure;
    if (!g.names.includes(n.underlying)) g.names.push(n.underlying);
  };
  for (const n of names) {
    if (!(n.exposure > 0)) continue;
    const u = n.underlying.toUpperCase();
    const inThemes = themes.filter((t) => t.symbols.some((s) => s.toUpperCase() === u));
    if (inThemes.length) { for (const t of inThemes) add(t.name, 'theme', n); continue; }
    const sector = u.startsWith('/') ? null : sectorOf(u);
    if (sector) { add(sector, 'sector', n); continue; }
    const group = u.startsWith('/') ? futuresGroupOf(u) : null;
    if (group) { add(group, 'futures', n); continue; }
    add('Other', 'other', n);
  }
  return [...by.values()].sort((a, b) => b.pct - a.pct || a.name.localeCompare(b.name)).slice(0, top);
}

// ── Earnings ──

export type ReportTime = 'bmo' | 'amc' | null;

/** 'before the open' / 'after the close' / 'time not supplied'. */
export const reportTimeText = (t: ReportTime): string => (t === 'bmo' ? 'before the open' : t === 'amc' ? 'after the close' : 'time not supplied');

/**
 * When a report falls for the daily checklist of `session`: today (bmo: the
 * reaction is now), tonight, tomorrow before the open; null when it isn't the
 * session's (contract §5.2: days === 0, or lastSession === session).
 */
export function earningsWhenDaily(n: { date: string; time: ReportTime; days: number; lastSession: string }, session: string): string | null {
  if (n.date === session) {
    if (n.time === 'bmo') return 'today before the open: reacting now';
    if (n.time === 'amc') return 'today after the close';
    return 'today, time not supplied';
  }
  if (n.days === 0 || n.lastSession === session) return `${dayLabel(n.date)} ${reportTimeText(n.time)}`;
  return null;
}
