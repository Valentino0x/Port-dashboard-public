/**
 * Named JACK layouts. Kept in the database, not the browser, so they travel with
 * the hand-off between computers. The tree itself is the frontend's business
 * (frontend/src/components/jack/layout.ts); here it's only checked to be a tree
 * of a sensible size.
 */
import { getDb } from '../db/schema';

export interface SavedLayout {
  name: string;
  layout: unknown;
  updatedAt: string;
}

export class LayoutError extends Error {}

const MAX_NAME = 40;
const MAX_JSON = 64 * 1024;

export function cleanLayoutName(raw: unknown): string {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (!name) throw new LayoutError('give the layout a name');
  if (name.length > MAX_NAME) throw new LayoutError(`layout names stop at ${MAX_NAME} characters`);
  return name;
}

export function listLayouts(): SavedLayout[] {
  const rows = getDb().prepare('SELECT name, layout_json, updated_at FROM jack_layouts ORDER BY name COLLATE NOCASE').all() as { name: string; layout_json: string; updated_at: string }[];
  return rows.map((r) => ({ name: r.name, layout: JSON.parse(r.layout_json) as unknown, updatedAt: r.updated_at }));
}

export function saveLayout(rawName: unknown, layout: unknown, now = new Date()): SavedLayout {
  const name = cleanLayoutName(rawName);
  const kind = (layout as { kind?: unknown } | null)?.kind;
  if (kind !== 'panel' && kind !== 'split') throw new LayoutError('not a layout');
  const json = JSON.stringify(layout);
  if (json.length > MAX_JSON) throw new LayoutError('layout is too large to save');
  const updatedAt = now.toISOString();
  getDb().prepare(`
    INSERT INTO jack_layouts (name, layout_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET layout_json = excluded.layout_json, updated_at = excluded.updated_at
  `).run(name, json, updatedAt);
  return { name, layout, updatedAt };
}

export function deleteLayout(rawName: unknown): boolean {
  return getDb().prepare('DELETE FROM jack_layouts WHERE name = ?').run(cleanLayoutName(rawName)).changes > 0;
}
