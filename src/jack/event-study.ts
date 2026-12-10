/**
 * Event study: what each JACK event type was worth afterwards.
 *
 * jack_events only reaches back a few months, so the bar detectors are replayed
 * over the whole bar cache (SPY's calendar, about five years). Screen events
 * can't be replayed cheaply and come from jack_events; they're too short to
 * judge and never get a signal.
 *
 * Each event is compared with the same session's stocks of similar volatility
 * (decile of ATR14%). Without that match, events look predictive only because
 * they fire on jumpy names. The event's volatility is read at the close before
 * it, since its own range would otherwise push it in with jumpier peers. Entry is
 * the next session's open, since an event is known only at the close; exit is the
 * close h sessions after the event.
 *
 *  - beatPct: how often it beat the peers' median. 50 = the event told you nothing.
 *  - meanExcess: mean return minus the peers' mean, both clipped to the peers'
 *    1st / 99th percentile so one bad print can't move it.
 *  - top10 / bot10: how often it landed in the peers' extreme deciles. 10 = nothing.
 *  - t / z: clustered by calendar month. Events pile up on the same days, and a
 *    naive standard error would call one market-wide day hundreds of samples.
 *
 * Bars are split-adjusted, not dividend-adjusted. The universe is today's names,
 * so it's survivor-biased: comparing inside it cancels most of that, but losers
 * that went to zero are missing, which flatters bearish events.
 *
 * Finding when this was built (2026-11-04): no event type has a reliable
 * direction. The nearest is new_low_52w at 5 sessions (47.7% beat, z −3.0; −0.25%,
 * t −2.4). Means on big-move rows depend on the volatility match (big_down at 20
 * sessions read −0.51% when its own range helped pick its peers, +0.19% now), so
 * trust their beat rates over their means. Their tails read high because a big
 * move is followed by bigger moves than the stock's earlier volatility implies.
 * Calibrating digest weights on these numbers (2021-24) didn't beat today's
 * weights on 2025-26, so the digest doesn't use them.
 *
 * Earnings don't change the picture. Over the two years jack_earnings covers, with
 * peers that also have no report ahead, beats and misses, and big rises and falls
 * on a report, all drift alike at 5, 10 and 20 sessions (beat − miss within 0.15%,
 * t under 1). Only at 60 sessions does anything show (beat − miss +2.0%, t 2.2),
 * too weak on about eight quarters to add these rows to the study.
 */
import { barHealMark, getBars } from '../db/ideas';
import { getDb } from '../db/schema';
import { onBarsRewritten } from '../ideas/bar-events';
import { DailyBar } from '../ideas/types';
import { detectBarEvents } from './events';
import { atr, sma } from './indicators';
import { BENCHMARKS, RS_BENCHMARK, trackedSymbols } from './universe';

export const STUDY_HORIZONS = [5, 10, 20];
/** Bump when the method or the detectors change: older stored results stop showing and get rebuilt. */
export const STUDY_VERSION = 2;
const STUDY_MAX_AGE_MS = 7 * 86_400_000;

const VOL_BUCKETS = 10;
const MIN_BUCKET = 15;
/** Warm-up before the calendar starts, so 52-week and 200-day detectors are live from its first day. */
const WARMUP_BARS = 300;
/** Forward returns outside this are bad prints or unadjusted corporate actions. */
const MAX_RET = 3;
const MIN_RET = -0.95;
const MIN_OBS = 30;
/** Fewer calendar months than this can't support a clustered error. */
const MIN_MONTHS = 12;
/** About 54 type × horizon tests, so a lone t of 2 would be expected by chance. */
const SIGNAL_T = 2.5;
const SIGNAL_YEARS_AGREE = 2 / 3;

export interface RegimeStat { n: number; beatPct: number; z: number | null }

