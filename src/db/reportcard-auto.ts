/**
 * Report Card auto-fill + trends. The journal used to ask the trader to type
 * P&L, trade counts and wins/losses that closed_trades and the daily
 * snapshots already hold; this computes them, and turns the accumulated
 * entries into "does discipline predict results" tables.
 */
import { getDb } from './schema';
import { getBars, latestBarDate } from './ideas';
import { refreshBars } from '../ideas/bars';

export interface AutoStats {
  date: string;
  trades: {
    grossPnl: number;
    lots: number;
    wins: number;
    losses: number;
    largestWinner: number | null;
    largestLoser: number | null;
    intradayPnl: number;
    intradayLots: number;
    bySymbol: { symbol: string; pnl: number; lots: number }[];
  };
  nav: { dayPnl: number | null; totalValue: number | null };
  market: {
    spyDirection: 'up' | 'flat' | 'down' | null;
    qqqDirection: 'up' | 'flat' | 'down' | null;
    spyChangePct: number | null;
    qqqChangePct: number | null;
    vixLevel: number | null;
  };
}

function direction(pct: number | null): 'up' | 'flat' | 'down' | null {
  if (pct == null) return null;
  if (pct > 0.25) return 'up';
  if (pct < -0.25) return 'down';
  return 'flat';
}

/** Close-over-close % change for `symbol` on `date` from the idea bar cache; null if absent. */
function changeOn(symbol: string, date: string): { pct: number | null; close: number | null } {
  const bars = getBars(symbol, 600);
  const i = bars.findIndex((b) => b.date === date);
  if (i < 0) return { pct: null, close: null };
  const prev = bars[i - 1];
  const cur = bars[i];
  if (!prev || !cur || !prev.close) return { pct: null, close: cur?.close ?? null };
  return { pct: ((cur.close - prev.close) / prev.close) * 100, close: cur.close };
}

const MARKET_SYMBOLS = ['SPY', 'QQQ', '$VIX.X'];
let lastMarketRefresh = 0;

/** Ensure SPY/QQQ/VIX bars are current (cheap when already fresh; fails soft). */
export async function ensureMarketBars(): Promise<void> {
  if (Date.now() - lastMarketRefresh < 10 * 60_000) return;
  lastMarketRefresh = Date.now();
  try {
    await refreshBars(MARKET_SYMBOLS);
  } catch (err) {
    console.warn('[reportcard-auto] market bars refresh failed:', String(err));
  }
}

export function computeAutoStats(date: string): AutoStats {
  const db = getDb();

  const t = db.prepare(`
    SELECT COALESCE(SUM(realized_pnl), 0) AS gross,
           COUNT(*) AS lots,
           SUM(realized_pnl > 0) AS wins,
           SUM(realized_pnl < 0) AS losses,
           MAX(realized_pnl) AS best,
           MIN(realized_pnl) AS worst,
           COALESCE(SUM(CASE WHEN open_date IS NOT NULL AND date(open_date) = date(close_date) THEN realized_pnl END), 0) AS intraday,
           SUM(open_date IS NOT NULL AND date(open_date) = date(close_date)) AS intraday_lots
      FROM closed_trades WHERE date(close_date) = ?
  `).get(date) as { gross: number; lots: number; wins: number; losses: number; best: number | null; worst: number | null; intraday: number; intraday_lots: number };

  const bySymbol = db.prepare(`
    SELECT symbol, SUM(realized_pnl) AS pnl, COUNT(*) AS lots
      FROM closed_trades WHERE date(close_date) = ?
     GROUP BY symbol ORDER BY ABS(SUM(realized_pnl)) DESC LIMIT 8
  `).all(date) as { symbol: string; pnl: number; lots: number }[];

  const snap = db.prepare('SELECT day_pnl, total_value FROM portfolio_snapshots WHERE date = ?').get(date) as
    { day_pnl: number; total_value: number } | undefined;

  const spy = changeOn('SPY', date);
  const qqq = changeOn('QQQ', date);
  const vix = changeOn('$VIX.X', date);

  return {
    date,
    trades: {
      grossPnl: t.gross,
      lots: t.lots,
      wins: t.wins ?? 0,
      losses: t.losses ?? 0,
      largestWinner: t.best != null && t.best > 0 ? t.best : null,
      largestLoser: t.worst != null && t.worst < 0 ? t.worst : null,
      intradayPnl: t.intraday,
      intradayLots: t.intraday_lots ?? 0,
      bySymbol,
    },
    nav: { dayPnl: snap?.day_pnl ?? null, totalValue: snap?.total_value ?? null },
    market: {
      spyDirection: direction(spy.pct),
      qqqDirection: direction(qqq.pct),
      spyChangePct: spy.pct,
      qqqChangePct: qqq.pct,
      vixLevel: vix.close,
    },
  };
}

