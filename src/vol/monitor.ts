/**
 * Vol regime monitor (Macro → Vol).
 *
 * Live: VIX option skew from the Schwab $VIX chain (skew.ts) and the Cboe vol
 * indices from TradeStation quotes. History: daily bars for the same indices
 * from the shared idea_bars cache, fetched in the background once per
 * session, plus vol_regime_daily — the only record of skew, rewritten every
 * POLL_MS while the VIX session runs. The poll also raises three in-app
 * alerts: skew inverting, the VIX curve inverting, and it returning to
 * contango.
 *
 * TradeStation isn't entitled to CFE futures on this account, so the VIX
 * "futures" curve here is each expiry's option-implied forward — the same
 * price, by put-call parity.
 */
import { emitAlert } from '../alerts/engine';
import { isAuthenticated as schwabAuthed } from '../brokers/schwab/auth';
import { schwabGet } from '../brokers/schwab/client';
import { isAuthenticated as tsAuthed } from '../brokers/tradestation/auth';
import { fetchQuotes } from '../brokers/tradestation/quotes';
import { getBars, latestBarDate } from '../db/ideas';
import { upsertVolDay, volDayBefore, volHistory, VolDayRow } from '../db/vol-regime';
import { lastCompletedSession, refreshBars } from '../ideas/bars';
import { DailyBar } from '../ideas/types';
import { etClock, etDateOf, etToday, isTradingDay } from '../util/market-hours';
import {
  backwardationEnds, backwardationStarts, closes, DatedValue, firedWithin, forwardStats, ForwardStats,
  percentileRank, ratioSeries, skewInversions, vvixRollovers,
} from './signals';
import { chainSkew, ChainQuote, constantMaturity, ExpirySkew } from './skew';

export const VOL_INDICES = [
  { key: 'vix1d', label: 'VIX1D', symbol: '$VIX1D.X', tenorDays: 1 },
  { key: 'vix9d', label: 'VIX9D', symbol: '$VIX9D.X', tenorDays: 9 },
  { key: 'vix', label: 'VIX', symbol: '$VIX.X', tenorDays: 30 },
  { key: 'vix3m', label: 'VIX3M', symbol: '$VIX3M.X', tenorDays: 93 },
  { key: 'vix6m', label: 'VIX6M', symbol: '$VIX6M.X', tenorDays: 183 },
  { key: 'vvix', label: 'VVIX', symbol: '$VVIX.X', tenorDays: null },
  { key: 'skew', label: 'SKEW', symbol: '$SKEW.X', tenorDays: null },
] as const;
type IndexKey = (typeof VOL_INDICES)[number]['key'];
const SPX = '$SPX.X';
const HISTORY_SYMBOLS = [...VOL_INDICES.map((i) => i.symbol), SPX];

const POLL_MS = 5 * 60_000;
const SNAPSHOT_TTL_MS = 60_000;
const RETRY_EVERY_MS = 10 * 60_000;
const BARS = 1300;
const YEAR = 252;
/** "Recently" for the live checklist, in sessions. */
const RECENT = 5;
/** Chain request: expiries out this far, strikes around the money. */
const CHAIN_DAYS = 200;
const STRIKE_COUNT = 80;
/** VIX options trade 9:30 AM – 4:15 PM ET. */
const SESSION_OPEN_MIN = 9 * 60 + 30;
const SESSION_CLOSE_MIN = 16 * 60 + 15;
/** Schwab dates an expiry at the 4:00 PM close; VIX options settle on that morning's open. */
const AM_SETTLE_OFFSET_MS = 6.5 * 3_600_000;

export interface VolIndexReading {
  key: IndexKey;
  label: string;
  symbol: string;
  tenorDays: number | null;
  last: number | null;
  prevClose: number | null;
  changePct: number | null;
  /** Where `last` sits in the trailing year of closes (0–1). */
  pct1y: number | null;
}

export interface VolSignal {
  key: string;
  label: string;
  /** null = no reading. */
  on: boolean | null;
  detail: string;
}

