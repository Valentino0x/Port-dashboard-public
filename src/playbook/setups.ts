/**
 * Setups: the one writer of rc_setups, used by both the Playbook and the
 * Report Card routers. rc_setups was the Report Card's list of setup names
 * and became the Playbook's setups on 2026-11-22 (columns added in
 * src/db/schema.ts), so the journal dropdown, the Report Card, trip-context
 * suggestions and the Playbook share one vocabulary.
 *
 * Setups are never deleted, only made inactive: entries keep their link, and
 * creating a name that exists inactive revives that row (the UNIQUE name
 * would refuse a second one). Every write sets updated_at, which the hand-off
 * comparison reads. Phase 4 adds jack_screen: a JACK named screen whose
 * members become the setup's candidates each evening (src/playbook/candidates.ts).
 */
import { getDb } from '../db/schema';
import { bodyObject, cleanEnum, cleanMarkdown } from './fields';
import { writeReviewRow } from './review-store';
import { nowIso, PlaybookError, type PlaybookSetup, type SetupTimeframe } from './types';

export const SETUP_TEXT_FIELDS = [
  'description', 'ideal_conditions', 'rules_entry', 'rules_stop', 'rules_target', 'invalidation',
] as const;
type SetupTextField = (typeof SETUP_TEXT_FIELDS)[number];
const SETUP_TIMEFRAMES: readonly SetupTimeframe[] = ['intraday', 'swing', 'both'];
const MAX_NAME = 120;

/** The fields a request may set; only keys present in the body are written. */
export type SetupFields = { name?: string; timeframe?: SetupTimeframe | null; jack_screen?: string | null } & { [K in SetupTextField]?: string | null };

/** The row as stored, for the Report Card's responses (it has always returned SELECT *). */
export type SetupRow = Record<string, unknown> & { id: number; name: string; active: number };

/** Trimmed only, as the Report Card always stored names, so an existing name still matches its row. */
export function cleanSetupName(v: unknown): string {
  if (v !== null && v !== undefined && typeof v !== 'string') throw new PlaybookError(400, 'name: must be text');
  const name = (v ?? '').trim();
  if (!name) throw new PlaybookError(400, 'name required');
  if (name.length > MAX_NAME) throw new PlaybookError(400, `name: longer than ${MAX_NAME} characters`);
  return name;
}

/** The setup fields in a request body (name required when creating). */
export function cleanSetupFields(raw: unknown, opts: { requireName: boolean }): SetupFields {
  const body = bodyObject(raw);
  const out: SetupFields = {};
  if (opts.requireName || 'name' in body) out.name = cleanSetupName(body.name);
  if ('timeframe' in body) out.timeframe = cleanEnum('timeframe', body.timeframe, SETUP_TIMEFRAMES);
  if ('jack_screen' in body) out.jack_screen = cleanJackScreen(body.jack_screen);
  for (const f of SETUP_TEXT_FIELDS) if (f in body) out[f] = cleanMarkdown(f, body[f]);
  return out;
}

/** A JACK named screen (jack_screens.name) whose members become the setup's candidates (Phase 4, D19); null or '' clears it. */
function cleanJackScreen(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string') throw new PlaybookError(400, 'jack_screen: must be text');
  if (!getDb().prepare('SELECT 1 FROM jack_screens WHERE name = ?').get(v)) throw new PlaybookError(400, `jack_screen: no JACK screen named "${v}"`);
  return v;
}

// entry_count counts the effective setup: a linked entry's is its trade's review's.
const SELECT = `
  SELECT s.id, s.name, s.active, s.timeframe, ${SETUP_TEXT_FIELDS.map((f) => `s.${f}`).join(', ')},
         s.jack_screen, s.origin, s.created_at, s.updated_at,
         (SELECT COUNT(*) FROM playbook_entries e LEFT JOIN playbook_reviews pr ON pr.trade_key = e.trade_key
           WHERE CASE WHEN e.trade_key IS NULL THEN e.setup_id ELSE pr.setup_id END = s.id) AS entry_count,
         (SELECT COUNT(*) FROM playbook_reviews r WHERE r.setup_id = s.id) AS trade_count,
         (SELECT COUNT(*) FROM playbook_images i WHERE i.setup_id = s.id) AS image_count
  FROM rc_setups s`;

const toSetup = (r: PlaybookSetup): PlaybookSetup => ({ ...r, active: r.active ? 1 : 0 });

/** Active setups by name; every setup with `all`. */
export function listSetups(opts: { all?: boolean } = {}): PlaybookSetup[] {
  const rows = getDb().prepare(`${SELECT} ${opts.all ? '' : 'WHERE s.active = 1'} ORDER BY s.name COLLATE NOCASE, s.id`).all() as PlaybookSetup[];
  return rows.map(toSetup);
}

export function getSetup(id: number): PlaybookSetup | null {
  const row = getDb().prepare(`${SELECT} WHERE s.id = ?`).get(id) as PlaybookSetup | undefined;
  return row ? toSetup(row) : null;
}

export function setupExists(id: number): boolean {
  return getDb().prepare('SELECT 1 FROM rc_setups WHERE id = ?').get(id) !== undefined;
}