// ── Trends ──

export interface TrendPoint {
  date: string;
  disciplineAvg: number | null;
  discipline: { plan: number | null; risk: number | null; emotion: number | null; patience: number | null; process: number | null };
  setupGrade: string | null;
  inEdge: string | null;
  regime: string | null;
  tags: { id: number; name: string; kind: 'good' | 'bad' }[];
  realized: number;          // closed_trades realized that day
  lots: number;
  intradayPnl: number;
  navDayPnl: number | null;  // portfolio snapshot day P&L
  nextNavDayPnl: number | null;
  journaledPnl: number | null; // what the trader typed (kept for comparison)
}

export interface TrendBucket { key: string; n: number; avgNav: number | null; avgRealized: number; sumRealized: number; winDays: number; }

export interface TrendsData {
  points: TrendPoint[];
  byDiscipline: TrendBucket[];
  byTag: (TrendBucket & { kind: 'good' | 'bad' })[];
  byGrade: TrendBucket[];
  byEdge: TrendBucket[];
  byRegime: TrendBucket[];
  byDimension: { dimension: string; high: TrendBucket; low: TrendBucket }[];
  correlation: { disciplineVsNav: number | null; disciplineVsRealized: number | null; n: number };
  journalCoverage: { tradingDays: number; journaled: number; missingDates: string[] };
}

function bucketize<T>(items: T[], key: (t: T) => string | null, nav: (t: T) => number | null, realized: (t: T) => number): TrendBucket[] {
  const map = new Map<string, { n: number; navSum: number; navN: number; rSum: number; winDays: number }>();
  for (const it of items) {
    const k = key(it);
    if (k == null) continue;
    const cur = map.get(k) ?? { n: 0, navSum: 0, navN: 0, rSum: 0, winDays: 0 };
    cur.n += 1;
    const nv = nav(it);
    if (nv != null) { cur.navSum += nv; cur.navN += 1; if (nv > 0) cur.winDays += 1; }
    cur.rSum += realized(it);
    map.set(k, cur);
  }
  return [...map.entries()].map(([k, v]) => ({
    key: k, n: v.n, avgNav: v.navN > 0 ? v.navSum / v.navN : null, avgRealized: v.rSum / v.n, sumRealized: v.rSum, winDays: v.winDays,
  }));
}

function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 4) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