export interface StudyStat {
  n: number;
  sessions: number;
  months: number;
  meanExcess: number;
  tMean: number | null;
  beatPct: number;
  zBeat: number | null;
  top10: number;
  bot10: number;
  byYear: { year: string; beatPct: number; n: number }[];
  /** Split by SPY over / under its 200-day at the event. */
  spyUp: RegimeStat | null;
  spyDown: RegimeStat | null;
  /** 1 reliably beats peers, −1 reliably lags, 0 no reliable direction. */
  signal: -1 | 0 | 1;
}

export interface StudyRow {
  /** type, volume_surge_up / _dn, or `${type}|${screen}`. */
  key: string;
  type: string;
  screen: string | null;
  /** What the detector labels it: 1 bullish, −1 bearish, 0 neutral. */
  dir: number;
  first: string;
  last: string;
  byHorizon: Record<string, StudyStat | null>;
}

export interface EventStudy {
  version: number;
  asOf: string;
  computedAt: string;
  from: string;
  symbols: number;
  events: number;
  horizons: number[];
  /** Every stock-session, as a check: expect 50% beat, 0 excess, 10% tails. */
  control: Record<string, StudyStat | null>;
  rows: StudyRow[];
}

const round = (x: number, dp = 2) => {
  const m = 10 ** dp;
  return Math.round(x * m) / m;
};

/** Volume surges fire on both up and down days, which are different events. */
export function studyKey(type: string, dir: number): string {
  if (type !== 'volume_surge') return type;
  return dir > 0 ? 'volume_surge_up' : 'volume_surge_dn';
}

/** Linear-interpolated quantile of an ascending array. */
export function quantile(sorted: ArrayLike<number>, p: number): number {
  const n = sorted.length;
  if (n === 0) return NaN;
  const at = p * (n - 1);
  const lo = Math.floor(at), hi = Math.ceil(at);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
}

/**
 * Next open → close h sessions after bar i, on the shared calendar. Null when
 * the symbol skipped a session in the window or the move can't be real.
 */
export function forwardReturn(bars: DailyBar[], i: number, calendar: string[], cal: number, h: number): number | null {
  if (i + h >= bars.length || cal + h >= calendar.length) return null;
  if (bars[i + 1].date !== calendar[cal + 1] || bars[i + h].date !== calendar[cal + h]) return null;
  const open = bars[i + 1].open, close = bars[i + h].close;
  if (!(open > 0) || !(close > 0)) return null;
  const r = close / open - 1;
  return r > MAX_RET || r < MIN_RET ? null : r;
}

/** (mean − centre) / standard error, with observations clustered. Null below two clusters. */
export function clusterZ(sums: ArrayLike<number>, counts: ArrayLike<number>, centre: number): number | null {
  let n = 0, total = 0, clusters = 0;
  for (let m = 0; m < counts.length; m++) {
    if (counts[m] > 0) clusters++;
    n += counts[m];
    total += sums[m];
  }
  if (clusters < 2 || n === 0) return null;
  const mean = total / n;
  let v = 0;
  for (let m = 0; m < counts.length; m++) {
    const dev = sums[m] - counts[m] * mean;
    v += dev * dev;
  }
  const se = Math.sqrt(v) / n;
  return se > 0 ? (mean - centre) / se : null;
}

/** A direction counts only if the typical trade and the mean agree, and it isn't one episode. */
export function signalOf(s: Pick<StudyStat, 'tMean' | 'zBeat' | 'byYear'>): -1 | 0 | 1 {
  if (s.tMean === null || s.zBeat === null) return 0;
  if (Math.abs(s.tMean) < SIGNAL_T || Math.abs(s.zBeat) < SIGNAL_T) return 0;
  const side = Math.sign(s.zBeat);
  if (Math.sign(s.tMean) !== side || s.byYear.length === 0) return 0;
  const agree = s.byYear.filter((y) => Math.sign(y.beatPct - 50) === side).length;
  if (agree / s.byYear.length < SIGNAL_YEARS_AGREE) return 0;
  return side as -1 | 1;
}

