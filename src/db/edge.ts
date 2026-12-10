/**
 * Edge finder: real-money round trips sliced by their automatic context
 * (trip-context.ts) — when you entered, what you'd just done, what the chart
 * and market looked like, which signals were on the name. Every dimension
 * maps a trip to one or more bucket labels; the report gives expectancy per
 * bucket, the biggest leaks and edges across every dimension, and the trips
 * behind the current slice. Filters AND together and drill into any bucket.
 *
 * Only readings known at entry are ranked. Holding period and re-entry are
 * outcomes — a trade that worked gets held, one that failed gets cut — so a
 * "5–19 days" edge says the entries worked, not that holding longer would
 * have; those dimensions stay browsable but never rank. So are the exit
 * dimensions (exit-review.ts: the best move while held, how much of it was
 * kept, what the name did after the exit): they describe how trades ended.
 */
import { getRoundTrips, statsFor, RoundTrip, SetupStats } from './round-trips';
import { attachContexts, tripContexts, ContextCoverage, Session, TripContext } from './trip-context';
import { exitReadings, summarize, type ExitReading, type ExitSummary } from './exit-review';

export type CtxTrip = RoundTrip & { context: TripContext | null; exit?: ExitReading | null };

export interface EdgeDim {
  key: string;
  label: string;
  group: 'Trade' | 'Behavior' | 'Chart' | 'Market' | 'Signals' | 'Exit';
  /** Fixed bucket order; buckets not listed sort by count after these. */
  order?: string[];
  /** Overlapping buckets (a trip can sit in several). */
  multi?: boolean;
  /**
   * Decided after entry, mostly by how the trade went (winners get held,
   * losers get cut; a re-entry trip holds the stop-out before it). Shown as
   * a description of outcomes, never ranked as a leak or an edge.
   */
  outcome?: boolean;
  values: (t: CtxTrip) => string[];
}

/** Buckets that mean "no data", kept out of leaks/edges. */
export const NA = {
  time: 'no fill times',
  bars: 'no daily bars',
  ideas: 'before first scan',
  screens: 'no screen data',
  flow: 'before the feed',
  unknown: 'unknown',
  sameSession: 'same session (no exit review)',
  mismatch: 'bars off (split?)',
  noDollars: 'no $ estimate',
  pending: 'under 20 sessions since exit',
  noPeers: 'no peers (futures)',
} as const;
const NA_VALUES = new Set<string>(Object.values(NA));

const SESSION_LABEL: Record<Session, string> = {
  pre: 'pre-market', open: '9:30–10:00', morning: '10:00–11:30', midday: '11:30–2:00',
  afternoon: '2:00–3:30', close: '3:30–4:00', after: 'after hours',
};

const k = (n: number) => `$${(n / 1000).toFixed(n % 1000 === 0 ? 0 : 1)}k`;

/** The "no data" bucket for a trip the exit review can't read, else null. */
function exitNa(t: CtxTrip): string | null {
  const x = t.exit;
  if (!x) return NA.unknown;
  if (x.status === 'same-session') return NA.sameSession;
  if (x.status === 'no-bars') return NA.bars;
  if (x.status === 'price-mismatch') return NA.mismatch;
  return null;
}
const DOWN_SMALL = 2_500;
const DOWN_BIG = 10_000;

