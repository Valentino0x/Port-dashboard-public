/**
 * The private scorecard: what every listed name did after its list — close to
 * close from the list's session to 1, 5 and 20 sessions later (SPY's
 * calendar), direction-adjusted (a short setup that falls scores positive;
 * a mixed mover counts as long) and in excess of SPY over the same sessions.
 * Setups also show their Shadow Book bracket, when the shadow engine armed
 * one for the same hit. Never posted (owner's choice, 2026-11-17).
 */
import { getDb } from '../db/schema';
import { ItemRow, scoredItems } from './db';

export const HORIZONS = [1, 5, 20] as const;

export interface ScoreRow {
  date: string;
  rank: number;
  symbol: string;
  kind: 'setup' | 'mover';
  label: string;
  direction: number;
  held: boolean;
  /** Direction-adjusted return minus SPY's, %, per horizon; null until the session has closed. */
  excess: Record<number, number | null>;
  /** Raw return, %. */
  raw: Record<number, number | null>;
  /** Shadow Book brackets for this hit: status and R. */
  shadow: { status: string; r: number | null; entryKind: string }[];
}

export interface ScoreSummary {
  kind: 'setup' | 'mover' | 'all';
  horizon: number;
  n: number;
  meanExcess: number | null;
  /** Share with excess > 0. */
  beatRate: number | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Closes on and after `date` (ascending), up to `n` + 1 sessions. */
function closesFrom(symbol: string, date: string, n: number): { date: string; close: number }[] {
  return getDb().prepare('SELECT date, close FROM idea_bars WHERE symbol = ? AND date >= ? ORDER BY date LIMIT ?')
    .all(symbol, date, n + 1) as { date: string; close: number }[];
}

export function itemScore(item: ItemRow, spyCal: { date: string; close: number }[]): Pick<ScoreRow, 'excess' | 'raw'> {
  const excess: Record<number, number | null> = {};
  const raw: Record<number, number | null> = {};
  const own = new Map(closesFrom(item.symbol, item.date, 40).map((b) => [b.date, b.close]));
  const base = own.get(item.date) ?? item.ref_close;
  const spyBase = spyCal[0]?.date === item.date ? spyCal[0].close : null;
  const dir = item.direction === -1 ? -1 : 1;
  for (const h of HORIZONS) {
    const target = spyCal[h];
    const close = target ? own.get(target.date) : undefined;
    if (!target || close === undefined || !base || !spyBase) { excess[h] = null; raw[h] = null; continue; }
    const ret = (close / base - 1) * 100;
    const spy = (target.close / spyBase - 1) * 100;
    raw[h] = r2(ret);
    excess[h] = r2(dir * (ret - spy));
  }
  return { excess, raw };
}

export function scorecard(limitLists = 60): { rows: ScoreRow[]; summary: ScoreSummary[] } {
  const items = scoredItems(limitLists);
  const db = getDb();
  const shadowQ = db.prepare(`SELECT status, r_multiple AS r, entry_kind AS entryKind FROM shadow_trades WHERE hit_id = ? AND status <> 'void' ORDER BY id`);
  const spyCache = new Map<string, { date: string; close: number }[]>();
  const rows: ScoreRow[] = items.map((it) => {
    let cal = spyCache.get(it.date);
    if (!cal) { cal = closesFrom('SPY', it.date, 25); spyCache.set(it.date, cal); }
    let shadow: ScoreRow['shadow'] = [];
    if (it.hit_id) {
      try { shadow = shadowQ.all(it.hit_id) as ScoreRow['shadow']; } catch { shadow = []; }
    }
    return { date: it.date, rank: it.rank, symbol: it.symbol, kind: it.kind, label: it.label, direction: it.direction, held: it.held === 1, ...itemScore(it, cal), shadow };
  });

  const summary: ScoreSummary[] = [];
  for (const kind of ['setup', 'mover', 'all'] as const) {
    for (const h of HORIZONS) {
      const xs = rows.filter((r) => kind === 'all' || r.kind === kind).map((r) => r.excess[h]).filter((v): v is number => v !== null);
      summary.push({
        kind, horizon: h, n: xs.length,
        meanExcess: xs.length ? r2(xs.reduce((s, v) => s + v, 0) / xs.length) : null,
        beatRate: xs.length ? r2(xs.filter((v) => v > 0).length / xs.length) : null,
      });
    }
  }
  return { rows, summary };
}
