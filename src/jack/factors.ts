/**
 * Factor baskets: equal-weighted long and short legs rebuilt on a fixed
 * schedule from the tracked universe, plus user-defined theme baskets, each
 * with a daily return series — which styles are working, and which names
 * lead them. Price-only (no fundamentals): momentum (12-1), low volatility
 * vs high beta, size (large vs small), short-term reversal, and themes (vs
 * SPY).
 *
 * Point-in-time: a leg formed at the close of a rebalance session earns
 * returns from the next session on. Eligible at formation: a stock (not an
 * ETF) at $5+ trading $20M+/day over 20 sessions. Legs are the top and
 * bottom 10% by score. The universe is today's tracked list, so history
 * carries survivorship bias — most in the size factor, whose small caps are
 * largely names that grew into the $2B+ list.
 */
import { getDb } from '../db/schema';
import { getBars } from '../db/ideas';
import { etClock, getQuote } from './quotes';
import { symbolMeta } from './rows';
import { BENCHMARKS, RS_BENCHMARK, trackedSymbols } from './universe';

/** Sessions of basket returns shown (one year). */
export const HISTORY = 252;
/** 12-1 momentum needs 252 sessions of closes before the first formation. */
const LOOKBACK = 253;
const LOAD_BARS = HISTORY + LOOKBACK + 20;
const LEG_FRACTION = 0.1;
const MIN_LEG = 10;
const MIN_PRICE = 5;
const MIN_DOLLAR_VOL = 20e6;
const WINDOWS = { d1: 1, w1: 5, m1: 21, m3: 63, y1: 252 } as const;
export type WindowKey = keyof typeof WINDOWS;
export type Returns = Record<WindowKey, number | null>;

// ── Pure helpers (exported for tests) ────────────────────────────────────────

/** Calendar month ('YYYY-MM') or the Monday of the ISO week. */
export function periodKey(date: string, every: 'month' | 'week'): string {
  if (every === 'month') return date.slice(0, 7);
  const d = new Date(`${date}T00:00:00Z`);
  const back = (d.getUTCDay() + 6) % 7;
  return new Date(d.getTime() - back * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Formation sessions: `from` (the session before the first return day), then
 * the first session of every later month / week.
 */
export function formationIndices(dates: string[], every: 'month' | 'week', from: number): number[] {
  const out: number[] = [];
  for (let i = Math.max(from, 1); i < dates.length; i++) {
    if (i === from || periodKey(dates[i], every) !== periodKey(dates[i - 1], every)) out.push(i);
  }
  return out;
}

/** Bottom and top `fraction` of the scored names (at least `min` each; empty if too few). */
export function pickLegs(scores: (number | null)[], fraction = LEG_FRACTION, min = MIN_LEG): { low: number[]; high: number[] } {
  const valid = scores.map((v, i) => [v, i] as const).filter((x): x is readonly [number, number] => x[0] !== null && Number.isFinite(x[0]));
  if (valid.length < 2 * min) return { low: [], high: [] };
  valid.sort((a, b) => a[0] - b[0]);
  const k = Math.max(min, Math.round(valid.length * fraction));
  return { low: valid.slice(0, k).map((x) => x[1]), high: valid.slice(-k).map((x) => x[1]) };
}

/** Equal-weight return of `members` from session t−1 to t (names without both closes skipped). */
export function meanReturn(close: ArrayLike<number>[], members: number[], t: number): number {
  let sum = 0, n = 0;
  for (const s of members) {
    const a = close[s][t - 1], b = close[s][t];
    if (a > 0 && b > 0) { sum += b / a - 1; n++; }
  }
  return n ? sum / n : 0;
}

/**
 * Daily returns for sessions [from, to) of legs rebuilt at `forms`: session t
 * is earned by the legs formed at the latest formation strictly before t, so
 * a leg never earns the session whose close picked it.
 */
export function scheduleReturns(
  close: ArrayLike<number>[], forms: number[], formAt: (r: number) => { long: number[]; short: number[] }, from: number, to: number,
): { long: number[]; short: number[] } {
  const long: number[] = [], short: number[] = [];
  let k = 0;
  for (let t = from; t < to; t++) {
    while (k + 1 < forms.length && forms[k + 1] < t) k++;
    const cur = formAt(forms[k]);
    long.push(meanReturn(close, cur.long, t));
    short.push(meanReturn(close, cur.short, t));
  }
  return { long, short };
}

/** Compounded return of the last `k` daily returns, or null when there aren't k. */
export function compound(daily: number[], k: number): number | null {
  if (daily.length < k) return null;
  let g = 1;
  for (let i = daily.length - k; i < daily.length; i++) g *= 1 + daily[i];
  return g - 1;
}

export function returnsOf(daily: number[]): Returns {
  return Object.fromEntries((Object.entries(WINDOWS) as [WindowKey, number][]).map(([k, n]) => [k, compound(daily, n)])) as Returns;
}

/** Running compounded growth in percent (for the chart). */
export function cumulative(daily: number[]): number[] {
  let g = 1;
  return daily.map((r) => { g *= 1 + r; return Math.round((g - 1) * 10_000) / 100; });
}

const ret = (c: ArrayLike<number>, i: number) => (c[i] > 0 && c[i - 1] > 0 ? c[i] / c[i - 1] - 1 : NaN);

/** 12-1 momentum: the year's return excluding the latest month. */
export function momentum12_1(c: ArrayLike<number>, r: number): number | null {
  if (r < 252) return null;
  const a = c[r - 252], b = c[r - 21];
  return a > 0 && b > 0 ? b / a - 1 : null;
}

/** Stdev of daily returns over the last `n` sessions (≥ 80% present). */
export function realizedVol(c: ArrayLike<number>, r: number, n = 63): number | null {
  if (r < n) return null;
  const xs: number[] = [];
  for (let i = r - n + 1; i <= r; i++) { const x = ret(c, i); if (Number.isFinite(x)) xs.push(x); }
  if (xs.length < n * 0.8) return null;
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
}

/** Beta of daily returns vs the benchmark over the last `n` sessions (≥ 80% paired). */
export function beta(c: ArrayLike<number>, bench: ArrayLike<number>, r: number, n = 252): number | null {
  if (r < n) return null;
  const xs: number[] = [], ys: number[] = [];
  for (let i = r - n + 1; i <= r; i++) {
    const x = ret(bench, i), y = ret(c, i);
    if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); }
  }
  if (xs.length < n * 0.8) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let cov = 0, vx = 0;
  for (let i = 0; i < xs.length; i++) { cov += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; }
  return vx > 0 ? cov / vx : null;
}