class Cells {
  n = 0;
  sum = 0;
  readonly sums: Float64Array;
  readonly counts: Float64Array;
  constructor(months: number) {
    this.sums = new Float64Array(months);
    this.counts = new Float64Array(months);
  }
  add(month: number, x: number): void {
    this.n++;
    this.sum += x;
    this.sums[month] += x;
    this.counts[month]++;
  }
  months(): number {
    let c = 0;
    for (let m = 0; m < this.counts.length; m++) if (this.counts[m] > 0) c++;
    return c;
  }
}

class Tally {
  readonly ex: Cells;
  readonly beat: Cells;
  readonly up: Cells;
  readonly down: Cells;
  top = 0;
  bot = 0;
  readonly sessions: Uint8Array;
  readonly years = new Map<string, { sum: number; n: number }>();
  constructor(months: number, sessions: number) {
    this.ex = new Cells(months);
    this.beat = new Cells(months);
    this.up = new Cells(months);
    this.down = new Cells(months);
    this.sessions = new Uint8Array(sessions);
  }

  addYear(year: string, beat: number): void {
    const y = this.years.get(year);
    if (y) {
      y.sum += beat;
      y.n++;
    } else {
      this.years.set(year, { sum: beat, n: 1 });
    }
  }

  stat(): StudyStat | null {
    const n = this.ex.n;
    if (n < MIN_OBS) return null;
    const months = this.ex.months();
    const judged = months >= MIN_MONTHS;
    const byYear = [...this.years.entries()]
      .filter(([, y]) => y.n >= MIN_OBS)
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([year, y]) => ({ year, beatPct: round((y.sum / y.n) * 100, 1), n: y.n }));
    const regime = (c: Cells): RegimeStat | null => (c.n < MIN_OBS ? null : {
      n: c.n,
      beatPct: round((c.sum / c.n) * 100, 1),
      z: c.months() >= MIN_MONTHS ? clusterZ(c.sums, c.counts, 0.5) : null,
    });
    let sessions = 0;
    for (let i = 0; i < this.sessions.length; i++) sessions += this.sessions[i];
    const tMean = judged ? clusterZ(this.ex.sums, this.ex.counts, 0) : null;
    const zBeat = judged ? clusterZ(this.beat.sums, this.beat.counts, 0.5) : null;
    return {
      n,
      sessions,
      months,
      meanExcess: round((this.ex.sum / n) * 100),
      tMean: tMean === null ? null : round(tMean),
      beatPct: round((this.beat.sum / n) * 100, 1),
      zBeat: zBeat === null ? null : round(zBeat),
      top10: round((this.top / n) * 100, 1),
      bot10: round((this.bot / n) * 100, 1),
      byYear,
      spyUp: regime(this.up),
      spyDown: regime(this.down),
      signal: signalOf({ tMean, zBeat, byYear }),
    };
  }
}

/** Base-table fields per (session, horizon, bucket). */
const F_MEAN = 0, F_P1 = 1, F_P10 = 2, F_P50 = 3, F_P90 = 4, F_P99 = 5, FIELDS = 6;

export interface StudyEventMeta { key: string; type: string; screen: string | null; dir: number }

/**
 * Accumulates one symbol at a time into flat arrays: a universe of 2,000+
 * names over 1,300 sessions fits in ~50 MB, and no bars are kept.
 */
export class StudyBuilder {
  private readonly S: number;
  private readonly C: number;
  private readonly H: number;
  private readonly B: number;
  private readonly minBucket: number;
  private readonly horizons: number[];
  private readonly calIdx: Map<string, number>;
  private readonly vol: Float32Array;
  /** ATR% at the close before each session, for placing an event among its peers. */
  private readonly preVol: Float32Array;
  private readonly ret: Float32Array;
  private readonly bucket: Int8Array;
  /** Each session's lowest ATR% per bucket above the first. */
  private readonly edges: Float32Array;
  private readonly base: Float32Array;
  /** 1 SPY over its 200-day, −1 under, 0 not known yet. */
  private readonly regime: Int8Array;
  private readonly monthOf: Uint16Array;
  private readonly months: number;
  private readonly events = new Map<string, StudyEventMeta & { at: number[] }>();