export interface ScoreRow {
  key: string;
  label: string;
  description: string;
  /** Event dates, most recent first (capped). */
  recent: string[];
  stats: ForwardStats;
}

export interface RecordedPoint {
  date: string;
  rr25: number | null;
  atmIv: number | null;
  vix: number | null;
  vvix: number | null;
}

export type ExpirySummary = Omit<ExpirySkew, 'smile'>;

export interface VolSnapshot {
  /** ET date of the live reading. */
  session: string;
  /** Quotes are from today's session (false overnight, weekends, holidays). */
  live: boolean;
  indices: VolIndexReading[];
  skew: {
    /** 30-day constant maturity. */
    rr25: number | null;
    atmIv: number | null;
    put25Iv: number | null;
    call25Iv: number | null;
    rate: number;
    expiries: ExpirySkew[];
  } | null;
  term: {
    vixVix3m: number | null;
    vix9dVix: number | null;
    /** Front standard (monthly) expiry's forward vs spot VIX. */
    front: { expiry: string; days: number; forward: number; spotMinusForward: number | null } | null;
  };
  signals: VolSignal[];
  history: { ratio: DatedValue[]; vvix: DatedValue[]; vix: DatedValue[]; recorded: RecordedPoint[] };
  scorecard: { from: string | null; to: string | null; rows: ScoreRow[]; baseline: ForwardStats };
  problems: string[];
  computedAt: string;
  /** Background bar fetch in flight. */
  loadingBars: { done: number; total: number } | null;
}

// ── Chain ──

interface SchwabContract {
  symbol: string;
  putCall: string;
  strikePrice: number;
  expirationDate: string;
  bid: number;
  ask: number;
}

interface SchwabChain {
  status: string;
  interestRate?: number;
  callExpDateMap?: Record<string, Record<string, SchwabContract[]>>;
  putExpDateMap?: Record<string, Record<string, SchwabContract[]>>;
}

export function toChainQuote(c: SchwabContract): ChainQuote | null {
  const exp = Date.parse(c.expirationDate);
  if (!Number.isFinite(exp)) return null;
  return {
    expiry: c.expirationDate.slice(0, 10),
    settleMs: exp - AM_SETTLE_OFFSET_MS,
    // "VIXW  261028C00010000" → VIXW; standard monthlies are "VIX   …".
    root: c.symbol.trim().split(/\s+/)[0],
    isCall: c.putCall === 'CALL',
    strike: Number(c.strikePrice),
    bid: Number(c.bid),
    ask: Number(c.ask),
  };
}

async function fetchChain(today: string): Promise<{ quotes: ChainQuote[]; rate: number }> {
  const to = new Date(Date.parse(`${today}T12:00:00Z`) + CHAIN_DAYS * 86_400_000).toISOString().slice(0, 10);
  const data = await schwabGet<SchwabChain>('/marketdata/v1/chains', {
    params: { symbol: '$VIX', fromDate: today, toDate: to, strikeCount: STRIKE_COUNT },
    timeout: 20_000,
  });
  if (data.status !== 'SUCCESS') throw new Error(`VIX chain status ${data.status}`);
  const quotes: ChainQuote[] = [];
  for (const map of [data.callExpDateMap, data.putExpDateMap]) {
    for (const byStrike of Object.values(map ?? {})) {
      for (const list of Object.values(byStrike)) {
        for (const c of list) {
          const q = toChainQuote(c);
          if (q) quotes.push(q);
        }
      }
    }
  }
  // Schwab quotes the rate in percent.
  return { quotes, rate: (data.interestRate ?? 0) / 100 };
}

// ── Bars (background, once per session) ──

let attemptedFor: string | null = null;
let lastAttempt = 0;
let barError: string | null = null;
let loading: { done: number; total: number } | null = null;