export const DIMS: EdgeDim[] = [
  {
    key: 'hold', label: 'Holding period', group: 'Trade', outcome: true,
    order: ['< 1 day', '1–4 days', '5–19 days', '20+ days'],
    values: (t) => [t.daysHeld < 1 ? '< 1 day' : t.daysHeld < 5 ? '1–4 days' : t.daysHeld < 20 ? '5–19 days' : '20+ days'],
  },
  { key: 'asset', label: 'Asset type', group: 'Trade', order: ['equity', 'option', 'future'], values: (t) => [t.assetType] },
  { key: 'account', label: 'Account', group: 'Trade', values: (t) => [t.accountTag] },
  { key: 'side', label: 'Direction', group: 'Trade', order: ['bullish', 'bearish'], values: (t) => [t.context?.bias ?? NA.unknown] },
  {
    key: 'weekday', label: 'Weekday', group: 'Trade', order: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
    values: (t) => [t.context?.weekday ?? NA.unknown],
  },
  {
    key: 'session', label: 'Time of entry (ET)', group: 'Behavior',
    order: Object.values(SESSION_LABEL),
    values: (t) => [t.context?.session ? SESSION_LABEL[t.context.session] : NA.time],
  },
  {
    key: 'afterLoss', label: 'After a losing close', group: 'Behavior',
    order: ['≤ 30 min after a loss', 'not after a loss'],
    values: (t) => [t.context?.afterLoss == null ? NA.time : t.context.afterLoss ? '≤ 30 min after a loss' : 'not after a loss'],
  },
  {
    key: 'reentry', label: 'Re-entered after a stop-out', group: 'Behavior', outcome: true,
    order: ['re-entered after its own loss', 'no re-entry after a loss'],
    values: (t) => [t.context?.reentryAfterLoss == null ? NA.time : t.context.reentryAfterLoss ? 're-entered after its own loss' : 'no re-entry after a loss'],
  },
  {
    key: 'entryOfDay', label: 'Entry # of the day', group: 'Behavior',
    order: ['1st', '2nd', '3rd', '4th–6th', '7th–10th', '11th+'],
    values: (t) => {
      const n = t.context?.entryOfDay;
      if (n == null) return [NA.time];
      return [n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n <= 6 ? '4th–6th' : n <= 10 ? '7th–10th' : '11th+'];
    },
  },
  {
    key: 'dayPnl', label: 'Day P&L at entry', group: 'Behavior',
    order: ['nothing closed yet', 'up or flat', `down < ${k(DOWN_SMALL)}`, `down ${k(DOWN_SMALL)}–${k(DOWN_BIG)}`, `down > ${k(DOWN_BIG)}`],
    values: (t) => {
      const c = t.context;
      if (!c || c.closesBefore == null || c.dayPnlAtEntry == null) return [NA.time];
      if (c.closesBefore === 0) return ['nothing closed yet'];
      const p = c.dayPnlAtEntry;
      return [p >= 0 ? 'up or flat' : p > -DOWN_SMALL ? `down < ${k(DOWN_SMALL)}` : p > -DOWN_BIG ? `down ${k(DOWN_SMALL)}–${k(DOWN_BIG)}` : `down > ${k(DOWN_BIG)}`];
    },
  },
  {
    key: 'size', label: 'Size vs usual', group: 'Behavior',
    order: ['< 0.5× usual', '0.5–1.5× usual', '1.5–3× usual', '> 3× usual'],
    values: (t) => {
      const r = t.context?.sizeVsUsual;
      if (r == null) return [NA.time];
      return [r < 0.5 ? '< 0.5× usual' : r <= 1.5 ? '0.5–1.5× usual' : r <= 3 ? '1.5–3× usual' : '> 3× usual'];
    },
  },
  {
    key: 'pattern', label: 'Chart pattern', group: 'Chart',
    order: ['breakout', 'pullback', 'trend', 'extended', 'counter-trend', 'choppy'],
    values: (t) => [t.context?.chart?.pattern ?? NA.bars],
  },
  {
    key: 'trend', label: 'Trend (50/200-day)', group: 'Chart',
    order: ['with trend', 'mixed trend', 'against trend'],
    values: (t) => {
      const w = t.context?.chart?.withTrend;
      return [w == null ? NA.bars : w === 'with' ? 'with trend' : w === 'against' ? 'against trend' : 'mixed trend'];
    },
  },
  {
    key: 'extension', label: 'Distance from 10 EMA', group: 'Chart',
    order: ['wrong side of 10 EMA', 'at 10 EMA (±0.5 ATR)', '0.5–2 ATR extended', '> 2 ATR extended'],
    values: (t) => {
      const x = t.context?.chart?.extensionAtr;
      if (x == null) return [NA.bars];
      return [x < -0.5 ? 'wrong side of 10 EMA' : x <= 0.5 ? 'at 10 EMA (±0.5 ATR)' : x <= 2 ? '0.5–2 ATR extended' : '> 2 ATR extended'];
    },
  },
  {
    key: 'gap', label: 'Entry-day gap', group: 'Chart',
    order: ['gap ≥ 2% your way', 'no gap (< 2%)', 'gap ≥ 2% against you', 'entered pre-market'],
    values: (t) => {
      const c = t.context;
      if (!c?.chart) return [NA.bars];
      if (c.entryEt && c.entryEt.minutes < 9 * 60 + 30) return ['entered pre-market'];
      const g = c.chart.gapPct;
      if (g == null) return [NA.bars];
      return [g >= 2 ? 'gap ≥ 2% your way' : g <= -2 ? 'gap ≥ 2% against you' : 'no gap (< 2%)'];
    },
  },
  {
    key: 'rs', label: 'RS vs SPY (20d, your way)', group: 'Chart',
    order: ['leading by > 5 pts', 'within 5 pts', 'lagging by > 5 pts'],
    values: (t) => {
      const r = t.context?.chart?.rsVsSpy;
      if (r == null) return [NA.bars];
      return [r > 5 ? 'leading by > 5 pts' : r < -5 ? 'lagging by > 5 pts' : 'within 5 pts'];
    },
  },
  {
    key: 'spy', label: 'SPY vs 50-day', group: 'Market',
    order: ['SPY above 50-day', 'SPY below 50-day'],
    values: (t) => {
      const a = t.context?.market?.spyAbove50;
      return [a == null ? NA.bars : a ? 'SPY above 50-day' : 'SPY below 50-day'];
    },
  },
  {
    key: 'vix', label: 'VIX', group: 'Market',
    order: ['VIX < 15', 'VIX 15–20', 'VIX 20–25', 'VIX 25+'],
    values: (t) => {
      const v = t.context?.market?.vix;
      if (v == null) return [NA.bars];
      return [v < 15 ? 'VIX < 15' : v < 20 ? 'VIX 15–20' : v < 25 ? 'VIX 20–25' : 'VIX 25+'];
    },
  },
  {
    key: 'idea', label: 'Idea Engine (7d before)', group: 'Signals',
    values: (t) => {
      const c = t.context;
      if (!c?.ideaCovered) return [NA.ideas];
      return [c.idea ? `hit: ${c.idea.setupName}` : 'no hit'];
    },
  },
  {
    key: 'screens', label: 'JACK screens', group: 'Signals', multi: true,
    values: (t) => {
      const s = t.context?.screens;
      if (s == null) return [NA.screens];
      return s.length ? s : ['in no screen'];
    },
  },
  {
    key: 'flow', label: 'Tweet-feed flow (48h before)', group: 'Signals',
    order: ['flow your way', 'flow against you', 'no flow'],
    values: (t) => {
      const c = t.context;
      if (!c?.flowCovered) return [NA.flow];
      if (!c.flow) return ['no flow'];
      if (!c.bias) return ['flow your way'];
      return [(c.flow.direction === 'bullish') === (c.bias === 'bullish') ? 'flow your way' : 'flow against you'];
    },
  },
  {
    key: 'mfe', label: 'Best move while held (MFE)', group: 'Exit', outcome: true,
    order: ['< 2%', '2–5%', '5–10%', '10–25%', '25%+'],
    values: (t) => {
      const na = exitNa(t);
      if (na) return [na];
      const m = t.exit!.mfePct ?? 0;
      return [m < 2 ? '< 2%' : m < 5 ? '2–5%' : m < 10 ? '5–10%' : m < 25 ? '10–25%' : '25%+'];
    },
  },
  {
    key: 'kept', label: 'Kept of the best', group: 'Exit', outcome: true,
    order: ['kept ≥ 50%', 'kept 0–50%', 'up, closed red', 'never up'],
    values: (t) => {
      const na = exitNa(t);
      if (na) return [na];
      const { mfeDollars: m, realized: r } = t.exit!;
      if (m == null) return [NA.noDollars];
      if (!(m > 0)) return ['never up'];
      return [r < 0 ? 'up, closed red' : r >= 0.5 * m ? 'kept ≥ 50%' : 'kept 0–50%'];
    },
  },
  {
    key: 'afterExit', label: 'After exit (20 sessions vs peers)', group: 'Exit', outcome: true,
    order: ['ran on (top decile)', 'above peers', 'below peers', 'fell (bottom decile)'],
    values: (t) => {
      const na = exitNa(t);
      if (na) return [na];
      const a = t.exit!.after20;
      return [a.status === 'ran' ? 'ran on (top decile)' : a.status === 'above' ? 'above peers' : a.status === 'below' ? 'below peers'
        : a.status === 'fell' ? 'fell (bottom decile)' : a.status === 'pending' ? NA.pending : a.status === 'no-bars' ? NA.bars : NA.noPeers];
    },
  },
];

