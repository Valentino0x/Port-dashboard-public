/**
 * Tracked-universe breadth: the share of the Idea Engine universe's stocks
 * (`idea_universe` ∩ `jack_symbols.kind = 'stock'`, ETFs left out) closing
 * above their 20- and 200-day SMA, per session, from `idea_bars`. TradeStation
 * has no NYSE "% above moving average" series, so this is the substitute,
 * labelled as such: it's today's ~2,000 names (survivor-biased — stocks that
 * fell out of the universe or delisted aren't in it), with bars from 2021-08,
 * so % above the 200-day starts mid-2022. A session counts only with at least
 * MIN_NAMES eligible stocks. idea_bars moves when the 8 PM idea scan runs, so
 * readings lag the close until then.
 *
 * ~2,000 symbols × ~1,300 bars: read one symbol at a time, yielding to the
 * event loop between batches, and cached until the universe's own newest bar
 * date, the count of names on it, or the universe's size changes — or a split
 * heal rewrites one of its stocks' older bars (idea_bar_heals), which moves neither.
 */
import { getDb } from '../db/schema';
import type { BreadthPoint } from './math';

export const MIN_NAMES = 500;
const YIELD_EVERY = 40;

interface Cached { key: string; points: BreadthPoint[] }
let cached: Cached | null = null;
let running: Promise<BreadthPoint[]> | null = null;

const UNIVERSE = `
  SELECT u.ticker FROM idea_universe u JOIN jack_symbols s ON s.symbol = u.ticker AND s.kind = 'stock'
  WHERE u.active = 1`;

/**
 * Keyed on the universe's own bars — their newest date and how many names have
 * a bar on it — not SPY's: other jobs move SPY in idea_bars before the 8 PM
 * scan brings in the stocks, and a key on SPY would build on yesterday's
 * stock bars and never rebuild when they land. ~15 ms on the primary key.
 */
function keyNow(): { key: string; symbols: string[] } {
  const db = getDb();
  const symbols = (db.prepare(`${UNIVERSE} ORDER BY u.ticker`).all() as { ticker: string }[]).map((r) => r.ticker);
  const last = (db.prepare(`SELECT MAX(date) AS d FROM idea_bars WHERE symbol IN (${UNIVERSE})`).get() as { d: string | null }).d;
  const atLast = last ? (db.prepare(`SELECT COUNT(*) AS n FROM idea_bars WHERE date = ? AND symbol IN (${UNIVERSE})`).get(last) as { n: number }).n : 0;
  // A split heal (src/ideas/bars.ts) rewrites old bars only, which moves neither of the above: the
  // newest heal of a universe stock, from the persisted log, so a heal by another process counts too.
  const heal = (db.prepare(`SELECT COALESCE(MAX(id), 0) AS h FROM idea_bar_heals WHERE symbol IN (${UNIVERSE})`).get() as { h: number }).h;
  return { key: `${last ?? '-'}:${atLast}|${symbols.length}|h${heal}`, symbols };
}

/** Pure: fold one stock's closes into per-date counters. */
export function addSymbol(dates: string[], closes: number[], acc: Map<string, { n20: number; a20: number; n200: number; a200: number }>): void {
  let s20 = 0;
  let s200 = 0;
  for (let i = 0; i < closes.length; i++) {
    s20 += closes[i];
    s200 += closes[i];
    if (i >= 20) s20 -= closes[i - 20];
    if (i >= 200) s200 -= closes[i - 200];
    if (i < 19) continue;
    let r = acc.get(dates[i]);
    if (!r) { r = { n20: 0, a20: 0, n200: 0, a200: 0 }; acc.set(dates[i], r); }
    r.n20++;
    if (closes[i] > s20 / 20) r.a20++;
    if (i >= 199) { r.n200++; if (closes[i] > s200 / 200) r.a200++; }
  }
}

export function pointsOf(acc: Map<string, { n20: number; a20: number; n200: number; a200: number }>, minNames = MIN_NAMES): BreadthPoint[] {
  return [...acc.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([date, r]) => ({
    date,
    above20: r.n20 >= minNames ? r.a20 / r.n20 : null,
    above200: r.n200 >= minNames ? r.a200 / r.n200 : null,
    n20: r.n20, n200: r.n200,
  }));
}

async function build(symbols: string[]): Promise<BreadthPoint[]> {
  const q = getDb().prepare('SELECT date, close FROM idea_bars WHERE symbol = ? ORDER BY date');
  const acc = new Map<string, { n20: number; a20: number; n200: number; a200: number }>();
  for (let k = 0; k < symbols.length; k++) {
    const rows = q.all(symbols[k]) as { date: string; close: number }[];
    addSymbol(rows.map((r) => r.date), rows.map((r) => r.close), acc);
    if (k % YIELD_EVERY === YIELD_EVERY - 1) await new Promise((r) => setImmediate(r));
  }
  return pointsOf(acc);
}

/** The cached series (empty until the first build finishes); kicks a rebuild when idea_bars moved. */
export function universeBreadth(): { points: BreadthPoint[]; building: boolean } {
  let k: { key: string; symbols: string[] };
  try { k = keyNow(); } catch { return { points: cached?.points ?? [], building: false }; }
  if ((!cached || cached.key !== k.key) && !running) {
    const key = k.key;
    running = build(k.symbols)
      .then((points) => { cached = { key, points }; return points; })
      .catch((err) => { console.warn('[bottom-watch] universe breadth failed:', String(err)); return cached?.points ?? []; })
      .finally(() => { running = null; });
  }
  return { points: cached?.points ?? [], building: running !== null };
}

/** Wait for a build in progress (tests, first snapshot). */
export async function universeBreadthReady(): Promise<BreadthPoint[]> {
  universeBreadth();
  if (running) await running;
  return cached?.points ?? [];
}