// ── Data panel ───────────────────────────────────────────────────────────────

interface Panel {
  dates: string[];
  symbols: string[];
  index: Map<string, number>;
  close: Float64Array[];
  dollarVol: Float64Array[];
  bench: Float64Array;
  isStock: boolean[];
  mcapNow: (number | null)[];
  lastClose: number[];
}

function buildPanel(): Panel | null {
  const spy = getBars(RS_BENCHMARK, LOAD_BARS);
  if (spy.length < LOOKBACK + 2) return null;
  const dates = spy.map((b) => b.date);
  const at = new Map(dates.map((d, i) => [d, i]));
  const symbols = trackedSymbols().filter((s) => !BENCHMARKS.includes(s));
  const close: Float64Array[] = [], dollarVol: Float64Array[] = [], isStock: boolean[] = [], mcapNow: (number | null)[] = [], lastClose: number[] = [];
  for (const s of symbols) {
    const c = new Float64Array(dates.length).fill(NaN), dv = new Float64Array(dates.length).fill(NaN);
    let last = NaN;
    for (const b of getBars(s, LOAD_BARS)) {
      const i = at.get(b.date);
      if (i === undefined) continue;
      c[i] = b.close; dv[i] = b.close * b.volume; last = b.close;
    }
    const meta = symbolMeta(s);
    close.push(c); dollarVol.push(dv); lastClose.push(last);
    isStock.push(meta?.kind !== 'etf');
    mcapNow.push(meta?.marketCap ?? null);
  }
  const bench = new Float64Array(spy.map((b) => b.close));
  return { dates, symbols, index: new Map(symbols.map((s, i) => [s, i])), close, dollarVol, bench, isStock, mcapNow, lastClose };
}