function refreshHistory(): void {
  if (loading || !tsAuthed()) return;
  const session = lastCompletedSession();
  if (session === attemptedFor && (!barError || Date.now() - lastAttempt < RETRY_EVERY_MS)) return;
  const todo = HISTORY_SYMBOLS.filter((s) => (latestBarDate(s) ?? '') < session);
  attemptedFor = session;
  lastAttempt = Date.now();
  if (todo.length === 0) { barError = null; return; }

  loading = { done: 0, total: todo.length };
  refreshBars(todo, (done, total) => { loading = { done, total }; })
    .then((r) => {
      barError = r.failed.length
        ? `Bar fetch failed for ${r.failed.map((f) => `${f.symbol} (${f.error})`).join(', ')}`
        : null;
    })
    .catch((err) => { barError = `Bar fetch failed: ${String(err)}`; })
    .finally(() => {
      loading = null;
      cached = null;
    });
}

// ── Snapshot ──

const num = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const fmtVol = (v: number) => `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)} vol pts`;
const fmtPct = (p: number | null) => (p === null ? '—' : `${Math.round(p * 100)}th pctile`);

function inSessionWindow(now = new Date()): boolean {
  const { ymd, minutes } = etClock(now);
  return isTradingDay(ymd) && minutes >= SESSION_OPEN_MIN && minutes <= SESSION_CLOSE_MIN;
}

/** Append today's live value unless the bars already end on today. */
function withLive(series: DatedValue[], today: string, value: number | null, live: boolean): DatedValue[] {
  if (!live || value === null || series.at(-1)?.date === today) return series;
  return [...series, { date: today, value }];
}

/**
 * VIX options stop quoting at 4:15 PM, and what stays on the screen until morning
 * isn't a market: on 2026-11-04 the 30-day risk reversal read +1.60 at 4:47 PM
 * against +0.53 recorded at the close. Outside the session, the 30-day readings
 * are the last ones recorded in it. The per-expiry detail stays as quoted.
 */
export function settledSkew(
  skew: VolSnapshot['skew'],
  last: Pick<VolDayRow, 'rr25_30d' | 'atm_iv_30d' | 'put25_iv_30d' | 'call25_iv_30d'> | null,
  inSession: boolean,
): VolSnapshot['skew'] {
  if (!skew || inSession || !last) return skew;
  return { ...skew, rr25: last.rr25_30d, atmIv: last.atm_iv_30d, put25Iv: last.put25_iv_30d, call25Iv: last.call25_iv_30d };
}

const summary = ({ smile: _smile, ...rest }: ExpirySkew): ExpirySummary => rest;

function record(today: string, idx: Record<IndexKey, number | null>, skew: NonNullable<VolSnapshot['skew']>, front: VolSnapshot['term']['front']): void {
  const row: VolDayRow = {
    date: today,
    recorded_at: new Date().toISOString(),
    vix: idx.vix, vix9d: idx.vix9d, vix3m: idx.vix3m, vix6m: idx.vix6m, vvix: idx.vvix, skew_index: idx.skew,
    rr25_30d: skew.rr25, atm_iv_30d: skew.atmIv, put25_iv_30d: skew.put25Iv, call25_iv_30d: skew.call25Iv,
    front_forward: front?.forward ?? null, front_expiry: front?.expiry ?? null,
    expiries_json: JSON.stringify(skew.expiries.map(summary)),
  };
  upsertVolDay(row);
}