export function computeTrends(): TrendsData {
  const db = getDb();
  const entries = db.prepare('SELECT * FROM rc_entries ORDER BY date').all() as Record<string, unknown>[];
  const tagRows = db.prepare(`
    SELECT et.entry_id, t.id, t.name, t.kind FROM rc_entry_tags et JOIN rc_tags t ON t.id = et.tag_id
  `).all() as { entry_id: number; id: number; name: string; kind: 'good' | 'bad' }[];
  const tagsByEntry = new Map<number, { id: number; name: string; kind: 'good' | 'bad' }[]>();
  for (const r of tagRows) {
    const list = tagsByEntry.get(r.entry_id) ?? [];
    list.push({ id: r.id, name: r.name, kind: r.kind });
    tagsByEntry.set(r.entry_id, list);
  }

  const realizedByDate = new Map<string, { pnl: number; lots: number; intraday: number }>();
  for (const r of db.prepare(`
    SELECT date(close_date) AS d, SUM(realized_pnl) AS pnl, COUNT(*) AS lots,
           COALESCE(SUM(CASE WHEN open_date IS NOT NULL AND date(open_date) = date(close_date) THEN realized_pnl END), 0) AS intraday
      FROM closed_trades GROUP BY d
  `).all() as { d: string; pnl: number; lots: number; intraday: number }[]) {
    realizedByDate.set(r.d, { pnl: r.pnl, lots: r.lots, intraday: r.intraday });
  }

  const snaps = db.prepare('SELECT date, day_pnl FROM portfolio_snapshots ORDER BY date').all() as { date: string; day_pnl: number }[];
  const navByDate = new Map(snaps.map((s) => [s.date, s.day_pnl]));
  const nextNav = new Map<string, number>();
  for (let i = 0; i + 1 < snaps.length; i++) nextNav.set(snaps[i].date, snaps[i + 1].day_pnl);

  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

  const points: TrendPoint[] = entries.map((e) => {
    const d = e.date as string;
    const disc = {
      plan: num(e.discipline_plan), risk: num(e.discipline_risk), emotion: num(e.discipline_emotion),
      patience: num(e.discipline_patience), process: num(e.discipline_process),
    };
    const vals = Object.values(disc).filter((v): v is number => v != null);
    const r = realizedByDate.get(d);
    return {
      date: d,
      disciplineAvg: vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null,
      discipline: disc,
      setupGrade: str(e.setup_grade),
      inEdge: str(e.in_edge),
      regime: str(e.market_regime),
      tags: tagsByEntry.get(e.id as number) ?? [],
      realized: r?.pnl ?? 0,
      lots: r?.lots ?? 0,
      intradayPnl: r?.intraday ?? 0,
      navDayPnl: navByDate.get(d) ?? null,
      nextNavDayPnl: nextNav.get(d) ?? null,
      journaledPnl: num(e.gross_pnl),
    };
  });

  const discBucket = (p: TrendPoint): string | null =>
    p.disciplineAvg == null ? null : p.disciplineAvg >= 4 ? '4–5 (disciplined)' : p.disciplineAvg >= 3 ? '3–4' : '< 3 (sloppy)';
  const nav = (p: TrendPoint) => p.navDayPnl;
  const realized = (p: TrendPoint) => p.realized;

  const byTagMap = new Map<string, { kind: 'good' | 'bad'; pts: TrendPoint[] }>();
  for (const p of points) for (const t of p.tags) {
    const cur = byTagMap.get(t.name) ?? { kind: t.kind, pts: [] };
    cur.pts.push(p); byTagMap.set(t.name, cur);
  }
  const byTag = [...byTagMap.entries()].map(([name, v]) => {
    const [b] = bucketize(v.pts, () => name, nav, realized);
    return { ...b, kind: v.kind };
  }).sort((a, b) => (b.avgNav ?? 0) - (a.avgNav ?? 0));

  const byDimension = (['plan', 'risk', 'emotion', 'patience', 'process'] as const).map((dim) => {
    const hi = points.filter((p) => (p.discipline[dim] ?? 0) >= 4);
    const lo = points.filter((p) => p.discipline[dim] != null && (p.discipline[dim] as number) <= 2);
    const mk = (pts: TrendPoint[], key: string): TrendBucket =>
      bucketize(pts, () => key, nav, realized)[0] ?? { key, n: 0, avgNav: null, avgRealized: 0, sumRealized: 0, winDays: 0 };
    return { dimension: dim, high: mk(hi, '≥4'), low: mk(lo, '≤2') };
  });

  const paired = points.filter((p) => p.disciplineAvg != null && p.navDayPnl != null);
  const pairedR = points.filter((p) => p.disciplineAvg != null);

  const tradingDays = [...realizedByDate.keys()].filter((d) => d >= (points[0]?.date ?? d));
  const journaled = new Set(points.map((p) => p.date));
  const missing = tradingDays.filter((d) => !journaled.has(d)).sort().slice(-20);

  return {
    points: [...points].reverse(),
    byDiscipline: bucketize(points, discBucket, nav, realized).sort((a, b) => a.key.localeCompare(b.key)),
    byTag,
    byGrade: bucketize(points, (p) => p.setupGrade, nav, realized).sort((a, b) => a.key.localeCompare(b.key)),
    byEdge: bucketize(points, (p) => p.inEdge, nav, realized),
    byRegime: bucketize(points, (p) => p.regime, nav, realized),
    byDimension,
    correlation: {
      disciplineVsNav: pearson(paired.map((p) => p.disciplineAvg as number), paired.map((p) => p.navDayPnl as number)),
      disciplineVsRealized: pearson(pairedR.map((p) => p.disciplineAvg as number), pairedR.map((p) => p.realized)),
      n: paired.length,
    },
    journalCoverage: { tradingDays: tradingDays.length, journaled: points.length, missingDates: missing },
  };
}