function eligible(p: Panel, s: number, r: number): boolean {
  if (!p.isStock[s] || !(p.close[s][r] >= MIN_PRICE)) return false;
  let sum = 0, n = 0;
  for (let i = r - 19; i <= r; i++) { const v = p.dollarVol[s][i]; if (v > 0) { sum += v; n++; } }
  return n >= 15 && sum / n >= MIN_DOLLAR_VOL;
}

// ── Factor definitions ───────────────────────────────────────────────────────

interface FactorDef {
  key: string;
  label: string;
  description: string;
  every: 'month' | 'week';
  longLabel: string;
  shortLabel: string;
  /** Long and short legs formed at session r. */
  form: (p: Panel, r: number) => { long: number[]; short: number[] };
}

const scored = (p: Panel, r: number, f: (s: number) => number | null) =>
  p.symbols.map((_, s) => (eligible(p, s, r) ? f(s) : null));

export const FACTORS: FactorDef[] = [
  {
    key: 'momentum', label: 'Momentum (12-1)', every: 'month',
    description: 'Top vs bottom 10% by 12-month return excluding the latest month. Rebuilt monthly.',
    longLabel: 'Top 10% momentum', shortLabel: 'Bottom 10% momentum',
    form: (p, r) => { const l = pickLegs(scored(p, r, (s) => momentum12_1(p.close[s], r))); return { long: l.high, short: l.low }; },
  },
  {
    key: 'lowvol', label: 'Low vol vs high beta', every: 'month',
    description: 'Lowest 10% by 3-month realized volatility vs highest 10% by 1-year beta to SPY. Rebuilt monthly.',
    longLabel: 'Lowest-vol 10%', shortLabel: 'Highest-beta 10%',
    form: (p, r) => ({
      long: pickLegs(scored(p, r, (s) => realizedVol(p.close[s], r))).low,
      short: pickLegs(scored(p, r, (s) => beta(p.close[s], p.bench, r))).high,
    }),
  },
  {
    key: 'size', label: 'Size: large vs small', every: 'month',
    description: 'Largest vs smallest 10% by market cap (past caps estimated from price). Rebuilt monthly. History flatters small caps: the list was picked by today\'s size, so last year\'s small caps are mostly names that rose into it. Trust the current members and short windows over the 1Y figure.',
    longLabel: 'Largest 10%', shortLabel: 'Smallest 10%',
    form: (p, r) => {
      const l = pickLegs(scored(p, r, (s) => {
        const m = p.mcapNow[s], now = p.lastClose[s], c = p.close[s][r];
        return m && now > 0 && c > 0 ? m * (c / now) : null;
      }));
      return { long: l.high, short: l.low };
    },
  },
  {
    key: 'reversal', label: 'Short-term reversal', every: 'week',
    description: 'Last week\'s 10% biggest losers vs biggest winners (5-session return). Rebuilt weekly.',
    longLabel: 'Last week\'s losers', shortLabel: 'Last week\'s winners',
    form: (p, r) => {
      const l = pickLegs(scored(p, r, (s) => (r >= 5 && p.close[s][r] > 0 && p.close[s][r - 5] > 0 ? p.close[s][r] / p.close[s][r - 5] - 1 : null)));
      return { long: l.low, short: l.high };
    },
  },
];

// ── Themes (user-defined, stored) ────────────────────────────────────────────

export interface Theme { id: number; name: string; symbols: string[] }

export function listThemes(): Theme[] {
  return (getDb().prepare('SELECT id, name, symbols FROM jack_themes ORDER BY name').all() as { id: number; name: string; symbols: string }[])
    .map((t) => ({ id: t.id, name: t.name, symbols: t.symbols.split(/\s+/).filter(Boolean) }));
}

export class ThemeError extends Error {}

export function saveTheme(input: { id?: number; name: string; symbols: string[] }): Theme {
  const name = input.name.trim().slice(0, 60);
  if (!name) throw new ThemeError('name is required');
  const symbols = [...new Set(input.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))].sort();
  if (symbols.length === 0) throw new ThemeError('add at least one symbol');
  const db = getDb();
  try {
    if (input.id) {
      if (db.prepare("UPDATE jack_themes SET name = ?, symbols = ?, updated_at = datetime('now') WHERE id = ?").run(name, symbols.join(' '), input.id).changes === 0) {
        throw new ThemeError('no such theme');
      }
    } else {
      input.id = Number(db.prepare('INSERT INTO jack_themes (name, symbols) VALUES (?, ?)').run(name, symbols.join(' ')).lastInsertRowid);
    }
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw new ThemeError(`a theme named "${name}" already exists`);
    throw err;
  }
  themesVersion++;
  return { id: input.id, name, symbols };
}

