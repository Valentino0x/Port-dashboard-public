/**
 * Morning checklist templates (Playbook Phase 3): the v1 seed, template reads
 * and the editor's save. Templates are data (SPEC §2.3): items are added,
 * removed while unused, reordered and disabled here without code changes. An
 * item with answers keeps what its answers mean: its type, input and source
 * stay and its choices only grow, so a past session never reads a repurposed
 * item. Research and journaling only; nothing here places, changes or cancels
 * an order.
 */
import crypto from 'crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import { broadcastMessage } from '../server/ws';
import { bodyObject, cleanEnum, cleanLine } from '../playbook/fields';
import { nowIso, PlaybookError } from '../playbook/types';
import { SOURCE_INFO, SOURCE_KEYS } from './sources';
import { seedDefaultThemes } from './themes';
import {
  REGIME_ITEM_KEY, REGIMES, SECTIONS,
  type ChecklistKind, type ChecklistSection, type ChecklistWsMessage, type InputKind, type ItemType,
  type TemplateItem, type TemplateView,
} from './types';

export const KINDS: readonly ChecklistKind[] = ['daily', 'weekly'];
const ITEM_TYPES: readonly ItemType[] = ['auto', 'manual', 'hybrid'];
const INPUT_KINDS: readonly InputKind[] = ['none', 'text', 'choice', 'number'];
const MAX_ITEMS = 200;

// ── The v1 seed (contract §4.1) ──

interface SeedItem {
  key: string;
  section: ChecklistSection;
  label: string;
  type: ItemType;
  source?: string;
  input?: InputKind;
  options?: readonly string[];
  help?: string;
}

/** The daily's cross-asset label; the weekly's reads against the last close (a Monday's is Friday's, a holiday week's earlier). */
const CROSS_ASSET_DAILY = '10Y, dollar, crude, gold, BTC overnight';
const CROSS_ASSET_WEEKLY = '10Y, dollar, crude, gold, BTC since the last close';

const A_ITEMS = (overnightLabel: string, crossAssetLabel: string): SeedItem[] => [
  { key: 'index_vs_dma', section: 'A', label: 'Indexes vs 20 / 50 / 200-day', type: 'auto', source: 'index_vs_dma', help: 'SPX as SPY and $SPX.X; NDX and RUT as QQQ and IWM (no stored index bars).' },
  { key: 'vol', section: 'A', label: 'VIX, VIX/VIX3M, VVIX', type: 'auto', source: 'vol' },
  { key: 'crash_risk', section: 'A', label: 'Crash Risk Index', type: 'auto', source: 'crash_risk' },
  { key: 'breadth', section: 'A', label: 'Breadth', type: 'hybrid', source: 'breadth', input: 'text', help: 'Tracked-universe breadth and NYSE A−D. Type a reading from elsewhere (e.g. % of the S&P 500 above its 50-day) if you have one.' },
  { key: 'credit', section: 'A', label: 'Credit: HYG / LQD, HY OAS', type: 'auto', source: 'credit' },
  { key: 'cross_asset', section: 'A', label: crossAssetLabel, type: 'auto', source: 'cross_asset' },
  { key: 'es_nq_overnight', section: 'A', label: overnightLabel, type: 'auto', source: 'es_nq_overnight' },
  { key: REGIME_ITEM_KEY, section: 'A', label: 'Regime', type: 'manual', input: 'choice', options: REGIMES, help: "Your read. The Playbook's regime filter uses it." },
  { key: 'drivers', section: 'A', label: "What's driving the market", type: 'manual', input: 'text' },
  { key: 'street_worries', section: 'A', label: 'What the Street is worried about', type: 'manual', input: 'text' },
  { key: 'key_levels', section: 'A', label: 'Key SPY / ES levels', type: 'hybrid', source: 'key_levels', input: 'text', help: "The computed levels are a start; type the ones you're watching." },
];