function rawRow(id: number): SetupRow {
  return getDb().prepare('SELECT * FROM rc_setups WHERE id = ?').get(id) as SetupRow;
}

/** Columns + values for the fields present (name excluded: callers handle it). Column names are constants. */
function assignments(fields: SetupFields): { cols: string[]; params: unknown[] } {
  const cols: string[] = [];
  const params: unknown[] = [];
  if ('timeframe' in fields) { cols.push('timeframe'); params.push(fields.timeframe ?? null); }
  if ('jack_screen' in fields) { cols.push('jack_screen'); params.push(fields.jack_screen ?? null); }
  for (const f of SETUP_TEXT_FIELDS) if (f in fields) { cols.push(f); params.push(fields[f] ?? null); }
  return { cols, params };
}

const setClause = (cols: string[]) => cols.map((c) => `${c} = ?`);

export interface CreateResult {
  /** The row as stored. */
  row: SetupRow;
  /** True for a new row; false when an existing row was revived or returned. */
  created: boolean;
}

/**
 * Create a setup. A name that exists inactive is revived (active, origin
 * 'user') with the fields given; one that exists active is returned as is
 * (`ifActive: 'return'`, the Report Card) or refused with a 409 ('conflict',
 * the Playbook). `entryUids` are then linked to it, all in one transaction:
 * an unknown uid is a 400 and nothing is written.
 */
export function createSetup(
  fields: SetupFields & { name: string },
  opts: { ifActive: 'return' | 'conflict'; entryUids?: string[] },
): CreateResult {
  const db = getDb();
  const uids = opts.entryUids ?? [];
  return db.transaction((): CreateResult => {
    if (uids.length) {
      const known = new Set((db.prepare('SELECT uid FROM playbook_entries WHERE uid IN (SELECT value FROM json_each(?))')
        .pluck().all(JSON.stringify(uids)) as string[]));
      const unknown = uids.filter((u) => !known.has(u));
      if (unknown.length) throw new PlaybookError(400, `unknown entries: ${unknown.slice(0, 5).join(', ')}`);
    }
    const now = nowIso();
    const existing = db.prepare('SELECT id, active FROM rc_setups WHERE name = ?').get(fields.name) as { id: number; active: number | null } | undefined;
    let id: number;
    let created = false;
    const set = assignments(fields);
    if (!existing) {
      const cols = ['name', 'active', 'origin', 'created_at', 'updated_at', ...set.cols];
      const info = db.prepare(`INSERT INTO rc_setups (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(fields.name, 1, 'user', now, now, ...set.params);
      id = Number(info.lastInsertRowid);
      created = true;
    } else if (!existing.active) {
      db.prepare(`UPDATE rc_setups SET ${['active = 1', "origin = 'user'", 'created_at = COALESCE(created_at, ?)', 'updated_at = ?', ...setClause(set.cols)].join(', ')} WHERE id = ?`)
        .run(now, now, ...set.params, existing.id);
      id = existing.id;
    } else {
      if (opts.ifActive === 'conflict') throw new PlaybookError(409, `a setup named "${fields.name}" already exists`);
      id = existing.id;
    }
    if (uids.length) {
      // A linked entry's setup is its trade's review's (the one writer); an unlinked one's is its own column.
      const linked = db.prepare('SELECT trade_key FROM playbook_entries WHERE uid IN (SELECT value FROM json_each(?)) AND trade_key IS NOT NULL')
        .pluck().all(JSON.stringify(uids)) as string[];
      for (const key of linked) writeReviewRow(key, { setup_id: id }, db);
      db.prepare(`UPDATE playbook_entries SET setup_id = CASE WHEN trade_key IS NULL THEN ? ELSE setup_id END, updated_at = ?
                  WHERE uid IN (SELECT value FROM json_each(?))`)
        .run(id, now, JSON.stringify(uids));
    }
    return { row: rawRow(id), created };
  })();
}

/** Change a setup's fields (any setup, active or not). Renaming onto another setup's name is a 409. */
export function updateSetup(id: number, fields: SetupFields): PlaybookSetup {
  const db = getDb();
  db.transaction(() => {
    if (!setupExists(id)) throw new PlaybookError(404, 'setup not found');
    const set = assignments(fields);
    if (fields.name !== undefined) {
      const clash = db.prepare('SELECT 1 FROM rc_setups WHERE name = ? AND id <> ?').get(fields.name, id);
      if (clash) throw new PlaybookError(409, `a setup named "${fields.name}" already exists`);
      set.cols.unshift('name');
      set.params.unshift(fields.name);
    }
    db.prepare(`UPDATE rc_setups SET ${[...setClause(set.cols), 'updated_at = ?'].join(', ')} WHERE id = ?`).run(...set.params, nowIso(), id);
  })();
  return getSetup(id)!;
}

/** Soft delete: linked entries keep their setup_id. False when there's no such setup. */
export function deactivateSetup(id: number): boolean {
  return getDb().prepare('UPDATE rc_setups SET active = 0, updated_at = ? WHERE id = ?').run(nowIso(), id).changes > 0;
}
