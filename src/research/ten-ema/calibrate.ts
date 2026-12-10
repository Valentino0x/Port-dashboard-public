/**
 * The 10 EMA study's outcome-blind calibration page (plan, Phase 1:
 * "First, an outcome-blind calibration"). About 30 setups from the
 * DEVELOPMENT split only, each drawn up to and including its touch bar and
 * never a bar after it, without its symbol or its date; the owner marks each
 * Take / Skip / Unsure, and the answers are later set beside the filters'
 * verdicts in calibration-key.json to tune the quiet-pullback and first-touch
 * definitions to the owner's eye before the spec is frozen.
 *
 * Bad prices (bad-bars.ts): both sources return each symbol's bars only after
 * its last bad bar (daily or 15-minute), so nothing reads across one.
 *
 * Inputs, read-only: the research store (data/research/bars.db) for the bars,
 * and the main database for jack_themes and, when the store has no SPY yet,
 * SPY's idea_bars. Both are opened with better-sqlite3's readonly flag (not
 * getResearchDb(), which opens read-write and runs its DDL: the store is
 * written by a download while this runs). config/factors.json gives the
 * other theme baskets.
 *
 * Development split: parseInt(sha256(SYMBOL).slice(0, 8), 16) % 5 === 0,
 * SYMBOL upper-cased, as UTF-8 (isDevSymbol). That fifth of the symbols is
 * never used as evidence later.
 *
 * Sampling (drawSample; outcome-blind: nothing about a setup after its touch
 * bar is read for the choice, and no trade result is used; the simulator runs
 * only to know whether an earlier trade was still open at a touch):
 *  1. The pool: every 'fill' of the primary spec (gap-through fills included:
 *     they fill at the open; missed touches out: no fill, no trade) on D, W, M,
 *     Q (rb_daily) and 15m / 60m / 240m (rb_m15, when a symbol has it), for
 *     dev-split stocks, plain ETFs and futures roots, eligible at the touch
 *     bar's decision session (the last daily session complete before it
 *     starts), by universe.ts: stocks and ETFs a 20-session mean dollar
 *     volume >= the timeframe's gate (v4: $50M intraday, $20M D+) and the
 *     quantization guard (an adjusted close >= $5: the stored prices are
 *     cent-rounded); futures always. Add-candidates (2nd touches during a
 *     trade) are a separate report and stay out.
 *  2. Cells = timeframe x side with any candidates; the sample size is split
 *     evenly across them (the remainder to cells in a seeded order), capped by
 *     what a cell holds, the spare passed on.
 *  3. Within a cell, candidates sorted by decision session and symbol are cut
 *     into as many consecutive strata as the cell's share, one random pick per
 *     stratum (so picks spread over the years), preferring a symbol not picked
 *     yet. The picks are then shuffled and numbered 1..n.
 * The seed (any string) drives every random choice; the same seed and the
 * same store give the same sample.
 *
 * Each chart: the setup's own timeframe, bars from before the streak (back to
 * the last close on the far side of the EMA, so the ordinal can be checked by
 * eye) through the touch bar; candles, volume, the 10 EMA and the limit line,
 * a marker on the touch bar, which is drawn only as far as the touch (the
 * default 'at-touch'; 'full' draws it whole and is never the default: see
 * TouchBarMode); prices rescaled so the limit = 100 (the same
 * shapes, as % of the limit: an absolute price can name a stock); no time
 * axis. The page is one offline HTML file: inline SVG, inline script, no
 * external resources.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { DARK, renderChartSvg, type ChartSpec } from '../../daily-five/chart';
import type { DailyBar } from '../../ideas/types';
import { basketReturns } from '../../factors/math';
import { researchDbPath } from '../store/db';
import { cleanSource, lastBadM15, m15Session, type BadCut } from './bad-bars';
import { atOrBefore, eligibilityAt, indexDaily, type Eligibility, type SymbolKind } from './universe';
import { type DailyLike, type RBar, rbarToDaily, unpackBars } from '../store/pack';
import {
  codeHash, contractOf, detect, RESEARCH_STOCK_INSTRUMENT, emaOf, firstTouch, htfAgrees, htfOf, isIntraday, lastCompletedHtf, leaderFilters, quietPullback,
  runSeries, SPEC, specHash, SPEC_VERSION, timeframeBars, timeOfDayVolume,
  type BasketReading, type FirstTouchReading, type HtfReading, type Instrument, type LeaderReading, type QuietReading, type Side,
  type TenEmaBar, type TenEmaEvent, type Timeframe,
} from '../../strategies/ten-ema';

export type { SymbolKind, Eligibility } from './universe';

// ── The development split and the seeded random numbers ──

/** The development split: parseInt(sha256(SYMBOL).slice(0, 8), 16) % 5 === 0. */
export function isDevSymbol(symbol: string): boolean {
  const h = crypto.createHash('sha256').update(symbol.trim().toUpperCase(), 'utf8').digest('hex');
  return parseInt(h.slice(0, 8), 16) % 5 === 0;
}