const THEMES_ITEM: SeedItem = { key: 'themes', section: 'C', label: 'Theme baskets vs SPY (1D / 5D / 21D)', type: 'auto', source: 'themes', help: 'The baskets are JACK themes (JACK → Factor baskets).' };
const RISK_LIMITS_ITEM: SeedItem = { key: 'risk_limits', section: 'F', label: 'Max daily loss, max trades, giveback', type: 'auto', source: 'risk_limits', help: 'Change them in Checklist settings. The daily stop is the one Risk → Limits uses.' };

export const SEED: Record<ChecklistKind, readonly SeedItem[]> = {
  daily: [
    ...A_ITEMS('ES / NQ overnight gap and range', CROSS_ASSET_DAILY),
    { key: 'econ', section: 'B', label: 'Economic releases today', type: 'auto', source: 'econ_today' },
    { key: 'fed_speakers', section: 'B', label: 'Fed speakers and FOMC', type: 'auto', source: 'fed_speakers' },
    { key: 'mechanics', section: 'B', label: 'OPEX, witching, rebalances, holidays', type: 'auto', source: 'mechanics' },
    { key: 'earnings', section: 'B', label: 'Earnings: holdings and watchlist', type: 'auto', source: 'earnings' },
    THEMES_ITEM,
    { key: 'near_stop', section: 'E', label: 'Positions near stop or target', type: 'auto', source: 'positions_near_stop' },
    { key: 'earnings_5d', section: 'E', label: 'Holdings reporting in the next 5 days', type: 'auto', source: 'earnings_holdings' },
    { key: 'exposure_themes', section: 'E', label: 'Largest exposures by theme', type: 'auto', source: 'exposure_by_theme' },
    RISK_LIMITS_ITEM,
    { key: 'trades_to_avoid', section: 'F', label: 'Trades to avoid today', type: 'manual', input: 'text' },
  ],
  weekly: [
    ...A_ITEMS('ES / NQ since the last settle', CROSS_ASSET_WEEKLY),
    { key: 'econ', section: 'B', label: 'Economic releases this week', type: 'auto', source: 'econ_week' },
    { key: 'fed_speakers', section: 'B', label: 'Fed speakers and FOMC this week', type: 'auto', source: 'fed_speakers' },
    { key: 'mechanics', section: 'B', label: 'This week and next: OPEX, witching, rebalances, holidays', type: 'auto', source: 'mechanics' },
    { key: 'earnings', section: 'B', label: 'Earnings this week: holdings and watchlist', type: 'auto', source: 'earnings' },
    THEMES_ITEM,
    { key: 'near_stop', section: 'E', label: 'Positions near stop or target', type: 'auto', source: 'positions_near_stop' },
    { key: 'earnings_week', section: 'E', label: 'Holdings reporting this week', type: 'auto', source: 'earnings_holdings' },
    { key: 'exposure_themes', section: 'E', label: 'Largest exposures by theme', type: 'auto', source: 'exposure_by_theme' },
    RISK_LIMITS_ITEM,
    { key: 'trades_to_avoid', section: 'F', label: 'What to avoid this week', type: 'manual', input: 'text' },
  ],
};

let seededFor: Database.Database | null = null;

/**
 * Seed labels corrected after databases were seeded with the old text (the
 * owner's on 2026-11-23 08:48). Each rewrites only an item still exactly as
 * seeded: origin 'seed', the old label, updated_at = created_at. updated_at
 * stays as it is, so the hand-off check (src/transfer/containment.ts, which
 * reads a newer updated_at with a different label as an edit made here) never
 * takes the fix for the owner's; an item the owner saved is never touched.
 * A no-op once applied.
 */
export const SEED_RELABELS: readonly { kind: ChecklistKind; key: string; from: string; to: string }[] = [
  // The weekly reused the daily's 'overnight'.
  { kind: 'weekly', key: 'cross_asset', from: CROSS_ASSET_DAILY, to: CROSS_ASSET_WEEKLY },
];

function relabelSeeds(db: Database.Database): number {
  const upd = db.prepare(`
    UPDATE checklist_items SET label = ?
    WHERE template_kind = ? AND item_key = ? AND label = ? AND origin = 'seed' AND updated_at = created_at`);
  let n = 0;
  for (const r of SEED_RELABELS) n += upd.run(r.to, r.kind, r.key, r.from).changes;
  return n;
}