export function deleteTheme(id: number): boolean {
  const ok = getDb().prepare('DELETE FROM jack_themes WHERE id = ?').run(id).changes > 0;
  themesVersion++;
  return ok;
}

/** Solar names Nasdaq files under "Semiconductors". */
const SOLAR = new Set(['ENPH', 'FSLR', 'DQ', 'SEDG', 'CSIQ', 'JKS', 'MAXN', 'SPWR', 'ARRY', 'SHLS', 'NOVA', 'RUN']);

/** First run only (never re-seeds after the user deletes them all): a few starting themes. */
export function seedThemes(): void {
  const db = getDb();
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'jack_themes'").get() as { seq: number } | undefined;
  if (seq) return;
  const tracked = new Set(trackedSymbols());
  const byIndustry = (industry: string) => (db.prepare("SELECT symbol FROM jack_symbols WHERE kind = 'stock' AND industry = ?").all(industry) as { symbol: string }[])
    .map((r) => r.symbol).filter((s) => tracked.has(s) && !SOLAR.has(s));
  const seeds: [string, string[]][] = [
    ['Semiconductors', byIndustry('Semiconductors')],
    ['Software', byIndustry('Computer Software: Prepackaged Software')],
    ['Nuclear & uranium', 'CCJ CEG VST TLN OKLO SMR NNE LEU BWXT UEC NXE DNN UUUU'.split(' ')],
    ['Crypto-linked', 'COIN MSTR HOOD MARA RIOT CLSK CORZ IREN CIFR HUT WULF BTDR GLXY CRCL BMNR'.split(' ')],
  ];
  for (const [name, symbols] of seeds) if (symbols.length) saveTheme({ name, symbols });
}

// ── Baskets ──────────────────────────────────────────────────────────────────

export interface BasketMember { symbol: string; today: number | null; m1: number | null }
export interface BasketLeg { label: string; count: number; listId: string | null; returns: Returns; today: number | null; members: BasketMember[] }
export interface Basket {
  key: string;
  kind: 'factor' | 'theme';
  themeId: number | null;
  label: string;
  description: string;
  rebalance: string;
  formedOn: string | null;
  long: BasketLeg;
  short: BasketLeg;
  spread: { returns: Returns; today: number | null };
  series: { dates: string[]; long: number[]; short: number[]; spread: number[] };
}

/** Benchmarks every basket is charted against. */
const REFERENCES = ['QQQ', 'SMH'];

export interface Reference { symbol: string; returns: Returns; today: number | null; series: number[] }

interface Computed {
  key: string;
  baskets: Basket[];
  /** QQQ / SMH over the same sessions as every basket's series. */
  references: Reference[];
  /** Each symbol's close on the asOf session — the base for today's live move. */
  refClose: Map<string, number>;
  /** listId → current members, for the screener. */
  members: Map<string, string[]>;
  asOf: string;
  ms: number;
}

let themesVersion = 0;
let panelCache: { key: string; panel: Panel | null } | null = null;
let computed: Computed | null = null;

function panelKey(): string {
  const last = getBars(RS_BENCHMARK, 1)[0]?.date ?? '';
  return `${last}|${trackedSymbols().length}`;
}

function getPanel(): Panel | null {
  const key = panelKey();
  if (panelCache?.key !== key) panelCache = { key, panel: buildPanel() };
  return panelCache.panel;
}

/** Members with their 1-month return, leaders first (today's move is laid on per request). */
function membersOf(p: Panel, idx: number[]): BasketMember[] {
  const n = p.dates.length;
  return idx.map((s) => {
    const c = p.close[s];
    return { symbol: p.symbols[s], today: null, m1: c[n - 1] > 0 && c[n - 22] > 0 ? c[n - 1] / c[n - 22] - 1 : null };
  }).sort((a, b) => (b.m1 ?? -1e9) - (a.m1 ?? -1e9));
}