/** mulberry32, seeded with the first 4 bytes of sha256(seed): uniform in [0, 1). */
export function seededRandom(seed: string): () => number {
  let a = crypto.createHash('sha256').update(seed, 'utf8').digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rnd: () => number): T[] {
  const a = xs.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ── Sources ──

export interface SourceSymbol { symbol: string; kind: SymbolKind; hasM15: boolean }
export interface Basket { name: string; tickers: string[]; source: string }

export interface CalibrationSource {
  /** Symbols with usable daily bars (no bad prices), any kind. */
  symbols(): SourceSymbol[];
  daily(symbol: string): DailyLike[];
  /** 15-minute bars, t = bar start, ascending; [] when none. */
  m15(symbol: string): RBar[];
  /** SPY's daily bars and where they came from. */
  spy(): { bars: DailyLike[]; from: string };
  baskets(): Basket[];
  describe(): Record<string, unknown>;
  close(): void;
  /** Fund / company names by symbol (the main database's jack_symbols), for the leveraged / inverse rule; absent = none known. */
  names?(): Map<string, string>;
  /** What the store holds per symbol (the study's coverage report). */
  coverage?(): SymbolCoverage[];
  /** Every planned symbol's download state, straight from rb_symbols (the confirm and holdout readiness check). */
  storeRows?(): StoreRow[];
  /** The main database, read-only, when the source has one (the owner's trades). */
  mainDb?(): Database.Database | null;
  /** Symbols used only after their last bad bar (bad-bars.ts), with how much was dropped. */
  badBars?(): BadCut[];
  /** The same source seen through a horizon date: no bar after it, bad-bar cuts taken from the bars before it. */
  horizon?(last: string): CalibrationSource;
}

export interface SymbolCoverage {
  symbol: string;
  kind: SymbolKind;
  dailyFirst: string | null;
  dailyLast: string | null;
  dailyCount: number;
  /** 15-minute bars: first and last bar start (epoch ms), count, the fetch status. */
  m15First: number | null;
  m15Last: number | null;
  m15Count: number;
  m15Status: string;
  /** The 15-minute plan: 't1' / 't2', null = daily only. */
  tier?: string | null;
}

/** One rb_symbols row as the readiness check reads it: every planned symbol, whatever its state. */
export interface StoreRow {
  symbol: string;
  kind: string;
  /** The 15-minute plan: 't1' / 't2', null = daily only. */
  tier: string | null;
  dailyStatus: string;
  m15Status: string;
  /** 1 once the 15-minute backwards paging reached its floor or ran out. */
  m15Done: number;
}

/** A source over arrays (tests, and any caller that already holds the bars). */
export function memorySource(data: {
  symbols: { symbol: string; kind: SymbolKind }[];
  daily: Record<string, DailyLike[]>;
  m15?: Record<string, RBar[]>;
  spy?: DailyLike[];
  baskets?: Basket[];
  names?: Record<string, string>;
}): CalibrationSource {
  const raw: CalibrationSource = {
    names: () => new Map(Object.entries(data.names ?? {})),
    coverage: () => data.symbols.map((s) => {
      const d = data.daily[s.symbol] ?? [];
      const m = data.m15?.[s.symbol] ?? [];
      return {
        symbol: s.symbol, kind: s.kind, dailyFirst: d[0]?.date ?? null, dailyLast: d[d.length - 1]?.date ?? null, dailyCount: d.length,
        m15First: m[0]?.t ?? null, m15Last: m[m.length - 1]?.t ?? null, m15Count: m.length, m15Status: m.length ? 'ok' : 'none',
      };
    }),
    storeRows: () => data.symbols.map((s) => {
      const m = data.m15?.[s.symbol] ?? [];
      return { symbol: s.symbol, kind: s.kind, tier: m.length ? 't1' : null, dailyStatus: (data.daily[s.symbol] ?? []).length ? 'ok' : 'empty', m15Status: m.length ? 'ok' : 'daily-only', m15Done: m.length ? 1 : 0 };
    }),
    mainDb: () => null,
    symbols: () => data.symbols.map((s) => ({ ...s, hasM15: !!data.m15?.[s.symbol]?.length })),
    daily: (s) => data.daily[s] ?? [],
    m15: (s) => data.m15?.[s] ?? [],
    spy: () => ({ bars: data.spy ?? data.daily.SPY ?? [], from: 'memory' }),
    baskets: () => data.baskets ?? [],
    describe: () => ({ kind: 'memory', symbols: data.symbols.length }),
    close: () => {},
  };
  const kindOf = new Map(data.symbols.map((x) => [x.symbol, x.kind]));
  return cleanSource(raw, {
    daily: (s) => data.daily[s] ?? [],
    m15: (s) => data.m15?.[s] ?? [],
    lastBadM15: (s, kind, last) => {
      const bars = data.m15?.[s] ?? [];
      return lastBadM15(last ? bars.filter((b) => m15Session(b.t, kind) <= last) : bars, kind);
    },
    flagged: () => data.symbols.map((x) => x.symbol),
  });
}

const DEFAULT_FACTORS = path.resolve(__dirname, '../../../config/factors.json');

/**
 * The research store and the main database, both opened read-only. A missing
 * main database is allowed (no jack_themes, no idea_bars SPY): what it would
 * have given is reported as unavailable.
 */
export function openReadonlySource(opts: { researchDb?: string; mainDb?: string | null; factorsPath?: string; snapshot?: boolean } = {}): CalibrationSource {
  const rFile = path.resolve(opts.researchDb ?? researchDbPath());
  const rdb = new Database(rFile, { readonly: true, fileMustExist: true });
  // One read transaction for the whole run: every read sees the same snapshot
  // while the download writes, so the same seed over the same store gives the
  // same sample. Committed (nothing to commit) on close.
  // snapshot false (the study harness, which runs for hours): each read is its own
  // statement, so the download's WAL can checkpoint; the harness pins each
  // symbol's 15-minute span itself.
  if (opts.snapshot !== false) rdb.exec('BEGIN');
  const mFile = opts.mainDb === null ? null : path.resolve(opts.mainDb ?? (process.env.DB_PATH || './data/portfolio.db'));
  const mdb = mFile && fs.existsSync(mFile) ? new Database(mFile, { readonly: true, fileMustExist: true }) : null;
  if (opts.snapshot !== false) mdb?.exec('BEGIN');
  const factorsPath = opts.factorsPath ?? DEFAULT_FACTORS;
  const hasTable = (db: Database.Database, name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  const qDaily = rdb.prepare('SELECT blob FROM rb_daily WHERE symbol = ?');
  const hasM15Table = hasTable(rdb, 'rb_m15');
  const qM15 = hasM15Table ? rdb.prepare('SELECT blob FROM rb_m15 WHERE symbol = ? ORDER BY ym') : null;
  const daily = (s: string): DailyLike[] => {
    const r = qDaily.get(s) as { blob: Buffer } | undefined;
    return r ? unpackBars(r.blob).map(rbarToDaily) : [];
  };
  let spyMemo: { bars: DailyLike[]; from: string } | null = null;
  const m15Raw = (s: string): RBar[] => {
    if (!qM15) return [];
    const out: RBar[] = [];
    for (const r of qM15.all(s) as { blob: Buffer }[]) for (const b of unpackBars(r.blob)) out.push(b);
    return out;
  };
  // The month holding the last bad 15-minute bar (rb_m15.bad counts them), read whole to find the bar.
  const qBadMonths = hasM15Table ? rdb.prepare('SELECT ym, bad, blob FROM rb_m15 WHERE symbol = ? AND bad > 0 AND ym <= ? ORDER BY ym DESC') : null;
  const raw: CalibrationSource = {
    symbols: () => (rdb.prepare(`
      SELECT s.symbol, s.kind, s.m15_count FROM rb_symbols s JOIN rb_daily d ON d.symbol = s.symbol
      WHERE s.daily_count > 0 AND s.status IN ('ok', 'bad-prices')
      ORDER BY s.symbol`).all() as { symbol: string; kind: SymbolKind; m15_count: number }[])
      .map((r) => ({ symbol: r.symbol, kind: r.kind, hasM15: r.m15_count > 0 })),
    daily,
    m15: m15Raw,
    spy: () => {
      if (spyMemo) return spyMemo;
      const own = daily('SPY');
      if (own.length) return (spyMemo = { bars: own, from: 'research store rb_daily' });
      if (mdb && hasTable(mdb, 'idea_bars')) {
        const bars = mdb.prepare("SELECT date, open, high, low, close, volume FROM idea_bars WHERE symbol = 'SPY' ORDER BY date").all() as DailyLike[];
        if (bars.length) return (spyMemo = { bars, from: 'main database idea_bars (the store has no SPY yet)' });
      }
      return (spyMemo = { bars: [], from: 'unavailable' });
    },
    baskets: () => {
      const out: Basket[] = [];
      try {
        const raw = JSON.parse(fs.readFileSync(factorsPath, 'utf8')) as { name: string; tickers: string[] }[];
        for (const b of raw) out.push({ name: b.name, tickers: b.tickers.map((t) => t.toUpperCase()), source: 'config/factors.json' });
      } catch { /* no factors file: no such baskets */ }
      if (mdb && hasTable(mdb, 'jack_themes')) {
        for (const r of mdb.prepare('SELECT name, symbols FROM jack_themes ORDER BY name').all() as { name: string; symbols: string }[]) {
          out.push({ name: r.name, tickers: r.symbols.split(/[\s,]+/).filter(Boolean).map((t) => t.toUpperCase()), source: 'jack_themes' });
        }
      }
      return out;
    },
    describe: () => ({ kind: 'read-only', researchDb: rFile, mainDb: mdb ? mFile : null, factors: factorsPath, m15Table: hasM15Table }),
    names: () => {
      const out = new Map<string, string>();
      if (mdb && hasTable(mdb, 'jack_symbols')) {
        for (const r of mdb.prepare('SELECT symbol, name FROM jack_symbols WHERE name IS NOT NULL').all() as { symbol: string; name: string }[]) out.set(r.symbol, r.name);
      }
      return out;
    },
    coverage: () => (rdb.prepare(`
      SELECT symbol, kind, tier, daily_first, daily_last, daily_count, m15_first, m15_last, m15_count, m15_status FROM rb_symbols
      WHERE daily_count > 0 AND status IN ('ok', 'bad-prices') ORDER BY symbol`).all() as {
      symbol: string; kind: SymbolKind; tier: string | null; daily_first: string | null; daily_last: string | null; daily_count: number;
      m15_first: number | null; m15_last: number | null; m15_count: number; m15_status: string;
    }[]).map((r) => ({
      symbol: r.symbol, kind: r.kind, dailyFirst: r.daily_first, dailyLast: r.daily_last, dailyCount: r.daily_count,
      m15First: r.m15_first, m15Last: r.m15_last, m15Count: r.m15_count, m15Status: r.m15_status, tier: r.tier,
    })),
    storeRows: () => (rdb.prepare('SELECT symbol, kind, tier, daily_status, m15_status, m15_done FROM rb_symbols ORDER BY symbol').all() as {
      symbol: string; kind: string; tier: string | null; daily_status: string; m15_status: string; m15_done: number;
    }[]).map((r) => ({ symbol: r.symbol, kind: r.kind, tier: r.tier, dailyStatus: r.daily_status, m15Status: r.m15_status, m15Done: r.m15_done })),
    mainDb: () => mdb,
    close: () => {
      for (const db of [rdb, mdb]) {
        if (!db) continue;
        if (db.inTransaction) db.exec('COMMIT');
        db.close();
      }
    },
  };
  return cleanSource(raw, {
    daily,
    m15: m15Raw,
    lastBadM15: (s, kind, last) => {
      if (!qBadMonths) return { session: null, count: 0 };
      // Months holding bad bars, newest first, up to the horizon's month; the newest bad bar on or before it wins.
      const rows = qBadMonths.all(s, last ? last.slice(0, 7) : '9999-12') as { ym: string; bad: number; blob: Buffer }[];
      let session: string | null = null;
      let count = 0;
      for (const r of rows) {
        const bars = unpackBars(r.blob);
        const m = lastBadM15(last ? bars.filter((b) => m15Session(b.t, kind) <= last) : bars, kind);
        count += m.count;
        if (!session && m.session) session = m.session;
      }
      return { session, count };
    },
    flagged: () => (rdb.prepare("SELECT symbol FROM rb_symbols WHERE daily_bad > 0 OR m15_bad > 0 OR status = 'bad-prices'").all() as { symbol: string }[]).map((r) => r.symbol),
  });
}

// ── Candidates ──

export interface Candidate {
  symbol: string;
  kind: SymbolKind;
  tf: Timeframe;
  side: Side;
  /** The touch bar's index in its timeframe's series. */
  t: number;
  event: TenEmaEvent;
  /** The last daily session complete before the touch bar starts: eligibility, RS and baskets are read there. */
  decision: string;
}

const TF_ORDER: Timeframe[] = ['15m', '60m', '240m', 'D', 'W', 'M', 'Q'];

/** Stocks and ETFs in the research price mode (a 1 bp tick, commission in bps: split-adjusted history); futures with their real tick. */
function instrumentOf(symbol: string, kind: SymbolKind): Instrument | null {
  if (kind !== 'future') return { ...RESEARCH_STOCK_INSTRUMENT };
  const c = contractOf(symbol, kind);
  return c ? { kind: 'future', tick: c.tick, pointValue: c.pointValue } : null;
}

/** The decision session of setup bar t: the last daily session complete before bar t starts. */
function decisionOf(bars: TenEmaBar[], t: number, dates: string[]): string | null {
  const b = bars[t];
  const first = (b.first ?? b.session) as string;
  // Daily-family bars: bar t−1's last session; intraday: the session before bar t's own.
  const i = atOrBefore(dates, first);
  const j = dates[i] === first ? i - 1 : i;
  return j >= 0 ? dates[j] : null;
}

interface SymbolSeries { tf: Timeframe; bars: TenEmaBar[]; events: TenEmaEvent[]; ema: number[]; atr: number[] }

/** Each timeframe's bars and the primary spec's events for one symbol (fills decided with the simulator, as in the study). */
function seriesFor(src: CalibrationSource, s: SourceSymbol, daily: DailyLike[], instrument: Instrument): SymbolSeries[] {
  const out: SymbolSeries[] = [];
  const m15 = s.hasM15 ? src.m15(s.symbol) : [];
  for (const tf of TF_ORDER) {
    if (isIntraday(tf) && !m15.length) continue;
    const bars = timeframeBars(tf, { daily, m15, kind: s.kind });
    if (bars.length <= SPEC.warmup + SPEC.minStreak) continue;
    const run = runSeries(bars, { timeframe: tf, instrument });
    out.push({ tf, bars, events: run.events, ema: run.ema, atr: run.atr });
  }
  return out;
}

export interface Pool {
  candidates: Candidate[];
  devSymbols: number;
  symbols: number;
  skipped: Record<string, number>;
  byCell: Record<string, number>;
}

/** Every eligible trade-opening tag of the dev split (see the module header). */
export function collectCandidates(src: CalibrationSource): Pool {
  const all = src.symbols();
  const dev = all.filter((s) => s.kind !== 'index' && isDevSymbol(s.symbol));
  const skipped: Record<string, number> = {};
  const skip = (why: string) => { skipped[why] = (skipped[why] ?? 0) + 1; };
  const candidates: Candidate[] = [];
  for (const s of dev) {
    const instrument = instrumentOf(s.symbol, s.kind);
    if (!instrument) { skip('no contract spec'); continue; }
    const daily = src.daily(s.symbol);
    if (!daily.length) { skip('no daily bars'); continue; }
    const idx = indexDaily(daily);
    for (const ser of seriesFor(src, s, daily, instrument)) {
      for (const ev of ser.events) {
        if (ev.kind !== 'fill') continue;
        const decision = decisionOf(ser.bars, ev.t, idx.dates);
        if (!decision) { skip('no decision session'); continue; }
        if (!(ev.limit > 0)) { skip('limit <= 0 (a back-adjusted futures series)'); continue; }
        if (!eligibilityAt(s.kind, daily, idx, decision, ser.tf).eligible) { skip('not eligible (price / dollar volume)'); continue; }
        candidates.push({ symbol: s.symbol, kind: s.kind, tf: ser.tf, side: ev.side, t: ev.t, event: ev, decision });
      }
    }
  }
  const byCell: Record<string, number> = {};
  for (const c of candidates) byCell[`${c.tf} ${c.side}`] = (byCell[`${c.tf} ${c.side}`] ?? 0) + 1;
  return { candidates, devSymbols: dev.length, symbols: all.length, skipped, byCell };
}

/** The outcome-blind draw (module header, steps 2 and 3). */
export function drawSample(cands: Candidate[], n: number, rnd: () => number): Candidate[] {
  const cells = new Map<string, Candidate[]>();
  for (const tf of TF_ORDER) for (const side of ['long', 'short'] as const) cells.set(`${tf} ${side}`, []);
  for (const c of cands) cells.get(`${c.tf} ${c.side}`)!.push(c);
  const keys = [...cells.keys()].filter((k) => cells.get(k)!.length);
  if (!keys.length || n <= 0) return [];
  const want = new Map<string, number>(keys.map((k) => [k, Math.floor(n / keys.length)]));
  for (const k of shuffle(keys, rnd).slice(0, n % keys.length)) want.set(k, want.get(k)! + 1);
  // Cap by what each cell holds; pass the spare on, round-robin in a seeded order.
  let spare = 0;
  for (const k of keys) {
    const have = cells.get(k)!.length;
    if (want.get(k)! > have) { spare += want.get(k)! - have; want.set(k, have); }
  }
  const order = shuffle(keys, rnd);
  while (spare > 0) {
    let moved = false;
    for (const k of order) {
      if (spare > 0 && want.get(k)! < cells.get(k)!.length) { want.set(k, want.get(k)! + 1); spare--; moved = true; }
    }
    if (!moved) break;
  }
  const used = new Set<string>();
  const picks: Candidate[] = [];
  for (const k of keys) {
    const list = cells.get(k)!.slice().sort((a, b) => (a.decision < b.decision ? -1 : a.decision > b.decision ? 1 : a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : a.t - b.t));
    const m = want.get(k)!;
    for (let s = 0; s < m; s++) {
      const from = Math.floor((s * list.length) / m);
      const to = Math.floor(((s + 1) * list.length) / m);
      const stratum = shuffle(list.slice(from, to), rnd);
      const pick = stratum.find((c) => !used.has(c.symbol)) ?? stratum[0];
      used.add(pick.symbol);
      picks.push(pick);
    }
  }
  return shuffle(picks, rnd);
}

// ── Measuring a pick ──

export interface CalibrationItem {
  id: number;
  symbol: string;
  kind: SymbolKind;
  timeframe: Timeframe;
  side: Side;
  touchBar: { index: number; time: string | number; iso: string | null; first: string | null; last: string | null };
  decisionSession: string;
  streak: number;
  ordinal: number;
  touchesSinceFlip: number;
  event: 'fill';
  gap: boolean;
  limit: number;
  emaPrev: number;
  limitExact: number;
  atr14: number;
  slopeAtr: number | null;
  chart: { from: number; to: number; bars: number; scale: number; touchBar: TouchBarMode };
  eligibility: Eligibility;
  filters: {
    htf: HtfReading;
    firstTouch: FirstTouchReading;
    leader: LeaderReading & { crossSection: number; spyFrom: string };
    quiet: QuietReading;
  };
}

/** Compounded return over the `n` sessions ending at index i (C(i)/C(i−n) − 1); null when short. */
const retOver = (closes: number[], i: number, n: number): number | null => (i >= n && closes[i - n] > 0 ? closes[i] / closes[i - n] - 1 : null);

/** For each decision session, the 63-session returns of the eligible stocks (the RS cross-section). */
function crossSections(src: CalibrationSource, dates: Set<string>): Map<string, Map<string, number>> {
  const L = SPEC.filters.leader.rsSessions;
  const out = new Map<string, Map<string, number>>([...dates].map((d) => [d, new Map<string, number>()]));
  for (const s of src.symbols()) {
    if (s.kind !== 'stock') continue;
    const daily = src.daily(s.symbol);
    if (!daily.length) continue;
    const idx = indexDaily(daily);
    const closes = daily.map((b) => b.close);
    for (const d of dates) {
      const i = atOrBefore(idx.dates, d);
      if (i < 0 || idx.dates[i] !== d) continue;
      if (!eligibilityAt('stock', daily, idx, d).eligible) continue;
      const r = retOver(closes, i, L);
      if (r !== null) out.get(d)!.set(s.symbol, r);
    }
  }
  return out;
}

/** Percentile (0–100) of x among the others: (below + ½ ties) / others. */
function percentileOf(x: number, others: number[]): number | null {
  if (!others.length) return null;
  let below = 0;
  let ties = 0;
  for (const o of others) { if (o < x) below++; else if (o === x) ties++; }
  return (100 * (below + 0.5 * ties)) / others.length;
}

function basketAt(b: Basket, symbol: string, d: string, spy: DailyLike[], load: (s: string) => DailyLike[]): BasketReading {
  const L = SPEC.filters.leader.basketSessions;
  const S = SPEC.filters.leader.basketSma;
  const member = b.tickers.includes(symbol.toUpperCase());
  const bars: Record<string, DailyBar[]> = {};
  for (const t of b.tickers) bars[t] = load(t).filter((x) => x.date <= d);
  const { dates, returns } = basketReturns(b.tickers, bars);
  const none: BasketReading = { name: b.name, member, ret: null, spyRet: null, close: null, sma: null };
  const k = dates.length - 1;
  if (k < 0 || dates[k] !== d) return none;
  const level: number[] = [];
  let lv = 1;
  for (const r of returns) { lv *= 1 + r; level.push(lv); }
  const ret = k + 1 >= L ? level[k] / (k - L >= 0 ? level[k - L] : 1) - 1 : null;
  const sma = k + 1 >= S ? level.slice(k + 1 - S, k + 1).reduce((a, x) => a + x, 0) / S : null;
  const si = atOrBefore(spy.map((x) => x.date), d);
  const spyRet = si >= 0 && spy[si].date === d ? retOver(spy.map((x) => x.close), si, L) : null;
  return { name: b.name, member, ret, spyRet, close: level[k], sma };
}

const TF_LABEL: Record<Timeframe, string> = { '15m': '15-minute', '60m': '60-minute', '240m': '4-hour', D: 'Daily', W: 'Weekly', M: 'Monthly', Q: 'Quarterly' };
const VISIBLE: Record<Timeframe, number> = { '15m': 110, '60m': 90, '240m': 80, D: 110, W: 80, M: 60, Q: 40 };
const MAX_VISIBLE = 220;
const TOUCH_COLOR = '#facc15';

/** The chart window: back to before the streak and the last close on the far side, never past the touch bar. */
export function chartWindow(bars: TenEmaBar[], ema: number[], ev: TenEmaEvent, tf: Timeframe): { from: number; to: number } {
  const t = ev.t;
  let opp = -1;
  for (let i = ev.streakStart - 1; i >= 0; i--) {
    if (ev.side === 'long' ? bars[i].close < ema[i] : bars[i].close > ema[i]) { opp = i; break; }
  }
  let from = Math.min(t - VISIBLE[tf] + 1, ev.streakStart - 8, opp >= 0 ? opp - 3 : Infinity);
  from = Math.max(0, from, t - MAX_VISIBLE + 1);
  return { from, to: t };
}

/**
 * How the touch bar is drawn. 'at-touch' (the default, always): only what a
 * chart showed when the limit filled, built from the bar's OPEN and the FILL
 * PRICE alone (the limit, known before the bar; the open on a gap):
 *   long:  open = open, high = open, low = fill, close = fill;
 *   short: open = open, low = open, high = fill, close = fill;
 *   a gap through the limit: open = high = low = close = the open;
 * volume 0, and the EMA's last point the live EMA at the fill price,
 * E(t−1) + a·(fill − E(t−1)). So no wick or body reaches past the fill, the
 * candle's colour says only whether it gapped, and the chart's price range,
 * volume scale and EMA line never see the bar's real high, low, close or
 * volume (tests change all four and get the same SVG). Whatever price did
 * above the open before falling to the limit isn't drawn either: it can't be
 * told from the bar. 'full' draws the whole bar; it is an option only: its
 * close (on W/M/Q a whole period's) says whether the X1 exit fired, outcome
 * information. A missed touch (not sampled) would be drawn open → its low.
 */
export type TouchBarMode = 'full' | 'at-touch';

/** The blinded SVG: bars[from..t] only, rescaled so the limit = 100. The card's header carries its number and labels. */
export function chartSvg(bars: TenEmaBar[], ema: number[], ev: TenEmaEvent, tf: Timeframe, mode: TouchBarMode = 'at-touch'): { svg: string; from: number; scale: number } {
  const { from, to } = chartWindow(bars, ema, ev, tf);
  const scale = 100 / ev.limit;
  const crop = bars.slice(from, to + 1).map((b) => ({ date: '', open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
  const line = ema.slice(from, to + 1);
  if (mode === 'at-touch') {
    const b = crop[crop.length - 1];
    const long = ev.side === 'long';
    // The touch price: the fill (the open on a gap, else the limit), or a missed touch's extreme.
    const px = ev.fillPx ?? (long ? b.low : b.high);
    crop[crop.length - 1] = { date: '', open: b.open, high: long ? b.open : px, low: long ? px : b.open, close: px, volume: 0 };
    line[line.length - 1] = ev.emaPrev + (2 / (SPEC.ema.length + 1)) * (px - ev.emaPrev);
  }
  const spec: ChartSpec = {
    bars: crop.map((b) => ({ ...b, open: b.open * scale, high: b.high * scale, low: b.low * scale, close: b.close * scale })),
    timeframe: 'daily', // only names the time-axis labels, which are off
    lines: [{ values: line.map((v) => v * scale), color: DARK.ema, width: 1.6 }],
    levels: [{ price: 100, label: 'Limit', color: DARK.entry }],
    legend: [{ label: '10 EMA', color: DARK.ema }, { label: 'touch bar', color: TOUCH_COLOR }],
    markers: [{ index: to - from, position: ev.side === 'long' ? 'below' : 'above', color: TOUCH_COLOR }],
  };
  return { svg: renderChartSvg(spec, { width: 1000, height: 520, volume: true, timeAxis: false }), from, scale };
}

// ── The page ──

const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/** 1st, 2nd, 3rd, 4th, …, 11th, 12th, 13th, 21st. */
export function nth(n: number): string {
  const t = n % 100;
  const suffix = t >= 11 && t <= 13 ? 'th' : n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

/** The card's two touch counts in words: the setup's (after an armed run) and every touch since the trend began. */
export const touchLine = (ordinal: number, touchesSinceFlip: number): string =>
  `${nth(ordinal)} touch after a ${SPEC.minStreak}+ bar run · ${nth(touchesSinceFlip)} touch of the EMA since the trend began`;

export function buildPage(cards: { id: number; svg: string; tf: Timeframe; side: Side; streak: number; ordinal: number; touchesSinceFlip: number }[], sampleId: string, touchBar: TouchBarMode = 'at-touch'): string {
  const body = cards.map((c) => `
<section class="card" data-id="${c.id}">
  <header><span class="num">#${c.id}</span> <span>${escHtml(TF_LABEL[c.tf])}</span> · <span>${c.side}</span> · <span>streak ${c.streak}</span></header>
  <div class="touches">${escHtml(touchLine(c.ordinal, c.touchesSinceFlip))}</div>
  <div class="chart">${c.svg}</div>
  <div class="row">
    <div class="choices" role="group" aria-label="Answer for #${c.id}">
      <button type="button" data-a="T">Take</button><button type="button" data-a="S">Skip</button><button type="button" data-a="U">Unsure</button>
    </div>
    <input class="note" type="text" placeholder="Note (optional)" aria-label="Note for #${c.id}">
  </div>
</section>`).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>10 EMA calibration</title>
<style>
:root { --bg: #0b1220; --panel: #111a2e; --line: #1c2638; --text: #e5e7eb; --muted: #8391a7; --accent: #60a5fa; --take: #22c55e; --skip: #ef4444; --unsure: #f59e0b; }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 'Segoe UI', Inter, system-ui, sans-serif; }
main { max-width: 1060px; margin: 0 auto; padding: 16px; }
h1 { font-size: 22px; margin: 8px 0 4px; }
p { color: var(--muted); margin: 6px 0; }
.bar { position: sticky; top: 0; z-index: 2; background: var(--bg); border-bottom: 1px solid var(--line); padding: 10px 0; display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.card { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin: 16px 0; }
.card header { font-weight: 600; margin-bottom: 8px; }
.card header .num { color: var(--accent); }
.card .touches { color: var(--muted); margin: -4px 0 8px; }
.chart svg { width: 100%; height: auto; display: block; border-radius: 6px; }
.row { display: flex; gap: 10px; margin-top: 10px; flex-wrap: wrap; }
.choices button, .copy { background: transparent; color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 7px 16px; font: inherit; cursor: pointer; }
.choices button + button { margin-left: 6px; }
.choices button[aria-pressed="true"][data-a="T"] { background: var(--take); border-color: var(--take); color: #04120a; }
.choices button[aria-pressed="true"][data-a="S"] { background: var(--skip); border-color: var(--skip); color: #1a0505; }
.choices button[aria-pressed="true"][data-a="U"] { background: var(--unsure); border-color: var(--unsure); color: #1a1205; }
.copy { border-color: var(--accent); }
.note { flex: 1; min-width: 200px; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 7px 10px; font: inherit; }
textarea { width: 100%; min-height: 90px; background: var(--bg); color: var(--text); border: 1px solid var(--line); border-radius: 6px; padding: 8px; font: 13px/1.4 Consolas, monospace; }
.card.done { border-color: #2b3a55; }
</style>
</head>
<body>
<main>
<h1>10 EMA calibration</h1>
<p>Each chart is a 10 EMA setup: ${SPEC.minStreak}+ bars without touching the 10 EMA, then the touch bar (marked). For each, would you take the trade, as you would trade the strat? Mark <b>Take</b>, <b>Skip</b> or <b>Unsure</b>, and add a note if something decided it.</p>
<p>${touchBar === 'full' ? 'The chart stops at the touch bar: nothing after it is shown.' : 'The chart stops at the moment of the touch: the touch bar is drawn only from its open to the touch, and nothing after it is shown.'} There is no symbol and no date. Prices are rescaled so the limit (the dashed line, the EMA of the bar before the touch) is 100, so the axis reads in percent of the limit. Under each card's title, the touch is counted two ways, both since price last closed on the other side of the EMA ("since the trend began"): among the touches that came after a run of ${SPEC.minStreak} or more bars away from the EMA (the setup as defined), and among every touch of the EMA at all.</p>
<div class="bar"><button type="button" class="copy" id="copy">Copy my answers</button><span id="progress"></span><span id="copied"></span></div>
${body}
<p>When you are done, press <b>Copy my answers</b> and paste the text back to Claude. Answers are kept in this browser if you close the page.</p>
<textarea id="out" readonly aria-label="Your answers as text"></textarea>
</main>
<script>
(function () {
  var SAMPLE = ${JSON.stringify(sampleId)};
  var KEY = 'ten-ema-calibration:' + SAMPLE;
  var state = {};
  try { state = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { state = {}; }
  var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
  function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { /* private window */ } }
  function text() {
    var head = 'ten-ema calibration ' + SAMPLE;
    var answers = cards.map(function (c) { var id = c.getAttribute('data-id'); var s = state[id] || {}; return id + (s.a || '-'); }).join(' ');
    var notes = cards.map(function (c) { var id = c.getAttribute('data-id'); var s = state[id] || {}; return s.note ? '#' + id + ': ' + s.note.replace(/\\s+/g, ' ').trim() : null; }).filter(Boolean);
    return [head, answers].concat(notes).join('\\n');
  }
  function render() {
    var done = 0;
    cards.forEach(function (c) {
      var id = c.getAttribute('data-id'); var s = state[id] || {};
      Array.prototype.forEach.call(c.querySelectorAll('.choices button'), function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-a') === s.a)); });
      var n = c.querySelector('.note'); if (document.activeElement !== n) n.value = s.note || '';
      c.classList.toggle('done', !!s.a); if (s.a) done++;
    });
    document.getElementById('progress').textContent = done + ' of ' + cards.length + ' answered';
    document.getElementById('out').value = text();
  }
  cards.forEach(function (c) {
    var id = c.getAttribute('data-id');
    Array.prototype.forEach.call(c.querySelectorAll('.choices button'), function (b) {
      b.addEventListener('click', function () { state[id] = state[id] || {}; var a = b.getAttribute('data-a'); state[id].a = state[id].a === a ? undefined : a; save(); render(); });
    });
    c.querySelector('.note').addEventListener('input', function (e) { state[id] = state[id] || {}; state[id].note = e.target.value; save(); render(); });
  });
  document.getElementById('copy').addEventListener('click', function () {
    var t = text(); var out = document.getElementById('out'); out.value = t;
    var done = function (ok) { document.getElementById('copied').textContent = ok ? 'Copied.' : 'Select the text at the bottom and copy it.'; };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(function () { done(true); }, function () { out.select(); try { done(document.execCommand('copy')); } catch (e) { done(false); } });
    else { out.select(); try { done(document.execCommand('copy')); } catch (e) { done(false); } }
  });
  render();
})();
</script>
</body>
</html>
`;
}

// ── The run ──

export interface CalibrationKey {
  format: 'ten-ema-calibration-key/1';
  sampleId: string;
  seed: string;
  generatedAt: string;
  spec: { version: number; hash: string; codeHash: string };
  split: { rule: string; devSymbols: number; symbols: number };
  sampling: { requested: number; drawn: number; pool: number; poolByCell: Record<string, number>; drawnByCell: Record<string, number>; skipped: Record<string, number>; rules: string[] };
  source: Record<string, unknown>;
  items: CalibrationItem[];
}

export interface CalibrationResult { html: string; key: CalibrationKey; files: { html: string; key: string } | null }

const isoOf = (time: string | number): string | null => (typeof time === 'number' ? new Date(time).toISOString() : null);

export type Card = Parameters<typeof buildPage>[0][number];

/**
 * Measure and draw the picks, numbered 1..n in order: each pick's series is
 * rebuilt (cheap, and keeps memory to the picks), its filters read at its
 * touch bar, its chart cut there.
 */
export function measurePicks(src: CalibrationSource, picks: Candidate[], touchBar: TouchBarMode = 'at-touch'): { items: CalibrationItem[]; cards: Card[]; spyFrom: string; baskets: number } {
  const spy = src.spy();
  const xs = crossSections(src, new Set(picks.map((p) => p.decision)));
  const dailyCache = new Map<string, DailyLike[]>();
  const load = (s: string) => {
    let d = dailyCache.get(s);
    if (!d) { d = src.daily(s); dailyCache.set(s, d); }
    return d;
  };
  const symbols = new Map(src.symbols().map((s) => [s.symbol, s]));
  const baskets = src.baskets();
  const items: CalibrationItem[] = [];
  const cards: Card[] = [];
  picks.forEach((p, k) => {
    const id = k + 1;
    const s = symbols.get(p.symbol)!;
    const daily = load(p.symbol);
    const m15 = isIntraday(p.tf) ? src.m15(p.symbol) : [];
    const bars = timeframeBars(p.tf, { daily, m15, kind: s.kind });
    const ins = instrumentOf(p.symbol, s.kind)!;
    const det = detect(bars, { tick: ins.tick, tickBps: ins.tickBps });
    const ev = p.event;
    // HTF
    const htf = htfOf(p.tf);
    const hBars = timeframeBars(htf, { daily, m15, kind: s.kind });
    const hEma = emaOf(hBars.map((b) => b.close));
    const htfReading = htfAgrees({ side: ev.side, htf, bars: hBars, ema: hEma, index: lastCompletedHtf(bars, ev.t, hBars) });
    // Leader
    const cs = xs.get(p.decision) ?? new Map<string, number>();
    const idx = indexDaily(daily);
    const di = atOrBefore(idx.dates, p.decision);
    const own = s.kind === 'future' ? null : retOver(daily.map((b) => b.close), di, SPEC.filters.leader.rsSessions);
    const others = [...cs.entries()].filter(([sym]) => sym !== p.symbol).map(([, r]) => r);
    const rsPercentile = own === null ? null : percentileOf(own, others);
    const mine = baskets.filter((b) => b.tickers.includes(p.symbol.toUpperCase()));
    const leader = leaderFilters({ rsPercentile, baskets: mine.map((b) => basketAt(b, p.symbol, p.decision, spy.bars, load)) });
    // Quiet
    const intraday = isIntraday(p.tf);
    const quiet = quietPullback({ bars, atr: det.atr, t: ev.t, side: ev.side, streakStart: ev.streakStart, limit: ev.limit, intraday, volumeNorm: intraday ? timeOfDayVolume(bars) : null });
    const chart = chartSvg(bars, det.ema, ev, p.tf, touchBar);
    const tb = bars[ev.t];
    items.push({
      id, symbol: p.symbol, kind: s.kind, timeframe: p.tf, side: ev.side,
      touchBar: { index: ev.t, time: tb.time, iso: isoOf(tb.time), first: tb.first ?? null, last: tb.last ?? null },
      decisionSession: p.decision,
      streak: ev.streak, ordinal: ev.ordinal, touchesSinceFlip: ev.touchesSinceFlip, event: 'fill', gap: ev.gap,
      limit: ev.limit, limitExact: ev.limitExact, emaPrev: ev.emaPrev, atr14: ev.atr14, slopeAtr: ev.slopeAtr,
      chart: { from: chart.from, to: ev.t, bars: ev.t - chart.from + 1, scale: chart.scale, touchBar },
      eligibility: eligibilityAt(s.kind, daily, idx, p.decision, p.tf),
      filters: {
        htf: htfReading,
        firstTouch: firstTouch(ev.ordinal, ev.touchesSinceFlip),
        leader: { ...leader, crossSection: others.length, spyFrom: spy.from },
        quiet,
      },
    });
    cards.push({ id, svg: chart.svg, tf: p.tf, side: ev.side, streak: ev.streak, ordinal: ev.ordinal, touchesSinceFlip: ev.touchesSinceFlip });
  });
  return { items, cards, spyFrom: spy.from, baskets: baskets.length };
}

export function runCalibration(opts: { source: CalibrationSource; seed: string; n?: number; outDir?: string | null; now?: Date; touchBar?: TouchBarMode }): CalibrationResult {
  const src = opts.source;
  const n = opts.n ?? 30;
  const touchBar = opts.touchBar ?? 'at-touch';
  const rnd = seededRandom(opts.seed);
  const pool = collectCandidates(src);
  const picks = drawSample(pool.candidates, n, rnd);
  const { items, cards, spyFrom, baskets } = measurePicks(src, picks, touchBar);

  const drawnByCell: Record<string, number> = {};
  for (const p of picks) drawnByCell[`${p.tf} ${p.side}`] = (drawnByCell[`${p.tf} ${p.side}`] ?? 0) + 1;
  const sampleId = crypto.createHash('sha256')
    .update(JSON.stringify({ seed: opts.seed, spec: specHash(), touchBar, items: items.map((i) => [i.symbol, i.timeframe, i.touchBar.time]) }))
    .digest('hex').slice(0, 12);
  const key: CalibrationKey = {
    format: 'ten-ema-calibration-key/1',
    sampleId,
    seed: opts.seed,
    generatedAt: (opts.now ?? new Date()).toISOString(),
    spec: { version: SPEC_VERSION, hash: specHash(), codeHash: codeHash() },
    split: { rule: 'development split: parseInt(sha256(SYMBOL upper-cased, UTF-8).slice(0, 8), 16) % 5 === 0', devSymbols: pool.devSymbols, symbols: pool.symbols },
    sampling: {
      requested: n, drawn: picks.length, pool: pool.candidates.length, poolByCell: pool.byCell, drawnByCell, skipped: pool.skipped,
      rules: [
        "pool: the primary spec's 'fill' tags (gap-through fills included; missed touches, unsimulated fills and add-candidates excluded) of dev-split stocks, plain ETFs and futures, eligible at the decision session by universe.ts (stocks/ETFs a 20-session mean dollar volume >= the timeframe's gate, v4 $50M intraday and $20M D+, and the quantization guard, an adjusted close >= $5)",
        'cells = timeframe x side; n split evenly, the remainder to cells in a seeded order, capped by each cell, the spare passed on',
        'within a cell: sorted by decision session and symbol, cut into consecutive strata, one seeded pick per stratum, preferring an unused symbol; picks shuffled and numbered',
        "nothing after a setup's touch bar is read for the choice: the simulator runs only so a tag during an earlier, still open trade counts as an add-candidate, and no trade result is used",
      ],
    },
    source: {
      ...src.describe(),
      spy: spyFrom,
      rsCrossSection: 'eligible stocks in the research store with 63 sessions at the decision session (the store may still be downloading: the percentile is against what it holds)',
      baskets: `${baskets} (config/factors.json + jack_themes)`,
    },
    items,
  };
  const html = buildPage(cards, sampleId, touchBar);
  let files: CalibrationResult['files'] = null;
  if (opts.outDir) {
    fs.mkdirSync(opts.outDir, { recursive: true });
    const h = path.join(opts.outDir, 'calibration.html');
    const k = path.join(opts.outDir, 'calibration-key.json');
    fs.writeFileSync(h, html, 'utf8');
    fs.writeFileSync(k, `${JSON.stringify(key, null, 2)}\n`, 'utf8');
    files = { html: h, key: k };
  }
  return { html, key, files };
}