/**
 * Write the v1 template of each kind that has none yet (and, with the first
 * daily one, the default theme baskets), then correct untouched seed labels
 * (SEED_RELABELS). Once per connection; never touches a kind that exists
 * otherwise. Not called by initSchema: an untouched database holds no
 * checklist rows for a hand-off to compare.
 */
export function ensureChecklistSeeded(db: Database.Database = getDb()): void {
  if (seededFor === db) return;
  let createdDaily = false;
  let relabelled = 0;
  db.transaction(() => {
    for (const kind of KINDS) {
      if (db.prepare('SELECT 1 FROM checklist_templates WHERE kind = ?').get(kind)) continue;
      const now = nowIso();
      const tid = Number(db.prepare('INSERT INTO checklist_templates (kind, version, created_at, updated_at) VALUES (?, 1, ?, ?)')
        .run(kind, now, now).lastInsertRowid);
      const ins = db.prepare(`
        INSERT INTO checklist_items (template_id, template_kind, item_key, section, label, help, item_type, source_key, input_kind,
                                     options_json, sort_order, enabled, origin, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'seed', ?, ?)`);
      const next: Partial<Record<ChecklistSection, number>> = {};
      for (const it of SEED[kind]) {
        const order = (next[it.section] ?? 0) + 10;
        next[it.section] = order;
        ins.run(tid, kind, it.key, it.section, it.label, it.help ?? null, it.type, it.source ?? null, it.input ?? 'none',
          it.options ? JSON.stringify(it.options) : null, order, now, now);
      }
      if (kind === 'daily') createdDaily = true;
    }
    relabelled = relabelSeeds(db);
  })();
  seededFor = db;
  if (relabelled) console.log(`[checklist] ${relabelled} untouched seed label${relabelled === 1 ? '' : 's'} corrected`);
  if (!createdDaily) return;
  console.log('[checklist] seeded the v1 daily and weekly templates');
  try {
    const names = seedDefaultThemes();
    if (names.length) console.log(`[checklist] default theme baskets created: ${names.join(', ')}`);
  } catch (err) {
    console.warn('[checklist] default theme baskets not created:', String(err));
  }
}

// ── Reading ──

interface ItemRow {
  id: number; template_id: number; template_kind: ChecklistKind; item_key: string; section: ChecklistSection; label: string;
  help: string | null; item_type: ItemType; source_key: string | null; input_kind: InputKind; options_json: string | null;
  sort_order: number; enabled: number; origin: 'seed' | 'user'; created_at: string; updated_at: string; used: number;
}

/** A 'choice' item's options_json; null when absent or unreadable. */
export function optionsOf(json: string | null): string[] | null {
  if (!json) return null;
  try {
    const a = JSON.parse(json) as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : null;
  } catch {
    return null;
  }
}

function templateRow(kind: ChecklistKind, db = getDb()): { id: number; version: number } {
  const t = db.prepare('SELECT id, version FROM checklist_templates WHERE kind = ?').get(kind) as { id: number; version: number } | undefined;
  if (!t) throw new PlaybookError(500, `no ${kind} checklist template`);
  return t;
}

/** The template a new session of `kind` is created from (seeded first). */
export function templateOf(kind: ChecklistKind): { id: number; version: number } {
  ensureChecklistSeeded();
  return templateRow(kind);
}

/**
 * A response row holds an answer when the trader wrote to it: a value, a note
 * or a check mark (updateItem's three fields; empty input is stored as NULL).
 * A row alone is not one: creating a session, or saving the template while
 * today's is open, gives every enabled item an empty row. Readings don't count
 * either (as in the hand-off check, src/transfer/containment.ts).
 */
const answered = (r: string) => `(${r}.user_value IS NOT NULL OR ${r}.note IS NOT NULL OR ${r}.checked_at IS NOT NULL)`;

function itemRows(kind: ChecklistKind, db = getDb()): ItemRow[] {
  return db.prepare(`
    SELECT i.*, EXISTS (SELECT 1 FROM checklist_responses r WHERE r.item_id = i.id AND ${answered('r')}) AS used
    FROM checklist_items i WHERE i.template_kind = ?
    ORDER BY i.section, i.sort_order, i.id`).all(kind) as ItemRow[];
}