const DIM_BY_KEY = new Map(DIMS.map((d) => [d.key, d]));

export interface EdgeFilter { dim: string; value: string }
export interface EdgeBucket extends SetupStats { value: string; na: boolean }
export interface EdgeCell extends SetupStats { dim: string; dimLabel: string; value: string }

export interface EdgeReport {
  year: number;
  dims: { key: string; label: string; group: EdgeDim['group']; multi: boolean; outcome: boolean }[];
  filters: EdgeFilter[];
  minN: number;
  /** All trips this year, then the filtered slice. */
  total: SetupStats;
  slice: SetupStats;
  dim: string;
  buckets: EdgeBucket[];
  leaks: EdgeCell[];
  edges: EdgeCell[];
  /** The re-entry lots alone, over the slice's re-entry trips: what re-entering itself made. */
  reentries: { trips: number; pnl: number; wins: number };
  /** The slice's trips with the largest P&L either way. */
  trips: CtxTrip[];
  coverage: ContextCoverage;
  /** The exit review over the slice's carried trips (exit-review.ts). */
  exits: {
    summary: ExitSummary;
    /** Largest MFE $ − realized. */
    worstGivebacks: ExitReading[];
    /** Up 20 sessions after the exit and in the top decile of same-volatility peers. */
    soldThenRan: ExitReading[];
  };
}