function evaluateAlerts(
  today: string,
  idx: Record<IndexKey, number | null>,
  rr25: number | null,
  ratio: number | null,
  prevRatio: number | null,
): void {
  const ctx = `VIX ${idx.vix ?? '—'}, VIX/VIX3M ${ratio?.toFixed(2) ?? '—'}, VVIX ${idx.vvix ?? '—'}.`;
  const prev = volDayBefore(today);
  if (rr25 !== null && rr25 <= 0 && (prev?.rr25_30d == null || prev.rr25_30d > 0)) {
    emitAlert({
      kind: 'vix-skew',
      severity: 'info',
      dedupeKey: `vix-skew-inverted:${today}`,
      title: `VIX skew inverted: 25Δ puts ${Math.abs(rr25 * 100).toFixed(1)} vol pts over calls`,
      body: `${ctx} The options market is paying more for VIX to fall than to rise — a fear-peaking read, not a buy signal on its own. Macro → Vol.`,
    });
  }
  if (ratio === null || prevRatio === null) return;
  if (prevRatio < 1 && ratio >= 1) {
    emitAlert({
      kind: 'vix-term',
      severity: 'info',
      dedupeKey: `vix-term-inverted:${today}`,
      title: `VIX curve inverted: VIX/VIX3M ${ratio.toFixed(2)}`,
      body: `${ctx} Near-term vol is over 3-month vol (acute stress). It was ${prevRatio.toFixed(2)} at the last close.`,
    });
  } else if (prevRatio >= 1 && ratio < 1) {
    emitAlert({
      kind: 'vix-term',
      severity: 'info',
      dedupeKey: `vix-term-contango:${today}`,
      title: `VIX curve back in contango: VIX/VIX3M ${ratio.toFixed(2)}`,
      body: `${ctx} It closed backwardated (${prevRatio.toFixed(2)}) last session; this is the usual stress-easing turn. The Macro → Vol scorecard shows how SPX did after past ones.`,
    });
  }
}