  constructor(
    private readonly calendar: string[],
    benchCloses: number[],
    symbolCount: number,
    opts: { horizons?: number[]; buckets?: number; minBucket?: number } = {},
  ) {
    this.horizons = opts.horizons ?? STUDY_HORIZONS;
    this.S = symbolCount;
    this.C = calendar.length;
    this.H = this.horizons.length;
    this.B = opts.buckets ?? VOL_BUCKETS;
    this.minBucket = opts.minBucket ?? MIN_BUCKET;
    this.calIdx = new Map(calendar.map((d, i) => [d, i]));
    this.vol = new Float32Array(this.S * this.C).fill(NaN);
    this.preVol = new Float32Array(this.S * this.C).fill(NaN);
    this.ret = new Float32Array(this.S * this.C * this.H).fill(NaN);
    this.bucket = new Int8Array(this.S * this.C).fill(-1);
    this.edges = new Float32Array(this.C * (this.B - 1)).fill(NaN);
    this.base = new Float32Array(this.C * this.H * this.B * FIELDS).fill(NaN);

    const sma200 = sma(benchCloses, 200);
    this.regime = new Int8Array(this.C);
    calendar.forEach((_, i) => {
      if (Number.isFinite(sma200[i])) this.regime[i] = benchCloses[i] > sma200[i] ? 1 : -1;
    });

    const monthIdx = new Map<string, number>();
    this.monthOf = new Uint16Array(this.C);
    calendar.forEach((d, i) => {
      const m = d.slice(0, 7);
      if (!monthIdx.has(m)) monthIdx.set(m, monthIdx.size);
      this.monthOf[i] = monthIdx.get(m)!;
    });
    this.months = monthIdx.size;
  }

  /** Bar indices on the calendar: what the detectors should replay. */
  calendarIndices(bars: DailyBar[]): number[] {
    const out: number[] = [];
    bars.forEach((b, i) => { if (i >= 1 && this.calIdx.has(b.date)) out.push(i); });
    return out;
  }

  addBars(sym: number, bars: DailyBar[]): void {
    const a = atr(bars, 14);
    bars.forEach((b, i) => {
      const cal = this.calIdx.get(b.date);
      if (cal === undefined || !(b.close > 0)) return;
      const v = a[i] / b.close;
      if (!Number.isFinite(v) || v <= 0) return;
      const cell = sym * this.C + cal;
      this.vol[cell] = v;
      if (i >= 1 && bars[i - 1].close > 0) {
        const pv = a[i - 1] / bars[i - 1].close;
        if (Number.isFinite(pv) && pv > 0) this.preVol[cell] = pv;
      }
      this.horizons.forEach((h, k) => {
        const r = forwardReturn(bars, i, this.calendar, cal, h);
        if (r !== null) this.ret[cell * this.H + k] = r;
      });
    });
  }

  addEvent(sym: number, date: string, meta: StudyEventMeta): void {
    const cal = this.calIdx.get(date);
    if (cal === undefined) return;
    let e = this.events.get(meta.key);
    if (!e) {
      e = { ...meta, at: [] };
      this.events.set(meta.key, e);
    }
    e.at.push(sym * this.C + cal);
  }