const matches = (t: CtxTrip, filters: EdgeFilter[]) =>
  filters.every((f) => DIM_BY_KEY.get(f.dim)?.values(t).includes(f.value) ?? true);

function bucketsFor(dim: EdgeDim, trips: CtxTrip[]): EdgeBucket[] {
  const by = new Map<string, CtxTrip[]>();
  for (const t of trips) for (const v of new Set(dim.values(t))) (by.get(v) ?? by.set(v, []).get(v)!).push(t);
  const order = dim.order ?? [];
  const rank = (v: string) => (NA_VALUES.has(v) ? 2 : order.includes(v) ? 0 : 1);
  return [...by.entries()]
    .map(([v, ts]) => ({ ...statsFor(v, ts), value: v, na: NA_VALUES.has(v) }))
    .sort((a, b) => rank(a.value) - rank(b.value)
      || (rank(a.value) === 0 ? order.indexOf(a.value) - order.indexOf(b.value) : b.n - a.n || a.value.localeCompare(b.value)));
}

/** The report over already-contextualized trips (pure; the route feeds it the year's trips). */
export function edgeFrom(all: CtxTrip[], opts: { year: number; dim?: string; filters?: EdgeFilter[]; minN?: number; coverage: ContextCoverage; tripLimit?: number }): EdgeReport {
  const filters = (opts.filters ?? []).filter((f) => DIM_BY_KEY.has(f.dim));
  const minN = Math.max(1, opts.minN ?? 15);
  const dimKey = opts.dim && DIM_BY_KEY.has(opts.dim) ? opts.dim : 'session';
  const slice = all.filter((t) => matches(t, filters));
  const filtered = new Set(filters.map((f) => f.dim));

  const cells: EdgeCell[] = [];
  for (const d of DIMS) {
    if (filtered.has(d.key) || d.outcome) continue;
    for (const b of bucketsFor(d, slice)) {
      // A bucket holding the whole slice says nothing about where the money went.
      if (b.na || b.n < minN || (!d.multi && b.n === slice.length)) continue;
      cells.push({ ...b, dim: d.key, dimLabel: d.label });
    }
  }
  const leaks = cells.filter((c) => c.pnl < 0).sort((a, b) => a.pnl - b.pnl).slice(0, 6);
  const edges = cells.filter((c) => c.pnl > 0).sort((a, b) => b.pnl - a.pnl).slice(0, 6);
  const re = slice.filter((t) => t.context?.reentryAfterLoss);

  return {
    year: opts.year,
    dims: DIMS.map((d) => ({ key: d.key, label: d.label, group: d.group, multi: !!d.multi, outcome: !!d.outcome })),
    filters, minN,
    total: statsFor('all', all),
    slice: statsFor('slice', slice),
    dim: dimKey,
    buckets: bucketsFor(DIM_BY_KEY.get(dimKey)!, slice),
    leaks, edges,
    reentries: {
      trips: re.length,
      pnl: re.reduce((s, t) => s + (t.context?.reentryPnl ?? 0), 0),
      wins: re.filter((t) => (t.context?.reentryPnl ?? 0) > 0).length,
    },
    trips: [...slice].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl)).slice(0, opts.tripLimit ?? 40),
    coverage: opts.coverage,
    exits: exitsOf(slice),
  };
}

function exitsOf(slice: CtxTrip[]): EdgeReport['exits'] {
  const xs = slice.map((t) => t.exit).filter((x): x is ExitReading => !!x);
  const ok = xs.filter((x) => x.carried && x.status === 'ok');
  return {
    summary: summarize(xs, slice.length),
    worstGivebacks: ok.filter((x) => x.giveback != null).sort((a, b) => (b.giveback ?? 0) - (a.giveback ?? 0)).slice(0, 5),
    soldThenRan: ok.filter((x) => x.after20.status === 'ran').sort((a, b) => (b.after20.move ?? 0) - (a.after20.move ?? 0)).slice(0, 5),
  };
}

export function getEdgeReport(opts: { year?: number; dim?: string; filters?: EdgeFilter[]; minN?: number }): EdgeReport {
  const year = opts.year ?? new Date().getFullYear();
  const { trips } = getRoundTrips({ year, page: 1, pageSize: 1_000_000 });
  const { coverage } = tripContexts(year);
  const { readings } = exitReadings(year);
  const withExits = attachContexts(trips, year).map((t) => Object.assign(t, { exit: readings.get(t.key) ?? null }));
  return edgeFrom(withExits, { ...opts, year, coverage });
}