function leg(p: Panel, label: string, listId: string | null, daily: number[], idx: number[]): BasketLeg {
  return { label, count: idx.length, listId, returns: returnsOf(daily), today: null, members: membersOf(p, idx) };
}

/**
 * Long minus short as the plain gap between the two baskets' compounded
 * returns (percentage points) — what the chart shows. A daily-rebalanced
 * spread drifts from that gap through volatility drag on the wilder leg.
 */
const gap = (l: Returns, s: Returns): Returns =>
  Object.fromEntries((Object.keys(l) as WindowKey[]).map((k) => [k, l[k] !== null && s[k] !== null ? l[k]! - s[k]! : null])) as Returns;
const gapSeries = (l: number[], s: number[]) => l.map((v, i) => Math.round((v - s[i]) * 100) / 100);

function computeAll(): Computed | null {
  const started = Date.now();
  const p = getPanel();
  if (!p) return null;
  const n = p.dates.length;
  const s0 = n - HISTORY;
  const dates = p.dates.slice(s0);
  const benchDaily = dates.map((_, k) => ret(p.bench, s0 + k)).map((x) => (Number.isFinite(x) ? x : 0));
  const members = new Map<string, string[]>();
  const baskets: Basket[] = [];

  for (const f of FACTORS) {
    const forms = formationIndices(p.dates, f.every, s0 - 1);
    const legs = new Map<number, { long: number[]; short: number[] }>();
    const formAt = (r: number) => { let v = legs.get(r); if (!v) { v = f.form(p, r); legs.set(r, v); } return v; };
    const { long: longDaily, short: shortDaily } = scheduleReturns(p.close, forms, formAt, s0, n);
    const lastForm = forms[forms.length - 1];
    const cur = formAt(lastForm);
    const longId = `factor:${f.key}:long`, shortId = `factor:${f.key}:short`;
    members.set(longId, cur.long.map((s) => p.symbols[s]).sort());
    members.set(shortId, cur.short.map((s) => p.symbols[s]).sort());
    const L = leg(p, f.longLabel, longId, longDaily, cur.long), S = leg(p, f.shortLabel, shortId, shortDaily, cur.short);
    const cumL = cumulative(longDaily), cumS = cumulative(shortDaily);
    baskets.push({
      key: f.key, kind: 'factor', themeId: null, label: f.label, description: f.description,
      rebalance: f.every === 'month' ? 'monthly' : 'weekly', formedOn: p.dates[lastForm],
      long: L, short: S,
      spread: { returns: gap(L.returns, S.returns), today: null },
      series: { dates, long: cumL, short: cumS, spread: gapSeries(cumL, cumS) },
    });
  }

  const benchLeg: BasketLeg = { label: 'SPY', count: 1, listId: null, returns: returnsOf(benchDaily), today: null, members: [] };
  for (const th of listThemes()) {
    const idx = th.symbols.map((s) => p.index.get(s)).filter((i): i is number => i !== undefined);
    const daily: number[] = [];
    for (let t = s0; t < n; t++) daily.push(meanReturn(p.close, idx, t));
    const listId = `theme:${th.id}`;
    members.set(listId, idx.map((s) => p.symbols[s]).sort());
    const L = leg(p, th.name, listId, daily, idx);
    const cumL = cumulative(daily), cumB = cumulative(benchDaily);
    const missing = th.symbols.length - idx.length;
    baskets.push({
      key: listId, kind: 'theme', themeId: th.id, label: th.name,
      description: `${idx.length} names, equal weight, vs SPY${missing ? ` (${missing} without price history yet)` : ''}.`,
      rebalance: 'daily (equal weight)', formedOn: null,
      long: L, short: benchLeg,
      spread: { returns: gap(L.returns, benchLeg.returns), today: null },
      series: { dates, long: cumL, short: cumB, spread: gapSeries(cumL, cumB) },
    });
  }
  const at = new Map(dates.map((d, k) => [d, k]));
  const references = REFERENCES.map((symbol): Reference & { lastClose: number } => {
    // Aligned to the basket sessions; a missing bar carries the prior close (0% that day).
    const bars = getBars(symbol, HISTORY + 5);
    const closes = new Array<number>(dates.length).fill(NaN);
    for (const bar of bars) { const k = at.get(bar.date); if (k !== undefined) closes[k] = bar.close; }
    const prior = bars.filter((bar) => bar.date < dates[0]).pop()?.close ?? NaN;
    let last = prior;
    const daily = closes.map((c) => { if (!(c > 0)) return 0; const r = last > 0 ? c / last - 1 : 0; last = c; return r; });
    return { symbol, returns: returnsOf(daily), today: null, series: cumulative(daily), lastClose: closes[closes.length - 1] };
  });
  const refClose = new Map<string, number>();
  p.symbols.forEach((s, k) => { if (p.close[k][n - 1] > 0) refClose.set(s, p.close[k][n - 1]); });
  refClose.set(RS_BENCHMARK, p.bench[n - 1]);
  for (const r of references) if (r.lastClose > 0) refClose.set(r.symbol, r.lastClose);
  return {
    key: '', baskets, references: references.map(({ lastClose: _, ...r }) => r), refClose, members, asOf: p.dates[n - 1], ms: Date.now() - started,
  };
}

