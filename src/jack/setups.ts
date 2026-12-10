/**
 * Setup tags: what the trader's own systems say about each symbol right now,
 * so JACK's screener speaks the same language as the Idea Engine instead of
 * only generic screens.
 *
 *  - Idea Engine hits from the latest completed scan, tagged by setup key
 *    (ten-ema-tag, ten-ema-tag-weekly, ten-ema-tag-monthly, ten-ema-watch …).
 *  - Doji & Coil: each pattern's state in the last scan — doji:trigger,
 *    coil:watch, … (empty until a Doji & Coil scan has been run).
 *  - Shadow brackets that are live: shadow:armed, shadow:open.
 *
 * Feeds the screener's Setup column and list sources and the formula
 * function setup("…"). Rebuilt at most once a minute: shadow brackets change
 * status intraday, scans land at night.
 */
import { getDb } from '../db/schema';
import { lastDojiCoilResult } from '../server/doji-coil';
import type { DojiCoilRow } from '../scans/doji-coil/scan';
import { matchesSetup } from './formula';

export type SetupSource = 'idea' | 'doji' | 'shadow';

export interface SetupTag {
  tag: string;
  source: SetupSource;
  /** Short human text for the badge tooltip: score, timeframe, levels. */
  detail: string;
}

export interface SetupGroup {
  tag: string;
  label: string;
  source: SetupSource;
  count: number;
}

const TTL_MS = 60_000;
const STATE_RANK: Record<string, number> = { Trigger: 3, Pullback: 2, Watch: 1 };
const TF_RANK: Record<string, number> = { QTR: 5, MO: 4, WK: 3, '2D': 2, '4H': 1 };

let ctx: { at: number; bySymbol: Map<string, SetupTag[]>; groups: SetupGroup[] } | null = null;

const fmt = (v: number) => (v >= 100 ? v.toFixed(2) : v.toFixed(v >= 1 ? 2 : 4));

/** Tags for one Doji & Coil row: per pattern kind, its strongest state and the timeframes in it. */
export function dojiTags(row: Pick<DojiCoilRow, 'doji' | 'coil'>): SetupTag[] {
  const out: SetupTag[] = [];
  for (const kind of ['doji', 'coil'] as const) {
    const signals = row[kind] ?? [];
    if (!signals.length) continue;
    const best = [...signals].sort((a, b) =>
      (STATE_RANK[b.state] ?? 0) - (STATE_RANK[a.state] ?? 0) || (TF_RANK[b.tf] ?? 0) - (TF_RANK[a.tf] ?? 0))[0];
    const tfs = signals.filter((s) => s.state === best.state)
      .sort((a, b) => (TF_RANK[b.tf] ?? 0) - (TF_RANK[a.tf] ?? 0))
      .map((s) => s.tf).join('/');
    out.push({
      tag: `${kind}:${best.state.toLowerCase()}`,
      source: 'doji',
      detail: `${kind} ${best.state} on ${tfs} — trigger ${fmt(best.hi)}, invalid below ${fmt(best.lo)}`,
    });
  }
  return out;
}

function build(): NonNullable<typeof ctx> {
  const db = getDb();
  const bySymbol = new Map<string, SetupTag[]>();
  const labels = new Map<string, { label: string; source: SetupSource }>();
  const add = (symbol: string, t: SetupTag, label: string) => {
    const sym = symbol.toUpperCase();
    const cur = bySymbol.get(sym) ?? [];
    if (!cur.some((x) => x.tag === t.tag)) cur.push(t);
    bySymbol.set(sym, cur);
    if (!labels.has(t.tag)) labels.set(t.tag, { label, source: t.source });
  };

  const scan = db.prepare("SELECT id, scan_date FROM idea_scans WHERE status = 'done' ORDER BY id DESC LIMIT 1").get() as
    { id: number; scan_date: string } | undefined;
  if (scan) {
    const hits = db.prepare('SELECT ticker, setup_key, setup_name, score FROM idea_hits WHERE scan_id = ?').all(scan.id) as
      { ticker: string; setup_key: string; setup_name: string; score: number }[];
    for (const h of hits) {
      add(h.ticker, { tag: h.setup_key, source: 'idea', detail: `${h.setup_name}, score ${h.score.toFixed(1)} (scan ${scan.scan_date})` }, h.setup_name);
    }
  }

  for (const row of lastDojiCoilResult()?.rows ?? []) {
    for (const t of dojiTags(row)) {
      const [kind, state] = t.tag.split(':');
      add(row.symbol, t, `${kind === 'doji' ? 'Doji' : 'Coil'} · ${state}`);
    }
  }

  const live = db.prepare(`
    SELECT ticker, status, setup_name, entry_price, stop_price, target_price FROM shadow_trades
    WHERE status IN ('armed', 'open')
  `).all() as { ticker: string; status: string; setup_name: string; entry_price: number; stop_price: number; target_price: number }[];
  for (const s of live) {
    add(s.ticker, {
      tag: `shadow:${s.status}`,
      source: 'shadow',
      detail: `shadow ${s.status} (${s.setup_name}) — entry ${fmt(s.entry_price)}, stop ${fmt(s.stop_price)}, target ${fmt(s.target_price)}`,
    }, s.status === 'open' ? 'Shadow · open brackets' : 'Shadow · armed brackets');
  }

  const counts = new Map<string, number>();
  for (const tags of bySymbol.values()) for (const t of tags) counts.set(t.tag, (counts.get(t.tag) ?? 0) + 1);
  const order: Record<SetupSource, number> = { idea: 0, doji: 1, shadow: 2 };
  const groups = [...labels].map(([tag, l]) => ({ tag, label: l.label, source: l.source, count: counts.get(tag) ?? 0 }))
    .sort((a, b) => order[a.source] - order[b.source] || a.label.localeCompare(b.label));
  return { at: Date.now(), bySymbol, groups };
}

function current(): NonNullable<typeof ctx> {
  if (!ctx || Date.now() - ctx.at > TTL_MS) ctx = build();
  return ctx;
}

/** Drop the cache — after a scan or a shadow bracket changes state. */
export function invalidateSetups(): void {
  ctx = null;
}

export function setupsOf(symbol: string): SetupTag[] {
  return current().bySymbol.get(symbol.toUpperCase()) ?? [];
}

export function setupTagsOf(symbol: string): string[] {
  return setupsOf(symbol).map((t) => t.tag);
}

export function setupGroups(): SetupGroup[] {
  return current().groups;
}

export function symbolsWithSetup(tag: string): string[] {
  const out: string[] = [];
  for (const [s, tags] of current().bySymbol) if (tags.some((t) => matchesSetup(t.tag, tag))) out.push(s);
  return out.sort();
}