  /** Vol deciles and each decile's return distribution for one session. */
  computeBaseline(cal: number): void {
    const ids: number[] = [];
    for (let s = 0; s < this.S; s++) if (!Number.isNaN(this.vol[s * this.C + cal])) ids.push(s);
    if (ids.length < this.B * this.minBucket) return;
    ids.sort((x, y) => this.vol[x * this.C + cal] - this.vol[y * this.C + cal]);
    ids.forEach((s, rank) => {
      const b = Math.floor((rank * this.B) / ids.length);
      const cell = s * this.C + cal;
      if (b > 0 && b !== this.bucket[ids[rank - 1] * this.C + cal]) this.edges[cal * (this.B - 1) + b - 1] = this.vol[cell];
      this.bucket[cell] = b;
    });

    for (let k = 0; k < this.H; k++) {
      const groups: number[][] = Array.from({ length: this.B }, () => []);
      for (const s of ids) {
        const cell = s * this.C + cal;
        const r = this.ret[cell * this.H + k];
        if (!Number.isNaN(r)) groups[this.bucket[cell]].push(r);
      }
      groups.forEach((g, b) => {
        if (g.length < this.minBucket) return;
        g.sort((x, y) => x - y);
        const p1 = quantile(g, 0.01), p99 = quantile(g, 0.99);
        let sum = 0;
        for (const r of g) sum += Math.min(p99, Math.max(p1, r));
        const at = this.baseAt(cal, k, b);
        this.base[at + F_MEAN] = sum / g.length;
        this.base[at + F_P1] = p1;
        this.base[at + F_P10] = quantile(g, 0.1);
        this.base[at + F_P50] = quantile(g, 0.5);
        this.base[at + F_P90] = quantile(g, 0.9);
        this.base[at + F_P99] = p99;
      });
    }
  }

  private baseAt(cal: number, k: number, b: number): number {
    return ((cal * this.H + k) * this.B + b) * FIELDS;
  }

  /** The peers an event belongs with, by its volatility before the event. */
  private eventBucket(sym: number, cal: number): number {
    const cell = sym * this.C + cal;
    const own = this.bucket[cell];
    const pv = this.preVol[cell];
    if (own < 0 || Number.isNaN(pv)) return own;
    const at = cal * (this.B - 1);
    let b = 0;
    while (b < this.B - 1 && pv >= this.edges[at + b]) b++;
    return b;
  }

  private visit(t: Tally, sym: number, cal: number, k: number, b: number): void {
    const cell = sym * this.C + cal;
    const r = this.ret[cell * this.H + k];
    if (Number.isNaN(r) || b < 0) return;
    const at = this.baseAt(cal, k, b);
    const mean = this.base[at + F_MEAN];
    if (Number.isNaN(mean)) return;
    const med = this.base[at + F_P50];
    const month = this.monthOf[cal];
    const beat = r > med ? 1 : r === med ? 0.5 : 0;
    t.ex.add(month, Math.min(this.base[at + F_P99], Math.max(this.base[at + F_P1], r)) - mean);
    t.beat.add(month, beat);
    if (r > this.base[at + F_P90]) t.top++;
    if (r < this.base[at + F_P10]) t.bot++;
    t.sessions[cal] = 1;
    t.addYear(this.calendar[cal].slice(0, 4), beat);
    if (this.regime[cal] > 0) t.up.add(month, beat);
    else if (this.regime[cal] < 0) t.down.add(month, beat);
  }

  controlFor(k: number): StudyStat | null {
    const t = new Tally(this.months, this.C);
    for (let s = 0; s < this.S; s++) for (let cal = 0; cal < this.C; cal++) this.visit(t, s, cal, k, this.bucket[s * this.C + cal]);
    return t.stat();
  }

  eventKeys(): string[] {
    return [...this.events.keys()].sort();
  }

  /** Events added, each counted once: a screen event is also in its per-screen row. */
  eventCount(): number {
    let n = 0;
    for (const e of this.events.values()) if (e.screen === null) n += e.at.length;
    return n;
  }

  rowFor(key: string): StudyRow | null {
    const e = this.events.get(key);
    if (!e || e.at.length === 0) return null;
    const byHorizon: Record<string, StudyStat | null> = {};
    this.horizons.forEach((h, k) => {
      const t = new Tally(this.months, this.C);
      for (const packed of e.at) {
        const sym = Math.floor(packed / this.C), cal = packed % this.C;
        this.visit(t, sym, cal, k, this.eventBucket(sym, cal));
      }
      byHorizon[String(h)] = t.stat();
    });
    let first = this.C, last = 0;
    for (const packed of e.at) {
      const cal = packed % this.C;
      if (cal < first) first = cal;
      if (cal > last) last = cal;
    }
    return { key: e.key, type: e.type, screen: e.screen, dir: e.dir, first: this.calendar[first], last: this.calendar[last], byHorizon };
  }

