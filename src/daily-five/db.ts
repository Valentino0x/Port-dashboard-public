/** daily_five / daily_five_items (schema in src/db/schema.ts). */
import { getDb } from '../db/schema';
import { DailyFiveContent, DailyFiveFacts, DailyFiveRecord, DailyFiveStatus, NumberCheck, ThreadPost } from './types';

interface Row {
  date: string;
  status: DailyFiveStatus;
  trigger_source: string | null;
  created_at: string;
  updated_at: string;
  facts_json: string;
  content_json: string;
  posts_json: string;
  checks_json: string | null;
  model: string | null;
  cost_usd: number;
  rendered_at: string | null;
  render_error: string | null;
  posted_ids_json: string | null;
  posted_at: string | null;
  post_error: string | null;
  skip_reason: string | null;
}

function parse<T>(s: string | null, fallback: T): T {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

function toRecord(r: Row): DailyFiveRecord {
  return {
    date: r.date,
    status: r.status,
    trigger: r.trigger_source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    facts: parse<DailyFiveFacts>(r.facts_json, { date: r.date, forDate: r.date, market: [], spyVsSma50: null, spyVsSma200: null, picks: [], skipped: [] }),
    content: parse<DailyFiveContent>(r.content_json, { headline: '', intro: '', picks: [], source: 'template' }),
    posts: parse<ThreadPost[]>(r.posts_json, []),
    checks: parse<NumberCheck[]>(r.checks_json, []),
    model: r.model,
    costUsd: r.cost_usd,
    renderedAt: r.rendered_at,
    renderError: r.render_error,
    postedIds: parse<(string | null)[]>(r.posted_ids_json, []),
    postedAt: r.posted_at,
    postError: r.post_error,
    skipReason: r.skip_reason,
  };
}

export function getList(date: string): DailyFiveRecord | null {
  const r = getDb().prepare('SELECT * FROM daily_five WHERE date = ?').get(date) as Row | undefined;
  return r ? toRecord(r) : null;
}

export function listRecent(limit = 30): { date: string; status: DailyFiveStatus; symbols: string[]; postedAt: string | null }[] {
  const db = getDb();
  const rows = db.prepare('SELECT date, status, posted_at FROM daily_five ORDER BY date DESC LIMIT ?').all(limit) as { date: string; status: DailyFiveStatus; posted_at: string | null }[];
  const items = db.prepare('SELECT symbol FROM daily_five_items WHERE date = ? ORDER BY rank');
  return rows.map((r) => ({ date: r.date, status: r.status, postedAt: r.posted_at, symbols: (items.all(r.date) as { symbol: string }[]).map((x) => x.symbol) }));
}

/** Symbols on the `lists` most recent built lists before `date` (skipped lists don't count). */
export function recentSymbols(date: string, lists: number): Set<string> {
  const rows = getDb().prepare(`
    SELECT i.symbol FROM daily_five_items i
    WHERE i.date IN (SELECT date FROM daily_five WHERE date < ? AND status <> 'skipped' ORDER BY date DESC LIMIT ?)
  `).all(date, lists) as { symbol: string }[];
  return new Set(rows.map((r) => r.symbol));
}

export interface NewList {
  date: string;
  status: DailyFiveStatus;
  trigger: string;
  facts: DailyFiveFacts;
  content: DailyFiveContent;
  posts: ThreadPost[];
  checks: NumberCheck[];
  model: string | null;
  costUsd: number;
  skipReason?: string | null;
}

/** Insert (or replace an unposted) list and its items. */
export function saveList(l: NewList): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.transaction(() => {
    const prev = db.prepare('SELECT status, created_at, cost_usd FROM daily_five WHERE date = ?').get(l.date) as { status: string; created_at: string; cost_usd: number } | undefined;
    if (prev && (prev.status === 'posted' || prev.status === 'posting')) throw new Error(`the ${l.date} list is ${prev.status} — it can't be rebuilt`);
    db.prepare('DELETE FROM daily_five_items WHERE date = ?').run(l.date);
    db.prepare(`
      INSERT INTO daily_five (date, status, trigger_source, created_at, updated_at, facts_json, content_json, posts_json, checks_json, model, cost_usd, skip_reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET status = excluded.status, trigger_source = excluded.trigger_source, updated_at = excluded.updated_at,
        facts_json = excluded.facts_json, content_json = excluded.content_json, posts_json = excluded.posts_json,
        checks_json = excluded.checks_json, model = excluded.model, cost_usd = daily_five.cost_usd + excluded.cost_usd,
        rendered_at = NULL, render_error = NULL, posted_ids_json = NULL, posted_at = NULL, post_error = NULL, skip_reason = excluded.skip_reason
    `).run(l.date, l.status, l.trigger, prev?.created_at ?? now, now, JSON.stringify(l.facts), JSON.stringify(l.content),
      JSON.stringify(l.posts), JSON.stringify(l.checks), l.model, l.costUsd, l.skipReason ?? null);
    const ins = db.prepare(`
      INSERT INTO daily_five_items (date, rank, symbol, kind, label, direction, ref_close, hit_id, held) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of l.facts.picks) {
      const dir = p.setup ? (p.setup.direction === 'long' ? 1 : -1) : (p.mover?.dir ?? 0);
      ins.run(l.date, p.rank, p.symbol, p.kind, p.label, dir, p.stats.close, p.setup?.hitId ?? null, p.held ? 1 : 0);
    }
  })();
}

export function updateList(date: string, patch: Partial<{
  status: DailyFiveStatus; posts: ThreadPost[]; renderedAt: string | null; renderError: string | null;
  postedIds: (string | null)[]; postedAt: string | null; postError: string | null; skipReason: string | null;
}>): void {
  const sets: string[] = ['updated_at = ?'];
  const args: unknown[] = [new Date().toISOString()];
  const col: Record<string, [string, (v: unknown) => unknown]> = {
    status: ['status', (v) => v],
    posts: ['posts_json', (v) => JSON.stringify(v)],
    renderedAt: ['rendered_at', (v) => v],
    renderError: ['render_error', (v) => v],
    postedIds: ['posted_ids_json', (v) => JSON.stringify(v)],
    postedAt: ['posted_at', (v) => v],
    postError: ['post_error', (v) => v],
    skipReason: ['skip_reason', (v) => v],
  };
  for (const [k, v] of Object.entries(patch)) {
    const c = col[k];
    if (!c) continue;
    sets.push(`${c[0]} = ?`);
    args.push(c[1](v));
  }
  getDb().prepare(`UPDATE daily_five SET ${sets.join(', ')} WHERE date = ?`).run(...args, date);
}

export interface ItemRow {
  date: string;
  rank: number;
  symbol: string;
  kind: 'setup' | 'mover';
  label: string;
  direction: number;
  ref_close: number | null;
  hit_id: number | null;
  held: number;
}

/** Items of built (not skipped) lists, newest first. */
export function scoredItems(limitLists = 60): ItemRow[] {
  return getDb().prepare(`
    SELECT i.* FROM daily_five_items i JOIN daily_five d ON d.date = i.date
    WHERE d.status <> 'skipped' AND i.date IN (SELECT date FROM daily_five WHERE status <> 'skipped' ORDER BY date DESC LIMIT ?)
    ORDER BY i.date DESC, i.rank
  `).all(limitLists) as ItemRow[];
}