async function build(): Promise<Omit<VolSnapshot, 'loadingBars'>> {
  refreshHistory();
  const problems: string[] = [];
  const now = new Date();
  const today = etToday(now);

  const [quoteRes, chainRes] = await Promise.allSettled([
    tsAuthed()
      ? fetchQuotes(HISTORY_SYMBOLS)
      : Promise.reject(new Error('TradeStation not signed in — no live index quotes')),
    schwabAuthed()
      ? fetchChain(today)
      : Promise.reject(new Error('Schwab not signed in — no VIX option chain')),
  ]);
  const quotes = quoteRes.status === 'fulfilled' ? quoteRes.value : [];
  if (quoteRes.status === 'rejected') problems.push(String(quoteRes.reason?.message ?? quoteRes.reason));
  const quoteBy = new Map(quotes.map((q) => [q.Symbol, q]));
  const vixQuote = quoteBy.get('$VIX.X');
  const live = isTradingDay(today) && !!vixQuote?.TradeTime && etDateOf(vixQuote.TradeTime) === today;

  const bars: Record<string, DailyBar[]> = Object.fromEntries(HISTORY_SYMBOLS.map((s) => [s, getBars(s, BARS)]));
  const before = (s: string) => bars[s].filter((b) => b.date < today);

  const indices: VolIndexReading[] = VOL_INDICES.map((i) => {
    const q = quoteBy.get(i.symbol);
    const last = num(q?.Last) ?? before(i.symbol).at(-1)?.close ?? null;
    const prevClose = num(q?.PreviousClose);
    const yearCloses = before(i.symbol).slice(-YEAR).map((b) => b.close);
    return {
      key: i.key, label: i.label, symbol: i.symbol, tenorDays: i.tenorDays,
      last, prevClose,
      changePct: last !== null && prevClose !== null ? last / prevClose - 1 : null,
      pct1y: last === null ? null : percentileRank(yearCloses, last),
    };
  });
  const idx = Object.fromEntries(indices.map((i) => [i.key, i.last])) as Record<IndexKey, number | null>;

  let skew: VolSnapshot['skew'] = null;
  if (chainRes.status === 'fulfilled') {
    const expiries = chainSkew(chainRes.value.quotes, chainRes.value.rate, now.getTime());
    skew = {
      rr25: constantMaturity(expiries, (e) => e.rr25),
      atmIv: constantMaturity(expiries, (e) => e.atmIv),
      put25Iv: constantMaturity(expiries, (e) => e.put25Iv),
      call25Iv: constantMaturity(expiries, (e) => e.call25Iv),
      rate: chainRes.value.rate,
      expiries,
    };
    if (skew.rr25 === null) problems.push('VIX chain had too few two-sided quotes for a 30-day 25Δ reading');
  } else {
    problems.push(String(chainRes.reason?.message ?? chainRes.reason));
  }

  const frontExp = skew?.expiries.find((e) => e.monthly) ?? null;
  const front = frontExp
    ? {
        expiry: frontExp.expiry, days: frontExp.days, forward: frontExp.forward,
        spotMinusForward: idx.vix !== null ? idx.vix - frontExp.forward : null,
      }
    : null;
  const liveRatio = idx.vix !== null && idx.vix3m !== null ? idx.vix / idx.vix3m : null;
  const term = {
    vixVix3m: liveRatio,
    vix9dVix: idx.vix9d !== null && idx.vix !== null ? idx.vix9d / idx.vix : null,
    front,
  };

  // Record the session's reading and raise alerts before reading history back.
  const prevRatio = ratioSeries(before('$VIX.X'), before('$VIX3M.X')).at(-1)?.value ?? null;
  if (live && inSessionWindow(now)) {
    if (skew && skew.rr25 !== null) record(today, idx, skew, front);
    evaluateAlerts(today, idx, skew?.rr25 ?? null, liveRatio, prevRatio);
  }

  const ratio = withLive(ratioSeries(bars['$VIX.X'], bars['$VIX3M.X']), today, liveRatio, live);
  const vvix = withLive(closes(bars['$VVIX.X']), today, idx.vvix, live);
  const vix = withLive(closes(bars['$VIX.X']), today, idx.vix, live);
  const recordedRows = volHistory();
  skew = settledSkew(skew, recordedRows.at(-1) ?? null, inSessionWindow(now));
  const recorded: RecordedPoint[] = recordedRows.map((r) => ({
    date: r.date, rr25: r.rr25_30d, atmIv: r.atm_iv_30d, vix: r.vix, vvix: r.vvix,
  }));

  const ends = backwardationEnds(ratio);
  const starts = backwardationStarts(ratio);
  const rolls = vvixRollovers(vvix);
  const inversions = skewInversions(recorded);
  const endedRecently = firedWithin(ends, ratio, RECENT);
  const rolledRecently = firedWithin(rolls, vvix, RECENT);
  const vvixPct = indices.find((i) => i.key === 'vvix')?.pct1y ?? null;
  const rr25 = skew?.rr25 ?? null;

  const signals: VolSignal[] = [
    {
      key: 'skew',
      label: 'VIX skew flat or inverted',
      on: rr25 === null ? null : rr25 <= 0,
      detail: rr25 === null
        ? 'No skew reading'
        : `30-day 25Δ risk reversal ${fmtVol(rr25)}: ${rr25 > 0 ? 'calls' : 'puts'} carry the premium`,
    },
    {
      key: 'curve',
      label: 'VIX curve back in contango',
      on: liveRatio === null ? null : endedRecently !== null && liveRatio < 1,
      detail: liveRatio === null
        ? 'No VIX/VIX3M reading'
        : liveRatio >= 1
          ? `VIX/VIX3M ${liveRatio.toFixed(2)}: backwardated (acute stress), not resolved yet`
          : endedRecently
            ? `VIX/VIX3M ${liveRatio.toFixed(2)}: backwardation ended ${endedRecently}`
            : `VIX/VIX3M ${liveRatio.toFixed(2)}: contango, no inversion in the last ${RECENT} sessions`,
    },
    {
      key: 'vvix',
      label: 'VVIX rolling over from a spike',
      on: idx.vvix === null ? null : rolledRecently !== null,
      detail: idx.vvix === null
        ? 'No VVIX reading'
        : `VVIX ${idx.vvix.toFixed(1)} (${fmtPct(vvixPct)} of the year)${rolledRecently ? `: rolled over ${rolledRecently}` : `: no spike roll-over in the last ${RECENT} sessions`}`,
    },
    {
      key: 'forward',
      label: 'Spot VIX over the front forward',
      on: front?.spotMinusForward == null ? null : front.spotMinusForward > 0,
      detail: front?.spotMinusForward == null
        ? 'No front-month forward'
        : `Spot ${idx.vix?.toFixed(2)} vs ${front.expiry} forward ${front.forward.toFixed(2)}: options price VIX ${front.spotMinusForward > 0 ? 'lower' : 'higher'} by expiry`,
    },
  ];

  const spx = bars[SPX];
  const from = ratio[0]?.date ?? null;
  const to = spx.at(-1)?.date ?? null;
  const recent = (ds: string[]) => [...ds].reverse().slice(0, 12);
  const firstRecorded = recorded[0]?.date;
  const rows: ScoreRow[] = [
    {
      key: 'curve-contango',
      label: 'VIX curve back in contango',
      description: 'First close with VIX/VIX3M under 1 after ≥ 2 closes at or over it',
      recent: recent(ends), stats: forwardStats(spx, ends),
    },
    {
      key: 'vvix-rollover',
      label: 'VVIX rolls over from a spike',
      description: '10-session VVIX high ≥ the trailing year\'s 90th percentile, close ≥ 10% under it',
      recent: recent(rolls), stats: forwardStats(spx, rolls),
    },
    {
      key: 'skew-inverted',
      label: 'VIX skew inverts',
      description: firstRecorded
        ? `30-day 25Δ risk reversal at or under zero after a positive reading. Recorded here since ${firstRecorded}`
        : '30-day 25Δ risk reversal at or under zero. Recorded here from the first session the monitor runs',
      recent: recent(inversions), stats: forwardStats(spx, inversions),
    },
    {
      key: 'curve-inverted',
      label: 'VIX curve inverts (contrast)',
      description: 'First close with VIX/VIX3M at or over 1 after ≥ 10 closes under it',
      recent: recent(starts), stats: forwardStats(spx, starts),
    },
  ];
  const baselineDates = from ? spx.filter((b) => b.date >= from).map((b) => b.date) : [];

  if (barError) problems.push(barError);
  for (const s of HISTORY_SYMBOLS) if (bars[s].length === 0 && !loading) problems.push(`No daily bars cached for ${s}`);

  return {
    session: today,
    live,
    indices,
    skew,
    term,
    signals,
    history: {
      ratio: ratio.slice(-YEAR),
      vvix: vvix.slice(-YEAR),
      vix: vix.slice(-YEAR),
      recorded: recorded.slice(-YEAR),
    },
    scorecard: { from, to, rows, baseline: forwardStats(spx, baselineDates) },
    problems,
    computedAt: now.toISOString(),
  };
}