  /** Everything at once: for tests and small universes. runEventStudy yields between these steps. */
  build(): { control: Record<string, StudyStat | null>; rows: StudyRow[] } {
    for (let cal = 0; cal < this.C; cal++) this.computeBaseline(cal);
    const control: Record<string, StudyStat | null> = {};
    this.horizons.forEach((h, k) => { control[String(h)] = this.controlFor(k); });
    const rows = this.eventKeys().map((key) => this.rowFor(key)).filter((r): r is StudyRow => r !== null);
    return { control, rows };
  }
}

// ── Stored result ────────────────────────────────────────────────────────────

let memo: EventStudy | null = null;
let running = false;
/**
 * A split heal rewrote some symbol's bars since the last run (src/ideas/bars.ts).
 * The study then counts as stale, so the next refreshEventStudyIfStale (after
 * the nightly JACK pipeline) rebuilds it instead of waiting out the week. No
 * rebuild is started here. The heal log (healedSinceStudy) covers heals made
 * in another process or before a restart; this flag also covers one that lands
 * while a run is replaying.
 */
let barsRewritten = false;
onBarsRewritten(() => { barsRewritten = true; });

/** Whether a bar rewrite is waiting for the next rebuild (tests, status). */
export function eventStudyBarsRewritten(): boolean {
  return barsRewritten;
}

export function eventStudyRunning(): boolean {
  return running;
}

export function saveEventStudy(study: EventStudy): void {
  getDb().prepare(`
    INSERT INTO jack_event_study (id, as_of, computed_at, result_json) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET as_of = excluded.as_of, computed_at = excluded.computed_at, result_json = excluded.result_json
  `).run(study.asOf, study.computedAt, JSON.stringify(study));
  memo = study;
}

/** The stored result, or null if none exists or it was measured by an older method. */
export function loadEventStudy(): EventStudy | null {
  if (!memo) {
    const row = getDb().prepare('SELECT result_json FROM jack_event_study WHERE id = 1').get() as { result_json: string } | undefined;
    if (!row) return null;
    memo = JSON.parse(row.result_json) as EventStudy;
  }
  return memo.version === STUDY_VERSION ? memo : null;
}

export function studyIsStale(study: EventStudy | null, now = Date.now()): boolean {
  return !study || now - Date.parse(study.computedAt) >= STUDY_MAX_AGE_MS;
}

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

/**
 * Replay and measure. Yields often, since it shares the event loop with live
 * quotes; about 10 s for 2,000+ names. Null if a run is already going or there's no calendar.
 */