/** The heavy part — panel, formations, daily series — cached per completed session, universe size and theme edits. */
function current(): Computed | null {
  const key = `${panelKey()}|${themesVersion}`;
  if (computed?.key !== key) {
    const c = computeAll();
    computed = c ? { ...c, key } : null;
  }
  return computed;
}

/**
 * Today's live figures from the polled quotes, laid over a copy of the cached
 * baskets. Null until today's session has quotes, and once today's completed
 * bar is in the series (its return is then the 1D figure).
 */
/**
 * Today's move for a symbol: its latest quote vs its close on the asOf
 * session (from the bar cache, like the screener's 1D). TradeStation's own
 * PreviousClose field stops meaning yesterday's close after the bell.
 * Null until today has a quote, and once today's bar is in the series.
 */
function liveMove(c: Computed): (s: string) => number | null {
  const today = etClock().ymd;
  const live = c.asOf < today;
  return (s: string) => {
    const q = getQuote(s), base = c.refClose.get(s);
    return live && q && q.tradeDate === today && base && q.last > 0 ? q.last / base - 1 : null;
  };
}

function withLive(c: Computed): Basket[] {
  const move = liveMove(c);
  const avg = (xs: (number | null)[]) => {
    const v = xs.filter((x): x is number => x !== null);
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const legLive = (l: BasketLeg, symbols: string[]): BasketLeg => {
    const members = l.members.map((m) => ({ ...m, today: move(m.symbol) }));
    return { ...l, members, today: avg(symbols.map(move)) };
  };
  return c.baskets.map((b) => {
    const long = legLive(b.long, b.long.members.map((m) => m.symbol));
    const short = legLive(b.short, b.kind === 'theme' ? [RS_BENCHMARK] : b.short.members.map((m) => m.symbol));
    return { ...b, long, short, spread: { ...b.spread, today: long.today !== null && short.today !== null ? long.today - short.today : null } };
  });
}

export function factorBaskets(): { asOf: string | null; computeMs: number; baskets: Basket[]; references: Reference[] } {
  const c = current();
  if (!c) return { asOf: null, computeMs: 0, baskets: [], references: [] };
  const move = liveMove(c);
  const references = c.references.map((r) => ({ ...r, today: move(r.symbol) }));
  return { asOf: c.asOf, computeMs: c.ms, baskets: withLive(c), references };
}

/** Current members of a factor leg (`factor:<key>:long|short`) or theme (`theme:<id>`). */
export function basketSymbols(listId: string): string[] {
  return current()?.members.get(listId) ?? [];
}

export interface BasketList { id: string; label: string; count: number; description: string; kind: 'factor' | 'theme' }

export function basketLists(): BasketList[] {
  const c = current();
  if (!c) return [];
  return c.baskets.flatMap((b): BasketList[] => (b.kind === 'factor'
    ? [b.long, b.short].map((l) => ({ id: l.listId!, label: `${b.label}: ${l.label}`, count: l.count, description: b.description, kind: 'factor' }))
    : [{ id: b.long.listId!, label: b.label, count: b.long.count, description: b.description, kind: 'theme' }]));
}