const toItem = (r: ItemRow): TemplateItem => ({
  item_key: r.item_key, section: r.section, label: r.label, help: r.help, item_type: r.item_type, source_key: r.source_key,
  input_kind: r.input_kind, options: optionsOf(r.options_json), sort_order: r.sort_order, enabled: r.enabled === 1,
  origin: r.origin, used: r.used === 1, updated_at: r.updated_at,
});

export function getTemplate(kind: ChecklistKind): TemplateView {
  ensureChecklistSeeded();
  const t = templateRow(kind);
  return {
    kind,
    version: t.version,
    items: itemRows(kind).map(toItem),
    sources: SOURCE_INFO.filter((s) => s.kinds.includes(kind)),
  };
}

// ── Saving (the editor) ──

/**
 * A session that gets rows for newly enabled items when its template is
 * saved. A locked one gets only the post-close review's (section H): that
 * section stays editable after the lock, and the morning ones wait for an
 * unlock (unlockSession adds them).
 */
export interface OpenSession { id: number; kind: ChecklistKind; session_date: string; locked: boolean }

/**
 * Today's session of a kind (this week's, weekly), locked or not.
 * sessions.ts sets it (it imports this file, so this file can't import it
 * back); until then a save reaches no session and their rows come with the
 * next refresh.
 */
let openSessionsOf: (kind: ChecklistKind, db: Database.Database) => OpenSession[] = () => [];
export function setOpenSessionsSource(fn: (kind: ChecklistKind, db: Database.Database) => OpenSession[]): void {
  openSessionsOf = fn;
}

interface CleanItem {
  item_key: string | null;
  section: ChecklistSection;
  label: string;
  help: string | null;
  item_type: ItemType;
  source_key: string | null;
  input_kind: InputKind;
  options: string[] | null;
  enabled: boolean;
}

function slug(s: string, max: number): string {
  const out = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '');
  return out || 'item';
}

function cleanOptions(field: string, v: unknown): string[] {
  if (!Array.isArray(v)) throw new PlaybookError(400, `${field}: a list of 2 to 12 choices`);
  const out = v.map((o, i) => {
    const s = cleanLine(`${field}[${i}]`, o, 40);
    if (!s) throw new PlaybookError(400, `${field}[${i}]: an empty choice`);
    return s;
  });
  if (out.length < 2 || out.length > 12) throw new PlaybookError(400, `${field}: a list of 2 to 12 choices`);
  if (new Set(out).size !== out.length) throw new PlaybookError(400, `${field}: the same choice twice`);
  return out;
}

function cleanTemplateItem(kind: ChecklistKind, raw: unknown, i: number): CleanItem {
  const f = `items[${i}]`;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new PlaybookError(400, `${f}: expected an object`);
  const o = raw as Record<string, unknown>;
  let item_key: string | null = null;
  if (o.item_key !== undefined && o.item_key !== null) {
    if (typeof o.item_key !== 'string' || !o.item_key) throw new PlaybookError(400, `${f}.item_key: an existing item's key`);
    item_key = o.item_key;
  }
  const section = cleanEnum(`${f}.section`, o.section, SECTIONS);
  if (!section) throw new PlaybookError(400, `${f}.section: required`);
  const label = cleanLine(`${f}.label`, o.label, 120);
  if (!label) throw new PlaybookError(400, `${f}.label: required`);
  const help = cleanLine(`${f}.help`, o.help, 500);
  const item_type = cleanEnum(`${f}.item_type`, o.item_type, ITEM_TYPES);
  if (!item_type) throw new PlaybookError(400, `${f}.item_type: required`);
  const input_kind = cleanEnum(`${f}.input_kind`, o.input_kind, INPUT_KINDS);
  if (!input_kind) throw new PlaybookError(400, `${f}.input_kind: required`);
  let source_key: string | null = null;
  if (item_type === 'manual') {
    if (o.source_key !== undefined && o.source_key !== null && o.source_key !== '') throw new PlaybookError(400, `${f}.source_key: a manual item has no source`);
  } else {
    if (typeof o.source_key !== 'string' || !SOURCE_KEYS.includes(o.source_key)) {
      throw new PlaybookError(400, `${f}.source_key: an ${item_type} item needs a source (one of ${SOURCE_KEYS.join(', ')})`);
    }
    const info = SOURCE_INFO.find((s) => s.key === o.source_key)!;
    if (!info.kinds.includes(kind)) throw new PlaybookError(400, `${f}.source_key: ${info.key} doesn't read for a ${kind} checklist`);
    source_key = o.source_key;
  }
  if (item_type === 'auto' && input_kind !== 'none') throw new PlaybookError(400, `${f}.input_kind: an auto item takes no input ('none')`);
  let options: string[] | null = null;
  if (input_kind === 'choice') options = cleanOptions(`${f}.options`, o.options);
  else if (o.options !== undefined && o.options !== null && !(Array.isArray(o.options) && o.options.length === 0)) {
    throw new PlaybookError(400, `${f}.options: only a 'choice' item has options`);
  }
  if (typeof o.enabled !== 'boolean') throw new PlaybookError(400, `${f}.enabled: true or false`);
  return { item_key, section, label, help, item_type, source_key, input_kind, options, enabled: o.enabled };
}

