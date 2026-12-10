/**
 * Playbook Phase 2: the raw writes on a trade's review (playbook_reviews) and
 * its tags (playbook_trade_tags), plus carrying a linked entry's trade_key and
 * session_date along when a review is re-keyed. Nothing else: the rules about
 * when a write is allowed live in reviews.ts (and entries.ts / setups.ts for
 * the writes they route here), which call these inside their transactions.
 * Every write sets the review's updated_at, which the hand-off comparison reads.
 */
import type Database from 'better-sqlite3';
import { getDb } from '../db/schema';
import { cleanId } from './fields';
import { nowIso, PlaybookError, type Grade, type PlaybookTag } from './types';
import type { ReviewStatus } from './trade-types';

const MAX_TAGS = 100;

export interface ReviewRowPatch {
  status?: ReviewStatus; grade?: Grade | null; setup_id?: number | null;
  planned_stop?: number | null; planned_target?: number | null; planned_risk_usd?: number | null;
  stop_source?: 'sip' | 'review' | 'observed' | null; note?: string | null; session?: string | null;
}

const PATCH_COLS = [
  'status', 'grade', 'setup_id', 'planned_stop', 'planned_target', 'planned_risk_usd', 'stop_source', 'note', 'session',
] as const;

const isDone = (s: ReviewStatus | undefined) => s === 'reviewed' || s === 'dismissed' || s === 'promoted';

/** Insert (status 'inbox' unless the patch says otherwise) or update the keys present; sets updated_at, and reviewed_at the first time status becomes reviewed / dismissed / promoted. */
export function writeReviewRow(key: string, patch: ReviewRowPatch, db: Database.Database = getDb()): void {
  const now = nowIso();
  const cols = PATCH_COLS.filter((c) => patch[c] !== undefined);
  const values = cols.map((c) => patch[c] ?? null);
  const existing = db.prepare('SELECT reviewed_at FROM playbook_reviews WHERE trade_key = ?').get(key) as { reviewed_at: string | null } | undefined;
  if (!existing) {
    const all = ['trade_key', ...cols, 'reviewed_at', 'created_at', 'updated_at'];
    db.prepare(`INSERT INTO playbook_reviews (${all.join(', ')}) VALUES (${all.map(() => '?').join(', ')})`)
      .run(key, ...values, isDone(patch.status) ? now : null, now, now);
    return;
  }
  const sets = [...cols.map((c) => `${c} = ?`), 'updated_at = ?'];
  const params: unknown[] = [...values, now];
  if (isDone(patch.status) && !existing.reviewed_at) { sets.push('reviewed_at = ?'); params.push(now); }
  db.prepare(`UPDATE playbook_reviews SET ${sets.join(', ')} WHERE trade_key = ?`).run(...params, key);
}

/** Replace a trade's tags (creating its review row when missing), copying each tag's name and kind (the entries.ts:234-251 pattern). 400 on an unknown tag id. */
export function writeTradeTags(key: string, tagIds: number[], db: Database.Database = getDb()): PlaybookTag[] {
  if (tagIds.length > MAX_TAGS) throw new PlaybookError(400, `tag_ids: at most ${MAX_TAGS}`);
  const wanted = [...new Set(tagIds.map((v) => cleanId('tag_ids', v)))];
  const tags = db.prepare('SELECT id, name, kind FROM rc_tags WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(wanted)) as PlaybookTag[];
  if (tags.length !== wanted.length) throw new PlaybookError(400, 'tag_ids: unknown tag');
  // The tag rows hang off the review; writing the row also bumps its updated_at.
  writeReviewRow(key, {}, db);
  db.prepare('DELETE FROM playbook_trade_tags WHERE trade_key = ?').run(key);
  const insert = db.prepare('INSERT INTO playbook_trade_tags (trade_key, tag_id, tag_name, tag_kind) VALUES (?, ?, ?, ?)');
  for (const t of tags) insert.run(key, t.id, t.name, t.kind);
  return tradeTagsOf([key]).get(key) ?? [];
}

/** Tags per trade key, by kind then name (rc_tags' current name; the join's copy if it ever goes missing). */
export function tradeTagsOf(keys: string[]): Map<string, PlaybookTag[]> {
  const out = new Map<string, PlaybookTag[]>();
  if (!keys.length) return out;
  const rows = getDb().prepare(`
    SELECT tt.trade_key, tt.tag_id AS id, COALESCE(t.name, tt.tag_name) AS name, COALESCE(t.kind, tt.tag_kind) AS kind
    FROM playbook_trade_tags tt LEFT JOIN rc_tags t ON t.id = tt.tag_id
    WHERE tt.trade_key IN (SELECT value FROM json_each(?))
    ORDER BY kind, name COLLATE NOCASE
  `).all(JSON.stringify(keys)) as Array<PlaybookTag & { trade_key: string }>;
  for (const { trade_key, ...tag } of rows) (out.get(trade_key) ?? out.set(trade_key, []).get(trade_key)!).push(tag);
  return out;
}

/** UPDATE playbook_reviews SET trade_key = to, session = toSession (tags follow by ON UPDATE CASCADE); a playbook_entries row with trade_key = from gets trade_key = to and session_date = toSession. 409 when `to` already has a review or a linked entry. */
export function moveReview(from: string, to: string, toSession: string | null, db: Database.Database = getDb()): void {
  if (from === to) return;
  if (db.prepare('SELECT 1 FROM playbook_reviews WHERE trade_key = ?').get(to)
    || db.prepare('SELECT 1 FROM playbook_entries WHERE trade_key = ?').get(to)) {
    throw new PlaybookError(409, 'that trade already has a review or a linked entry');
  }
  const now = nowIso();
  db.prepare('UPDATE playbook_reviews SET trade_key = ?, session = COALESCE(?, session), updated_at = ? WHERE trade_key = ?')
    .run(to, toSession, now, from);
  db.prepare('UPDATE playbook_entries SET trade_key = ?, session_date = COALESCE(?, session_date), updated_at = ? WHERE trade_key = ?')
    .run(to, toSession, now, from);
}

export function deleteReviewRow(key: string, db: Database.Database = getDb()): boolean {
  return db.prepare('DELETE FROM playbook_reviews WHERE trade_key = ?').run(key).changes > 0;
}