let cached: { at: number; snap: Omit<VolSnapshot, 'loadingBars'> } | null = null;
let inflight: Promise<Omit<VolSnapshot, 'loadingBars'>> | null = null;

/** A cached reading no older than `maxAgeMs`; each new one costs a whole $VIX chain from Schwab. */
export async function getVolSnapshot(force = false, maxAgeMs = SNAPSHOT_TTL_MS): Promise<VolSnapshot> {
  if (force || !cached || Date.now() - cached.at >= maxAgeMs) {
    inflight ??= build()
      .then((snap) => { cached = { at: Date.now(), snap }; return snap; })
      .finally(() => { inflight = null; });
    await inflight;
  }
  return { ...(cached as NonNullable<typeof cached>).snap, loadingBars: loading };
}

// ── Poller ──

let timer: NodeJS.Timeout | null = null;
let firstTick: NodeJS.Timeout | null = null;

export function startVolMonitor(): void {
  const tick = () => {
    if (!inSessionWindow()) return;
    getVolSnapshot(true).catch((err) => console.warn('[vol] poll failed:', String(err)));
  };
  timer = setInterval(tick, POLL_MS);
  firstTick = setTimeout(tick, 30_000);
  console.log('[vol] vol regime monitor started (VIX skew + term structure, every 5 min in session)');
}

export function stopVolMonitor(): void {
  if (timer) clearInterval(timer);
  if (firstTick) clearTimeout(firstTick);
  timer = null;
  firstTick = null;
}