/**
 * Save a template's whole item list, in display order (sort_order 10, 20, …
 * within each section). Removing an unused item deletes it with its rows (none
 * holds an answer); a used one is kept (409: disable it instead), and a used
 * item's type, input and source stay and its choices can only grow (409). An
 * unused item whose source changes loses its rows too: their readings came
 * from the old source (today's open session gets a fresh row below). Nothing
 * is written on a refusal.
 */
export function saveTemplate(kind: ChecklistKind, raw: unknown): TemplateView {
  ensureChecklistSeeded();
  const body = bodyObject(raw);
  if (!Array.isArray(body.items)) throw new PlaybookError(400, 'items: the template\'s whole item list, in order');
  if (body.items.length > MAX_ITEMS) throw new PlaybookError(400, `items: at most ${MAX_ITEMS}`);
  const input = body.items.map((it, i) => cleanTemplateItem(kind, it, i));

  const db = getDb();
  const existing = new Map(itemRows(kind, db).map((r) => [r.item_key, r]));
  const seen = new Set<string>();
  for (const it of input) {
    if (it.item_key == null) continue;
    if (!existing.has(it.item_key)) throw new PlaybookError(400, `item_key ${it.item_key}: no such item in the ${kind} template`);
    if (seen.has(it.item_key)) throw new PlaybookError(400, `item_key ${it.item_key}: listed twice`);
    seen.add(it.item_key);
    // The Playbook's regime filter reads this item's answer (C9): it can be disabled, never repurposed.
    if (it.item_key === REGIME_ITEM_KEY
        && (it.section !== 'A' || it.input_kind !== 'choice' || JSON.stringify(it.options) !== JSON.stringify(REGIMES))) {
      throw new PlaybookError(400, `${REGIME_ITEM_KEY}: the regime item stays in section A with the choices ${REGIMES.join(', ')} (it can be disabled)`);
    }
  }
  if (existing.has(REGIME_ITEM_KEY) && !seen.has(REGIME_ITEM_KEY)) {
    throw new PlaybookError(400, `${REGIME_ITEM_KEY}: the regime item can be disabled, not removed`);
  }

  const removed = [...existing.values()].filter((r) => !seen.has(r.item_key));
  const usedRemoved = removed.filter((r) => r.used === 1).map((r) => r.item_key);
  if (usedRemoved.length) throw new PlaybookError(409, 'these items have answers; disable them instead', { item_keys: usedRemoved });
  const repurposed = input.filter((it) => {
    const old = it.item_key == null ? undefined : existing.get(it.item_key);
    if (!old || old.used !== 1) return false;
    if (old.item_type !== it.item_type || old.input_kind !== it.input_kind || old.source_key !== it.source_key) return true;
    const before = optionsOf(old.options_json) ?? [];
    return before.some((o) => !(it.options ?? []).includes(o));
  }).map((it) => it.item_key!);
  if (repurposed.length) {
    throw new PlaybookError(409, 'these items have answers: their type, input and choices stay; disable them and add a new item', { item_keys: repurposed });
  }

  const now = nowIso();
  const order: Partial<Record<ChecklistSection, number>> = {};
  const opened: OpenSession[] = [];
  db.transaction(() => {
    const t = templateRow(kind, db);
    let changed = 0;
    const update = db.prepare(`
      UPDATE checklist_items SET section = ?, label = ?, help = ?, item_type = ?, source_key = ?, input_kind = ?, options_json = ?,
                                 sort_order = ?, enabled = ?, updated_at = ?
      WHERE id = ?`);
    const insert = db.prepare(`
      INSERT INTO checklist_items (template_id, template_kind, item_key, section, label, help, item_type, source_key, input_kind,
                                   options_json, sort_order, enabled, origin, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'user', ?, ?)`);
    // An unused item's rows hold no answer (checked above, in this same synchronous call); the answered
    // condition stays so a row that somehow has one makes the item's DELETE fail on its foreign key instead.
    const rowSessions = db.prepare(`SELECT DISTINCT session_id FROM checklist_responses WHERE item_id = ?`).pluck();
    const dropRows = db.prepare(`DELETE FROM checklist_responses WHERE item_id = ? AND NOT ${answered('checklist_responses')}`);
    const touched = new Set<number>();
    const clearRows = (itemId: number) => {
      for (const sid of rowSessions.all(itemId) as number[]) touched.add(sid);
      dropRows.run(itemId);
    };
    const keys = new Set(existing.keys());
    for (const it of input) {
      const sort = (order[it.section] ?? 0) + 10;
      order[it.section] = sort;
      const options_json = it.options ? JSON.stringify(it.options) : null;
      const enabled = it.enabled ? 1 : 0;
      const old = it.item_key == null ? undefined : existing.get(it.item_key);
      if (old) {
        const same = old.section === it.section && old.label === it.label && old.help === it.help && old.item_type === it.item_type
          && old.source_key === it.source_key && old.input_kind === it.input_kind && old.options_json === options_json
          && old.sort_order === sort && old.enabled === enabled;
        if (same) continue;
        if (old.source_key !== it.source_key) clearRows(old.id);
        update.run(it.section, it.label, it.help, it.item_type, it.source_key, it.input_kind, options_json, sort, enabled, now, old.id);
        changed++;
        continue;
      }
      let key: string;
      do key = `u-${slug(it.label, 24)}-${crypto.randomBytes(2).toString('hex')}`; while (keys.has(key));
      keys.add(key);
      insert.run(t.id, kind, key, it.section, it.label, it.help, it.item_type, it.source_key, it.input_kind, options_json, sort, enabled, now, now);
      changed++;
    }
    const del = db.prepare('DELETE FROM checklist_items WHERE id = ?');
    for (const r of removed) { clearRows(r.id); del.run(r.id); changed++; }
    if (!changed) return;
    db.prepare('UPDATE checklist_templates SET version = version + 1, updated_at = ? WHERE id = ?').run(now, t.id);
    // Today's session gets rows for items enabled now (their readings come with the next read). A locked one
    // gets only the post-close review's: that section stays open after the lock (a review question added after
    // the close), and the morning items come when it is unlocked (unlockSession).
    const addRows = db.prepare(`
      INSERT OR IGNORE INTO checklist_responses (session_id, item_id, session_kind, session_date, item_key)
      SELECT ?, i.id, i.template_kind, ?, i.item_key FROM checklist_items i
      WHERE i.template_id = ? AND i.enabled = 1 AND (? = 0 OR i.section = 'H')`);
    for (const s of openSessionsOf(kind, db)) {
      if (addRows.run(s.id, s.session_date, t.id, s.locked ? 1 : 0).changes > 0 || !s.locked || touched.has(s.id)) opened.push(s);
    }
  })();
  for (const s of opened) {
    const msg: ChecklistWsMessage = { type: 'checklist', session_id: s.id, kind: s.kind, session_date: s.session_date, reason: 'template' };
    broadcastMessage({ ...msg });
  }
  return getTemplate(kind);
}