export async function runEventStudy(): Promise<EventStudy | null> {
  if (running) return null;
  running = true;
  const started = Date.now();
  // Rewrites from here on are read by this run only if they land before their
  // symbol is replayed, so they mark the next run; a failed run keeps the mark.
  const rewrittenBefore = barsRewritten;
  barsRewritten = false;
  try {
    const spy = getBars(RS_BENCHMARK, 100_000);
    if (spy.length === 0) { barsRewritten = barsRewritten || rewrittenBefore; return null; }
    const calendar = spy.map((b) => b.date);
    const symbols = trackedSymbols().filter((s) => !BENCHMARKS.includes(s));
    const symId = new Map(symbols.map((s, i) => [s, i]));
    const builder = new StudyBuilder(calendar, spy.map((b) => b.close), symbols.length);

    for (let k = 0; k < symbols.length; k++) {
      const bars = getBars(symbols[k], calendar.length + WARMUP_BARS);
      if (bars.length >= 60) {
        builder.addBars(k, bars);
        for (const e of detectBarEvents(symbols[k], bars, builder.calendarIndices(bars))) {
          const dir = Number(e.data?.dir) || 0;
          builder.addEvent(k, e.date, { key: studyKey(e.type, dir), type: e.type, screen: null, dir });
        }
      }
      if (k % 20 === 19) await tick();
    }

    const stored = getDb().prepare(`
      SELECT symbol, date, type, key FROM jack_events WHERE type IN ('screen_enter', 'screen_exit')
    `).all() as { symbol: string; date: string; type: string; key: string }[];
    for (const e of stored) {
      const k = symId.get(e.symbol);
      if (k === undefined) continue;
      const dir = e.type === 'screen_enter' ? 1 : -1;
      builder.addEvent(k, e.date, { key: e.type, type: e.type, screen: null, dir });
      if (e.key) builder.addEvent(k, e.date, { key: `${e.type}|${e.key}`, type: e.type, screen: e.key, dir });
    }
    await tick();

    for (let cal = 0; cal < calendar.length; cal++) {
      builder.computeBaseline(cal);
      if (cal % 20 === 19) await tick();
    }

    const control: Record<string, StudyStat | null> = {};
    for (let k = 0; k < STUDY_HORIZONS.length; k++) {
      control[String(STUDY_HORIZONS[k])] = builder.controlFor(k);
      await tick();
    }
    const rows: StudyRow[] = [];
    for (const key of builder.eventKeys()) {
      const row = builder.rowFor(key);
      if (row) rows.push(row);
      await tick();
    }

    const study: EventStudy = {
      version: STUDY_VERSION,
      asOf: calendar[calendar.length - 1],
      computedAt: new Date().toISOString(),
      from: calendar[0],
      symbols: symbols.length,
      events: builder.eventCount(),
      horizons: STUDY_HORIZONS,
      control,
      rows,
    };
    saveEventStudy(study);
    console.log(`[jack] event study: ${study.events} events on ${study.symbols} names, ${study.from} to ${study.asOf}, ${Date.now() - started} ms`);
    return study;
  } catch (err) {
    barsRewritten = barsRewritten || rewrittenBefore;
    throw err;
  } finally {
    running = false;
  }
}

/**
 * A split heal logged after the study was computed (idea_bar_heals, so one
 * made by the scan CLI or before a restart counts too).
 */
export function healedSinceStudy(study: EventStudy | null): boolean {
  if (!study) return false;
  const { at } = barHealMark();
  return at !== '' && at > study.computedAt;
}

/** Weekly is plenty: one more week barely moves five years of data (sooner after a split heal). Never throws. */
export async function refreshEventStudyIfStale(): Promise<void> {
  try {
    const study = loadEventStudy();
    if (barsRewritten || studyIsStale(study) || healedSinceStudy(study)) await runEventStudy();
  } catch (err) {
    console.warn('[jack] event study failed:', String(err));
  }
}

const signedPct = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;

/** Measured lines for the given detector types, for the AI brief's base-rate block. */
export function baseRateLines(types: string[]): string[] {
  const study = loadEventStudy();
  if (!study) return [];
  const wanted = new Set(types);
  const out: string[] = [];
  for (const row of study.rows) {
    if (row.screen !== null || !wanted.has(row.type)) continue;
    const cells = [5, 20]
      .map((h) => ({ h, s: row.byHorizon[String(h)] }))
      .filter((c): c is { h: number; s: StudyStat } => !!c.s)
      .map((c) => `next ${c.h} sessions beat peers ${c.s.beatPct.toFixed(1)}% of the time, mean excess ${signedPct(c.s.meanExcess)}`);
    if (cells.length === 0) continue;
    const signals = [5, 20].map((h) => row.byHorizon[String(h)]).filter((s): s is StudyStat => !!s);
    const judged = signals.some((s) => s.zBeat !== null);
    const signal = signals.find((s) => s.signal !== 0)?.signal ?? 0;
    const verdict = !judged ? 'history too short to judge' : signal > 0 ? 'reliably beats peers' : signal < 0 ? 'reliably lags peers' : 'no reliable direction';
    out.push(`${row.key}: ${cells.join('; ')} (n=${signals[0].n}; ${verdict})`);
  }
  return out;
}
